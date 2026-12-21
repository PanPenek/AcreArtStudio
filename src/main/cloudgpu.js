/**
 * cloudgpu.js: rent a cloud GPU for ComfyUI on the user's OWN Vast.ai account.
 *
 * Sets the rented machine up like the local ComfyUI (same version, same torch build, the same
 * custom-node folders), tunnels it to http://127.0.0.1:<localPort> over SSH and points the app
 * at it. The rest of the app only ever sees a ComfyUI server URL.
 *
 * What keeps the bill bounded:
 *   - the price cap is checked again on the live offer right before renting;
 *   - a spend limit, a time limit and an idle stop run from rent to delete;
 *   - closing the app deletes the GPU first, and a detached watchdog process
 *     (cloudgpu_watchdog.js) deletes it when the app is gone or the time is up;
 *   - a delete only counts once the account no longer lists the machine;
 *   - machines are labelled `acre-art-…`, so leftovers can be found and removed.
 * The API key is stored encrypted (Electron safeStorage) in userData/cloudgpu/vast.key. It is
 * never written to settings.json or a log and never sent to the renderer.
 *
 * Model files are downloaded on the rented machine from the links ComfyUI keeps in the workflow
 * (node.properties.models) or from a link the user pasted; files without a link can be uploaded.
 */
const fs = require('fs');
const path = require('path');
const { spawn: realSpawn } = require('child_process');

const API = 'https://console.vast.ai';
const LABEL_PREFIX = 'acre-art-';
const SMALL_UPLOAD = 1.5e9; // files up to this size are uploaded from this PC when they have no working link
const LOCAL_COMFY = 'http://127.0.0.1:8188';
const MODEL_EXT = /\.(safetensors|gguf|pth|ckpt|pt|sft|bin|onnx)$/i;
const GPU_CHOICES = ['RTX 5090', 'RTX 4090', 'RTX 3090', 'RTX PRO 6000 WS'];
const DEFAULTS = {
  gpu: 'RTX 5090', maxDph: 0.75, idleMinutes: 15, maxHours: 3, spendCap: 3,
  localPort: 8190, include: { image: true, edit: true, video: false }, uploadMissing: false, modelSources: {},
};

function cfgOf(settings) {
  const c = Object.assign({}, DEFAULTS, (settings && settings.cloudGpu) || {});
  c.include = Object.assign({}, DEFAULTS.include, (settings && settings.cloudGpu && settings.cloudGpu.include) || {});
  c.modelSources = Object.assign({}, (settings && settings.cloudGpu && settings.cloudGpu.modelSources) || {});
  // A blank, zero or negative field means "use the default", never "no limit".
  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  c.maxDph = Math.max(0.05, Math.min(5, pos(c.maxDph, DEFAULTS.maxDph)));
  c.idleMinutes = Math.max(3, Math.min(240, pos(c.idleMinutes, DEFAULTS.idleMinutes)));
  c.maxHours = Math.max(0.25, Math.min(24, pos(c.maxHours, DEFAULTS.maxHours)));
  c.spendCap = Math.max(0.2, Math.min(100, pos(c.spendCap, DEFAULTS.spendCap)));
  c.localPort = Math.max(1025, Math.min(65000, pos(c.localPort, DEFAULTS.localPort)));
  return c;
}

// ------------------------------------------------------------------ workflow → what the box needs

/** Every active node of an editor-format or API-format workflow, subgraphs included (muted and bypassed ones never run). */
function workflowNodes(wf) {
  const out = [];
  if (!wf || typeof wf !== 'object') return out;
  if (Array.isArray(wf.nodes)) {
    const add = (n) => { if (n && n.mode !== 2 && n.mode !== 4) out.push({ type: n.type, properties: n.properties || {}, values: n.widgets_values }); };
    wf.nodes.forEach(add);
    const subs = (wf.definitions && wf.definitions.subgraphs) || [];
    for (const g of subs) (g.nodes || []).forEach(add);
  } else {
    for (const v of Object.values(wf)) {
      if (v && typeof v === 'object' && v.class_type) out.push({ type: v.class_type, properties: {}, values: v.inputs });
    }
  }
  return out;
}

function stringsIn(x, acc = []) {
  if (typeof x === 'string') acc.push(x);
  else if (Array.isArray(x)) x.forEach((y) => stringsIn(y, acc));
  else if (x && typeof x === 'object') Object.values(x).forEach((y) => stringsIn(y, acc));
  return acc;
}

/** The models folder a loader node reads from, for files whose workflow does not name it. */
function loaderDir(type) {
  const t = String(type || '');
  const hit = [[/checkpoint/i, 'checkpoints'], [/lora/i, 'loras'], [/clip_?vision/i, 'clip_vision'], [/controlnet/i, 'controlnet'],
    [/vae/i, 'vae'], [/clip|textencoder/i, 'text_encoders'], [/upscale/i, 'upscale_models'], [/unet|diffusionmodel/i, 'diffusion_models']]
    .find(([re]) => re.test(t));
  return hit ? hit[1] : '';
}

/** {classTypes:[...], models:[{name, url, directory, loader}]}; a model without a link has url ''. */
function analyzeWorkflow(wf) {
  const nodes = workflowNodes(wf);
  const subgraphIds = new Set(((wf && wf.definitions && wf.definitions.subgraphs) || []).map((g) => g.id));
  const classTypes = new Set();
  const models = new Map();
  for (const n of nodes) {
    if (n.type && !subgraphIds.has(n.type) && !/^(MarkdownNote|Note|Reroute|PrimitiveNode)$/.test(n.type)) classTypes.add(n.type);
    for (const m of (n.properties.models || [])) {
      if (m && m.name) models.set(m.name, { name: m.name, url: /^https?:\/\//i.test(m.url || '') ? m.url : '', directory: m.directory || '', loader: loaderDir(n.type) });
    }
    for (const s of stringsIn(n.values)) {
      const base = s.split(/[\\/]/).pop();
      if (!MODEL_EXT.test(base) || /^https?:/i.test(s)) continue;
      const known = models.get(base);
      if (!known) models.set(base, { name: base, url: '', directory: '', loader: loaderDir(n.type) });
      else if (!known.loader) known.loader = loaderDir(n.type);
    }
  }
  return { classTypes: [...classTypes], models: [...models.values()] };
}

/** ComfyUI root (the folder holding custom_nodes) found by walking up from the workflows folder. */
function findComfyRoot(workflowsDir) {
  let d = path.resolve(String(workflowsDir || '.'));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(d, 'custom_nodes')) && fs.existsSync(path.join(d, 'main.py'))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return '';
}

function readVersionPy(file, re = /__version__\s*=\s*['"]([^'"]+)['"]/) {
  try { const m = fs.readFileSync(file, 'utf8').match(re); return m ? m[1] : ''; } catch { return ''; }
}

/** Local versions to mirror: ComfyUI tag, torch / torchvision / torchaudio builds. */
function localStack(comfyRoot) {
  const comfy = readVersionPy(path.join(comfyRoot, 'comfyui_version.py'));
  const envs = [path.join(comfyRoot, '..', 'standalone-env', 'Lib', 'site-packages'),
    path.join(comfyRoot, '..', '.venv', 'Lib', 'site-packages'), path.join(comfyRoot, '.venv', 'Lib', 'site-packages'),
    path.join(comfyRoot, '..', 'python_embeded', 'Lib', 'site-packages')];
  let torch = '', torchvision = '', torchaudio = '';
  for (const e of envs) {
    torch = readVersionPy(path.join(e, 'torch', 'version.py'));
    if (torch) {
      torchvision = readVersionPy(path.join(e, 'torchvision', 'version.py'));
      torchaudio = readVersionPy(path.join(e, 'torchaudio', 'version.py'));
      break;
    }
  }
  const cu = (torch.match(/\+cu(\d+)/) || [])[1] || '130';
  return { comfy, torch: torch || '2.10.0+cu130', torchvision, torchaudio, cudaTag: 'cu' + cu,
    cudaMin: Number(cu.slice(0, -1) + '.' + cu.slice(-1)) || 13.0 };
}

/** Model folders: the ComfyUI models dir plus every base_path in extra/shared model-path yamls. */
function modelRoots(comfyRoot, extraYamlFiles = []) {
  const roots = new Set();
  if (comfyRoot) roots.add(path.join(comfyRoot, 'models'));
  const yamls = [path.join(comfyRoot || '.', 'extra_model_paths.yaml'), ...extraYamlFiles];
  for (const y of yamls) {
    try {
      const t = fs.readFileSync(y, 'utf8');
      for (const m of t.matchAll(/base_path:\s*['"]?([^'"\r\n]+)['"]?/g)) roots.add(m[1].trim());
    } catch { /* not there */ }
  }
  return [...roots].filter((r) => { try { return fs.statSync(r).isDirectory(); } catch { return false; } });
}

function indexModels(roots, maxDepth = 4) {
  const idx = new Map(); // basename → {path, size, dir (relative folder inside the models root)}
  const walk = (root, d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < maxDepth) walk(root, p, depth + 1); }
      else if (MODEL_EXT.test(e.name) && !idx.has(e.name)) {
        let size = 0; try { size = fs.statSync(p).size; } catch { /* raced */ }
        idx.set(e.name, { path: p, size, dir: path.relative(root, d).split(path.sep).join('/') });
      }
    }
  };
  for (const r of roots) walk(r, r, 0);
  return idx;
}

