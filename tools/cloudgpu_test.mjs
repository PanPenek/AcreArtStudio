/**
 * cloudgpu_test.mjs: the rented cloud GPU (cloudgpu.js, cloudgpu_watchdog.js).
 *
 * No account, no network, no money: Vast.ai, ssh/scp/tar and the clock are stand-ins. The
 * watchdog cases run the real script against a local HTTP server.
 *   node tools/cloudgpu_test.mjs
 */
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { spawn, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const cg = require(path.join(root, 'src/main/cloudgpu.js'));

const tmpDirs = [];
const tmpDir = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), name)); tmpDirs.push(d); return d; };
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; } else { fail++; console.log('FAIL', m); } };

// helpers
const wf = { nodes: [{ type: 'Seed Generator', properties: {} }, { type: 'abc-sub', properties: {} }, { type: 'MarkdownNote', properties: {} }],
  definitions: { subgraphs: [{ id: 'abc-sub', nodes: [
    { type: 'UNETLoader', properties: { models: [{ name: 'm.safetensors', url: 'https://huggingface.co/o/r/resolve/main/d/m.safetensors', directory: 'diffusion_models' }] }, widgets_values: ['m.safetensors'] },
    { type: 'LoraLoaderModelOnly', properties: {}, widgets_values: ['nolink.safetensors', 1] }] }] } };
const a = cg.analyzeWorkflow(wf);
ok(a.classTypes.includes('UNETLoader') && a.classTypes.includes('Seed Generator') && !a.classTypes.includes('abc-sub') && !a.classTypes.includes('MarkdownNote'), 'class types incl. subgraph, minus notes/subgraph ids');
ok(a.models.find((m) => m.name === 'm.safetensors').url.startsWith('https://huggingface.co'), 'model link from node.properties.models');
ok(a.models.find((m) => m.name === 'nolink.safetensors').url === '', 'model without link detected from widget value');
const api = cg.analyzeWorkflow({ 1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'x.ckpt' } } });
ok(api.classTypes[0] === 'CheckpointLoaderSimple' && api.models[0].name === 'x.ckpt', 'API-format workflow');
ok(JSON.stringify(cg.parseHfUrl('https://huggingface.co/o/r/resolve/main/a/b.gguf')) === JSON.stringify({ owner: 'o', repo: 'r', rev: 'main', file: 'a/b.gguf' }), 'parseHfUrl');

const offers = [
  { id: 1, dph_total: 0.9, geolocation: 'US', disk_space: 200, inet_down_cost: 0.001 },
  { id: 2, dph_total: 0.40, geolocation: 'Guangdong, CN', disk_space: 200, inet_down_cost: 0.001 },
  { id: 3, dph_total: 0.45, geolocation: 'Sweden, SE', disk_space: 200, inet_down_cost: 0.02 },
  { id: 4, dph_total: 0.50, geolocation: 'Germany, DE', disk_space: 200, inet_down_cost: 0.002 },
  { id: 5, dph_total: 0.48, geolocation: 'Texas, US', disk_space: 50, inet_down_cost: 0.001 },
  { id: 6, dph_total: 0.55, geolocation: 'Norway, NO', disk_space: 300, inet_down_cost: 0.0 },
];
const picked = cg.pickOffers(offers, { maxDph: 0.75, estGB: 20, estHours: 1, minDiskGB: 100 });
ok(picked.map((o) => o.id).join() === '4,6', 'offers: price cap, region, disk, traffic cost filter, sorted by total score: ' + picked.map((o) => o.id));
const cfg = cg.cfgOf({ cloudGpu: { maxDph: 99, spendCap: -1, idleMinutes: 0 } });
ok(cfg.maxDph === 5 && cfg.spendCap === 3 && cfg.idleMinutes === 15, 'limits clamped');

