// page.js (the Monaco layer) run in a sandbox with a fake Monaco, a fake DOM and a fake server.
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const PAGE_JS = fs.readFileSync(path.join(__dirname, '..', 'extension', 'page.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));   // values made in the sandbox have their own Array / Object

function matches(n, sel) {
  return sel.split(',').map(s => s.trim()).some(s => {
    let m;
    if (s === 'button' || s === 'a') return n.tagName.toLowerCase() === s;
    if ((m = /^\[role="(\w+)"\]$/.exec(s))) return n.attrs.role === m[1];
    if ((m = /^\.([\w-]+)$/.exec(s))) return (n.attrs.class || '').split(/\s+/).includes(m[1]);
    if ((m = /^input\[type="(\w+)"\]$/.exec(s))) return n.tagName === 'INPUT' && n.attrs.type === m[1];
    if ((m = /^\[class\*="([\w-]+)"\]$/.exec(s))) return (n.attrs.class || '').includes(m[1]);
    throw new Error('selector not supported by the test harness: ' + s);
  });
}
class FNode {
  constructor(tag, attrs = {}, text = '') { this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.children = []; this.parent = null; this.text = text; this.dataset = {}; this.style = {}; this.replayed = 0; }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = v; }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n.isRoot === true; }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.text = v; this.children = []; }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = v; }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = v; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; } }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  closest(sel) { for (let n = this; n; n = n.parent) if (matches(n, sel)) return n; return null; }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (matches(c, sel)) out.push(c); walk(c); } }; walk(this); return out; }
  click() { this.replayed++; if (this._dispatch) this._dispatch(this, false); }
}

