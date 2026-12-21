/* v4.js — the V4 layout (2026-12-21).
 *
 * One frame on every page: tabs on the left with Settings always in view, the page's title and
 * main action on top, a panel on the right with the details of what you are looking at.
 *
 * How it works: this script runs after the page is parsed and before app.js wires anything. It
 * MOVES the existing controls into the new frame. Every control keeps its id, so app.js and the
 * *ui.js modules keep driving the same nodes, and nothing about the pipeline is duplicated
 * here. With data-ui="classic" it does nothing at all and the page is exactly the V3.9 one.
 *
 * Review is the one page that is drawn differently: small uncropped tiles on the left, and the
 * ordinary review card (cardHtml + wireCard in app.js) for the selected picture on the right.
 *
 * Icons: Lucide, ISC licence.
 */
window.V4 = (function () {
  if (document.documentElement.getAttribute('data-ui') !== 'v4') return { on: false };

  const ICONS = {
    'book-open': '<path d="M12 5v16" /> <path d="M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z" />',
    'brush': '<path d="m11 10 3 3" /> <path d="M6.5 21A3.5 3.5 0 1 0 3 17.5a2.62 2.62 0 0 1-.708 1.792A1 1 0 0 0 3 21z" /> <path d="M9.969 17.031 21.378 5.624a1 1 0 0 0-3.002-3.002L6.967 14.031" />',
    'chart-column': '<path d="M3 3v16a2 2 0 0 0 2 2h16" /> <path d="M18 17V9" /> <path d="M13 17V5" /> <path d="M8 17v-3" />',
    'chevron-down': '<path d="m6 9 6 6 6-6" />',
    'circle-check-big': '<path d="M21.801 10A10 10 0 1 1 17 3.335" /> <path d="m9 11 3 3L22 4" />',
    'cloud-upload': '<path d="M12 13v8" /> <path d="M5 16.75A7 7 0 1 1 15.71 9h1.79a4.5 4.5 0 0 1 1.5 8.742" /> <path d="m9 16 3-3 3 3" />',
    'dices': '<rect width="12" height="12" x="2" y="10" rx="2" ry="2" /> <path d="m17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6" /> <path d="M6 18h.01" /> <path d="M10 14h.01" /> <path d="M15 6h.01" /> <path d="M18 9h.01" />',
    'eye': '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /> <circle cx="12" cy="12" r="3" />',
    'film': '<rect width="18" height="18" x="3" y="3" rx="2" /> <path d="M7 3v18" /> <path d="M3 7.5h4" /> <path d="M3 12h18" /> <path d="M3 16.5h4" /> <path d="M17 3v18" /> <path d="M17 7.5h4" /> <path d="M17 16.5h4" />',
    'flower-2': '<path d="M12 5a3 3 0 1 1 3 3m-3-3a3 3 0 1 0-3 3m3-3v1M9 8a3 3 0 1 0 3 3M9 8h1m5 0a3 3 0 1 1-3 3m3-3h-1m-2 3v-1" /> <circle cx="12" cy="8" r="2" /> <path d="M12 10v12" /> <path d="M12 22c4.2 0 7-1.667 7-5-4.2 0-7 1.667-7 5" /> <path d="M12 22c-4.2 0-7-1.667-7-5 4.2 0 7 1.667 7 5" />',
    'globe': '<circle cx="12" cy="12" r="10" /> <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /> <path d="M2 12h20" />',
    'heart': '<path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" />',
    'image': '<rect width="18" height="18" x="3" y="3" rx="2" ry="2" /> <circle cx="9" cy="9" r="2" /> <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />',
    'layout-dashboard': '<rect width="7" height="9" x="3" y="3" rx="1" /> <rect width="7" height="5" x="14" y="3" rx="1" /> <rect width="7" height="9" x="14" y="12" rx="1" /> <rect width="7" height="5" x="3" y="16" rx="1" />',
    'message-square-text': '<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" /> <path d="M7 11h10" /> <path d="M7 15h6" /> <path d="M7 7h8" />',
    'panel-left': '<rect width="18" height="18" x="3" y="3" rx="2" /> <path d="M9 3v18" />',
    'pause': '<rect x="14" y="3" width="5" height="18" rx="1" /> <rect x="5" y="3" width="5" height="18" rx="1" />',
    'pencil-line': '<path d="M13 21h8" /> <path d="m15 5 4 4" /> <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />',
    'play': '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />',
    'repeat': '<path d="m17 2 4 4-4 4" /> <path d="M3 11v-1a4 4 0 0 1 4-4h14" /> <path d="m7 22-4-4 4-4" /> <path d="M21 13v1a4 4 0 0 1-4 4H3" />',
    'scaling': '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /> <path d="M14 15H9v-5" /> <path d="M16 3h5v5" /> <path d="M21 3 9 15" />',
    'search': '<path d="m21 21-4.34-4.34" /> <circle cx="11" cy="11" r="8" />',
    'settings': '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" /> <circle cx="12" cy="12" r="3" />',
    'shield-check': '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" /> <path d="m9 12 2 2 4-4" />',
    'cpu': '<path d="M12 20v2" /> <path d="M12 2v2" /> <path d="M17 20v2" /> <path d="M17 2v2" /> <path d="M2 12h2" /> <path d="M2 17h2" /> <path d="M2 7h2" /> <path d="M20 12h2" /> <path d="M20 17h2" /> <path d="M20 7h2" /> <path d="M7 20v2" /> <path d="M7 2v2" /> <rect x="4" y="4" width="16" height="16" rx="2" /> <rect x="8" y="8" width="8" height="8" rx="1" />',
    'palette': '<path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z" /> <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" /> <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" /> <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" /> <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />',
    'x': '<path d="M18 6 6 18" /> <path d="m6 6 12 12" />',
  };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const store = {
    get(k, d) { try { const v = localStorage.getItem('ala.v4.' + k); return v == null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('ala.v4.' + k, String(v)); } catch { /* cosmetic */ } },
  };
  function mk(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    e.append(...kids.flat().filter((x) => x != null && x !== false));
    return e;
  }
  function icon(name) {
    const t = document.createElement('template');
    t.innerHTML = `<svg class="v4-i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;
    return t.content.firstChild;
  }
  const iconBtn = (name, label, fn, cls = '') => mk('button', { type: 'button', class: 'v4-ic ' + cls, title: label, 'aria-label': label, onclick: fn }, icon(name));
  const many = (n, one, more) => `${Number(n).toLocaleString('en')} ${n === 1 ? one : more}`;

  // ---------------------------------------------------------------- pane visibility
  // switchTab only flips a class, and it is called from many places, so the class is what is watched.
  const shows = {};
  const isOpen = (tab) => !!$('#pane-' + tab)?.classList.contains('active');
  const onShow = (tab, fn) => { (shows[tab] = shows[tab] || []).push(fn); };
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.target.classList.contains('active')) (shows[m.target.id.slice(5)] || []).forEach((f) => f());
    }
  }).observe($('#content'), { subtree: true, attributes: true, attributeFilter: ['class'] });

  // ---------------------------------------------------------------- frame
  /** header on top, everything else in the main column, `side` nodes in the right panel. */
  function frame(tab, { side = [], acts = [], label = 'Details' } = {}) {
    const pane = $('#pane-' + tab);
    const head = $('.pane-head', pane);
    const main = mk('div', { class: 'v4-main' });
    main.append(...[...pane.children].filter((n) => n !== head));
    const aside = side.length ? mk('aside', { class: 'v4-side', 'aria-label': label }, side) : null;
    const body = mk('div', { class: 'v4-body' + (aside ? '' : ' solo') }, main, aside);
    if (!$(':scope > div', head)) { const t = mk('div', { class: 'v4-t' }); t.append(...head.childNodes); head.append(t); }
    else head.firstElementChild.classList.add('v4-t');
    const h1 = $('h1', head); if (h1) h1.textContent = names[tab];   // the page is called what its tab is called
    if (acts.length) head.append(mk('div', { class: 'v4-acts' }, acts));
    pane.classList.add('v4-pane');
    pane.append(body);
    return { pane, head, main, side: aside, sub: $('.pane-sub', head) };
  }
  const panelOf = (sel) => $(sel)?.closest('.panel');

  // ---------------------------------------------------------------- sidebar
  const NAV_ICONS = {
    dashboard: 'layout-dashboard', overseer: 'message-square-text', promptlab: 'pencil-line', review: 'circle-check-big',
    imageedit: 'brush', videomerge: 'film', drafts: 'cloud-upload', stats: 'chart-column', comics: 'book-open',
    continuations: 'repeat', perchance: 'dices', upscaler: 'scaling', deviantart: 'globe', pixiv: 'flower-2',
    patreon: 'heart', settings: 'settings',
  };
  const app = $('#app');
  const names = {};
  for (const b of $$('#nav .nav-btn')) {
    $('.nav-ico', b).replaceChildren(icon(NAV_ICONS[b.dataset.tab]));
    const text = [...b.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    const label = mk('span', { class: 'v4-label' }, text.textContent.trim());
    names[b.dataset.tab] = label.textContent;
    text.replaceWith(label);
    if (!b.title) b.title = label.textContent;
  }
  const slimBtn = iconBtn('panel-left', 'Hide the tab names', () => setSlim(!app.classList.contains('v4-slim')));
  function setSlim(on) {
    app.classList.toggle('v4-slim', on);
    slimBtn.title = on ? 'Show the tab names' : 'Hide the tab names';
    slimBtn.setAttribute('aria-label', slimBtn.title);
    store.set('slim', on ? 1 : 0);
  }
  $('.brand').append(slimBtn);
  if (store.get('slim', '0') === '1') setSlim(true);

  // Finds a page or a single setting by name. Settings are read off the rendered Settings page
  // at the moment of the search, so nothing has to be kept in step by hand.
  const findIn = mk('input', { type: 'search', placeholder: 'Find a page or setting', 'aria-label': 'Find a page or setting', spellcheck: 'false', autocomplete: 'off', title: 'Ctrl+K' });
  const findOut = mk('div', { class: 'v4-hits', hidden: true });
  $('.brand').after(mk('div', { class: 'v4-find' }, icon('search'), findIn, findOut));
  let hits = [], hitAt = 0;
  const clean = (n) => { const c = n.cloneNode(true); $$('em', c).forEach((x) => x.remove()); return c.textContent.replace(/\s+/g, ' ').trim(); };
  function settingRows() {
    const out = [];
    for (const sec of $$('#settings-root .set-sec')) {
      const where = $('.set-sec-head h2', sec)?.textContent || '';
      for (const n of $$('.panel h3, .fld > span, .checkbox-row > span', sec)) {
        if (n.closest('.px-only') && document.documentElement.classList.contains('pixiv-off')) continue;
        const bold = $('b', n);
        const text = (n.matches('.checkbox-row > span') && bold ? clean(bold) : clean(n)).slice(0, 90);
        if (text) out.push({ text, where: 'Settings, ' + where, icon: 'settings', go: () => openSetting(sec.dataset.sec, n) });
      }
    }
    return out;
  }
  function openSetting(sec, node) {
    window.switchTab('settings');
    const box = $('#set-search');
    if (box && box.value) { box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); }
    $(`#settings-nav [data-sec="${sec}"]`)?.click();
    for (let d = node.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
    const row = node.closest('.fld, .checkbox-row, .panel') || node;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('v4-flash'); void row.offsetWidth; row.classList.add('v4-flash');
    setTimeout(() => row.classList.remove('v4-flash'), 2000);
  }
  function find() {
    const q = findIn.value.trim().toLowerCase();
    findOut.hidden = !q;
    if (!q) return;
    const rank = (t) => { const s = t.toLowerCase(); return s === q ? 0 : s.startsWith(q) ? 1 : 2; };
    const pages = $$('#nav .nav-btn').filter((b) => b.offsetParent !== null).map((b) => ({ text: names[b.dataset.tab], where: 'Page', icon: NAV_ICONS[b.dataset.tab], go: () => window.switchTab(b.dataset.tab) }));
    hits = [...pages, ...settingRows()].filter((h) => h.text.toLowerCase().includes(q)).sort((a, b) => rank(a.text) - rank(b.text)).slice(0, 10);
    hitAt = 0; drawHits();
  }
  function drawHits() {
    findOut.replaceChildren(...(hits.length ? hits.map((h, i) => mk('button', { type: 'button', class: i === hitAt ? 'on' : '', onclick: () => takeHit(i) }, icon(h.icon), mk('span', { class: 'v4-hit' }, h.text), mk('em', {}, h.where))) : [mk('p', {}, 'Nothing by that name.')]));
  }
  function takeHit(i) { const h = hits[i]; if (!h) return; findIn.value = ''; findOut.hidden = true; findIn.blur(); h.go(); }
  findIn.addEventListener('input', find);
  findIn.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); hitAt = Math.max(0, Math.min(hits.length - 1, hitAt + (e.key === 'ArrowDown' ? 1 : -1))); drawHits(); }
    else if (e.key === 'Enter') takeHit(hitAt);
    else if (e.key === 'Escape') { findIn.value = ''; find(); findIn.blur(); }
  });
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.v4-find')) findOut.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault(); if (app.classList.contains('v4-slim')) setSlim(false); findIn.focus(); findIn.select();
    }
  });

  // The worker, at the bottom of every page. The button presses the Dashboard's own Start / Pause.
  const playBtn = iconBtn('play', 'Start the worker', () => $(State.worker.running ? '#btn-worker-pause' : '#btn-worker-start').click());
  const workLine = mk('div', { class: 'v4-work-line' });
  const pill = $('#worker-pill');
  pill.append(playBtn);
  $('#worker-pill-text').after(workLine);
  $('#worker-pill-text').addEventListener('click', () => window.switchTab('dashboard'));
  function paintWorker() {
    const w = State.worker;
    playBtn.replaceChildren(icon(w.running ? 'pause' : 'play'));
    playBtn.title = w.running ? 'Pause the worker' : 'Start the worker';
    playBtn.setAttribute('aria-label', playBtn.title);
    const left = State.queue.filter((j) => j.status === 'queued').length;
    workLine.textContent = left ? `${left.toLocaleString('en')} in the queue` : 'Queue is empty';
  }

  // ---------------------------------------------------------------- dashboard
  /* The Dashboard is about the state of the work. The newest pictures and the next prompts are
     one button away. */
  let art = store.get('dashArt', '0') === '1';
  const now = { pic: mk('div', { class: 'v4-now-pic' }), title: mk('h2'), prompt: mk('p', { class: 'v4-now-prompt' }), btns: mk('div', { class: 'btn-row' }) };
  const nextList = mk('div', { class: 'v4-next' });
  const fresh = mk('div', { class: 'v4-gal one' });
  const artBtn = mk('button', { type: 'button', class: 'btn', onclick: () => { art = !art; store.set('dashArt', art ? 1 : 0); paintDash(true); } });
  const nextPanel = mk('div', { class: 'panel v4-art' }, mk('div', { class: 'panel-head' }, mk('h2', {}, 'Next in the queue'), mk('button', { type: 'button', class: 'btn ghost small', onclick: () => window.switchTab('promptlab') }, 'Open the queue')), nextList);
  const freshPanel = mk('div', { class: 'panel v4-art' }, mk('div', { class: 'panel-head' }, mk('h2', {}, 'Newest pictures'), mk('button', { type: 'button', class: 'btn ghost small', onclick: () => window.switchTab('review') }, 'Open Review')), fresh);
  const workerPanel = panelOf('#worker-status'), activityPanel = panelOf('#activity-log'), autoPanel = panelOf('#auto-status');
  const startStop = $('.btn-row', workerPanel);
  const nowPanel = mk('div', { class: 'panel v4-now' }, now.pic, mk('div', { class: 'v4-now-t' }, now.title, $('#worker-status'), now.prompt, now.btns));
  const flowPanel = panelOf('#flow-strip');
  $('#btn-flow-review').classList.add('v4-gone');   // the page has its own Open Review button
  const dash = frame('dashboard', { side: [workerPanel, autoPanel, activityPanel], acts: [artBtn, startStop], label: 'Worker' });
  $('.dash-grid', dash.main).remove();
  dash.main.prepend(nowPanel, flowPanel, nextPanel, freshPanel);
  flowPanel.append($('#dash-cards'));
  let dashKey = '';
  function paintDash(force) {
    if (!isOpen('dashboard') && !force) return;
    const w = State.worker;
    const job = State.queue.find((j) => j.id === w.currentJobId) || null;
    const waiting = State.queue.filter((j) => j.status === 'queued' && j !== job);
    let review = 0, approved = 0; const newest = [];
    for (const c of State.library) {
      if (c.status === 'approved') approved++;
      if (c.status !== 'review') continue;
      review++;
      if (art) { newest.push(c); if (newest.length > 40) { newest.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); newest.length = 8; } }
    }
    newest.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); newest.length = Math.min(newest.length, 7);
    dash.sub.textContent = `${review.toLocaleString('en')} to review, ${approved.toLocaleString('en')} approved, ${waiting.length.toLocaleString('en')} in the queue`;
    artBtn.replaceChildren(icon(art ? 'eye' : 'image'), art ? 'Hide pictures' : 'Show pictures');
    artBtn.title = art ? 'Take pictures and prompts off this page' : 'Show the newest pictures and the next prompts on this page';
    dash.pane.classList.toggle('v4-noart', !art);
    now.title.textContent = w.running ? 'Working' : job ? 'Paused' : waiting.length ? 'Ready to start' : 'Nothing to do';
    const key = [art, w.running, job && job.id, waiting.slice(0, 5).map((j) => j.id), newest.map((c) => c.id + c.fname)].join('|');
    if (key === dashKey && !force) return;
    dashKey = key;
    now.prompt.textContent = art && job ? job.prompt : '';
    const last = art && newest[0];
    now.pic.replaceChildren(...(last ? [img(last), mk('span', {}, 'Latest picture')] : []));
    now.btns.replaceChildren(mk('button', { type: 'button', class: 'btn' + (waiting.length || job ? '' : ' primary'), onclick: () => window.switchTab('promptlab') }, waiting.length ? 'Open the queue' : 'Write prompts'),
      mk('button', { type: 'button', class: 'btn', onclick: () => window.switchTab('review') }, 'Open Review'));
    if (!art) { nextList.replaceChildren(); fresh.replaceChildren(); return; }
    nextList.replaceChildren(...(waiting.length ? waiting.slice(0, 5).map((j) => mk('div', {}, mk('span', { class: 'v4-clip2', title: j.prompt }, j.prompt),
      mk('button', { type: 'button', class: 'btn small', onclick: () => { State.queue = [j, ...State.queue.filter((x) => x !== j)]; State.persistQueue(); } }, 'Run next'),
      iconBtn('x', 'Remove from the queue', () => { State.queue = State.queue.filter((x) => x.id !== j.id); State.persistQueue(); }))) : [mk('p', { class: 'hint' }, 'Nothing is waiting.')]));
    fresh.replaceChildren(...newest.map((c) => mk('div', { class: 'v4-tile', style: `--r:${ratio(c)}` }, mk('button', { type: 'button', class: 'v4-f', title: 'Open in Review', onclick: () => window.Review.show(c.id) }, img(c)))));
  }

  // ---------------------------------------------------------------- prompt lab
  const SRC = [['prompt', 'From a prompt'], ['pictures', 'From pictures'], ['story', 'From a story']];
  const lab = frame('promptlab', { side: [$('#panel-lab-profile'), $('#panel-lab-queue')], label: 'Job profile and queue' });
  $('.lab-grid', lab.main).classList.add('v4-src', 'v4-src-prompt');
  $('#panel-lab-refs').classList.add('v4-src', 'v4-src-pictures');
  $('#panel-lab-story').classList.add('v4-src', 'v4-src-story');
  const srcSeg = mk('div', { class: 'v4-seg', role: 'group', 'aria-label': 'Start from' }, SRC.map(([id, t]) => mk('button', { type: 'button', 'data-src': id, onclick: () => setSrc(id) }, t)));
  function setSrc(id) {
    lab.pane.dataset.src = id; store.set('labSrc', id);
    for (const b of srcSeg.children) b.setAttribute('aria-pressed', String(b.dataset.src === id));
  }
  setSrc(SRC.some(([id]) => id === store.get('labSrc')) ? store.get('labSrc') : 'prompt');
  lab.main.prepend(srcSeg);

  // ---------------------------------------------------------------- review
  const bulk = mk('div', { class: 'v4-pop', hidden: true });
  const bulkBtn = mk('button', { type: 'button', class: 'btn', 'aria-expanded': 'false', onclick: () => setBulk(bulk.hidden) }, 'All listed', icon('chevron-down'));
  function setBulk(on) { bulk.hidden = !on; bulkBtn.setAttribute('aria-expanded', String(on)); }
  const keyHint = $('#pane-review .keyhint');
  const inspect = mk('div', { id: 'v4-inspect' });
  const sizeIn = mk('input', { type: 'range', min: '130', max: '420', step: '10', value: store.get('tile', '230'), title: 'Picture size', 'aria-label': 'Picture size' });
  const filters = $('#review-filters'), actions = $('#review-actions'), search = $('#review-search'), sortGroup = $('.sort-group', filters);
  const rev = frame('review', { side: [inspect, keyHint], label: 'Selected picture',
    acts: [search, sortGroup, mk('label', { class: 'v4-size' }, icon('image'), sizeIn), mk('div', { class: 'v4-anchor' }, bulkBtn, bulk), $('#btn-pick-keepers')] });
  bulk.append(actions);
  // Out of the scrolling column: the filters are how you know which pile you are in.
  rev.head.after(filters);
  rev.sub.textContent = 'A approves, R rejects, arrows move, Space enlarges, Z undoes.';
  const setSize = () => { rev.main.style.setProperty('--h', sizeIn.value); store.set('tile', sizeIn.value); };
  sizeIn.addEventListener('input', setSize); setSize();
  bulk.addEventListener('click', (e) => { if (e.target.closest('.btn')) setBulk(false); });
  document.addEventListener('pointerdown', (e) => { if (!bulk.hidden && !e.target.closest('.v4-anchor')) setBulk(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !bulk.hidden) setBulk(false); });

  const ratio = (c) => { const r = c.width > 0 && c.height > 0 ? c.width / c.height : 2 / 3; return Math.max(0.3, Math.min(3.2, r)).toFixed(4); };
  const titleOf = (c) => (c.metadata && c.metadata.title) || 'No title yet';
  function img(c) { return mk('img', { src: c.url, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' }); }
  const FLAG = { approved: 'Approved', drafted: 'Uploaded', rejected: 'Rejected', discarded: 'Discarded', qc_error: 'Check failed', upload_failed: 'Refused', qc: 'Checking' };
  const tileSig = (c) => [c.url, c.width, c.height, c.status, titleOf(c), c.qc && c.qc.score, c.qc && c.qc.verdict, !!c.video, !!c.gif, window.Triage && Triage.isKept(c), !!c.editPrompt, !!c.fixOf].join('\u0001');
  function tile(c) {
    const kept = window.Triage && Triage.isKept(c);
    const marks = [FLAG[c.status], kept && c.status === 'review' && 'Keeper', c.video ? 'Video' : c.gif ? 'GIF' : null, c.fixOf ? 'Fix' : c.editPrompt ? 'Edit' : null].filter(Boolean);
    const score = c.qc && typeof c.qc.score === 'number' ? c.qc.score : null;
    const e = mk('div', { class: 'v4-tile ' + c.status, style: `--r:${ratio(c)}` },
      mk('button', { type: 'button', class: 'v4-f', 'aria-label': titleOf(c), onclick: () => window.Review.pick(c.id), ondblclick: () => window.Review.zoom(c.id) }, img(c), marks.length ? mk('span', { class: 'v4-marks' }, marks.join(', ')) : null),
      mk('div', { class: 'v4-cap' }, mk('span', { class: 'v4-name' + (c.metadata && c.metadata.title ? '' : ' none') }, titleOf(c)), score != null ? mk('b', { class: c.qc.verdict === 'PASS' ? '' : 'low' }, score) : null));
    e.dataset.id = c.id;
    return e;
  }
  let painted = new Map(), selected = null;
  /** The grid for app.js's reconcileReviewGrid: only tiles that changed are rebuilt. */
  function paintTiles(root, cards) {
    root.classList.add('v4-gal');
    const have = new Map();
    for (const e of [...root.children]) { if (e.dataset.id) have.set(e.dataset.id, e); else e.remove(); }
    const next = new Map(), order = [];
    for (const c of cards) {
      const sig = tileSig(c); next.set(c.id, sig);
      let e = have.get(c.id);
      if (!e || painted.get(c.id) !== sig) { const f = tile(c); if (c.id === selected) f.classList.add('sel'); if (e) e.replaceWith(f); e = f; }
      order.push(e);
    }
    for (const [id, e] of have) if (!next.has(id)) e.remove();
    let node = root.firstElementChild, moves = 0;
    for (const e of order) { if (node === e) { node = node.nextElementSibling; continue; } if (++moves > 24) break; root.insertBefore(e, node); }
    if (moves > 24) root.replaceChildren(...order);
    painted = next;
  }
  let shownHtml = '', shownId = null;
  const DECIDE = ['approve', 'reject', 'restore', 'sendpatreon', 'upload', 'unapprove'];
  const WORDS = ['writemeta', 'enhancemeta'];
  const MAKE = ['imageedit', 'fixmenu', 'convertvideo', 'makegif', 'videomerge', 'upscale', 'unupscale', 'teaser', 'unteaser'];
  /** The full card for the picture under the cursor, laid out for the side panel. */
  function select(card, { html, parse, wire, scroll } = {}) {
    if (!card) { selected = shownId = null; shownHtml = ''; inspect.replaceChildren(mk('div', { class: 'v4-none' }, mk('h2', {}, 'No picture selected'), mk('p', { class: 'hint' }, 'Click a picture to see it here.'))); return; }
    if (selected !== card.id) {
      $('.v4-tile.sel')?.classList.remove('sel');
      selected = card.id;
    }
    const t = $(`#review-grid .v4-tile[data-id="${CSS.escape(card.id)}"]`);
    t?.classList.add('sel');
    if (t && scroll) t.scrollIntoView({ block: 'nearest' });
    const text = html(card);
    if (shownId === card.id && shownHtml === text) return;
    const same = shownId === card.id, at = rev.side.scrollTop;
    shownId = card.id; shownHtml = text;
    const el = parse(text);
    wire(el, card);
    el.classList.add('cursor', 'v4-card');
    // Same buttons, sorted by what they are for. Moving a node keeps its listeners.
    const box = $('.card-actions', el), body = $('.card-body', el);
    const take = (acts) => acts.map((a) => $(`[data-act="${a}"]`, box)).filter(Boolean);
    const group = (cls, title, nodes) => nodes.length ? mk('div', { class: 'v4-group ' + cls }, title ? mk('h3', {}, title) : null, mk('div', { class: 'v4-btns' }, nodes)) : null;
    const decide = group('v4-decide', '', take(DECIDE));
    const words = group('', 'Text', take(WORDS)), make = group('', 'Do more with it', take(MAKE));
    if (decide) body.prepend(decide);
    box.before(...[words, make].filter(Boolean));
    if (box.children.length) box.before(mk('h3', { class: 'v4-more' }, 'More'));
    $('[data-f="title"]', el)?.addEventListener('input', (e) => { const n = $(`#review-grid .v4-tile[data-id="${CSS.escape(card.id)}"] .v4-name`); if (n) { n.textContent = e.target.value || 'No title yet'; n.classList.toggle('none', !e.target.value); } });
    inspect.replaceChildren(el);
    rev.side.scrollTop = same ? at : 0;
  }
  /** Up and down go by what is on screen, because rows hold different numbers of pictures. */
  function rowStep(dir) {
    const cur = $('#review-grid .v4-tile.sel');
    if (!cur) return null;
    const a = cur.getBoundingClientRect(), x = a.left + a.width / 2;
    let best = null, score = Infinity;
    for (const e of $$('#review-grid .v4-tile')) {
      const b = e.getBoundingClientRect(), dy = (b.top - a.top) * dir;
      if (dy < 20) continue;
      const s = dy * 6 + Math.abs(b.left + b.width / 2 - x);
      if (s < score) { score = s; best = e; }
    }
    return best && best.dataset.id;
  }
  function paintCounts() {
    const n = { review: 0, agent: 0, keepers: 0, qc_error: 0, approved: 0, discarded: 0, rejected: 0, all: State.library.length };
    for (const c of State.library) {
      if (c.status !== 'all' && c.status in n) n[c.status]++;
      if (c.promptSource === 'overseer' && c.status !== 'discarded' && c.status !== 'rejected') n.agent++;
      if (c.status === 'review' && window.Triage && Triage.isKept(c)) n.keepers++;
    }
    for (const chip of $$('.chip[data-filter]', filters)) { chip.dataset.n = n[chip.dataset.filter] ? n[chip.dataset.filter].toLocaleString('en') : ''; }
  }

  // ---------------------------------------------------------------- the other pages
  frame('imageedit');
  const vm = $('#pane-videomerge .vm-controls');
  frame('videomerge', { side: [vm], label: 'Clip settings' });
  frame('drafts', { side: [$('#da-status-panel')], label: 'DeviantArt connection' });
  const playbook = panelOf('#stats-playbook'), snaps = panelOf('#lf-snaps');
  frame('stats', { side: [playbook, snaps], label: 'Playbook' });
  frame('comics');
  frame('continuations', { side: [panelOf('#cont-board')], label: 'Request board' });
  $('#pane-settings').classList.add('v4-settings');
  // Browser pages: the same header as everywhere else. The <webview> itself is never moved,
  // because Electron reloads a guest that is taken out of the document.
  for (const tab of ['perchance', 'upscaler', 'patreon', 'deviantart', 'pixiv']) {
    const bar = $(`#pane-${tab} .webview-bar`), t = $('.wv-title', bar);
    bar.prepend(mk('div', { class: 'v4-t' }, mk('h1', {}, names[tab]), t));
  }
  $('#pane-overseer .ov-composer')?.classList.add('v4-composer');

  // ---------------------------------------------------------------- long explanations
  /* The paragraphs that explain a panel are worth keeping and not worth reading every day. */
  function fold(node, title) {
    if (!node) return;
    const d = mk('details', { class: 'v4-fold' }, mk('summary', {}, title));
    node.before(d); d.append(node);
  }
  fold($('#panel-lab-profile > .hint'), 'How profiles work');
  fold($('#panel-lab-refs > .hint'), 'What it can read from a picture');
  fold($('#panel-lab-story > .hint'), 'How stories become prompts');
  fold($('#panel-learnfrom > .note'), 'How learning works');
  fold($('#panel-teach > .note'), 'How this is used');

  // ---------------------------------------------------------------- repaints
  let due = false;
  function later() {
    if (due) return;
    due = true;
    requestAnimationFrame(() => { due = false; paintWorker(); paintDash(); if (isOpen('review')) paintCounts(); });
  }
  for (const ev of ['queue', 'library', 'worker']) State.on(ev, later);
  onShow('dashboard', () => paintDash(true));
  onShow('review', paintCounts);

  return {
    on: true, paintTiles, select, rowStep,
    /** Called once by app.js when the data is loaded and everything is wired. */
    ready() {
      const sec = { status: 'shield-check', engines: 'cpu', generation: 'image', publishing: 'cloud-upload', learning: 'chart-column', overseer: 'message-square-text', app: 'palette' };
      for (const b of $$('#settings-nav .set-nav-btn')) $('.sn-ico', b).replaceChildren(icon(sec[b.dataset.sec]));
      paintWorker(); paintDash(true); paintCounts();
    },
  };
})();