const script = cg.buildSetupScript({ comfy: '0.42.4', torch: '2.10.0+cu130', torchvision: '0.25.0+cu130', torchaudio: '2.10.0+cu130', cudaTag: 'cu130' }, ['ComfyUI-GGUF', "we'ird"]);
ok(script.includes('tag v0.42.4') && script.includes('torch==2.10.0 torchvision==0.25.0 torchaudio==2.10.0') && script.includes('whl/cu130'), 'setup script mirrors local versions');
if (spawnSync('bash', ['-n'], { input: 'true', encoding: 'utf8' }).status === 0) { // not every PC has bash
  const bn = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
  ok(bn.status === 0, 'setup script is valid bash: ' + (bn.stderr || ''));
}
ok(script.includes("IFS=$'\\t' read -r dir name url sha size"), 'the download list is split on tabs, so names may have spaces');

const odd = cg.analyzeWorkflow({ nodes: [
  { type: 'LoraLoader', mode: 4, properties: {}, widgets_values: ['bypassed.safetensors'] },
  { type: 'CheckpointLoaderSimple', properties: { models: [{ name: 'local.safetensors', url: 'file:///c:/local.safetensors' }] }, widgets_values: ['sub\\\\local.safetensors'] }] });
ok(odd.models.length === 1 && !odd.classTypes.includes('LoraLoader'), 'muted and bypassed nodes need nothing on the GPU');
ok(odd.models[0].url === '' && odd.models[0].loader === 'checkpoints', 'only web links count as a source; the loader names the folder');

for (const f of fs.readdirSync(path.join(root, 'workflows')).filter((x) => /Qwen|FastH3/.test(x))) {
  const m = cg.analyzeWorkflow(JSON.parse(fs.readFileSync(path.join(root, 'workflows', f), 'utf8'))).models;
  ok(m.length >= 3 && m.every((x) => x.url && x.directory), `${f}: every model has a link and a folder`);
}