// opts: href, topHref (an iframe), server(code) -> data, delay (ms the server takes)
function makePage(opts = {}) {
  const o = Object.assign({ href: 'https://x.example.com/ords/r/apex/app-builder/page-designer?session=1', topHref: null,
    server: () => ({ status: 'OK' }), delay: 5, creationEvent: true,
    schema: () => ({ found: false, installed: true }), schemaDown: false,
    tables: () => ({ found: false, installed: false }), tablesDown: false }, opts);
  const requests = [], providers = new Map(), registrations = [];
  let tableCalls = 0;
  const noEditorOption = !!o.noEditorOption;
  const body = new FNode('body'); body.isRoot = true;
  const clickListeners = [], messageListeners = [], timers = [], editors = [], createListeners = [], markers = new Map();
  const track = (t) => { timers.push(t); return t; };

  const window = { top: null, apex: null, location: { href: o.href },
    addEventListener: (t, f) => { if (t === 'message') messageListeners.push(f); },
    postMessage: (m) => {
      if (m.type === 'pllint-schema-tables-request') {             // the names of the tables
        tableCalls++;
        track(setTimeout(() => messageListeners.forEach(f => f({ source: window, data: { type: 'pllint-response', id: m.id,
          reply: o.tablesDown ? { ok: false, error: 'server down' } : { ok: true, data: o.tables() } } })), o.delay));
        return;
      }
      if (m.type === 'pllint-schema-request') {                  // the columns of one table
        requests.push(m.table);
        track(setTimeout(() => messageListeners.forEach(f => f({ source: window, data: { type: 'pllint-response', id: m.id,
          reply: o.schemaDown ? { ok: false, error: 'server down' } : { ok: true, data: o.schema(m.table) } } })), o.delay));
        return;
      }
      if (m.type !== 'pllint-request') return;
      track(setTimeout(() => messageListeners.forEach(f => f({ source: window, data: { type: 'pllint-response', id: m.id, reply: { ok: true, data: o.server(m.code) } } })), o.delay));
    } };
  window.top = o.topHref ? { location: { href: o.topHref } } : window;

  const monaco = { editor: { getEditors: () => editors.filter(e => !e.disposed), setModelMarkers: (m, owner, list) => markers.set(m, list) },
    languages: { registerCodeActionProvider() {}, CompletionItemKind: { Field: 3, Class: 5, Interface: 7 },
      registerCompletionItemProvider: (lang, provider) => { registrations.push(lang); providers.set(lang, provider); } },
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2 }, Range: class {} };
  if (!noEditorOption) monaco.editor.EditorOption = { quickSuggestions: 100 };
  if (o.creationEvent) monaco.editor.onDidCreateEditor = (f) => { createListeners.push(f); };
  window.monaco = o.monacoAfter ? undefined : monaco;          // Monaco itself can finish loading after page.js
  if (o.monacoAfter) setTimeout(() => { window.monaco = monaco; }, o.monacoAfter).unref();
  window.PllintRules = Object.assign({}, require('../extension/rules.js'), o.rules || {});     // o.rules: replace a function, to simulate a failure

  const document = { body,
    addEventListener: (t, f) => { if (t === 'click') clickListeners.push(f); },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getElementById: (id) => { const f = (n) => { for (const c of n.children) { if (c.id === id) return c; const r = f(c); if (r) return r; } return null; }; return f(body); },
    createElement: (tag) => new FNode(tag) };

  const alerts = [];
  const logs = [];
  const ctx = { console: { log: (...a) => { logs.push(a.join(' ')); if (process.env.DBG) console.log(...a); } }, window, document, location: window.location, monaco, alert: (m) => alerts.push(m),
    setInterval: (f, ms) => track(setInterval(f, ms)), clearInterval, setTimeout: (f, ms) => track(setTimeout(f, ms)), clearTimeout,
    Promise, Date, Map, Set, WeakMap, Array, Object, JSON, String, Number, Error, RegExp, Math };
  vm.createContext(ctx);
  vm.runInContext(PAGE_JS, ctx);

  const page = { body, document, window, alerts, markers, requests, providers, registrations, logs,
    // types text with a "|" for the cursor in an editor, and asks the completion of its language
    get tableCalls() { return tableCalls; },
    complete: async (ed, textWithBar, context) => {
      const text = textWithBar.replace('|', ''), i = textWithBar.indexOf('|');
      ed.model.value = text; ed.model.version++;
      const before = text.slice(0, i).split('\n');
      const position = { lineNumber: before.length, column: before[before.length - 1].length + 1 };
      const provider = providers.get(ed.model.lang);
      return provider ? plain((await provider.provideCompletionItems(ed.model, position, context)).suggestions) : null;
    },
    dispatch: async (node, shift = false) => {                         // a click, like the browser's capture phase would deliver it
      const ev = { target: node, shiftKey: shift, prevented: false, stopped: false,
        preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
      await Promise.all(clickListeners.map(f => f(ev)));
      return ev;
    },
    config: (cfg) => messageListeners.forEach(f => f({ source: window, data: { type: 'pllint-config', config: cfg } })),
    // an editor, in its own container (a dialog, or the page)
    editor: (text, { language = 'plsql', container = body, quick = { other: 'off', comments: 'off', strings: 'off' }, noUpdate = false, noTrigger = false } = {}) => {
      const node = new FNode('div', { class: 'monaco-host' }); container.appendChild(node);
      const offsetOf = (text, pos) => text.split('\n').slice(0, pos.lineNumber - 1).reduce((n, l) => n + l.length + 1, 0) + pos.column - 1;
      const mkModel = (t, lang) => ({ value: t, version: 1, lang, getValue() { return this.value; }, getVersionId() { return this.version; }, getLanguageId() { return this.lang; }, uri: {}, getPositionAt: () => ({ lineNumber: 1, column: 1 }),
        getOffsetAt(pos) { return offsetOf(this.value, pos); },
        getValueInRange(r) { const lines = this.value.split('\n').slice(0, r.endLineNumber); lines[lines.length - 1] = lines[lines.length - 1].slice(0, r.endColumn - 1); return lines.join('\n'); },
        getWordUntilPosition(pos) { const line = this.value.split('\n')[pos.lineNumber - 1].slice(0, pos.column - 1); const w = /[\w$#]*$/.exec(line)[0]; return { word: w, startColumn: pos.column - w.length, endColumn: pos.column }; } });
      const contentL = [], modelL = [];
      const normalize = (v) => (v === true ? 'on' : v === false ? 'off' : v);
      const ed = { model: mkModel(text, language), node, disposed: false,
        options: { quickSuggestions: { ...quick } }, updates: [], triggers: [], focused: true,    // what APEX configured: the list only on Ctrl+Space
        getPosition() { const lines = this.model.value.split('\n'); return { lineNumber: lines.length, column: lines[lines.length - 1].length + 1 }; },
        hasTextFocus() { return this.focused; },
        trigger: noTrigger ? undefined : function (source, id, args) { this.triggers.push({ source, id, args }); },
        type(text) { this.model.value += text; this.model.version++; this.fire({ changes: [{ text, range: {}, rangeLength: 0 }] }); },
        backspace(n = 1, extra = {}) { this.model.value = this.model.value.slice(0, -n); this.model.version++; this.fire({ changes: [{ text: '', range: {}, rangeLength: n }], ...extra }); },
        fire(e) { contentL.forEach(f => f(e)); },
        getOption(id) { return this.options.quickSuggestions; },
        updateOptions: noUpdate ? undefined : function (opts) {
          this.updates.push(opts);
          if (opts.quickSuggestions) { const q = opts.quickSuggestions; this.options.quickSuggestions = { other: normalize(q.other), comments: normalize(q.comments), strings: normalize(q.strings) }; }
        },
        getModel() { return this.disposed ? null : this.model; }, getContainerDomNode() { return node; },
        onDidChangeModelContent: (f) => contentL.push(f), onDidChangeModel: (f) => modelL.push(f),
        revealLineInCenter() {}, setPosition() {}, focus() {},
        setText(t) { this.model.value = t; this.model.version++; contentL.forEach(f => f()); },
        swap(t, lang) { this.model = mkModel(t, lang); modelL.forEach(f => f()); },
        dispose() { this.disposed = true; } };
      editors.push(ed); createListeners.forEach(f => f(ed));
      return ed;
    },
    markersOf: (ed) => markers.get(ed.model) || [],
    button: (attrs, text = '', inner = null, parent = body) => { const b = new FNode('button', attrs, text); if (inner) b.appendChild(new FNode('span', inner)); parent.appendChild(b); b._dispatch = (n, s) => page.dispatch(n, s); return b; },
    dialog: () => { const d = new FNode('div', { role: 'dialog' }); body.appendChild(d); return d; },
    toast: () => document.getElementById('pllint-toast'),
    stop: () => timers.forEach(t => { clearTimeout(t); clearInterval(t); }) };
  return page;
}

const BAD = 'BEGIN\n  v := 1;\nEND;';                // an undeclared variable: a red error from the local rules
const GOOD = 'DECLARE\n  v NUMBER;\nBEGIN\n  v := 1;\nEND;';
const RUN_PAGE = { class: 'a-Button a-Button--noLabel' };      // an icon-only button: no text at all
const ICON = { class: 'a-Icon icon-run-page', 'aria-hidden': 'true' };
async function withPage(opts, fn) { const p = makePage(opts); try { await fn(p); } finally { p.stop(); } }

test('an editor created after the page loaded is checked (Page Designer creates editors on demand)', () => withPage({}, async (p) => {
  await sleep(30);
  const ed = p.editor(BAD); await sleep(60);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable' && m.severity === 8));
}));

test('an editor that appears later, with no creation event, is found by the periodic look', () => withPage({ creationEvent: false }, async (p) => {
  await sleep(50);                                   // the first look (right at load) found nothing
  const ed = p.editor(BAD);
  assert.strictEqual(p.markersOf(ed).length, 0, 'not seen yet');
  await sleep(700);                                  // the page looks again every 500 ms
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'));
}));

test('Monaco finishing its loading after page.js: the editors are found once it is there', () => withPage({ monacoAfter: 200 }, async (p) => {
  const ed = p.editor(BAD);
  await sleep(100);
  assert.strictEqual(p.markersOf(ed).length, 0, 'Monaco is not loaded yet');
  await sleep(700);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'));
}));

test('Page Designer: a JavaScript editor is not checked, and never blocks', () => withPage({}, async (p) => {
  const js = p.editor(BAD, { language: 'javascript' });
  const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual(p.markersOf(js).length, 0);       // (arrays come from the sandbox: compare values, not identity)
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('on an ORDS handler or SQL Workshop page every editor is checked, whatever its language id', () => withPage({ href: 'https://x.example.com/ords/r/apex/rest/resource-handler?s=1' }, async (p) => {
  const ed = p.editor(BAD, { language: 'plaintext' }); await sleep(60);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'));
}));

test('an editor reused for another property (new model) is checked again', () => withPage({}, async (p) => {
  const ed = p.editor(GOOD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, false);
  ed.swap(BAD, 'plsql'); await sleep(60);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'));
  assert.strictEqual((await p.dispatch(run)).prevented, true);
}));

test('swapped to a JavaScript model: the errors of the previous code are forgotten', () => withPage({}, async (p) => {
  const ed = p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
  ed.swap('var a = 1;', 'javascript'); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('an editor that was removed from the page (dialog closed) no longer blocks', () => withPage({}, async (p) => {
  const dlg = p.dialog(); const ed = p.editor(BAD, { container: dlg }); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
  dlg.remove();                                      // the dialog is gone, the editor object is not disposed
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('a disposed editor no longer blocks', () => withPage({}, async (p) => {
  const ed = p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  ed.dispose();
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('"Run Page" (an icon, no text) is blocked while an editor has an error; Shift + click forces', () => withPage({}, async (p) => {
  const ed = p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  const ev = await p.dispatch(run);
  assert.strictEqual(ev.prevented, true);
  assert.strictEqual(run.replayed, 0);
  assert.ok(/error\(s\) to fix/.test(run.title), 'the button is dimmed with a tooltip');
  assert.strictEqual((await p.dispatch(run, true)).prevented, false);
}));

test('"Run Page": the message is shown, with the line and the help, and the cursor goes to the error', () => withPage({}, async (p) => {
  p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  await p.dispatch(run);
  const t = p.toast();
  assert.ok(t, 'a message box is shown');
  assert.match(t.textContent, /Line 2: .*"v" is not declared/);
  assert.match(t.textContent, /Shift \+ click/);
}));

test('"Run Page": clean code is not blocked', () => withPage({}, async (p) => {
  p.editor(GOOD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('"Run Page": fixing the error and clicking at once replays the click', () => withPage({}, async (p) => {
  const ed = p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  ed.setText(GOOD);                                  // the analysis (500 ms debounce) has not run yet
  const ev = await p.dispatch(run);
  assert.strictEqual(ev.prevented, true);
  assert.strictEqual(run.replayed, 1, 'the original click is replayed once the analysis is clean');
  assert.strictEqual(p.toast(), null);
}));

test('"Run Page" recognised by its title when the icon class is different, even after the tooltip was replaced', () => withPage({}, async (p) => {
  p.editor(BAD); const run = p.button({ title: 'Run Page', class: 'a-Button' }, '', { class: 'fa fa-play' }); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
  assert.ok(/error\(s\) to fix/.test(run.title));
  assert.strictEqual((await p.dispatch(run)).prevented, true, 'still recognised once its title became our tooltip');
}));

test('the tooltip goes back to the original title when the errors are gone', () => withPage({}, async (p) => {
  const ed = p.editor(BAD); const run = p.button({ title: 'Run Page' }, '', ICON); await sleep(60);
  await p.dispatch(run);
  ed.setText(GOOD); await sleep(700);
  assert.strictEqual(run.title, 'Run Page');
  assert.strictEqual(run.style.opacity, '');
}));

test('"OK" is blocked by the editor of ITS dialog, and only that one', () => withPage({}, async (p) => {
  const a = p.dialog(), b = p.dialog();
  p.editor(BAD, { container: a });
  const okA = p.button({}, 'OK', null, a), okB = p.button({}, 'OK', null, b); await sleep(60);
  assert.strictEqual((await p.dispatch(okA)).prevented, true);
  assert.strictEqual((await p.dispatch(okB)).prevented, false, 'another dialog\'s OK is not concerned');
}));

test('"OK" outside any dialog is never guarded', () => withPage({}, async (p) => {
  p.editor(BAD); const ok = p.button({}, ' OK ', null); await sleep(60);
  assert.strictEqual((await p.dispatch(ok)).prevented, false);
}));

test('"OK" of a dialog whose editor is clean passes', () => withPage({}, async (p) => {
  const d = p.dialog(); p.editor(GOOD, { container: d }); const ok = p.button({}, 'OK', null, d); await sleep(60);
  assert.strictEqual((await p.dispatch(ok)).prevented, false);
}));

test('a jQuery UI dialog ("ui-dialog" class) is recognised too', () => withPage({}, async (p) => {
  const d = new FNode('div', { class: 'ui-dialog ui-widget' }); p.body.appendChild(d);
  p.editor(BAD, { container: d }); const ok = p.button({}, 'OK', null, d); await sleep(60);
  assert.strictEqual((await p.dispatch(ok)).prevented, true);
}));

test('"Cancel" is never guarded', () => withPage({}, async (p) => {
  const d = p.dialog(); p.editor(BAD, { container: d }); const cancel = p.button({}, 'Cancel', null, d); await sleep(60);
  assert.strictEqual((await p.dispatch(cancel)).prevented, false);
}));

test('in an iframe, "OK" is guarded by the editors of that frame', () => withPage({ href: 'https://x.example.com/ords/r/apex/app-builder/code-dialog?s=1', topHref: 'https://x.example.com/ords/r/apex/app-builder/page-designer?s=1' }, async (p) => {
  p.editor(BAD); const ok = p.button({}, 'OK'); await sleep(60);
  assert.strictEqual((await p.dispatch(ok)).prevented, true);
}));

test('an iframe whose own address says nothing, inside another page, guards nothing', () => withPage({ href: 'https://x.example.com/ords/r/apex/app-builder/code-dialog?s=1', topHref: 'https://x.example.com/ords/r/apex/app-builder/home?s=1' }, async (p) => {
  p.editor(BAD); const ok = p.button({}, 'OK'); await sleep(60);
  assert.strictEqual((await p.dispatch(ok)).prevented, false);
}));

test('clicking while the Oracle check is still running waits for it, then blocks', () => withPage({ delay: 120, server: (code) => /zzz/.test(code)
  ? { status: 'ERROR', message: "ORA-06550: line 2, column 3:\nPLS-00201: identifier 'ZZZ' must be declared" } : { status: 'OK' } }, async (p) => {
  const ed = p.editor('BEGIN\n  zzz;\nEND;'); const run = p.button(RUN_PAGE, '', ICON);
  await sleep(10);                                   // the first analysis is waiting for the server
  const ev = await p.dispatch(run);
  assert.strictEqual(ev.prevented, true);
  assert.match(p.toast().textContent, /Oracle: .*must be declared/);
}));

test('the message is text, never HTML (error texts come from Oracle)', () => withPage({ server: () => ({ status: 'ERROR',
  message: 'ORA-06550: line 2, column 3:\nPLS-00201: identifier \'<img src=x onerror=alert(1)>\' must be declared' }) }, async (p) => {
  p.editor('BEGIN\n  q;\nEND;'); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  await p.dispatch(run);
  const t = p.toast();
  assert.ok(t.textContent.includes('<img src=x onerror=alert(1)>'), 'the markup is shown as plain text');
  assert.ok(t.children.every(c => c.tagName === 'DIV' && c.children.length === 0), 'no element was created from the error text');
}));

test('Oracle complaining about APEX-substituted code (&ITEM.) is only an info, and does not block', () => withPage({ server: () => ({ status: 'ERROR',
  message: 'ORA-06550: line 1, column 20:\nPLS-00103: Encountered the symbol "&"' }) }, async (p) => {
  const ed = p.editor("BEGIN\n  NULL;\nEND; -- uses '&P1_NAME.'\nBEGIN :x := '&P1_NAME.'; END;"); const run = p.button(RUN_PAGE, '', ICON); await sleep(80);
  assert.ok(p.markersOf(ed).some(m => m.code === 'oracle-uncertain-context' && m.severity === 2));
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('a function body ("RETURN value" in an anonymous block) is only an info', () => withPage({ server: () => ({ status: 'ERROR',
  message: 'ORA-06550: line 3, column 3:\nPLS-00372: In a procedure, RETURN statement cannot contain an expression' }) }, async (p) => {
  const ed = p.editor("DECLARE\n  v NUMBER := 1;\nBEGIN\n  RETURN v;\nEND;"); const run = p.button(RUN_PAGE, '', ICON); await sleep(80);
  assert.ok(p.markersOf(ed).some(m => m.code === 'oracle-uncertain-context'));
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('the options can switch the blocking off, and add their own button labels', () => withPage({}, async (p) => {
  p.editor(BAD); const run = p.button(RUN_PAGE, '', ICON); const save = p.button({}, 'Save Page'); await sleep(60);
  assert.strictEqual((await p.dispatch(save)).prevented, false);                              // an unknown label
  p.config({ blocking: { enabled: true, labels: ['Save Page'] } });
  assert.strictEqual((await p.dispatch(save)).prevented, true);                               // added in the options: guarded like the others
  p.config({ blocking: { enabled: false, labels: [] } });
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

test('REST handler page: "Apply Changes" is guarded, "Run" is not', () => withPage({ href: 'https://x.example.com/ords/r/apex/rest/resource-handler?s=1' }, async (p) => {
  p.editor(BAD); const apply = p.button({}, 'Apply Changes'), run = p.button({}, 'Run'); await sleep(60);
  assert.strictEqual((await p.dispatch(apply)).prevented, true);
  assert.strictEqual((await p.dispatch(run)).prevented, false);
  assert.strictEqual(p.toast(), null, 'the APEX message area (or an alert) is used there, not our message box');
}));

test('SQL Workshop page: "Run" and "Save and Compile" are guarded', () => withPage({ href: 'https://x.example.com/ords/r/apex/sql-workshop/sql-commands/x' }, async (p) => {
  p.editor(BAD); const run = p.button({}, 'Run'), sac = p.button({}, 'Save and Compile'), apply = p.button({}, 'Apply Changes'); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
  assert.strictEqual((await p.dispatch(sac)).prevented, true);
  assert.strictEqual((await p.dispatch(apply)).prevented, false);
}));

test('a page that is none of those: editors are still checked (SQL only), nothing is blocked', () => withPage({ href: 'https://x.example.com/ords/r/apex/app-builder/home' }, async (p) => {
  const ed = p.editor(BAD); const run = p.button({}, 'Run'); await sleep(60);
  assert.ok(p.markersOf(ed).length > 0);
  assert.strictEqual((await p.dispatch(run)).prevented, false);
}));

const DET = { table: 'DET_INVENTAIRE', type: 'TABLE', columns: [
  { n: 'ID', t: 'NUMBER', p: 10, s: 0, nn: true, i: true, c: 'The identifier' },
  { n: 'NOM', t: 'VARCHAR2', l: 50, u: 'C' },
  { n: 'DATE_EXP', t: 'DATE', nn: true },
  { n: 'Mixed Case', t: 'NUMBER' }], indexes: [] };
const detServer = (extra = {}) => Object.assign({ schema: (table) => (table === 'DET_INVENTAIRE' ? { found: true, table: DET } : { found: false, installed: true }) }, extra);

test('completion: the provider is registered once per checked language, and not for a JavaScript editor', () => withPage(detServer(), async (p) => {
  p.editor('select 1', { language: 'plsql' }); p.editor('select 2', { language: 'plsql' }); p.editor('select 3', { language: 'sql' });
  p.editor('var a = 1;', { language: 'javascript' });
  await sleep(40);
  assert.deepStrictEqual(plain([...p.registrations].sort()), ['plsql', 'sql']);
}));

test('completion: on an ORDS handler page every language is checked', () => withPage(detServer({ href: 'https://x.example.com/ords/r/apex/rest/resource-handler?s=1' }), async (p) => {
  p.editor('select 1', { language: 'plaintext' }); await sleep(40);
  assert.deepStrictEqual(plain(p.registrations), ['plaintext']);
}));

test('completion: the reported case suggests the columns of the table, in the table\'s order, with their type', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const s = await p.complete(ed, 'select di.| from det_inventaire di');
  assert.deepStrictEqual(s.map(x => x.label), ['ID', 'NOM', 'DATE_EXP', 'Mixed Case']);
  assert.deepStrictEqual(s.map(x => x.detail), ['NUMBER(10) NOT NULL IDENTITY', 'VARCHAR2(50 CHAR)', 'DATE NOT NULL', 'NUMBER']);
  assert.strictEqual(s[0].documentation, 'The identifier');
  assert.strictEqual(s[1].documentation, undefined);
  assert.ok(s.every(x => x.kind === 3), 'columns (Field)');
  assert.deepStrictEqual(s.map(x => x.sortText), ['00000', '00001', '00002', '00003']);
  assert.deepStrictEqual(p.requests, ['DET_INVENTAIRE'], 'only the table the alias stands for is asked');
}));

test('completion: the text inserted follows the case typed, and quotes the names that need it', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const lower = await p.complete(ed, 'select di.| from det_inventaire di');
  assert.deepStrictEqual(lower.map(x => x.insertText), ['id', 'nom', 'date_exp', '"Mixed Case"']);
  const upper = await p.complete(ed, 'select DI.| from det_inventaire DI');
  assert.deepStrictEqual(upper.map(x => x.insertText), ['ID', 'NOM', 'DATE_EXP', '"Mixed Case"']);
}));

test('completion: what is already typed after the dot is replaced, not added to', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const s = await p.complete(ed, 'select di.da| from det_inventaire di');
  assert.deepStrictEqual([s[0].range.startColumn, s[0].range.endColumn, s[0].range.startLineNumber], [11, 13, 1]);
  assert.strictEqual(s[0].filterText, 'ID');
}));

test('completion: a table is asked once, then served from the cache (also an unknown table)', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  await p.complete(ed, 'select di.| from det_inventaire di');
  await p.complete(ed, 'select di.| from det_inventaire di where di.id = 1');
  await p.complete(ed, 'select x.| from unknown_t x'); await p.complete(ed, 'select x.| from unknown_t x');
  assert.deepStrictEqual(p.requests, ['DET_INVENTAIRE', 'UNKNOWN_T']);
}));

test('completion: nothing is asked when the qualifier cannot be tied to a table', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  for (const code of ['select z.| from det_inventaire di', 'select x.| from (select 1 a from dual) x', "select 'di.|' from det_inventaire di", 'select di| from det_inventaire di', 'select e.| from hr.employees e']) {
    assert.deepStrictEqual(await p.complete(ed, code), [], code);
  }
  assert.deepStrictEqual(p.requests, []);
}));

test('completion: an unknown table gives nothing', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select u.| from nope u'), []);
}));

test('completion: a server where the schema part is not installed is left alone for a while', () => withPage({ schema: () => ({ found: false, installed: false }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select a.| from t1 a'), []);
  assert.deepStrictEqual(await p.complete(ed, 'select b.| from t2 b'), []);
  assert.deepStrictEqual(await p.complete(ed, 'select c.| from t1 c'), []);
  assert.deepStrictEqual(p.requests, ['T1'], 'one request, then silence');
}));

test('completion: a server that does not answer is left alone for a moment, and nothing breaks', () => withPage({ schemaDown: true }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select a.| from t1 a'), []);
  assert.deepStrictEqual(await p.complete(ed, 'select b.| from t2 b'), []);
  assert.deepStrictEqual(p.requests, ['T1']);
}));

test('completion: an answer of the wrong shape gives nothing, and no error is even raised', () => withPage({ schema: () => ({ found: true, table: { table: 'T' } }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select a.| from t a'), []);
  assert.ok(!p.logs.some(l => /completion failed/.test(l)), 'the shape is checked, not caught afterwards');
}));

test('completion: a model that is not SQL (the editor was reused for JavaScript) gets nothing, even where a table could be resolved', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  ed.model.lang = 'javascript';
  ed.model.value = 'select di. from det_inventaire di';
  const r = await p.providers.get('sql').provideCompletionItems(ed.model, { lineNumber: 1, column: 11 });
  assert.deepStrictEqual(plain(r.suggestions), []);
  assert.deepStrictEqual(p.requests, [], 'and nothing is asked');
  ed.model.lang = 'sql';                                   // the same text, in SQL: suggestions
  const again = await p.providers.get('sql').provideCompletionItems(ed.model, { lineNumber: 1, column: 11 });
  assert.strictEqual(again.suggestions.length, 4);
}));

test('completion: an error inside the provider never reaches the editor', () => withPage(detServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  ed.model.getValue = () => { throw new Error('boom'); };
  const r = await p.providers.get('sql').provideCompletionItems(ed.model, { lineNumber: 1, column: 1 });
  assert.deepStrictEqual(plain(r.suggestions), []);
}));


test('completion: it works in a Page Designer code editor too, and with the type rules and blocking unchanged', () => withPage(detServer(), async (p) => {
  const ed = p.editor(BAD, { language: 'plsql' }); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
  const s = await p.complete(ed, 'select di.| from det_inventaire di');
  assert.strictEqual(s.length, 4);
}));

const QS = (ed) => plain(ed.options.quickSuggestions);
const APEX_OFF = { other: 'off', comments: 'off', strings: 'off' };

test('suggestions while typing: a SQL editor that APEX left on "off" is turned on, never for strings or comments', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(30);
  assert.deepStrictEqual(QS(ed), { other: 'on', comments: 'off', strings: 'off' });
  assert.strictEqual(ed.updates.length, 1);
}));

test('suggestions while typing: an editor that already opens the list by itself is left alone', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql', quick: { other: 'on', comments: 'on', strings: 'on' } }); await sleep(30);
  assert.strictEqual(ed.updates.length, 0, 'not touched');
  assert.deepStrictEqual(QS(ed), { other: 'on', comments: 'on', strings: 'on' });
}));

test('suggestions while typing: a JavaScript, CSS or HTML editor is not touched', () => withPage({}, async (p) => {
  for (const language of ['javascript', 'css', 'html', 'json', 'plaintext']) {
    const ed = p.editor('x', { language });
    assert.strictEqual(ed.updates.length, 0, language);
    assert.deepStrictEqual(QS(ed), APEX_OFF, language);
  }
}));

test('suggestions while typing: on an ORDS handler page every editor is SQL / PL/SQL, whatever its language id', () => withPage({ href: 'https://x.example.com/ords/r/apex/rest/resource-handler?s=1' }, async (p) => {
  const ed = p.editor('select 1', { language: 'plaintext' }); await sleep(30);
  assert.strictEqual(QS(ed).other, 'on');
}));

test('suggestions while typing: the setting off leaves the editor as APEX had it, and switching it off puts it back', () => withPage({}, async (p) => {
  p.config({ suggest: { whileTyping: false } });
  const a = p.editor('select 1', { language: 'sql' }); await sleep(30);
  assert.deepStrictEqual(QS(a), APEX_OFF, 'never touched while the setting is off');
  assert.strictEqual(a.updates.length, 0);

  p.config({ suggest: { whileTyping: true } });
  assert.strictEqual(QS(a).other, 'on', 'switched on');
  p.config({ suggest: { whileTyping: false } });
  assert.deepStrictEqual(QS(a), APEX_OFF, 'exactly what APEX had');
  p.config({ suggest: { whileTyping: true } });
  assert.strictEqual(QS(a).other, 'on', 'and on again');
}));

test('suggestions while typing: what APEX had is restored exactly, whatever it was ("inline", partial)', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql', quick: { other: 'inline', comments: 'off', strings: 'inline' } }); await sleep(30);
  assert.strictEqual(QS(ed).other, 'on');
  p.config({ suggest: { whileTyping: false } });
  assert.deepStrictEqual(QS(ed), { other: 'inline', comments: 'off', strings: 'inline' });
}));

test('suggestions while typing: an editor reused for JavaScript is put back, and for SQL again it is turned on again', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(30);
  assert.strictEqual(QS(ed).other, 'on');
  ed.swap('var a = 1;', 'javascript'); await sleep(40);
  assert.deepStrictEqual(QS(ed), APEX_OFF);
  ed.swap('select 2', 'plsql'); await sleep(40);
  assert.strictEqual(QS(ed).other, 'on');
}));

test('suggestions while typing: if APEX turns the option off again, the periodic look turns it on again', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(30);
  ed.options.quickSuggestions = { ...APEX_OFF };                    // APEX resets its options
  await sleep(650);
  assert.strictEqual(QS(ed).other, 'on');
}));

test('suggestions while typing: nothing breaks on an editor without updateOptions, or a Monaco without the option ids', () => withPage({}, async (p) => {
  const a = p.editor('select 1', { language: 'sql', noUpdate: true }); await sleep(30);
  assert.strictEqual(a.updates.length, 0);
}));

test('suggestions while typing: an older Monaco that cannot read the option still gets it turned on (it cannot be restored)', () => withPage({ noEditorOption: true }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(30);
  assert.strictEqual(QS(ed).other, 'on');
  p.config({ suggest: { whileTyping: false } });
  assert.strictEqual(QS(ed).other, 'on', 'nothing to restore it from: it is left, not guessed');
}));

test('suggestions while typing: a failure of Monaco never reaches the page', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql', quick: { other: 'on', comments: 'off', strings: 'off' } }); await sleep(30);
  ed.getOption = () => { throw new Error('boom'); };
  ed.updateOptions = () => { throw new Error('boom'); };
  await sleep(650);                                                  // the periodic look runs: no exception, the page goes on
  const next = p.editor('select 3', { language: 'sql' }); await sleep(30);
  assert.strictEqual(QS(next).other, 'on', 'the page keeps working: the next editor is handled normally');
  assert.ok(p.logs.some(l => /could not set the editor's suggestion option/.test(l)), 'the failure was recorded, not thrown');
}));

test('suggestions while typing: a disposed editor is left alone', () => withPage({}, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(30);
  ed.dispose(); const n = ed.updates.length;
  p.config({ suggest: { whileTyping: false } }); await sleep(650);
  assert.strictEqual(ed.updates.length, n);
}));

test('suggestions while typing: it does not change what the blocking or the checks do', () => withPage({}, async (p) => {
  const ed = p.editor(BAD, { language: 'plsql' }); const run = p.button(RUN_PAGE, '', ICON); await sleep(60); await sleep(30);
  assert.strictEqual(QS(ed).other, 'on');
  assert.strictEqual((await p.dispatch(run)).prevented, true);
}));

// A list opened BY HAND (editor.action.triggerSuggest without { auto: true }) that finds nothing FREEZES on "No suggestions." and is not
// asked again while the next letters are typed (Monaco, suggestModel._onNewContext: "freeze when IntelliSense was manually requested").
// APEX's provider has nothing to offer for an empty word, so asking right after "from " broke the suggestions of the letters that follow.
const typeText = (ed, text) => { for (const ch of text) ed.type(ch); };

test('no manual list request: typing "from ", "join ", "insert into ", "update " never calls the editor\'s trigger command', () => withPage({}, async (p) => {
  for (const code of ['select * from ', 'select * from t a join ', 'insert into ', 'merge into ', 'update ', 'delete from ', 'select * from\n']) {
    const ed = p.editor('', { language: 'sql' }); await sleep(30);
    typeText(ed, code); await sleep(80);
    assert.strictEqual(ed.triggers.length, 0, JSON.stringify(code));
  }
}));

test('backspace: the list is asked for again (AUTOMATIC request) where a table or an alias column is expected, and nowhere else', () => withPage({}, async (p) => {
  const reopened = async (code, n, extra) => {
    const ed = p.editor(code, { language: 'sql' }); await sleep(30);
    ed.backspace(n, extra); await sleep(200);
    return ed.triggers;
  };
  const AUTO = [{ source: 'pllint', id: 'editor.action.triggerSuggest', args: { auto: true } }];
  const seen = (t) => plain(t.map(x => ({ source: x.source, id: x.id, args: x.args })));
  assert.deepStrictEqual(seen(await reopened('select * from c', 1)), AUTO, 'back to "from |"');
  assert.deepStrictEqual(seen(await reopened('select * from t a join cu', 2)), AUTO, 'back to "join |"');
  assert.deepStrictEqual(seen(await reopened('select * from t a where a.na', 1)), AUTO, 'a.n|');
  assert.deepStrictEqual(seen(await reopened('select * from t a where a.x', 1)), AUTO, 'a.|');
  assert.strictEqual((await reopened('select * from t where b', 1)).length, 0, 'plain word, nothing to offer');
  assert.strictEqual((await reopened('select * fro', 1)).length, 0);
  assert.strictEqual((await reopened('select * from c', 1, { isUndoing: true })).length, 0, 'undo');
  assert.strictEqual((await reopened('select * from c', 1, { isRedoing: true })).length, 0, 'redo');
  assert.strictEqual((await reopened("select 'a from c", 1)).length, 0, 'inside a string');
}));

test('backspace: nothing when the setting is off, the editor has no focus or is not SQL, or when something is typed right after', () => withPage({}, async (p) => {
  const ed = p.editor('select * from c', { language: 'sql' }); await sleep(30);
  ed.focused = false; ed.backspace(1); await sleep(200);
  assert.strictEqual(ed.triggers.length, 0, 'no focus');
  ed.focused = true; ed.backspace(1); ed.type('x'); await sleep(200);
  assert.strictEqual(ed.triggers.length, 0, 'typed right after: the timer is cancelled');
  ed.type(' '); await sleep(200);
  assert.strictEqual(ed.triggers.length, 0, 'typing never reopens the list by itself');
  const rep = p.editor('select * from ', { language: 'sql' }); await sleep(30);
  rep.fire({ changes: [{ text: 'x', range: {}, rangeLength: 3 }] }); await sleep(200);
  assert.strictEqual(rep.triggers.length, 0, 'a replacement is not a deletion');
  p.config({ suggest: { whileTyping: false } });
  const off = p.editor('select * from c', { language: 'sql' }); await sleep(30);
  off.backspace(1); await sleep(200);
  assert.strictEqual(off.triggers.length, 0, 'setting switched off');
  p.config({ suggest: { whileTyping: true } });
  const js = p.editor('from c', { language: 'javascript' }); await sleep(30);
  js.backspace(1); await sleep(200);
  assert.strictEqual(js.triggers.length, 0, 'not an SQL editor');
  const none = p.editor('select * from c', { language: 'sql', noTrigger: true }); await sleep(30);
  none.backspace(1); await sleep(200);
}));

test('no manual list request, whatever the setting or the language', () => withPage({}, async (p) => {
  const js = p.editor('', { language: 'javascript' }), sql = p.editor('', { language: 'plsql' }); await sleep(30);
  typeText(js, 'a from '); typeText(sql, 'select * from ');
  p.config({ suggest: { whileTyping: false } }); typeText(sql, 'x join '); await sleep(80);
  assert.strictEqual(js.triggers.length + sql.triggers.length, 0);
}));

test('suggestions while typing: the console tells what the editor has (turned on, or already on), once per editor', () => withPage({}, async (p) => {
  const off = p.editor('select 1', { language: 'sql' }); await sleep(30);
  assert.ok(p.logs.some(l => /suggestions while typing: on \(APEX had them off: .*"other":"off"/.test(l)), 'turned on: it says what APEX had');
  const on = p.editor('select 2', { language: 'sql', quick: { other: 'on', comments: 'off', strings: 'off' } }); await sleep(30);
  const already = p.logs.filter(l => /nothing to change, the editor already has them \(quickSuggestions: .*"other":"on"/.test(l));
  assert.strictEqual(already.length, 1, 'already on: it says so, once');
  await sleep(650);                                         // the periodic look must not repeat it
  assert.strictEqual(p.logs.filter(l => /nothing to change/.test(l)).length, 1);
}));

const TABLES = [{ n: 'DET_INVENTAIRE', t: 'T' }, { n: 'DEMO_PRODUCTS', t: 'T' }, { n: 'V_STOCK', t: 'V' }, { n: 'Mixed Case', t: 'T' }];
const tablesServer = (extra = {}) => Object.assign({ tables: () => ({ found: true, tables: TABLES }) }, extra);
const SPACE = { triggerKind: 1, triggerCharacter: ' ' };
const INVOKE = { triggerKind: 0 };

test('tables: the provider fires on the dot (columns) and on the space (tables)', () => withPage(detServer(), async (p) => {
  p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(plain(p.providers.get('sql').triggerCharacters), ['.', ' ']);
}));

test('tables: right after "from ", the tables and views of the schema, with their kind', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const s = await p.complete(ed, 'select * from |', SPACE);
  assert.deepStrictEqual(s.map(x => x.label), ['DET_INVENTAIRE', 'DEMO_PRODUCTS', 'V_STOCK', 'Mixed Case']);
  assert.deepStrictEqual(s.map(x => x.detail), ['TABLE', 'TABLE', 'VIEW', 'TABLE']);
  assert.deepStrictEqual(s.map(x => x.kind), [5, 5, 7, 5], 'tables are classes, views are interfaces');
  assert.ok(s.every(x => x.range.startColumn === x.range.endColumn && x.range.startLineNumber === 1), 'nothing typed yet: an empty range to fill');
}));

test('tables: the case follows the keyword the user wrote, and a name that needs quotes is quoted', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const lower = await p.complete(ed, 'select * from |', SPACE);
  assert.deepStrictEqual(lower.map(x => x.insertText), ['det_inventaire', 'demo_products', 'v_stock', '"Mixed Case"']);
  const upper = await p.complete(ed, 'SELECT * FROM |', SPACE);
  assert.deepStrictEqual(upper.map(x => x.insertText), ['DET_INVENTAIRE', 'DEMO_PRODUCTS', 'V_STOCK', '"Mixed Case"']);
}));

test('tables: after join, delete from, insert into, merge into, update, and on the next line', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  for (const code of ['select * from t a join |', 'delete from |', 'insert into |', 'merge into |', 'update |', 'select *\n  from\n  |', 'begin\n  update |']) {
    assert.strictEqual((await p.complete(ed, code, SPACE)).length, 4, JSON.stringify(code));
  }
}));