/**
 * Which custom-node folders define the given class types. A class found in ComfyUI's own code
 * is core and needs no upload. When several packs define the same class, all of them are sent,
 * because the local install loads them all too.
 */
function nodePacksFor(comfyRoot, classTypes) {
  const readPy = (dir, limit = 6000) => {
    const acc = [];
    const walk = (d, depth) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (acc.length > limit) return;
        if (e.isDirectory()) {
          if (depth < 4 && !/^(\.git|__pycache__|node_modules|web|js|docs|examples|tests?|models?)$/i.test(e.name)) walk(path.join(d, e.name), depth + 1);
        } else if (/\.py$/i.test(e.name)) {
          try { const st = fs.statSync(path.join(d, e.name)); if (st.size < 3e6) acc.push(fs.readFileSync(path.join(d, e.name), 'utf8')); } catch { /* skip */ }
        }
      }
    };
    walk(dir, 0);
    return acc.join('\n');
  };
  const quoted = (txt, c) => txt.includes(`"${c}"`) || txt.includes(`'${c}'`) || new RegExp(`\\bclass\\s+${c.replace(/[^\w]/g, '')}\\b`).test(txt);
  const core = [path.join(comfyRoot, 'nodes.py'), path.join(comfyRoot, 'comfy_extras'), path.join(comfyRoot, 'comfy_api_nodes')]
    .map((p) => { try { return fs.statSync(p).isDirectory() ? readPy(p) : fs.readFileSync(p, 'utf8'); } catch { return ''; } }).join('\n');
  const cn = path.join(comfyRoot, 'custom_nodes');
  let packs = [];
  try { packs = fs.readdirSync(cn, { withFileTypes: true }).filter((e) => e.isDirectory() && !/^(__pycache__|ComfyUI-Manager)$/i.test(e.name)).map((e) => e.name); } catch { /* none */ }
  const texts = new Map(packs.map((p) => [p, readPy(path.join(cn, p))]));
  const needed = new Set();
  const unknown = [];
  for (const c of classTypes) {
    if (quoted(core, c)) continue;
    const hits = packs.filter((p) => quoted(texts.get(p), c));
    if (hits.length) hits.forEach((h) => needed.add(h)); else unknown.push(c);
  }
  return { packs: [...needed].sort(), unknown };
}

function parseHfUrl(u) {
  const m = String(u).match(/^https:\/\/huggingface\.co\/([^/]+)\/([^/]+)\/resolve\/([^/]+)\/(.+?)(\?.*)?$/);
  return m ? { owner: m[1], repo: m[2], rev: m[3], file: decodeURIComponent(m[4]) } : null;
}

// ------------------------------------------------------------------ offers

function scoreOffer(o, estGB, estHours) {
  return (Number(o.dph_total) || 0) * estHours + (Number(o.inet_down_cost) || 0) * estGB;
}

/** Offers inside the limits, cheapest whole session first. Regions that cannot reach the model hosts and machines with costly traffic are left out. */
function pickOffers(offers, { maxDph, estGB, estHours, minDiskGB }) {
  return (offers || [])
    .filter((o) => Number(o.dph_total) <= maxDph)
    .filter((o) => !/\bCN\b|China/i.test(String(o.geolocation || '')))
    .filter((o) => (Number(o.disk_space) || 0) >= minDiskGB)
    .filter((o) => (Number(o.inet_down_cost) || 0) <= 0.01)
    .map((o) => Object.assign({}, o, { _score: scoreOffer(o, estGB, estHours) }))
    .sort((a, b) => a._score - b._score);
}

// ------------------------------------------------------------------ box script