// the service, with stand-ins
function makeEnv({ livePrice = 0.5, setupFails = false, deleteSticks = false, setupHangs = false, loseReply = false, dir = tmpDir('cgt-') } = {}) {
  const hooks = {};
  const calls = [];
  const instances = [];
  const spawned = [];
  let settings = { comfy: { serverUrl: 'http://127.0.0.1:8188', workflowsDir: '', imageWorkflow: '' }, cloudGpu: { maxDph: 0.75, spendCap: 3, maxHours: 3, idleMinutes: 15, localPort: 8190 } };
  let queueBusy = false;
  const res = (status, body, headers = {}) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body,
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null } });
  const fetchImpl = async (url, opt = {}) => {
    const m = (opt.method || 'GET'); const u = String(url);
    calls.push({ m, u, body: opt.body ? JSON.parse(opt.body) : null, auth: (opt.headers || {}).Authorization });
    if (u.endsWith('/api/v0/users/current/')) return res(200, { balance: 0, credit: 7.5, email: 'user@example.com' });
    if (u.endsWith('/api/v0/ssh/')) return res(200, { success: true });
    if (u.endsWith('/api/v0/bundles/')) {
      const q = JSON.parse(opt.body);
      if (q.id) return res(200, { offers: [{ id: q.id.eq, dph_total: livePrice, gpu_name: 'RTX 5090', geolocation: 'Germany, DE', inet_down_cost: 0.002 }] });
      if (q.dph_total && q.dph_total.lte === 100) return res(200, { offers: offers.map((o) => (o.id === 4 ? Object.assign({}, o, { dph_total: livePrice, gpu_name: 'RTX 5090' }) : o)) });
      return res(200, { offers });
    }
    if (/\/api\/v0\/asks\/\d+\/$/.test(u) && m === 'PUT') { if (hooks.beforePut) await hooks.beforePut(); instances.push({ id: 777, label: JSON.parse(opt.body).label, actual_status: 'running', ssh_host: 'h.vast', ssh_port: 2222, dph_total: livePrice }); if (loseReply) throw new Error('timeout'); return res(200, { success: true, new_contract: 777 }); }
    if (u.includes('/api/v1/instances/')) return res(200, { instances, next_token: null });
    if (/\/api\/v0\/instances\/\d+\/$/.test(u) && m === 'DELETE') { if (!deleteSticks) instances.splice(0, instances.length, ...instances.filter((i) => !u.includes(`/${i.id}/`))); return res(200, { success: true }); }
    if (u.endsWith(':8190/system_stats')) return res(200, { system: {} });
    if (u.endsWith(':8190/queue')) return res(200, { queue_running: queueBusy ? [[1]] : [], queue_pending: [] });
    if (m === 'HEAD' && u.includes('/o/r2/')) return res(200, {}, { 'content-length': '1' });
    if (m === 'HEAD' && u.includes('/dead/')) return res(404, {});
    if (u.includes('/signed/')) return m === 'HEAD' ? res(403, {}) : res(206, {}, { 'content-range': 'bytes 0-0/4321' });
    if (m === 'HEAD') return res(404, {});
    if (u === 'https://huggingface.co/api/models/o/r') return res(307, {}, { location: '/api/models/o/r2' });
    if (u.includes('huggingface.co/api/models/')) return res(200, [{ path: 'd/m.safetensors', lfs: { oid: 'abc', size: 123 } }]);
    return res(404, { msg: 'unexpected ' + u });
  };
  const spawnImpl = (bin, args) => {
    const ch = new EventEmitter(); ch.stdout = new EventEmitter(); ch.stderr = new EventEmitter(); ch.pid = 4242; ch.kill = () => {}; ch.unref = () => {};
    ch.stdin = { end: () => {} };
    spawned.push({ bin, args });
    const cmd = args.join(' ');
    setImmediate(() => {
      if (/ssh-keygen/.test(bin)) { const f = args[args.indexOf('-f') + 1]; fs.writeFileSync(f, 'PRIV'); fs.writeFileSync(f + '.pub', 'ssh-ed25519 AAAA test'); ch.emit('close', 0); return; }
      if (bin === 'tar') fs.writeFileSync(args[args.indexOf('-czf') + 1], 'TGZ');
      if (/cloudgpu_watchdog/.test(cmd) || args.includes('-L')) return; // long-running
      let out = '';
      if (/echo ACRE_OK/.test(cmd)) out = 'ACRE_OK\n';
      else if (/LAUNCHED/.test(cmd)) out = 'LAUNCHED\n';
      else if (/grep -E/.test(cmd)) out = setupHangs ? '@@STEP torch\n===\n0\n0\n' : setupFails ? 'SETUP_FAIL torch\n===\n0\n0\n' : '@@STEP start\nSETUP_DONE\n===\n3\n9000\n';
      ch.stdout.emit('data', out);
      ch.emit('close', 0);
    });
    return ch;
  };
  const fast = { setInterval: (f, ms) => setInterval(f, Math.max(1, ms / 1000)), clearInterval, setTimeout: (f, ms) => setTimeout(f, Math.max(1, ms / 1000)), clearTimeout };
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('ENC:' + s), decryptString: (b) => String(b).slice(4) };
  const events = [];
  const svc = cg.createCloudGpu({ userDataDir: dir, safeStorage, getSettings: () => settings,
    patchSettings: async (p) => { settings = JSON.parse(JSON.stringify(settings)); for (const [k, v] of Object.entries(p)) settings[k] = Object.assign({}, settings[k], v); },
    emit: (e) => events.push(e), fetchImpl, spawnImpl, timers: fast, nodeExe: 'node', sshBin: 'ssh', tarBin: 'tar', extraYamls: [] });
  return { hooks, unstick: () => { deleteSticks = false; }, svc, calls, instances, spawned, events, dir, get settings() { return settings; }, setBusy: (b) => { queueBusy = b; } };
}