test('tables: nothing after other keywords, after a table name, for EXTRACT(.. FROM ..), FOR UPDATE, or in a string or comment', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  for (const code of ['select |', 'select * from t where |', 'select * from t |', 'select a into |', 'select extract(year from |', 'select * from t for update |',
    "select ' from |", '/* from |', '-- from |', 'insert into t (a) values |']) {
    assert.deepStrictEqual(await p.complete(ed, code, SPACE), [], JSON.stringify(code));
  }
  assert.deepStrictEqual(p.tableCalls, 0, 'and the server was never asked for those');
}));

test('tables: Ctrl+Space and typed words are left to APEX (no table is ever shown twice)', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select * from |', INVOKE), []);            // Ctrl+Space, or a typed word
  assert.deepStrictEqual(await p.complete(ed, 'select * from de|', INVOKE), []);
  assert.deepStrictEqual(await p.complete(ed, 'select * from |'), [], 'no context at all');
  assert.deepStrictEqual(p.tableCalls, 0);
}));

test('tables: the dot still gives the columns of the table, whatever the trigger', () => withPage(Object.assign(detServer(), tablesServer()), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const byDot = await p.complete(ed, 'select di.| from det_inventaire di', { triggerKind: 1, triggerCharacter: '.' });
  assert.deepStrictEqual(byDot.map(x => x.label), ['ID', 'NOM', 'DATE_EXP', 'Mixed Case']);
  assert.strictEqual((await p.complete(ed, 'select di.| from det_inventaire di', INVOKE)).length, 4);
}));