function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function buildSetupScript(stack, packs) {
  const tv = stack.torchvision ? ` torchvision==${stack.torchvision}` : '';
  const ta = stack.torchaudio ? ` torchaudio==${stack.torchaudio}` : '';
  const comfyTag = stack.comfy ? `v${stack.comfy.replace(/^v/, '')}` : '';
  return `#!/bin/bash
# Acre Art Studio cloud GPU setup (generated). Mirrors the local ComfyUI ${comfyTag || '(latest)'} + torch ${stack.torch}.
set -x
A=/root/acre; M=/root/ComfyUI/models
mkdir -p $A /root/ComfyUI
echo "@@STEP packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq; apt-get install -y -qq python3-pip python3-venv git aria2 curl 2>&1 | tail -1
echo "@@STEP downloads"
cat > $A/dl.sh <<'EOF'
#!/bin/bash
M=/root/ComfyUI/models
while IFS=$'\\t' read -r dir name url sha size; do
  [ -z "$name" ] && continue
  mkdir -p "$M/$dir"; f="$M/$dir/$name"
  if [ -f "$f.ok" ]; then echo "HAVE $dir/$name"; continue; fi
  for try in 1 2 3; do
    timeout 2400 aria2c -c -x16 -s16 -k1M --file-allocation=none --max-tries=5 --retry-wait=3 --timeout=60 \\
      --summary-interval=0 -q -d "$M/$dir" -o "$name" "$url"
    if [ "$sha" != "-" ]; then got=$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1); else got=-; fi
    have=$(stat -c %s "$f" 2>/dev/null || echo 0)
    if [ "$got" = "$sha" ] && { [ "$size" = "-" ] || [ "$have" = "$size" ]; }; then touch "$f.ok"; echo "DL_OK $dir/$name"; break; fi
    echo "DL_RETRY $dir/$name try=$try"
    [ -f "$f.aria2" ] || rm -f "$f"
  done
  [ -f "$f.ok" ] || echo "DL_FAIL $dir/$name"
done < /root/acre/models.txt
echo DL_ALL_DONE
EOF
chmod +x $A/dl.sh
nohup bash $A/dl.sh > $A/dl.log 2>&1 &
echo "@@STEP torch"
python3 -c "import torch,sys; sys.exit(0 if torch.__version__=='${stack.torch}' else 1)" 2>/dev/null || \\
  pip3 install --break-system-packages --quiet torch==${stack.torch.split('+')[0]}${tv.replace(/\+cu\d+/, '')}${ta.replace(/\+cu\d+/, '')} --index-url https://download.pytorch.org/whl/${stack.cudaTag} || { echo SETUP_FAIL torch; exit 3; }
python3 -c "import torch; print(torch.__version__, torch.cuda.get_device_name(0))" || { echo SETUP_FAIL cuda; exit 3; }
echo "@@STEP comfyui"
cd /root/ComfyUI
if [ ! -d .git ]; then git init -q && git remote add origin https://github.com/Comfy-Org/ComfyUI; fi
${comfyTag ? `git fetch -q --depth 1 origin tag ${comfyTag} && git checkout -q -f ${comfyTag} || { echo SETUP_FAIL comfy; exit 3; }` : 'git fetch -q --depth 1 origin master && git checkout -q -f FETCH_HEAD || { echo SETUP_FAIL comfy; exit 3; }'}
grep -viE '^(torch|torchvision|torchaudio)([<>= ]|$)' requirements.txt > $A/req.txt
pip3 install --break-system-packages --quiet -r $A/req.txt || { echo SETUP_FAIL reqs; exit 3; }
echo "@@STEP nodes"
mkdir -p custom_nodes
if [ -f $A/nodes.tgz ]; then tar -xzf $A/nodes.tgz -C custom_nodes || { echo SETUP_FAIL nodes; exit 3; }; fi
for p in ${packs.map(shq).join(' ') || "''"}; do
  [ -z "$p" ] && continue
  if [ -f "custom_nodes/$p/requirements.txt" ]; then
    grep -viE '^(torch|torchvision|torchaudio)([<>= ]|$)' "custom_nodes/$p/requirements.txt" > $A/r_node.txt
    pip3 install --break-system-packages --quiet -r $A/r_node.txt || echo "NODE_REQ_WARN $p"
  fi
done
pip3 install --break-system-packages --quiet piexif gguf || true
echo "@@STEP models"
for i in $(seq 1 720); do grep -q DL_ALL_DONE $A/dl.log && break; sleep 5; done
cat $A/dl.log
grep -q DL_FAIL $A/dl.log && { echo SETUP_FAIL downloads; exit 3; }
grep -q DL_ALL_DONE $A/dl.log || { echo SETUP_FAIL dl_timeout; exit 3; }
# A workflow saved on Windows names a model in a subfolder with a backslash; give each such file that name too.
( cd $M && find . -mindepth 3 -type f ! -name '*.ok' | while IFS= read -r f; do
  r="\${f#./}"; ln -sfn "$M/$r" "\${r%%/*}/$(printf %s "\${r#*/}" | tr / '\\\\')"
done ) || true
echo "@@STEP start"
cat > $A/restart_comfy.sh <<'EOF'
#!/bin/bash
pkill -f '[m]ain.py --listen' ; sleep 2
cd /root/ComfyUI && nohup python3 main.py --listen 127.0.0.1 --port 8188 --preview-method none > /root/acre/comfy.log 2>&1 &
EOF
chmod +x $A/restart_comfy.sh
bash $A/restart_comfy.sh
for i in $(seq 1 90); do sleep 3; R=$(curl -s -m 4 http://127.0.0.1:8188/system_stats | head -c 200); [ -n "$R" ] && break; done
[ -n "$R" ] || { tail -40 $A/comfy.log; echo SETUP_FAIL comfy_start; exit 3; }
grep -iE "IMPORT FAILED" $A/comfy.log
echo SETUP_DONE
`;
}

// ------------------------------------------------------------------ the service

