/**
 * v4_layout_test.mjs — the V4 layout (layout.js, v4.js, v4.css) against the page it rearranges.
 *
 *   node tools/v4_layout_test.mjs
 *
 * V4 moves the controls index.html ships with. So the things worth pinning are: every id it
 * reaches for exists exactly once, the scripts load in the order that makes the move happen
 * before app.js wires anything, no V4 rule can leak into Classic, and no <webview> is moved.
 * Offline; reads the source only.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(root, 'src', ...p), 'utf8').replace(/\r\n/g, '\n');
const html = read('renderer', 'index.html');
const v4 = read('renderer', 'v4.js');
const css = read('renderer', 'v4.css');
const app = read('renderer', 'app.js');
const layout = read('renderer', 'layout.js');
const store = read('main', 'store.js');

let passed = 0, failed = 0;
const ok = (name, cond, note = '') => { if (cond) { passed++; console.log('  ok   ' + name); } else { failed++; console.log('  FAIL ' + name + (note ? ' — ' + note : '')); } };

console.log('[1] load order');
const head = html.slice(0, html.indexOf('</head>'));
ok('layout.js runs in <head>, so the first paint has the right layout', head.includes('<script src="layout.js"></script>'));
ok('v4.css comes after styles.css', head.indexOf('href="v4.css"') > head.indexOf('href="styles.css"'));
ok('v4.js runs after every module and right before app.js', /<script src="triageui\.js"><\/script>[\s\S]*<script src="v4\.js"><\/script>\s*<script src="app\.js"><\/script>/.test(html));

console.log('[2] every id V4 moves exists once');
const made = new Set(['v4-inspect', 'settings-nav', 'settings-root']);
const ids = [...new Set([...v4.matchAll(/['"`]#([a-z][\w-]*)/g)].map((m) => m[1]))].filter((id) => !made.has(id) && !/^pane-$/.test(id));
for (const id of ids) {
  const n = html.split(`id="${id}"`).length - 1;
  ok('#' + id, n === 1, `found ${n} times in index.html`);
}
ok('the check above looked at a real list', ids.length > 25, String(ids.length));
const tabs = [...html.matchAll(/data-tab="(\w+)"/g)].map((m) => m[1]);
const iconBlock = v4.slice(v4.indexOf('const NAV_ICONS'), v4.indexOf('const app = '));
ok('every tab has an icon', tabs.every((t) => new RegExp(`\\b${t}: '`).test(iconBlock)), tabs.filter((t) => !new RegExp(`\\b${t}: '`).test(iconBlock)).join());
const drawn = new Set([...v4.slice(v4.indexOf('const ICONS'), v4.indexOf('const $ =')).matchAll(/'([a-z0-9-]+)': '</g)].map((m) => m[1]));
const asked = [...iconBlock.matchAll(/: '([a-z0-9-]+)'/g), ...v4.matchAll(/icon(?:Btn)?\('([a-z0-9-]+)'/g)].map((m) => m[1]);
ok('every icon asked for is in the file', asked.every((n) => drawn.has(n)), asked.filter((n) => !drawn.has(n)).join());

console.log('[3] a browser page is never moved');
for (const tab of ['perchance', 'upscaler', 'patreon', 'deviantart', 'pixiv']) ok(`${tab} is not framed`, !v4.includes(`frame('${tab}'`));

console.log('[4] nothing leaks into Classic');
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@font-face\s*\{[^}]*\}/g, '').replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');
const selectors = [...bare.matchAll(/(^|[{}])\s*([^{}@]+)\{/g)].map((m) => m[2].trim()).filter(Boolean);
const loose = selectors.filter((s) => !/data-ui="v4"/.test(s) && !/^\.(v4-|layout-)/.test(s) && !/\.v4-/.test(s));
ok('every rule is scoped to V4 or to a class only V4 creates', !loose.length, loose.slice(0, 4).join(' | '));
ok('colours come from the theme tokens', !(bare.match(/#[0-9a-f]{3,8}\b(?![\w-]*\s*[{,.:)\[ ])/gi) || []).length);
const ctx = { window: {}, document: { documentElement: { getAttribute: () => 'classic' }, querySelector() { throw new Error('touched the page'); } } };
let inert = false;
try { vm.runInNewContext(v4, ctx); inert = ctx.window.V4.on === false; } catch { /* reported below */ }
ok('v4.js does nothing at all in Classic', inert);

console.log('[5] picking a layout');
const run = (stored) => { const at = {}; const c = { window: {}, localStorage: { getItem: () => stored, setItem: (k, v) => { at.saved = v; } }, document: { documentElement: { setAttribute: (k, v) => { at[k] = v; } } } }; vm.runInNewContext(layout, c); return { at, L: c.window.Layout }; };
ok('a new profile gets V4', run(null).at['data-ui'] === 'v4');
ok('a remembered Classic is honoured', run('classic').at['data-ui'] === 'classic');
ok('nonsense falls back to V4', run('v9').at['data-ui'] === 'v4');
ok('remembering does not change the page that is up', (() => { const r = run('v4'); r.L.remember('classic'); return r.at.saved === 'classic' && r.L.current() === 'v4'; })());
ok('settings carry the default', /layout: 'v4',/.test(store));
const pick = app.slice(app.indexOf('async function pickLayout'), app.indexOf('// Per-role thinking mode'));
ok('switching is refused while the worker or auto mode runs', /State\.worker\.running \|\| \(window\.AutoMode && AutoMode\.running\)/.test(pick) && pick.indexOf('worker.running') < pick.indexOf('location.reload'));
ok('unsaved edits are flushed before the reload', pick.indexOf('persistCardField.flush()') > 0 && pick.indexOf('persistCardField.flush()') < pick.indexOf('location.reload'));

console.log('[6] Review');
ok('typing in the side panel holds back repaints', app.includes("closest('#review-grid, #v4-inspect')"));
ok('undo refuses when the card has moved on', /card\.status !== d\.to/.test(app));
ok('the grid grows inside the element that scrolls', /root: root\.closest\('\.v4-main'\) \|\| root\.closest\('\.tab-pane'\)/.test(app));
ok('the Dashboard opens on status, pictures are one button away', /store\.get\('dashArt', '0'\) === '1'/.test(v4));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