test('tables: the list is asked once and kept (also across editors)', () => withPage(tablesServer(), async (p) => {
  const a = p.editor('select 1', { language: 'sql' }), b = p.editor('select 2', { language: 'plsql' }); await sleep(40);
  await p.complete(a, 'select * from |', SPACE); await p.complete(a, 'select * from t join |', SPACE); await p.complete(b, 'update |', SPACE);
  assert.strictEqual(p.tableCalls, 1);
}));

test('tables: the setting off, or a model that is not SQL: nothing, and nothing is asked', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  ed.model.lang = 'javascript';                                         // the editor was reused for JavaScript: the SQL provider is still called by Monaco
  ed.model.value = 'select * from '; ed.model.version++;
  const r = await p.providers.get('sql').provideCompletionItems(ed.model, { lineNumber: 1, column: 15 }, SPACE);
  assert.deepStrictEqual(plain(r.suggestions), []);
  ed.model.lang = 'sql';
  p.config({ suggest: { whileTyping: false } });
  assert.deepStrictEqual(await p.complete(ed, 'select * from |', SPACE), []);
  assert.strictEqual(p.tableCalls, 0);
  p.config({ suggest: { whileTyping: true } });
  assert.strictEqual((await p.complete(ed, 'select * from |', SPACE)).length, 4, 'and on again');
}));