// the plan needs a workflow on disk: build a tiny fake ComfyUI tree
function fakeComfy(env) {
  const r = path.join(env.dir, 'ComfyUI');
  fs.mkdirSync(path.join(r, 'custom_nodes', 'ComfyUI-GGUF'), { recursive: true });
  fs.mkdirSync(path.join(r, 'user', 'default', 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(r, 'models', 'diffusion_models'), { recursive: true });
  fs.writeFileSync(path.join(r, 'main.py'), '');
  fs.writeFileSync(path.join(r, 'nodes.py'), 'NODE_CLASS_MAPPINGS = {"UNETLoader": 1, "LoraLoaderModelOnly": 2}');
  fs.writeFileSync(path.join(r, 'comfyui_version.py'), '__version__ = "0.42.4"');
  fs.writeFileSync(path.join(r, 'custom_nodes', 'ComfyUI-GGUF', 'nodes.py'), 'NODE_CLASS_MAPPINGS = {"Seed Generator": X}');
  fs.writeFileSync(path.join(r, 'models', 'diffusion_models', 'm.safetensors'), 'x');
  const w = JSON.parse(JSON.stringify(wf));
  w.definitions.subgraphs[0].nodes.pop(); // drop the model without a link
  fs.writeFileSync(path.join(r, 'user', 'default', 'workflows', 'img.json'), JSON.stringify(w));
  return path.join(r, 'user', 'default', 'workflows');
}

async function ready(opt) {
  const env = makeEnv(opt);
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  return env;
}

// happy path
{
  const env = makeEnv();
  const wfDir = fakeComfy(env);
  await env.svc.setKey('k'.repeat(32));
  ok(fs.readFileSync(path.join(env.dir, 'cloudgpu', 'vast.key'), 'utf8').startsWith('ENC:'), 'key stored encrypted, not in settings');
  ok(!JSON.stringify(env.settings).includes('kkkk'), 'key never in settings');
  await env.svc.setKey('bad key').then(() => ok(false, 'bad key accepted'), () => ok(true, ''));
  env.settings.comfy.workflowsDir = wfDir; env.settings.comfy.imageWorkflow = 'img.json';
  const p = env.svc.plan();
  ok(p.ok && p.packs.join() === 'ComfyUI-GGUF' && p.models.length === 1 && p.stack.comfy === '0.42.4', 'plan: packs + models + versions ' + JSON.stringify(p.problems));
  const list = await env.svc.offers();
  ok(list.length >= 1 && list.every((o) => o.dph <= 0.75), 'offers under cap');
  const st = await env.svc.start({ offerId: 4 });
  const put = env.calls.find((c) => c.m === 'PUT');
  ok(put && put.body.image === 'ubuntu:24.04' && put.body.label.startsWith('acre-art-') && put.body.runtype === 'ssh', 'rent body: pinned image, labelled');
  ok(env.calls.slice(0, env.calls.indexOf(put)).some((c) => c.u.endsWith('/bundles/') && c.body.dph_total && c.body.dph_total.lte === 100), 'live price re-checked before renting');
  ok(st.phase === 'ready' && env.settings.comfy.serverUrl === 'http://127.0.0.1:8190', 'ready + server URL switched to the tunnel');
  ok(env.spawned.some((s) => s.args.some((x) => /cloudgpu_watchdog\.js$/.test(x))), 'watchdog spawned');
  ok(env.spawned.some((s) => s.args.includes('-L') && s.args.includes('127.0.0.1:8190:127.0.0.1:8188')), 'tunnel binds localhost only');
  ok(env.calls.every((c) => !c.u.includes('kkkk')), 'key not in any URL');
  const r = await env.svc.stop('test');
  ok(r.destroyed && env.instances.length === 0, 'stop deletes and verifies');
  ok(env.settings.comfy.serverUrl === 'http://127.0.0.1:8188', 'server URL restored');
  ok(env.svc.status().phase === 'stopped' && !env.svc.isActive(), 'state cleared');
  const seen = JSON.stringify([env.events, env.svc.status(), env.settings, fs.readFileSync(path.join(env.dir, 'cloudgpu', 'state.json'), 'utf8'), env.spawned]);
  ok(!seen.includes('kkkk'), 'the key is in no event, status, setting, state file or command line');
}
// pre-flight: a renamed Hugging Face repo is followed; a dead link with no local copy blocks renting
{
  const env = makeEnv();
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  const p = await env.svc.checkedPlan();
  const m = p.models[0];
  ok(m.url.includes('/o/r2/') && /moved/.test(m.source) && p.ok, 'renamed HF repo followed: ' + m.url + ' / ' + m.source);
  ok(!env.calls.some((c) => c.m === 'PUT'), 'pre-flight rents nothing');
  fs.unlinkSync(path.join(env.dir, 'ComfyUI', 'models', 'diffusion_models', 'm.safetensors'));
  env.settings.cloudGpu.modelSources = { 'm.safetensors': 'https://x.example/dead/m.safetensors' };
  const p2 = await env.svc.checkedPlan();
  ok(!p2.ok && /No working download link for m\.safetensors \(its link is dead\)/.test(p2.problems.join(' ')), 'dead link + no local copy blocks: ' + p2.problems.join(' | '));
  fs.writeFileSync(path.join(env.dir, 'ComfyUI', 'models', 'diffusion_models', 'm.safetensors'), 'x');
  const p3 = await env.svc.checkedPlan();
  ok(p3.ok && /upload from this PC \(its link is dead\)/.test(p3.models[0].source), 'dead link + small local copy → uploaded from this PC');
}
// price went up between search and rent
{
  const env = makeEnv({ livePrice: 0.9 });
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  let err = '';
  await env.svc.start({ offerId: 4 }).catch((e) => { err = e.message; });
  ok(/Nothing was rented/.test(err) && !env.calls.some((c) => c.m === 'PUT'), 'price above cap → nothing rented: ' + err);
}
// setup failure → GPU deleted
{
  const env = makeEnv({ setupFails: true });
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  let err = '';
  await env.svc.start({ offerId: 4 }).catch((e) => { err = e.message; });
  ok(/SETUP_FAIL torch/.test(err) && env.calls.some((c) => c.m === 'DELETE') && env.instances.length === 0, 'setup failure deletes the GPU');
  ok(env.settings.comfy.serverUrl === 'http://127.0.0.1:8188', 'server URL untouched after a failed start');
}
// delete that does not take → loud error, not "stopped"
{
  const env = makeEnv({ deleteSticks: true });
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  await env.svc.start({ offerId: 4 });
  const r = await env.svc.stop('test');
  ok(!r.destroyed && env.svc.status().phase === 'error' && /could not be confirmed/.test(env.svc.status().error), 'unconfirmed delete is reported as an error');
}
// ...and the warning survives a setup error, the GPU is not forgotten, and the next start deletes it first
{
  const env = await ready({ setupFails: true, deleteSticks: true });
  await env.svc.start({ offerId: 4 }).catch(() => {});
  ok(/could not be confirmed deleted/.test(env.svc.status().error) && env.svc.status().instanceId === 777 && env.svc.isActive(), 'an unconfirmed delete is not hidden by the setup error');
  const rents = () => env.calls.filter((c) => c.m === 'PUT').length;
  await env.svc.start({ offerId: 4 }).catch(() => {});
  ok(rents() === 1, 'no second GPU while the first may still bill');
  env.unstick();
  const r = await env.svc.stop('test');
  ok(r.destroyed && env.instances.length === 0 && !env.svc.isActive(), 'deleting again works');
}
// Stop (or closing the app) while the start is still working
{
  const env = await ready();
  const started = env.svc.start({ offerId: 4 }).then(() => '', (e) => e.message);
  ok(env.svc.isActive(), 'a start in progress counts as active, so closing the app waits for it');
  await env.svc.stop('test');
  ok(/^Cancelled/.test(await started) && !env.calls.some((c) => c.m === 'PUT') && !env.svc.isActive(), 'stop before renting: nothing is rented');
}
{
  const env = await ready();
  let stopped = null;
  env.hooks.beforePut = async () => { stopped = env.svc.stop('test'); };
  const started = env.svc.start({ offerId: 4 }).then(() => '', (e) => e.message);
  ok(/^Cancelled/.test(await started), 'stop while the rent request is out cancels the start');
  ok((await stopped).destroyed && env.calls.some((c) => c.m === 'DELETE') && env.instances.length === 0, 'and the GPU it created is deleted');
}
{
  const env = await ready({ setupHangs: true });
  const started = env.svc.start({ offerId: 4 }).then(() => '', (e) => e.message);
  while (env.svc.status().phase !== 'setting_up') await new Promise((r) => setTimeout(r, 2));
  await env.svc.stop('test');
  ok(/^Cancelled/.test(await started) && env.instances.length === 0 && env.svc.status().phase === 'stopped' && !env.svc.status().error, 'stop during setup deletes the GPU and is not shown as an error');
}
// the rent request times out although Vast created the machine
{
  const env = await ready({ loseReply: true });
  await env.svc.start({ offerId: 4 }).catch(() => {});
  ok(env.calls.some((c) => c.m === 'DELETE') && env.instances.length === 0 && !env.svc.isActive(), 'a GPU whose rent reply got lost is found by its label and deleted');
}
// next start of the app after a crash
{
  const first = await ready();
  await first.svc.start({ offerId: 4 });
  const next = makeEnv({ dir: first.dir });
  next.settings.comfy.serverUrl = 'http://127.0.0.1:8190';
  next.instances.push(...first.instances);
  await next.svc.resumeOrClean();
  ok(next.instances.length === 0 && next.settings.comfy.serverUrl === 'http://127.0.0.1:8188', 'a GPU from the last session is deleted and the local address restored');

  const sf = path.join(first.dir, 'cloudgpu', 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ phase: 'stopped', localPort: 8190, prevServerUrl: 'http://127.0.0.1:8000', lastReason: 'watchdog: time limit' }));
  const later = makeEnv({ dir: first.dir });
  later.settings.comfy.serverUrl = 'http://127.0.0.1:8190';
  await later.svc.resumeOrClean();
  ok(later.settings.comfy.serverUrl === 'http://127.0.0.1:8000' && !later.calls.length, 'the local address comes back after the watchdog deleted the GPU');
}
// file names with spaces and subfolders, signed links, a download that differs from the local copy
{
  const env = await ready();
  const models = path.join(env.dir, 'ComfyUI', 'models');
  fs.mkdirSync(path.join(models, 'loras', 'ink'), { recursive: true });
  fs.writeFileSync(path.join(models, 'loras', 'ink', 'soft ink.safetensors'), 'abc');
  fs.writeFileSync(path.join(env.settings.comfy.workflowsDir, 'img.json'), JSON.stringify({ nodes: [
    { type: 'LoraLoaderModelOnly', properties: { models: [{ name: 'soft ink.safetensors', url: 'https://x.example/signed/a', directory: 'loras' }] }, widgets_values: ['ink\\\\soft ink.safetensors', 1] },
    { type: 'UNETLoader', properties: {}, widgets_values: ['m.safetensors'] }] }));
  await env.svc.start({ offerId: 4 });
  const list = fs.readFileSync(path.join(env.dir, 'cloudgpu', 'upload', 'models.txt'), 'utf8');
  ok(list === 'loras/ink\tsoft ink.safetensors\thttps://x.example/signed/a\t-\t4321\n', 'download list: ' + JSON.stringify(list));
  ok(env.spawned.some((s) => s.args.some((x) => /upload\.part '\/root\/ComfyUI\/models\/diffusion_models\/m\.safetensors'/.test(x))), 'a small file without a link is uploaded into its folder');
  await env.svc.stop('test');
}
// no ComfyUI folder to copy from
{
  const env = await ready();
  fs.rmSync(path.join(env.dir, 'ComfyUI', 'main.py'));
  const p = env.svc.plan();
  let err = '';
  await env.svc.start({ offerId: 4 }).catch((e) => { err = e.message; });
  ok(!p.ok && /local ComfyUI folder/.test(err) && !env.calls.some((c) => c.m === 'PUT'), 'without a local ComfyUI folder nothing is rented');
}
// without a key nothing talks to Vast.ai
{
  const env = makeEnv();
  await env.svc.resumeOrClean();
  env.svc.status(); await env.svc.orphans();
  await env.svc.offers().catch(() => {});
  await env.svc.account().catch(() => {});
  ok(env.calls.length === 0, 'no key, no request');
}
// spend cap, time limit, idle
{
  const env = makeEnv();
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  await env.svc.start({ offerId: 4 });
  env.svc._state().startedAt = Date.now() - 7 * 3600000; // 7 h at $0.50 = $3.50 > $3 cap
  await env.svc._tick();
  ok(env.instances.length === 0 && /spend cap/.test(env.svc._state().lastReason || ''), 'spend cap deletes the GPU');
}
{
  const env = await ready();
  await env.svc.start({ offerId: 4 });
  env.setBusy(true); env.svc._state().deadline = Date.now() - 1;
  await env.svc._tick();
  ok(env.instances.length === 0 && /time limit/.test(env.svc._state().lastReason || ''), 'time limit deletes the GPU even while it renders');
}
{
  const env = makeEnv();
  env.settings.comfy.workflowsDir = fakeComfy(env); env.settings.comfy.imageWorkflow = 'img.json';
  await env.svc.setKey('k'.repeat(32));
  await env.svc.start({ offerId: 4 });
  env.setBusy(true); await env.svc._tick();
  ok(env.instances.length === 1, 'busy GPU is kept');
  env.setBusy(false); env.svc._state().lastBusyAt = Date.now() - 16 * 60000;
  await env.svc._tick();
  ok(env.instances.length === 0 && /idle/.test(env.svc._state().lastReason || ''), 'idle GPU deleted');
}

