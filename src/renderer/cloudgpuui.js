/**
 * cloudgpuui.js: Settings → Generation → Cloud GPU, and the status pill.
 *
 * One panel from top to bottom: key, limits, what the GPU needs, offers, rent, live progress and
 * cost, stop. The pill at the bottom right shows a running GPU and its cost on every tab with a
 * Stop button; GPUs left over from an earlier session show up there with a Delete button.
 * All money logic lives in the main process (cloudgpu.js); this file only shows it and asks.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n, d = 2) => '$' + (Number(n) || 0).toFixed(d);
  const gb = (b) => (!b ? '—' : b < 1e9 ? `${Math.max(1, Math.round(b / 1e6))} MB` : `${(b / 1e9).toFixed(1)} GB`);
  const ACTIVE = ['renting', 'booting', 'setting_up', 'connecting', 'ready', 'stopping'];
  const GPUS = ['RTX 5090', 'RTX 4090', 'RTX 3090', 'RTX PRO 6000 WS'];
  let status = { phase: 'idle', hasKey: false };
  let account = null;
  let plan = null;
  let offers = null;
  let orphans = [];
  let busy = '';
  let msg = '';

  const cfg = () => Object.assign({ gpu: 'RTX 5090', maxDph: 0.75, spendCap: 3, maxHours: 3, idleMinutes: 15,
    include: { image: true, edit: true, video: false }, uploadMissing: false, modelSources: {} }, (State.settings && State.settings.cloudGpu) || {});
  const plain = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const log = (m, lvl) => { try { State.addLog(m, lvl); } catch { /* early boot */ } };

  async function patch(p) {
    State.settings = await window.ala.settings.patch({ cloudGpu: p });
    plan = null; offers = null;
  }
  async function refreshSettings() {
    try { State.settings = await window.ala.settings.get(); } catch { /* keep */ }
    const input = document.querySelector('#settings-root input[data-set="comfy.serverUrl"]');
    if (input && State.settings.comfy) input.value = State.settings.comfy.serverUrl || '';
  }

  function phaseLabel(p) {
    return { idle: 'Not running', renting: 'Renting…', booting: 'Starting up…', setting_up: 'Setting up…', connecting: 'Connecting…',
      ready: 'Ready', stopping: 'Deleting…', stopped: 'Deleted', error: 'Problem' }[p] || p;
  }
  function untilText(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // ------------------------------------------------------------------ panel
  function render() {
    const root = $('#panel-cloudgpu');
    if (!root) return;
    const c = cfg();
    const active = ACTIVE.includes(status.phase);
    const keyBlock = status.hasKey
      ? `<div class="cg-row"><span class="cg-ok">✓ Vast.ai key saved</span>${account ? `<span class="hint">credit ${money(account.credit + account.balance)}</span>` : ''}
           <button class="btn small" data-cg="remove-key" ${active ? 'disabled' : ''}>Remove key</button></div>`
      : `<div class="fld-row"><label class="fld"><span>Vast.ai API key</span><input type="password" id="cg-key" placeholder="paste your key" autocomplete="off" /></label>
           <button class="btn primary" data-cg="save-key">Save key</button>
           <button class="btn" data-cg="open-keys">Get a key…</button></div>
         <div class="note">Make a free account on vast.ai, add a few dollars of credit, then copy a key from <b>Account → Keys</b>. The key is stored encrypted on this PC and is used only to rent and delete GPUs.</div>`;
    const limits = `
      <div class="fld-row">
        <label class="fld slim"><span>GPU</span><select data-cgset="gpu">${GPUS.map((g) => `<option ${g === c.gpu ? 'selected' : ''}>${g}</option>`).join('')}</select></label>
        <label class="fld slim" title="Never rent above this hourly price (checked again right before renting)"><span>Max price <em>($/h)</em></span><input type="number" step="0.05" min="0.05" max="5" data-cgset="maxDph" value="${c.maxDph}" /></label>
        <label class="fld slim" title="The GPU is deleted when this session has cost this much"><span>Spend limit <em>($)</em></span><input type="number" step="0.5" min="0.2" max="100" data-cgset="spendCap" value="${c.spendCap}" /></label>
        <label class="fld slim" title="The GPU is deleted after this many hours, busy or not"><span>Time limit <em>(h)</em></span><input type="number" step="0.5" min="0.25" max="24" data-cgset="maxHours" value="${c.maxHours}" /></label>
        <label class="fld slim" title="The GPU is deleted when nothing has been rendered for this long"><span>Idle stop <em>(min)</em></span><input type="number" step="1" min="3" max="240" data-cgset="idleMinutes" value="${c.idleMinutes}" /></label>
      </div>
      <div class="cg-row">
        <label class="cg-check"><input type="checkbox" data-cginc="image" ${c.include.image ? 'checked' : ''}/> Image workflow</label>
        <label class="cg-check"><input type="checkbox" data-cginc="edit" ${c.include.edit ? 'checked' : ''}/> Edit + reference workflows</label>
        <label class="cg-check"><input type="checkbox" data-cginc="video" ${c.include.video ? 'checked' : ''}/> Video workflow <em class="hint">(big downloads)</em></label>
        <label class="cg-check" title="Only for models whose workflow has no download link. Your upload speed decides how long this takes."><input type="checkbox" data-cgset-bool="uploadMissing" ${c.uploadMissing ? 'checked' : ''}/> Upload models without a link from this PC <em class="hint">(slow)</em></label>
      </div>`;
    const planBlock = plan ? renderPlan(plan) : '';
    const offerBlock = offers ? renderOffers(offers, plan) : '';
    root.innerHTML = `
      <h3>Cloud GPU <span class="p-tag">rent by the hour</span></h3>
      <p class="panel-sub">No strong graphics card? Rent one for a session. The app sets it up like your own ComfyUI, renders on it, and deletes it when you are done — you only pay while it exists.</p>
      ${keyBlock}
      ${status.hasKey ? limits : ''}
      ${status.hasKey && !active ? `<div class="btn-row">
          <button class="btn" data-cg="plan" ${busy ? 'disabled' : ''}>${busy === 'plan' ? 'Checking…' : '1 · Check what the GPU needs'}</button>
          <button class="btn primary" data-cg="offers" ${busy || (plan && !plan.ok) ? 'disabled' : ''}>${busy === 'offers' ? 'Searching…' : '2 · Find GPUs'}</button>
        </div>` : ''}
      ${planBlock}${offerBlock}
      ${active || status.phase === 'error' || (status.phase === 'stopped' && (status.log || []).length) ? renderLive() : ''}
      ${msg ? `<div class="note cg-msg">${esc(msg)}</div>` : ''}
      <div class="note">Safety: every GPU is deleted automatically when it is idle, at the time limit, at the spend limit, and when you close the app. A separate watchdog deletes it even if the app crashes. The app's own server address is restored when the GPU goes away.</div>`;
  }

  function renderPlan(p) {
    const wf = p.workflows.map((w) => `${esc(w.role)}: <b>${esc(w.name)}</b>`).join(' · ') || 'none';
    const rows = p.models.map((m) => `<tr><td>${esc(m.name)}</td><td class="num">${gb(m.size)}</td>
      <td>${m.source === 'missing'
        ? `<input class="cg-src" data-model="${esc(m.name)}" placeholder="paste a download link (Hugging Face / CivitAI)" />`
        : esc(m.source)}</td></tr>`).join('');
    const probs = (p.problems || []).map((x) => `<li>${esc(x)}</li>`).join('');
    return `<div class="cg-plan">
      <div>${wf}</div>
      <div class="hint">ComfyUI ${esc(p.stack.comfy || '?')} · PyTorch ${esc(p.stack.torch)} · ${p.packs.length} custom-node folder(s) uploaded as they are on this PC · ${p.models.length} model file(s), ${p.totalGB} GB · ready in about ${p.estSetupMin} min</div>
      ${probs ? `<ul class="cg-problems">${probs}</ul>` : '<div class="cg-ok">✓ Everything has a download source.</div>'}
      <details ${p.ok ? '' : 'open'}><summary>Model files</summary><table class="cg-table"><tr><th>File</th><th class="num">Size</th><th>Comes from</th></tr>${rows}</table></details>
    </div>`;
  }

  function renderOffers(list, p) {
    if (!list.length) return `<div class="note">No ${esc(cfg().gpu)} under ${money(cfg().maxDph)}/h right now. Raise the max price or pick another GPU.</div>`;
    return `<div class="cg-offers">${list.map((o, i) => `
      <div class="cg-offer ${i === 0 ? 'best' : ''}">
        <div class="cg-offer-top"><b>${esc(o.gpu)}</b>${i === 0 ? ' <span class="p-tag">best value</span>' : ''}</div>
        <div class="cg-price">${money(o.dph, 3)}<span class="hint">/hour</span></div>
        <div class="hint">${esc(o.region || 'region unknown')} · ${o.reliability}% reliable · ${o.downMbps} Mb/s</div>
        <div class="hint">Setup ≈ ${money(o.estSetupCost)} (${p ? p.estSetupMin : '?'} min, downloads included)</div>
        <button class="btn primary small" data-cg="rent" data-offer="${o.id}" ${busy ? 'disabled' : ''}>Rent this one</button>
      </div>`).join('')}</div>`;
  }

  function renderLive() {
    const s = status;
    const pct = Math.max(2, Math.min(100, s.pct || 0));
    const lines = (s.log || []).slice(-6).map((l) => `<div class="cg-log ${esc(l.level)}">${esc(new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))} ${esc(l.msg)}</div>`).join('');
    const running = ACTIVE.includes(s.phase) && s.phase !== 'stopping';
    return `<div class="cg-live">
      <div class="cg-row"><b>${esc(s.gpu || 'Cloud GPU')}</b> <span class="p-tag">${esc(phaseLabel(s.phase))}</span>
        ${s.instanceId ? `<span class="hint">${money(s.cost)} so far · ${money(s.dph, 3)}/h · deleted at ${money(s.spendCap)} or ${esc(untilText(s.deadline))}</span>` : ''}</div>
      ${running && s.phase !== 'ready' ? `<div class="cg-bar"><i style="width:${pct}%"></i></div><div class="hint">${esc(s.step || '')}</div>` : ''}
      ${s.phase === 'ready' ? `<div class="hint">Rendering now runs on the cloud GPU (${esc(s.serverUrl)}). Queue work as usual.</div>` : ''}
      ${s.phase === 'error' ? `<div class="cg-err">${esc(s.error || 'Something went wrong.')}</div>` : ''}
      <div class="btn-row">
        ${s.phase === 'error' && s.instanceId ? `<button class="btn danger" data-cg="stop">Delete the GPU again</button>` : ''}
        ${running ? `<button class="btn danger" data-cg="stop">Stop &amp; delete GPU</button>` : ''}
        ${s.phase === 'ready' ? `<button class="btn small" data-cg="extend">+30 min</button>` : ''}
      </div>
      ${lines ? `<div class="cg-logs">${lines}</div>` : ''}
    </div>`;
  }

  // ------------------------------------------------------------------ pill
  function renderPill() {
    let pill = $('#cloud-pill');
    const active = ACTIVE.includes(status.phase);
    if (!active && !orphans.length) { if (pill) pill.remove(); return; }
    if (!pill) { pill = document.createElement('div'); pill.id = 'cloud-pill'; document.body.appendChild(pill); }
    if (active) {
      pill.className = 'cloud-pill' + (status.phase === 'ready' ? ' ready' : '');
      pill.innerHTML = `<span class="dot"></span><b>${esc(status.gpu || 'Cloud GPU')}</b> · ${esc(phaseLabel(status.phase))}${status.phase !== 'ready' && status.pct ? ` ${Math.round(status.pct)}%` : ''} · ${money(status.cost)}
        ${status.phase !== 'stopping' ? '<button class="btn danger small" data-cg="stop">Stop</button>' : ''}`;
    } else {
      const sum = orphans.reduce((a, o) => a + o.dph, 0);
      pill.className = 'cloud-pill warn';
      pill.innerHTML = `⚠ ${orphans.length} cloud GPU${orphans.length > 1 ? 's' : ''} from an earlier session still running (${money(sum, 3)}/h)
        <button class="btn danger small" data-cg="kill-orphans">Delete</button>`;
    }
  }

  /** Engine picker line (Settings → Generation engine): says where the NEXT render really goes. */
  function syncEngine() {
    const sel = $('#sel-gen-engine');
    const out = $('#engine-where');
    const s = State.settings || {};
    const eng = (s.gen && s.gen.engine) || 'perchance';
    const pref = !!(s.cloudGpu && s.cloudGpu.preferred);
    const ready = status.phase === 'ready';
    const active = ACTIVE.includes(status.phase);
    if (sel && document.activeElement !== sel) sel.value = eng === 'perchance' ? 'perchance' : (pref || active ? 'cloud' : 'comfy');
    if (!out) return;
    const local = ((s.comfy && s.comfy.serverUrl) || 'http://127.0.0.1:8188');
    let html = '', cls = 'hint engine-where';
    if (eng === 'perchance') html = 'Renders go to: the <b>Perchance</b> page.';
    else if (ready) { html = `Renders go to: the rented <b>${esc(status.gpu)}</b> (${esc(status.region || 'cloud')}) — ${money(status.dph, 3)}/h, ${money(status.cost)} so far. Stop it in the Cloud GPU box or the pill at the bottom right.`; cls += ' ok'; }
    else if (active) { html = `Renders go to: <b>this PC</b> for now — the cloud GPU is ${esc(phaseLabel(status.phase).toLowerCase().replace('…', ''))} (${status.pct || 0}%). Jobs switch to it by themselves when it is ready.`; cls += ' warn'; }
    else if (pref) { html = `Renders go to: <b>this PC</b> (${esc(local)}) — no cloud GPU is rented yet. Rent one in the <b>Cloud GPU</b> box below.`; cls += ' warn'; }
    else html = `Renders go to: <b>this PC</b> (${esc(local)}).`;
    out.className = cls; out.innerHTML = html;
  }

  function paint() { render(); renderPill(); syncEngine(); }

  // ------------------------------------------------------------------ actions
  async function act(what, el) {
    msg = '';
    try {
      if (what === 'save-key') {
        const k = ($('#cg-key') || {}).value || '';
        busy = 'key'; paint();
        account = await window.ala.cloud.setKey(k);
        status = await window.ala.cloud.status();
        log('Cloud GPU: Vast.ai key saved (encrypted).', 'ok');
      } else if (what === 'remove-key') {
        if (!confirm('Remove the saved Vast.ai key from this PC?')) return;
        await window.ala.cloud.clearKey(); account = null; status = await window.ala.cloud.status();
      } else if (what === 'open-keys') {
        window.ala.app.openExternal('https://cloud.vast.ai/manage-keys/');
      } else if (what === 'plan') {
        busy = 'plan'; paint();
        plan = await window.ala.cloud.plan(); offers = null;
      } else if (what === 'offers') {
        busy = 'offers'; paint();
        if (!plan) plan = await window.ala.cloud.plan();
        offers = plan.ok ? await window.ala.cloud.offers() : null;
        if (!plan.ok) msg = 'Fix the problems above first.';
      } else if (what === 'rent') {
        const o = (offers || []).find((x) => String(x.id) === el.dataset.offer);
        const c = cfg();
        if (!o) return;
        const ok = confirm(`Rent ${o.gpu} (${o.region || 'unknown region'}) at ${money(o.dph, 3)}/hour?\n\n`
          + `It is deleted automatically when idle for ${c.idleMinutes} min, after ${c.maxHours} h, at ${money(c.spendCap)} spent, or when you close the app.\n`
          + `Getting it ready takes about ${plan ? plan.estSetupMin : '?'} min (≈ ${money(o.estSetupCost)}).`);
        if (!ok) return;
        busy = 'rent'; paint();
        window.ala.cloud.start(o.id, (offers || []).filter((x) => x.id !== o.id).map((x) => x.id)).then(() => refreshSettings()).catch((e) => { msg = plain(e); log('Cloud GPU: ' + msg, /^Cancelled/.test(msg) ? 'info' : 'err'); paint(); });
        offers = null;
        await new Promise((r) => setTimeout(r, 600));
        status = await window.ala.cloud.status();
      } else if (what === 'stop') {
        if (status.phase === 'ready' && !confirm('Stop and delete the cloud GPU now? Anything still rendering on it is lost.')) return;
        busy = 'stop'; paint();
        const r = await window.ala.cloud.stop('stopped by you');
        if (r && r.destroyed === false && status.instanceId) msg = 'The GPU could not be confirmed deleted. Check vast.ai → Instances.';
        await refreshSettings();
        status = await window.ala.cloud.status();
      } else if (what === 'extend') {
        status = await window.ala.cloud.extend(30);
      } else if (what === 'kill-orphans') {
        if (!confirm('Delete every leftover Acre Art Studio GPU on your Vast.ai account?')) return;
        const r = await window.ala.cloud.destroyOrphans();
        orphans = [];
        msg = r.stillThere.length ? `Could not confirm ${r.stillThere.join(', ')} deleted — check vast.ai → Instances.` : `Deleted ${r.deleted.length} leftover GPU(s).`;
        log('Cloud GPU: ' + msg, r.stillThere.length ? 'err' : 'ok');
      }
    } catch (e) {
      msg = plain(e);
    } finally { busy = ''; paint(); }
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cg]');
    if (!b || (!b.closest('#panel-cloudgpu') && !b.closest('#cloud-pill'))) return;
    e.preventDefault();
    act(b.dataset.cg, b);
  });
  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (!t.closest || !t.closest('#panel-cloudgpu')) return;
    if (t.dataset.cgset) await patch({ [t.dataset.cgset]: t.type === 'number' ? Number(t.value) : t.value });
    else if (t.dataset.cgsetBool) await patch({ [t.dataset.cgsetBool]: !!t.checked });
    else if (t.dataset.cginc) await patch({ include: { [t.dataset.cginc]: !!t.checked } });
    else if (t.classList.contains('cg-src') && t.value.trim()) await patch({ modelSources: { [t.dataset.model]: t.value.trim() } });
    else return;
    render();
  });

  window.ala.cloud.onEvent((ev) => {
    if (ev && ev.status) status = ev.status;
    if (ev && (ev.type === 'ready' || ev.type === 'stopped')) {
      refreshSettings();
      log(ev.type === 'ready' ? 'Cloud GPU ready — ComfyUI now renders on it.' : `Cloud GPU deleted${ev.cost != null ? ` (about ${money(ev.cost)})` : ''}.`, ev.destroyed === false ? 'err' : 'ok');
    }
    paint();
  });

  async function boot() {
    try { status = await window.ala.cloud.status(); } catch { return; }
    if (status.hasKey) {
      window.ala.cloud.account().then((a) => { account = a; render(); }).catch(() => {});
      setTimeout(() => { window.ala.cloud.orphans().then((o) => { orphans = o || []; renderPill(); }).catch(() => {}); }, 8000);
    }
    paint();
    // The cost meter moves every 30 s from main; this keeps the pill's number fresh in between.
    setInterval(async () => { if (ACTIVE.includes(status.phase)) { try { status = await window.ala.cloud.status(); renderPill(); syncEngine(); if ($('#panel-cloudgpu .cg-live')) render(); } catch { /* app closing */ } } }, 15000);
  }

  window.CloudGpuUI = { render: () => { render(); syncEngine(); }, boot, _state: () => ({ status, plan, offers, orphans }),
    active: () => ACTIVE.includes(status.phase),
    stop: async () => { await window.ala.cloud.stop('switched back to this PC'); await refreshSettings(); status = await window.ala.cloud.status(); paint(); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