test('tables: the install script not run again (ORDS 404): nothing, and the server is left alone for a while', () => withPage({ tables: () => ({ found: false, installed: false }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select * from |', SPACE), []);
  assert.deepStrictEqual(await p.complete(ed, 'update |', SPACE), []);
  assert.strictEqual(p.tableCalls, 1, 'one request, then silence');
}));

test('tables: a server that does not answer: nothing, a pause, and nothing breaks', () => withPage({ tablesDown: true }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select * from |', SPACE), []);
  assert.deepStrictEqual(await p.complete(ed, 'update |', SPACE), []);
  assert.strictEqual(p.tableCalls, 1);
  assert.ok(!p.logs.some(l => /completion failed/.test(l)), 'a normal failure is not an exception');
}));

test('tables: an answer of the wrong shape gives nothing, and entries that are not names are dropped', () => withPage({ tables: () => ({ found: true, tables: null }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select * from |', SPACE), []);
  assert.ok(!p.logs.some(l => /completion failed/.test(l)));
}));

test('tables: invalid entries are dropped (no name, a name that is not text, one that is too long) and the list is capped', () => withPage({ tables: () => ({ found: true, tables:
  [{ n: 'GOOD', t: 'T' }, null, {}, { n: 42 }, { n: '' }, { n: 'x'.repeat(129) }, 'TEXT', ...Array.from({ length: 6000 }, (_, i) => ({ n: 'T' + i, t: 'T' }))] }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  const s = await p.complete(ed, 'select * from |', SPACE);
  assert.strictEqual(s[0].label, 'GOOD');
  assert.strictEqual(s.length, 5000, 'capped, the invalid entries first removed');
  assert.ok(s.every(x => typeof x.label === 'string' && x.label.length <= 128));
}));

test('tables: the columns and the tables are independent (one can be missing while the other works)', () => withPage({ schema: () => ({ found: false, installed: false }), tables: () => ({ found: true, tables: TABLES }) }, async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  assert.deepStrictEqual(await p.complete(ed, 'select a.| from t a', { triggerKind: 1, triggerCharacter: '.' }), [], 'columns: not installed');
  assert.strictEqual((await p.complete(ed, 'select * from |', SPACE)).length, 4, 'the tables still work');
}));

test('tables: it works in a Page Designer code editor, and the checks and the blocking go on', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor(BAD, { language: 'plsql' }); const run = p.button(RUN_PAGE, '', ICON); await sleep(60);
  assert.strictEqual((await p.complete(ed, 'select * from |', SPACE)).length, 4);
  ed.model.value = BAD; ed.model.version++; ed.fire(); await sleep(700);
  assert.strictEqual((await p.dispatch(run)).prevented, true);
}));