// the real watchdog process
{
  const deleted = [];
  const srv = http.createServer((req, res) => { if (req.method === 'DELETE') deleted.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const dir = tmpDir('cgw-');
  const stateFile = path.join(dir, 'state.json');
  const run = (deadline, pid) => new Promise((resolve) => {
    fs.writeFileSync(stateFile, JSON.stringify({ phase: 'ready', instanceId: 555, deadline }));
    const ch = spawn(process.execPath, [path.join(root, 'src/main/cloudgpu_watchdog.js'), '555', String(deadline), String(pid), stateFile],
      { env: Object.assign({}, process.env, { ACRE_VAST_KEY: 'k', ACRE_VAST_API: `http://127.0.0.1:${port}`, ACRE_WATCHDOG_POLL_MS: '100', ACRE_WATCHDOG_GRACE_MS: '300' }) });
    const t = setTimeout(() => { ch.kill(); resolve('timeout'); }, 8000);
    ch.on('close', (c) => { clearTimeout(t); resolve(c); });
  });
  await run(Date.now() - 1000, process.pid);
  ok(deleted.includes('/api/v0/instances/555/') && JSON.parse(fs.readFileSync(stateFile, 'utf8')).phase === 'stopped', 'watchdog deletes at the deadline');
  deleted.length = 0;
  await run(Date.now() + 3600000, 999999); // app pid that does not exist
  ok(deleted.includes('/api/v0/instances/555/'), 'watchdog deletes when the app is gone');
  deleted.length = 0;
  fs.writeFileSync(stateFile, JSON.stringify({ phase: 'stopped' }));
  const ch = spawn(process.execPath, [path.join(root, 'src/main/cloudgpu_watchdog.js'), '555', String(Date.now() + 3600000), String(process.pid), stateFile],
    { env: Object.assign({}, process.env, { ACRE_VAST_KEY: 'k', ACRE_VAST_API: `http://127.0.0.1:${port}`, ACRE_WATCHDOG_POLL_MS: '100' }) });
  const code = await new Promise((r) => ch.on('close', r));
  ok(code === 0 && deleted.length === 0, 'watchdog exits quietly after a normal stop');
  srv.close();
}

// the wiring in the app
{
  const src = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
  const main = src('main/main.js');
  const asked = [...src('main/preload.js').matchAll(/invoke\('(cloud:\w+)'/g)].map((m) => m[1]);
  ok(asked.length === 11 && asked.every((c) => main.includes(`h('${c}'`)), 'every cloud channel is handled');
  const quit = main.slice(main.indexOf("app.on('before-quit', (e)"));
  ok(/isActive\(\)[\s\S]{0,80}preventDefault\(\)[\s\S]{0,120}cloudGpu\.stop\('app closing'\)/.test(quit), 'closing the app deletes the GPU first');
  ok(!/readKey|decryptString|vast\.key/.test(main + src('main/preload.js') + src('renderer/cloudgpuui.js')), 'nothing outside cloudgpu.js reads the key');
}

for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* still open */ } }
console.log(`cloudgpu_test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