function createCloudGpu(deps) {
  const {
    userDataDir, safeStorage, getSettings, patchSettings, emit = () => {},
    fetchImpl = (typeof fetch === 'function' ? fetch : null), spawnImpl = realSpawn,
    now = () => Date.now(), sshBin = defaultSsh(), tarBin = defaultTar(), extraYamls = defaultExtraYamls(),
    nodeExe = process.execPath, timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  } = deps;
  const dir = path.join(userDataDir, 'cloudgpu');
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'vast.key');
  const stateFile = path.join(dir, 'state.json');
  const sshKey = path.join(dir, 'id_ed25519');
  const knownHosts = path.join(dir, 'known_hosts');

  let state = loadState();
  let tunnel = null;
  let ticker = null;
  let busy = false;
  let lastPlan = null;
  let cancelled = false; // Stop was pressed while start() was still working
  let startDone = null; // settles when the running start() has finished, cleanup included
  let destroying = null;
  const log = [];

  function loadState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { phase: 'idle' }; } }
  function saveState() {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2)); fs.renameSync(tmp, stateFile);
  }
  function note(msg, level = 'info') {
    const line = { t: now(), level, msg: String(msg).replace(/(Bearer\s+)\S+/gi, '$1***') };
    log.push(line); if (log.length > 200) log.shift();
    emit({ type: 'log', line, status: publicStatus() });
  }
  function setPhase(phase, extra = {}) {
    state = Object.assign({}, state, extra, { phase, phaseAt: now() });
    saveState();
    emit({ type: 'phase', status: publicStatus() });
  }

  // ---- key
  function hasKey() { return fs.existsSync(keyFile); }
  function readKey() {
    if (!hasKey()) return '';
    const buf = fs.readFileSync(keyFile);
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error('Encrypted storage is not available, so the key cannot be read.');
    return safeStorage.decryptString(buf);
  }
  async function setKey(key) {
    key = String(key || '').trim();
    if (!/^[A-Za-z0-9_\-.]{20,200}$/.test(key)) throw new Error('That does not look like a Vast.ai API key.');
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error('Encrypted storage is not available on this PC, so the key is not saved.');
    const me = await api('GET', '/api/v0/users/current/', null, key); // proves the key works before saving it
    fs.writeFileSync(keyFile, safeStorage.encryptString(key));
    return accountOf(me);
  }
  function clearKey() { try { fs.unlinkSync(keyFile); } catch { /* none */ } return true; }
  function accountOf(me) {
    return { balance: Number(me.balance ?? 0), credit: Number(me.credit ?? 0), email: me.email ? String(me.email).replace(/(^.).*(@.*$)/, '$1…$2') : '' };
  }

  async function api(method, p, body, keyOverride) {
    const key = keyOverride || readKey();
    if (!key) throw new Error('No Vast.ai key saved yet (Settings → Cloud GPU).');
    if (!fetchImpl) throw new Error('fetch is not available');
    const ctl = new AbortController();
    const to = timers.setTimeout(() => ctl.abort(), 60000);
    try {
      const r = await fetchImpl(API + p, { method, signal: ctl.signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body == null ? undefined : JSON.stringify(body) });
      const txt = await r.text();
      let j = {}; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt.slice(0, 300) }; }
      if (!r.ok) throw new Error(`Vast.ai ${method} ${p.split('?')[0]} → ${r.status} ${(j.msg || j.error || j.raw || '').toString().slice(0, 200)}`);
      return j;
    } finally { timers.clearTimeout(to); }
  }

  async function account() { return accountOf(await api('GET', '/api/v0/users/current/')); }

  async function listInstances() {
    const out = []; let after = null;
    for (let i = 0; i < 20; i++) {
      const j = await api('GET', '/api/v1/instances/' + (after ? `?after_token=${encodeURIComponent(after)}` : ''));
      out.push(...(j.instances || []));
      if (!j.next_token) break; after = j.next_token;
    }
    return out;
  }
  async function orphans() {
    if (!hasKey()) return [];
    const mine = state.instanceId;
    return (await listInstances()).filter((i) => String(i.label || '').startsWith(LABEL_PREFIX) && i.id !== mine)
      .map((i) => ({ id: i.id, label: i.label, dph: Number(i.dph_total) || 0, status: i.actual_status, gpu: i.gpu_name }));
  }

  // ---- plan
  function plan() {
    const s = getSettings();
    const c = cfgOf(s);
    const cm = s.comfy || {};
    const wfDir = cm.workflowsDir || '';
    const picked = [];
    if (c.include.image && cm.imageWorkflow) picked.push(['image', cm.imageWorkflow]);
    if (c.include.edit && cm.editWorkflow) picked.push(['edit', cm.editWorkflow]);
    if (c.include.edit && cm.referenceFallbackWorkflow) picked.push(['reference fallback', cm.referenceFallbackWorkflow]);
    if (c.include.video && cm.videoWorkflow) picked.push(['video', cm.videoWorkflow]);
    const problems = [];
    const comfyRoot = findComfyRoot(wfDir);
    if (!comfyRoot) problems.push('Could not find the local ComfyUI folder from the workflows folder, so the GPU cannot be set up like it.');
    const workflows = []; const classTypes = new Set(); const models = new Map();
    for (const [role, name] of picked) {
      const f = path.join(wfDir, name);
      let wf = null;
      try { wf = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { problems.push(`The ${role} workflow ${name} could not be read (${e.message}).`); continue; }
      const a = analyzeWorkflow(wf);
      workflows.push({ role, name });
      a.classTypes.forEach((t) => classTypes.add(t));
      for (const m of a.models) if (!models.has(m.name) || (!models.get(m.name).url && m.url)) models.set(m.name, m);
    }
    if (!workflows.length) problems.push('No workflow selected — pick an image workflow in Settings → Generation first.');
    const stack = comfyRoot ? localStack(comfyRoot) : localStack('.');
    const idx = indexModels(modelRoots(comfyRoot, extraYamls));
    const list = [];
    for (const m of models.values()) {
      const local = idx.get(m.name);
      const pasted = c.modelSources[m.name];
      const url = pasted || m.url || '';
      const named = String(m.directory || '').replace(/\\/g, '/');
      // The subfolder the file sits in here wins: the workflow names the file with it.
      const inside = local && local.dir && (!named || local.dir.startsWith(named + '/')) ? local.dir : '';
      const directory = inside || named || m.loader || guessDir(m.name);
      list.push({ name: m.name, directory, url, size: local ? local.size : 0, localPath: local ? local.path : '',
        source: url ? (pasted ? 'your link' : 'workflow link') : 'missing' });
    }
    const np = comfyRoot ? nodePacksFor(comfyRoot, [...classTypes]) : { packs: [], unknown: [] };
    if (np.unknown.length) problems.push(`These nodes were not found in the local ComfyUI: ${np.unknown.join(', ')}. The cloud GPU may not run the workflow.`);
    lastPlan = finalize({ at: now(), comfyRoot, stack, workflows, classTypes: [...classTypes], models: list, packs: np.packs,
      unknownNodes: np.unknown, baseProblems: problems });
    return lastPlan;
  }

  /**
   * A file with no working link is uploaded from this PC when it is small (<= 1.5 GB: LoRAs, VAEs)
   * or when uploads are allowed in Settings; otherwise it blocks renting. Recomputes size, time, problems.
   */
  function finalize(p) {
    const c = cfgOf(getSettings());
    for (const m of p.models) {
      if (!m.url && m.localPath && (m.size <= SMALL_UPLOAD || c.uploadMissing)) m.source = m.linkBroken ? 'upload from this PC (its link is dead)' : 'upload from this PC';
      else if (!m.url) m.source = 'missing';
    }
    const problems = [...(p.baseProblems || [])];
    const missing = p.models.filter((m) => m.source === 'missing');
    if (missing.length) problems.push(`No working download link for ${missing.map((m) => m.name + (m.linkBroken ? ' (its link is dead)' : '')).join(', ')}. Paste a link for each, or allow uploading from this PC.`);
    for (const m of p.models.filter((x) => x.sizeMismatch)) problems.push(`Note: the download for ${m.name} is not the same size as your copy, so the cloud may render slightly differently.`);
    const totalBytes = p.models.reduce((a, m) => a + (m.size || 0), 0);
    const uploadBytes = p.models.filter((m) => m.source.startsWith('upload')).reduce((a, m) => a + (m.size || 0), 0);
    return Object.assign(p, { problems, totalGB: +(totalBytes / 1e9).toFixed(1), uploadGB: +(uploadBytes / 1e9).toFixed(2),
      estSetupMin: Math.round(7 + totalBytes / 1e9 / 0.06 / 60 + uploadBytes / 1e9 / 0.004 / 60),
      ok: !problems.some((x) => /could not|no working download link|no workflow/i.test(x)) });
  }

  async function headInfo(url) {
    const ctl = new AbortController();
    const to = timers.setTimeout(() => ctl.abort(), 20000);
    try {
      const head = (r, k) => (r.headers && r.headers.get && r.headers.get(k)) || '';
      const r = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', signal: ctl.signal });
      if (![401, 403, 405].includes(r.status)) return { ok: r.ok, status: r.status, size: Number(head(r, 'content-length')) || 0 };
      // Signed download links often refuse HEAD; ask for one byte instead.
      const g = await fetchImpl(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, redirect: 'follow', signal: ctl.signal });
      const size = Number((head(g, 'content-range').match(/\/(\d+)$/) || [])[1]) || (g.status === 200 ? Number(head(g, 'content-length')) : 0) || 0;
      ctl.abort();
      return { ok: g.ok, status: g.status, size };
    } catch { return { ok: false, status: 0, size: 0 }; } finally { timers.clearTimeout(to); }
  }
  /** Hugging Face renames keep the API redirect: find the new repo and the same file in it. */
  async function hfMoved(url) {
    const hf = parseHfUrl(url);
    if (!hf) return '';
    try {
      const r = await fetchImpl(`https://huggingface.co/api/models/${hf.owner}/${hf.repo}`, { redirect: 'manual' });
      const loc = r.headers && r.headers.get && r.headers.get('location');
      const m = loc && loc.match(/\/api\/models\/([^/]+)\/([^/?#]+)/);
      if (!m) return '';
      const moved = `https://huggingface.co/${m[1]}/${m[2]}/resolve/${hf.rev}/${hf.file.split('/').map(encodeURIComponent).join('/')}`;
      return (await headInfo(moved)).ok ? moved : '';
    } catch { return ''; }
  }

  /** Free pre-flight, BEFORE any money: every link answers, renamed repos are followed, sizes compared. */
  async function checkedPlan() {
    const p = plan();
    await Promise.all(p.models.filter((m) => m.url).map(async (m) => {
      let h = await headInfo(m.url);
      if (!h.ok) {
        const moved = await hfMoved(m.url);
        if (moved) { m.url = moved; m.source += ' (repository moved, link updated)'; h = await headInfo(moved); }
      }
      if (!h.ok) { m.linkBroken = true; m.url = ''; return; }
      if (h.size && m.size && h.size !== m.size) m.sizeMismatch = true;
      if (h.size) m.size = h.size; // the machine checks its download against this
    }));
    lastPlan = finalize(p);
    return lastPlan;
  }

  function offerQuery(c, p) {
    const minDisk = Math.ceil(p.totalGB * 1.15 + 40);
    return { minDisk, q: { gpu_name: { eq: c.gpu }, num_gpus: { eq: 1 }, rentable: { eq: true }, verified: { eq: true },
      reliability2: { gte: 0.97 }, inet_down: { gte: 400 }, disk_space: { gte: minDisk },
      cuda_max_good: { gte: p.stack.cudaMin || 12.8 }, dph_total: { lte: c.maxDph },
      order: [['dph_total', 'asc']], limit: 60, type: 'on-demand' } };
  }

  /** The offer as it is NOW. Hot offers drop out of search for a few seconds and come back. */
  async function liveOffer(offerId, c, p, tries = 3) {
    for (let i = 0; i < tries; i++) {
      const { q } = offerQuery(c, Object.assign({}, p, { stack: p.stack }));
      q.dph_total = { lte: 100 }; // find it even if repriced, so the cap check below can say so
      const r = await api('POST', '/api/v0/bundles/', q);
      let o = (r.offers || []).find((x) => Number(x.id) === Number(offerId));
      if (!o) {
        const r2 = await api('POST', '/api/v0/bundles/', { id: { eq: Number(offerId) }, type: 'on-demand' }).catch(() => ({}));
        o = (r2.offers || []).find((x) => Number(x.id) === Number(offerId));
      }
      if (o) return o;
      if (i < tries - 1) await sleep(6000);
    }
    return null;
  }

  async function offers() {
    const c = cfgOf(getSettings());
    const p = lastPlan || plan();
    const { q, minDisk } = offerQuery(c, p);
    const r = await api('POST', '/api/v0/bundles/', q);
    const picked = pickOffers(r.offers || [], { maxDph: c.maxDph, estGB: p.totalGB, estHours: Math.min(c.maxHours, 1.5), minDiskGB: minDisk });
    return picked.slice(0, 3).map((o) => ({ id: o.id, gpu: o.gpu_name, dph: +Number(o.dph_total).toFixed(3),
      region: o.geolocation || '', reliability: +(Number(o.reliability2 || 0) * 100).toFixed(1),
      downMbps: Math.round(o.inet_down || 0), trafficPerGB: Number(o.inet_down_cost || 0),
      estSetupCost: +((Number(o.dph_total) * p.estSetupMin / 60) + Number(o.inet_down_cost || 0) * p.totalGB).toFixed(2),
      disk: Math.round(o.disk_space || 0) }));
  }

  // ---- ssh helpers
  function sshArgs(extra = []) {
    return ['-i', sshKey, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${knownHosts}`,
      '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'BatchMode=yes', ...extra];
  }
  function run(bin, args, { timeoutMs = 120000, input = null } = {}) {
    return new Promise((resolve) => {
      let out = ''; let err = '';
      const ch = spawnImpl(bin, args, { windowsHide: true });
      const t = timers.setTimeout(() => { try { ch.kill(); } catch { /* gone */ } }, timeoutMs);
      ch.stdout && ch.stdout.on('data', (d) => { out += d; });
      ch.stderr && ch.stderr.on('data', (d) => { err += d; });
      ch.on('error', (e) => { timers.clearTimeout(t); resolve({ code: -1, out, err: err + e.message }); });
      ch.on('close', (code) => { timers.clearTimeout(t); resolve({ code, out, err }); });
      if (input != null && ch.stdin) { ch.stdin.end(input); }
    });
  }
  const ssh = (cmd, opt) => run(sshBin, sshArgs(['-p', String(state.sshPort), `root@${state.sshHost}`, cmd]), opt);
  const scp = (local, remote, opt) => run(sshBin.replace(/ssh(\.exe)?$/i, 'scp$1'), [...sshArgs(['-P', String(state.sshPort)]), local, `root@${state.sshHost}:${remote}`], opt);

  async function ensureSshKey() {
    if (!fs.existsSync(sshKey)) {
      const r = await run(sshBin.replace(/ssh(\.exe)?$/i, 'ssh-keygen$1'), ['-t', 'ed25519', '-N', '', '-q', '-C', 'acre-art-studio', '-f', sshKey], { timeoutMs: 30000 });
      if (r.code !== 0) throw new Error('Could not create an SSH key: ' + (r.err || r.out).slice(0, 200));
    }
    const pub = fs.readFileSync(sshKey + '.pub', 'utf8').trim();
    try { await api('POST', '/api/v0/ssh/', { ssh_key: pub }); } catch (e) { if (!/already|exists|duplicate/i.test(e.message)) note('SSH key upload: ' + e.message, 'warn'); }
    return pub;
  }

  // ---- watchdog (separate process; survives an app crash)
  function startWatchdog() {
    const deadline = state.deadline;
    const ch = spawnImpl(nodeExe, [path.join(__dirname, 'cloudgpu_watchdog.js'), String(state.instanceId), String(deadline), String(process.pid), stateFile],
      { detached: true, stdio: 'ignore', windowsHide: true,
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', ACRE_VAST_KEY: readKey() }) });
    try { ch.unref(); } catch { /* test double */ }
    state.watchdogPid = ch.pid; saveState();
  }

  // ---- lifecycle
  const tunnelUrl = () => `http://127.0.0.1:${state.localPort || cfgOf(getSettings()).localPort}`;
  /** Point the app back at the server it used before, unless the address was changed meanwhile. */
  async function restoreServer() {
    if ((getSettings().comfy || {}).serverUrl !== tunnelUrl()) return;
    try { await patchSettings({ comfy: { serverUrl: state.prevServerUrl || LOCAL_COMFY } }); } catch (e) { note('Could not restore the local server URL: ' + e.message, 'warn'); }
  }
  /** Throws as soon as the GPU this start() works on was cancelled or deleted by a limit. */
  function stillWanted() {
    if (cancelled) throw new Error('Cancelled.');
    if (!state.instanceId || state.phase === 'stopping') throw new Error(`Stopped: ${state.reason || state.lastReason || 'the GPU was deleted'}.`);
  }
  function costSoFar() {
    if (!state.startedAt) return 0;
    const h = (now() - state.startedAt) / 3600000;
    return +((state.dph || 0) * h + (state.trafficCost || 0)).toFixed(3);
  }
  function publicStatus() {
    const c = cfgOf(getSettings ? getSettings() : {});
    return { phase: state.phase || 'idle', instanceId: state.instanceId || null, gpu: state.gpu || '', dph: state.dph || 0,
      region: state.region || '', startedAt: state.startedAt || 0, deadline: state.deadline || 0, cost: costSoFar(),
      spendCap: state.spendCap || c.spendCap, step: state.step || '', pct: state.pct || 0, error: state.error || '',
      serverUrl: state.phase === 'ready' ? `http://127.0.0.1:${state.localPort}` : '', prevServerUrl: state.prevServerUrl || '',
      lastBusyAt: state.lastBusyAt || 0, idleMinutes: c.idleMinutes, hasKey: hasKey(), log: log.slice(-30) };
  }

  async function start(args) {
    if (busy) throw new Error('A cloud GPU is already starting or running.');
    if (state.phase && !['idle', 'error', 'stopped'].includes(state.phase)) throw new Error('A cloud GPU is already active — stop it first.');
    busy = true; cancelled = false;
    let done; startDone = new Promise((r) => { done = r; });
    try {
      // A GPU whose delete was never confirmed goes first; its id must not be forgotten.
      if (state.instanceId && !(await destroy('cleaning up the last GPU')).destroyed) throw new Error(state.error);
      return await rent(args);
    } finally { busy = false; done(); }
  }

  async function rent({ offerId, fallbackIds = [] }) {
    const c = cfgOf(getSettings());
    const p = await checkedPlan();
    if (!p.ok) throw new Error(p.problems.join(' '));
    if (cancelled) throw new Error('Cancelled. Nothing was rented.');
    state = { phase: 'renting', localPort: c.localPort, spendCap: c.spendCap, step: 'Renting the GPU', pct: 2 };
    saveState(); emit({ type: 'phase', status: publicStatus() });
    try {
      await ensureSshKey();
      // Live price re-check right before renting: a saved offer can be repriced or gone.
      // The picked GPU first, then the other shown offers: a hot offer is often taken within seconds.
      let o = null;
      for (const id of [offerId, ...fallbackIds].filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 4)) {
        o = await liveOffer(id, c, p, id === offerId ? 3 : 2);
        if (cancelled) throw new Error('Cancelled. Nothing was rented.');
        if (o && Number(o.dph_total) <= c.maxDph) break;
        if (o) note(`GPU ${id} now costs $${Number(o.dph_total).toFixed(3)}/h, over your limit — trying the next one.`, 'warn');
        else note(`GPU ${id} was just taken — trying the next one.`, 'warn');
        o = null;
      }
      if (!o) throw new Error('Those GPUs were just taken or got more expensive — press Find GPUs again. Nothing was rented.');
      offerId = o.id;
      if (Number(o.dph_total) > c.maxDph) throw new Error(`Its price went up to $${Number(o.dph_total).toFixed(3)}/h, over your $${c.maxDph}/h limit. Nothing was rented.`);
      const label = LABEL_PREFIX + new Date(now()).toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const disk = Math.ceil(p.totalGB * 1.15 + 40);
      let r;
      try { r = await api('PUT', `/api/v0/asks/${Number(offerId)}/`, { client_id: 'me', image: 'ubuntu:24.04', disk, runtype: 'ssh', label }); } catch (e) {
        // The answer can get lost after the GPU was created: find it by its label, so the cleanup deletes it.
        const made = (await listInstances().catch(() => [])).find((i) => i.label === label);
        if (made) state.instanceId = made.id;
        throw e;
      }
      const id = r.new_contract || r.instance_id || r.id;
      if (!id) throw new Error('Vast.ai did not return an instance id: ' + JSON.stringify(r).slice(0, 200));
      state = Object.assign(state, { instanceId: id, label, gpu: o.gpu_name, dph: Number(o.dph_total), region: o.geolocation || '',
        trafficPerGB: Number(o.inet_down_cost || 0), trafficCost: Number(o.inet_down_cost || 0) * p.totalGB,
        startedAt: now(), deadline: now() + c.maxHours * 3600000, lastBusyAt: now() });
      setPhase('booting', { step: 'Waiting for the GPU to boot', pct: 8 });
      note(`Rented ${o.gpu_name} #${id} at $${Number(o.dph_total).toFixed(3)}/h (${o.geolocation || 'unknown region'}).`);
      startWatchdog();
      startTicker();
      stillWanted();
      await waitRunning();
      await waitSsh();
      stillWanted();
      setPhase('setting_up', { step: 'Installing ComfyUI like on this PC', pct: 20 });
      await resolveHashes(p);
      await provision(p);
      stillWanted();
      setPhase('connecting', { step: 'Connecting', pct: 96 });
      await openTunnel();
      stillWanted();
      const prev = (getSettings().comfy || {}).serverUrl || '';
      const url = tunnelUrl();
      setPhase('ready', { step: 'Ready', pct: 100, prevServerUrl: prev && prev !== url ? prev : LOCAL_COMFY });
      await patchSettings({ comfy: { serverUrl: url } });
      note(`Ready. ComfyUI now runs on the cloud GPU (${url}).`, 'ok');
      emit({ type: 'ready', status: publicStatus() });
      return publicStatus();
    } catch (e) {
      if (!cancelled) note('Start failed: ' + e.message, 'error');
      await destroy(cancelled ? 'stopped by you' : 'start failed: ' + e.message).catch(() => {});
      if (state.instanceId) throw new Error(`${e.message} ${state.error || `GPU #${state.instanceId} may still be billing.`}`); // the unconfirmed delete stays on screen
      if (cancelled) { setPhase(state.phase === 'stopped' ? 'stopped' : 'idle', { error: '' }); throw new Error('Cancelled. No GPU is running.'); }
      setPhase('error', { error: e.message });
      throw e;
    }
  }

  /** Expected sha256 + size of every Hugging Face file (LFS oid), so a broken download is caught on the box. */
  async function resolveHashes(p) {
    for (const m of p.models) {
      const hf = m.url && parseHfUrl(m.url);
      if (!hf) continue;
      try {
        const d = path.posix.dirname(hf.file);
        const r = await fetchImpl(`https://huggingface.co/api/models/${hf.owner}/${hf.repo}/tree/${hf.rev}${d && d !== '.' ? '/' + d.split('/').map(encodeURIComponent).join('/') : ''}`);
        if (!r.ok) continue;
        const e = (await r.json()).find((x) => x.path === hf.file);
        if (e && e.lfs && e.lfs.oid) { m.sha = e.lfs.oid; m.size = Number(e.lfs.size || e.size) || m.size; }
      } catch { /* the size check still runs */ }
    }
  }

  async function waitRunning() {
    const until = now() + 12 * 60000;
    let lastMsg = '';
    while (now() < until) {
      stillWanted();
      const inst = (await listInstances()).find((i) => i.id === state.instanceId);
      if (!inst) throw new Error('The GPU disappeared from your Vast.ai account while booting.');
      if (inst.status_msg && inst.status_msg !== lastMsg) { lastMsg = inst.status_msg; note('Vast: ' + String(inst.status_msg).slice(0, 160)); }
      if (/manifest unknown|error/i.test(String(inst.status_msg || '')) && inst.actual_status !== 'running') throw new Error('The GPU failed to boot: ' + inst.status_msg);
      if (inst.actual_status === 'running' && inst.ssh_host && inst.ssh_port) {
        state.sshHost = inst.ssh_host; state.sshPort = inst.ssh_port; saveState();
        return;
      }
      await sleep(10000);
    }
    throw new Error('The GPU did not boot within 12 minutes.');
  }
  async function waitSsh() {
    for (let i = 0; i < 24; i++) {
      stillWanted();
      const r = await ssh('echo ACRE_OK', { timeoutMs: 30000 });
      if (/ACRE_OK/.test(r.out)) return;
      await sleep(8000);
    }
    throw new Error('Could not log in to the GPU over SSH.');
  }

  async function provision(p) {
    const work = path.join(dir, 'upload'); fs.mkdirSync(work, { recursive: true });
    const lines = p.models.filter((m) => m.url).map((m) => `${m.directory || 'checkpoints'}\t${m.name}\t${m.url}\t${m.sha || '-'}\t${m.size || '-'}`);
    fs.writeFileSync(path.join(work, 'models.txt'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(work, 'setup.sh'), buildSetupScript(p.stack, p.packs).replace(/\r\n/g, '\n'));
    let r = await ssh('mkdir -p /root/acre');
    if (r.code !== 0) throw new Error('mkdir on the GPU failed: ' + r.err.slice(0, 200));
    for (const f of ['models.txt', 'setup.sh']) {
      r = await scp(path.join(work, f), `/root/acre/${f}`);
      if (r.code !== 0) throw new Error(`Upload of ${f} failed: ` + r.err.slice(0, 200));
    }
    if (p.packs.length) {
      const tgz = path.join(work, 'nodes.tgz');
      try { fs.unlinkSync(tgz); } catch { /* none */ }
      r = await run(tarBin, ['-czf', tgz, '--exclude=.git', '--exclude=__pycache__', '--exclude=*.safetensors', '--exclude=*.ckpt',
        '--exclude=*.pth', '--exclude=*.onnx', '-C', path.join(p.comfyRoot, 'custom_nodes'), ...p.packs], { timeoutMs: 300000 });
      if (r.code !== 0) throw new Error('Packing the custom nodes failed: ' + (r.err || r.out).slice(0, 200));
      note(`Uploading ${p.packs.length} custom-node folders (${(fs.statSync(tgz).size / 1e6).toFixed(1)} MB, as they are on this PC).`);
      r = await scp(tgz, '/root/acre/nodes.tgz', { timeoutMs: 900000 });
      if (r.code !== 0) throw new Error('Upload of the custom nodes failed: ' + r.err.slice(0, 200));
    }
    for (const m of p.models.filter((x) => x.source.startsWith('upload'))) {
      stillWanted();
      note(`Uploading ${m.name} from this PC (${m.size < 1e9 ? Math.max(1, Math.round(m.size / 1e6)) + ' MB' : (m.size / 1e9).toFixed(1) + ' GB'})${m.size > 1e9 ? ' — this is the slow part' : ''}.`);
      const to = `/root/ComfyUI/models/${m.directory}`;
      r = await scp(m.localPath, '/root/acre/upload.part', { timeoutMs: 6 * 3600000 });
      if (r.code === 0) r = await ssh(`mkdir -p ${shq(to)} && mv /root/acre/upload.part ${shq(`${to}/${m.name}`)}`);
      if (r.code !== 0) throw new Error(`Upload of ${m.name} failed: ` + r.err.slice(0, 200));
    }
    r = await ssh('cd /root/acre && (nohup bash /root/acre/setup.sh > /root/acre/setup.log 2>&1 < /dev/null &) ; echo LAUNCHED', { timeoutMs: 60000 });
    if (!/LAUNCHED/.test(r.out)) throw new Error('Could not start the setup on the GPU: ' + r.err.slice(0, 200));
    const steps = { packages: 25, downloads: 28, torch: 35, comfyui: 50, nodes: 60, models: 70, start: 92 };
    const until = now() + Math.max(40, p.estSetupMin * 2.5) * 60000;
    let lastStep = '';
    while (now() < until) {
      stillWanted();
      await sleep(15000);
      r = await ssh("grep -E '^@@STEP |^SETUP_(DONE|FAIL)|^DL_(OK|FAIL)' /root/acre/setup.log | tail -n 3; echo ===; cat /root/acre/dl.log 2>/dev/null | grep -c DL_OK; du -sb /root/ComfyUI/models 2>/dev/null | cut -f1", { timeoutMs: 40000 });
      const out = r.out || '';
      if (/^SETUP_FAIL/m.test(out)) {
        const tail = await ssh('tail -n 25 /root/acre/setup.log', { timeoutMs: 30000 });
        throw new Error('Setup on the GPU failed: ' + ((out.match(/^SETUP_FAIL.*$/m) || [''])[0]) + ' — ' + tail.out.slice(-600));
      }
      if (/^SETUP_DONE/m.test(out)) return;
      const step = ((out.match(/^@@STEP (\w+)/gm) || []).pop() || '').replace('@@STEP ', '');
      const bytes = Number((out.split('===')[1] || '').trim().split(/\s+/).pop()) || 0;
      const dlPct = p.totalGB ? Math.min(1, bytes / (p.totalGB * 1e9)) : 1;
      let pct = steps[step] || state.pct || 20;
      if (step === 'models' || step === 'nodes' || step === 'comfyui' || step === 'torch') pct = Math.max(pct, Math.round(28 + 60 * dlPct));
      const label = { packages: 'Installing system packages', downloads: 'Starting model downloads', torch: 'Installing PyTorch',
        comfyui: 'Installing ComfyUI', nodes: 'Adding your custom nodes', models: `Downloading models (${Math.round(dlPct * 100)}%)`, start: 'Starting ComfyUI' }[step] || 'Setting up';
      if (step !== lastStep) { note(label); lastStep = step; }
      state.step = label; state.pct = Math.min(95, pct); saveState(); emit({ type: 'progress', status: publicStatus() });
    }
    throw new Error('Setup took far longer than expected; stopped to save money.');
  }

  let tunnelErr = '';
  /** One ssh -L attempt; resolves when ComfyUI answers through it, rejects after 40 s. */
  function tunnelOnce() {
    return new Promise((resolve, reject) => {
      closeTunnel();
      tunnelErr = '';
      const args = sshArgs(['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${state.localPort}:127.0.0.1:8188`, '-p', String(state.sshPort), `root@${state.sshHost}`]);
      const ch = spawnImpl(sshBin, args, { windowsHide: true });
      tunnel = ch;
      let settled = false;
      ch.stderr && ch.stderr.on('data', (d) => { tunnelErr = (tunnelErr + d).slice(-600); });
      ch.on && ch.on('close', (code) => {
        if (tunnel === ch) tunnel = null;
        if (!settled) { settled = true; reject(new Error(`ssh exited (${code}) ${tunnelErr.trim()}`)); return; }
        if (state.phase === 'ready') {
          note('Connection dropped — reconnecting.', 'warn');
          timers.setTimeout(() => { if (state.phase === 'ready' && !tunnel) openTunnel().catch((e) => note('Reconnect failed: ' + e.message, 'error')); }, 3000);
        }
      });
      const t0 = now();
      const probe = async () => {
        if (settled) return;
        try {
          const r = await fetchImpl(`http://127.0.0.1:${state.localPort}/system_stats`);
          if (r.ok) { settled = true; resolve(); return; }
        } catch { /* not up yet */ }
        if (now() - t0 > 40000) { settled = true; try { ch.kill(); } catch { /* gone */ } reject(new Error('no answer through the tunnel ' + tunnelErr.trim())); return; }
        timers.setTimeout(probe, 1500);
      };
      timers.setTimeout(probe, 1200);
    });
  }
  async function openTunnel() {
    let last = null;
    for (let i = 0; i < 3; i++) {
      try { await tunnelOnce(); return; } catch (e) { last = e; note(`Connecting, try ${i + 1}: ${e.message.slice(0, 200)}`, 'warn'); await sleep(4000); }
    }
    const remote = await ssh("curl -s -m 5 http://127.0.0.1:8188/system_stats | head -c 160; echo; tail -n 12 /root/acre/comfy.log", { timeoutMs: 30000 }).catch(() => ({ out: '' }));
    throw new Error(`The connection to the GPU could not be opened (${last && last.message.slice(0, 200)}). On the GPU: ${String(remote.out || '').slice(-700)}`);
  }
  function closeTunnel() { if (tunnel) { try { tunnel.kill(); } catch { /* gone */ } tunnel = null; } }

  function startTicker() {
    if (ticker) return;
    ticker = timers.setInterval(() => { tick().catch((e) => note('Check failed: ' + e.message, 'warn')); }, 30000);
  }
  function stopTicker() { if (ticker) { timers.clearInterval(ticker); ticker = null; } }

  /** Every 30 s: spend cap, time limit, idle stop. Runs from rent to delete. */
  async function tick() {
    if (!state.instanceId || ['stopping', 'stopped', 'idle'].includes(state.phase)) return;
    const c = cfgOf(getSettings());
    const cost = costSoFar();
    if (cost >= (state.spendCap || c.spendCap)) return destroy(`spend cap of $${state.spendCap || c.spendCap} reached`);
    if (now() >= state.deadline) return destroy(`time limit of ${c.maxHours} h reached`);
    if (state.phase === 'ready') {
      try {
        const r = await fetchImpl(`http://127.0.0.1:${state.localPort}/queue`);
        const q = await r.json();
        if ((q.queue_running || []).length || (q.queue_pending || []).length) { state.lastBusyAt = now(); saveState(); }
      } catch { /* tunnel blip: do not count as busy */ }
      if (now() - (state.lastBusyAt || state.startedAt) > c.idleMinutes * 60000) return destroy(`idle for ${c.idleMinutes} min`);
    }
    emit({ type: 'tick', status: publicStatus() });
  }

  /** Stop from the UI or on quit. Before a GPU exists this cancels the running start() and waits for its cleanup. */
  async function stop(reason = 'stopped by you') {
    if (busy) cancelled = true;
    if (busy && !state.instanceId) {
      state.step = 'Cancelling'; emit({ type: 'progress', status: publicStatus() });
      await startDone;
      return { destroyed: !state.instanceId, cost: state.lastCost || 0 };
    }
    return destroy(reason);
  }

  function destroy(reason) {
    if (!destroying) destroying = destroyNow(reason).finally(() => { destroying = null; });
    return destroying;
  }

  /** Delete the GPU, restore the local server URL, verify it is gone from the account. */
  async function destroyNow(reason) {
    const id = state.instanceId;
    if (!id) { stopTicker(); closeTunnel(); if (!['error', 'stopped'].includes(state.phase)) setPhase('idle', {}); return { destroyed: false }; }
    setPhase('stopping', { step: 'Deleting the GPU', reason });
    note(`Stopping (${reason}) — deleting GPU #${id}.`);
    stopTicker(); closeTunnel();
    await restoreServer();
    let gone = false;
    for (let i = 0; i < 6 && !gone; i++) {
      try { await api('DELETE', `/api/v0/instances/${id}/`); } catch (e) { if (!/404/.test(e.message)) note('Delete: ' + e.message, 'warn'); }
      await sleep(i ? 5000 : 2000);
      try { gone = !(await listInstances()).some((x) => x.id === id); } catch (e) { note('Check after delete failed: ' + e.message, 'warn'); }
    }
    const cost = costSoFar();
    if (!gone) {
      note(`GPU #${id} may STILL be billing — delete it on vast.ai → Instances now.`, 'error');
      setPhase('error', { error: `GPU #${id} could not be confirmed deleted. Open vast.ai → Instances and delete it.` });
      emit({ type: 'stopped', destroyed: false, status: publicStatus() });
      return { destroyed: false, cost };
    }
    note(`GPU #${id} deleted — billing stopped. This session cost about $${cost.toFixed(2)}.`, 'ok');
    state = { phase: 'stopped', lastCost: cost, lastReason: reason, phaseAt: now() };
    saveState();
    emit({ type: 'stopped', destroyed: true, cost, reason, status: publicStatus() });
    return { destroyed: true, cost };
  }

  async function destroyOrphans() {
    const list = await orphans();
    const done = [];
    for (const o of list) {
      try { await api('DELETE', `/api/v0/instances/${o.id}/`); done.push(o.id); } catch (e) { note(`Delete #${o.id}: ${e.message}`, 'warn'); }
    }
    await sleep(3000);
    const left = (await orphans()).map((o) => o.id);
    return { deleted: done.filter((x) => !left.includes(x)), stillThere: left };
  }

  function extend(minutes) {
    if (!state.instanceId) return publicStatus();
    state.deadline += Math.max(0, Math.min(600, Number(minutes) || 0)) * 60000;
    saveState(); note(`Time limit extended by ${minutes} min.`);
    return publicStatus();
  }

  /** After an app restart: a GPU still in the state file is deleted, never silently used again. */
  async function resumeOrClean() {
    if (!state.instanceId && state.prevServerUrl) { // the watchdog deleted it while the app was gone
      await restoreServer();
      delete state.prevServerUrl; saveState();
      emit({ type: 'stopped', destroyed: true, reason: state.lastReason || '', status: publicStatus() });
    }
    if (!state.instanceId || !hasKey()) { if (state.phase && !['idle', 'stopped', 'error'].includes(state.phase)) setPhase('idle', {}); return; }
    note('A cloud GPU from the last session was still recorded — deleting it so it cannot keep billing.', 'warn');
    await destroy('app restarted');
  }

  function sleep(ms) { return new Promise((r) => timers.setTimeout(r, ms)); }

  return { plan, checkedPlan, offers, start, stop, extend, status: publicStatus, account, setKey, clearKey, hasKey, orphans, destroyOrphans,
    resumeOrClean, isActive: () => busy || (!!state.instanceId && !['stopped', 'idle'].includes(state.phase)), _tick: tick, _state: () => state };
}

function guessDir(name) {
  if (/vae/i.test(name)) return 'vae';
  if (/lora/i.test(name)) return 'loras';
  if (/mmproj|text_?encoder|clip|t5|umt5|qwen\d?vl|qwen3vl/i.test(name)) return 'text_encoders';
  if (/upscal|esrgan/i.test(name)) return 'upscale_models';
  return 'diffusion_models';
}
function defaultSsh() {
  const win = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
  return process.platform === 'win32' && fs.existsSync(win) ? win : 'ssh';
}
function defaultTar() {
  const win = 'C:\\Windows\\System32\\tar.exe';
  return process.platform === 'win32' && fs.existsSync(win) ? win : 'tar';
}
function defaultExtraYamls() {
  const out = [];
  const appData = process.env.APPDATA || '';
  if (!appData) return out;
  const cd = path.join(appData, 'Comfy Desktop');
  out.push(path.join(cd, 'shared_model_paths.yaml'));
  try { for (const f of fs.readdirSync(path.join(cd, 'instance-model-paths'))) out.push(path.join(cd, 'instance-model-paths', f)); } catch { /* none */ }
  out.push(path.join(appData, 'ComfyUI', 'extra_models_config.yaml'));
  return out;
}

module.exports = { createCloudGpu, analyzeWorkflow, workflowNodes, findComfyRoot, localStack, modelRoots, indexModels,
  nodePacksFor, pickOffers, scoreOffer, buildSetupScript, parseHfUrl, cfgOf, GPU_CHOICES, LABEL_PREFIX, DEFAULTS };