test('tables: an error inside the provider never reaches the editor', () => withPage(tablesServer(), async (p) => {
  const ed = p.editor('select 1', { language: 'sql' }); await sleep(40);
  ed.model.getValueInRange = () => { throw new Error('boom'); };
  const r = await p.providers.get('sql').provideCompletionItems(ed.model, { lineNumber: 1, column: 1 }, SPACE);
  assert.deepStrictEqual(plain(r.suggestions), []);
  assert.ok(p.logs.some(l => /completion failed/.test(l)));
}));

// ---------------- the rules on columns, in the editor ----------------
const CLI = { table: 'CLI', type: 'TABLE', tr: false, columns: [
  { n: 'ID', t: 'NUMBER', p: 10, s: 0, nn: true }, { n: 'NOM', t: 'VARCHAR2', l: 5, u: 'C', nn: true }, { n: 'CODE', t: 'VARCHAR2', l: 10 }],
  indexes: [{ n: 'IX_NOM', cols: ['NOM'] }] };
const cliServer = (extra = {}) => Object.assign({ schema: (t) => (t === 'CLI' ? { found: true, table: CLI } : { found: false, installed: true }) }, extra);
const TOO_LONG = "INSERT INTO cli (id, nom) VALUES (1, 'abcdefg')";
const columnMarkers = (p, ed) => p.markersOf(ed).filter(m => /^(column-|not-null-|insert-missing-|index-defeated)/.test(m.code));

test('columns: an INSERT with a text too long for its column is a red marker, and blocks Run', () => withPage(cliServer({ href: 'https://x.example.com/ords/r/apex/sql-workshop/sqlcommandprocessor?s=1' }), async (p) => {
  const ed = p.editor(TOO_LONG, { language: 'sql' }); const run = p.button({}, 'Run'); await sleep(80);
  const [m] = columnMarkers(p, ed);
  assert.deepStrictEqual([m.code, m.severity, m.source], ['column-value-too-long', 8, 'PLLint']);
  assert.match(m.message, /NOM VARCHAR2\(5\).*ORA-12899/);
  assert.deepStrictEqual([m.startLineNumber, m.startColumn, m.endColumn], [1, TOO_LONG.indexOf("'abcdefg'") + 1, TOO_LONG.indexOf("'abcdefg'") + 10]);
  assert.strictEqual((await p.dispatch(run)).prevented, true, 'an error of the columns blocks like any other');
  assert.strictEqual((await p.dispatch(run, true)).prevented, false, 'Shift + click forces it');
}));

test('columns: a table is asked about once, whatever the number of analyses, and the answer is reused', () => withPage(cliServer(), async (p) => {
  const ed = p.editor(TOO_LONG, { language: 'sql' }); await sleep(80);
  ed.setText(TOO_LONG + ' ');  await sleep(700);
  ed.setText(TOO_LONG + '  '); await sleep(700);
  assert.deepStrictEqual(plain(p.requests), ['CLI']);
  assert.strictEqual(columnMarkers(p, ed).length, 1);
}));

test('columns: every table the code names is asked about (and only the tables)', () => withPage(cliServer(), async (p) => {
  p.editor("SELECT * FROM cli c JOIN other o ON o.id = c.id WHERE c.nom = 'from nowhere'", { language: 'sql' }); await sleep(80);
  assert.deepStrictEqual(plain([...p.requests].sort()), ['CLI', 'OTHER']);
}));

test('columns: not more than eight tables per analysis', () => withPage(cliServer(), async (p) => {
  p.editor('SELECT * FROM ' + Array.from({ length: 12 }, (_, i) => 't' + i + ' a' + i).join(', '), { language: 'sql' }); await sleep(100);
  assert.strictEqual(p.requests.length, 8);
}));

test('columns: a server without the schema part gives nothing, and the other checks go on', () => withPage({ schema: () => ({ found: false, installed: false }),
    server: () => ({ status: 'ERROR', message: 'ORA-06550: line 1, column 8:\nPLS-00201: identifier \'Q\' must be declared' }) }, async (p) => {
  const ed = p.editor('BEGIN\n  q;\n  INSERT INTO cli (id, nom) VALUES (1, \'abcdefg\');\nEND;', { language: 'plsql' }); await sleep(100);
  assert.strictEqual(columnMarkers(p, ed).length, 0);
  assert.ok(p.markersOf(ed).some(m => m.code === 'oracle'), "Oracle's answer is still there");
  assert.ok(!p.logs.some(l => /failed|unavailable/.test(l)), p.logs.join('\n'));
}));

test('columns: a server that does not answer gives nothing, and the analysis still finishes', () => withPage({ schemaDown: true }, async (p) => {
  const ed = p.editor('BEGIN\n  v := 1;\n  UPDATE cli SET nom = \'abcdefg\' WHERE id = 1;\nEND;', { language: 'plsql' }); await sleep(100);
  assert.strictEqual(columnMarkers(p, ed).length, 0);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'));
}));

test('columns: if the column rules themselves fail, the other markers are still shown', () => withPage({ rules: { referencedTables: () => { throw new Error('boom'); } },
    server: () => ({ status: 'ERROR', message: 'ORA-06550: line 2, column 3:\nPLS-00201: identifier \'Q\' must be declared' }) }, async (p) => {
  const ed = p.editor('BEGIN\n  q;\n  v := 1;\nEND;', { language: 'plsql' }); await sleep(100);
  assert.ok(p.markersOf(ed).some(m => m.code === 'undeclared-variable'), 'the local rules');
  assert.ok(p.markersOf(ed).some(m => m.code === 'oracle'), "Oracle's answer");
  assert.ok(p.logs.some(l => /column rules unavailable/.test(l)));
}));

test('columns: with the five rules switched off, the server is not asked about any table', () => withPage(cliServer(), async (p) => {
  p.config({ rules: { 'column-literal-type': 'off', 'column-value-too-long': 'off', 'not-null-violation': 'off', 'insert-missing-column': 'off', 'index-defeated': 'off' } });
  const ed = p.editor(TOO_LONG, { language: 'sql' }); await sleep(100);
  assert.deepStrictEqual(plain(p.requests), []);
  assert.strictEqual(columnMarkers(p, ed).length, 0);
}));

test('columns: one rule switched off hides only that rule, and a severity set in the options is used', () => withPage(cliServer(), async (p) => {
  p.config({ rules: { 'column-value-too-long': 'info' } });
  const ed = p.editor("INSERT INTO cli (nom) VALUES ('abcdefg')", { language: 'sql' }); await sleep(100);
  const by = Object.fromEntries(columnMarkers(p, ed).map(m => [m.code, m.severity]));
  assert.deepStrictEqual(by, { 'column-value-too-long': 2, 'insert-missing-column': 4 });
  p.config({ rules: { 'column-value-too-long': 'off' } });
  ed.setText("INSERT INTO cli (nom) VALUES ('abcdefg') "); await sleep(700);
  assert.deepStrictEqual(plain(columnMarkers(p, ed).map(m => m.code)), ['insert-missing-column']);
}));

test('columns: a comparison of a text column with a number is a warning marker on the number', () => withPage(cliServer(), async (p) => {
  const code = 'SELECT * FROM cli WHERE code = 5';
  const ed = p.editor(code, { language: 'sql' }); await sleep(100);
  const m = columnMarkers(p, ed)[0];
  assert.deepStrictEqual([m.code, m.severity, m.startColumn], ['column-literal-type', 4, code.indexOf('5') + 1]);
  assert.ok(p.logs.some(l => /1 on columns/.test(l)), p.logs.join('\n'));
  assert.ok(p.logs.every(l => !/failed/.test(l)));
}));

test('columns: a JavaScript editor is not analysed, and asks nothing', () => withPage(cliServer(), async (p) => {
  p.editor("var q = 'INSERT INTO cli (nom) VALUES (1)';", { language: 'javascript' }); await sleep(80);
  assert.deepStrictEqual(plain(p.requests), []);
}));
