// PLLint: Monaco layer. The rules live in rules.js (tested with Node).
const { analyzeAll, prepareForServer, stripNoise, maskLeadingComments,
        serverDiagnostics, serverUnavailableDiagnostic,
        isBlocking, guardKind, isVerifiable, blockingItems,
        applyConfig, normalizeConfig, completionContext, describeColumn, columnInsertText, wantsTableList,
        analyzeColumns, referencedTables, CATALOG } = window.PllintRules;

// Where we are: an ORDS handler page, a SQL Workshop page, or Page Designer. Its code dialogs may be iframes,
// which have their own address: the top page tells where they belong.
const TOP_HREF = (() => { try { return window.top.location.href; } catch (e) { return location.href; } })();
const IN_FRAME = window.top !== window;
const CTX = { ords: /resource-handler/i.test(location.href), workshop: /sql-workshop/i.test(location.href),
              designer: /page-designer/i.test(TOP_HREF) };
CTX.scope = CTX.ords ? 'ords' : CTX.workshop ? 'workshop' : CTX.designer ? 'designer' : null;   // null: no blocking on this page
let CONFIG = normalizeConfig(null);   // user options (received from content.js)
console.log("PLLint page.js: active on", location.href, "(scope: " + (CTX.scope || "none") + ")");

// Elsewhere than on the pages above, only SQL / PL/SQL editors are checked (not JavaScript, CSS or HTML ones)
const CHECKED_LANGUAGES = new Set(['sql', 'plsql', 'pgsql']);
function languageOfModel(m) {
  return m ? (m.getLanguageId ? m.getLanguageId() : (m.getModeId ? m.getModeId() : '')) : '';
}
const languageOf = (editor) => languageOfModel(editor.getModel());
const isCheckedLanguage = (language) => CTX.ords || CTX.workshop || CHECKED_LANGUAGES.has(language);
const isCheckedEditor = (editor) => isCheckedLanguage(languageOf(editor));

// An editor that was removed from the page must not keep blocking buttons
function isAlive(editor) {
  try {
    if (!editor.getModel()) return false;
    const node = editor.getContainerDomNode && editor.getContainerDomNode();
    return !node || node.isConnected !== false;
  } catch (e) { return false; }
}

// APEX's editors only open the suggestion list on Ctrl+Space: their "quickSuggestions" option is off. In the SQL / PL/SQL
// editors it is turned on (never for strings or comments), and put back as it was when the setting is switched off or when
// the editor is reused for another language. If APEX turns it off again, the periodic look turns it on again.
const QUICK_ON = { other: true, comments: false, strings: false };

function quickSuggestionsOf(editor) {
  try {
    const id = monaco.editor.EditorOption && monaco.editor.EditorOption.quickSuggestions;
    return id === undefined ? undefined : editor.getOption(id);
  } catch (e) { return undefined; }
}

function syncSuggestOptions(editor) {
  try {
    if (!editor.updateOptions || !isAlive(editor)) return;
    const want = CONFIG.suggest.whileTyping && isCheckedEditor(editor);
    const current = quickSuggestionsOf(editor);
    const isOn = !!current && (current.other === 'on' || current.other === true);
    if (want && !editor.__pllintSuggest) {
      if (isOn) {
        if (!editor.__pllintSuggestLogged) {
          editor.__pllintSuggestLogged = true;
          console.log("PLLint: suggestions while typing: nothing to change, the editor already has them (quickSuggestions:", JSON.stringify(current), ")");
        }
        return;
      }
      editor.__pllintSuggest = { original: current };                // undefined when this Monaco cannot tell
      editor.updateOptions({ quickSuggestions: QUICK_ON });
      console.log("PLLint: suggestions while typing: on (APEX had them off:", JSON.stringify(current), ")");
    } else if (want && !isOn) {
      editor.updateOptions({ quickSuggestions: QUICK_ON });          // APEX turned it off again
    } else if (!want && editor.__pllintSuggest) {
      const { original } = editor.__pllintSuggest;
      delete editor.__pllintSuggest;
      if (original !== undefined) editor.updateOptions({ quickSuggestions: original });
    }
  } catch (e) { console.log("PLLint: could not set the editor's suggestion option", e); }
}

// Monaco opens the list when a character is TYPED, never when one is deleted: after a backspace the list stays closed. When the text left
// before the cursor is where a table name or an "alias." column is expected, ask for the list again, as an AUTOMATIC request
// ({ auto: true }: a manual one that finds nothing freezes on "No suggestions", see the tests). Only for a plain deletion by the user.
const REOPEN_DELAY = 120;
function reopenAfterDelete(editor, e) {
  clearTimeout(editor.__pllintReopen);
  try {
    const changes = e && e.changes;
    if (!changes || !changes.length || e.isUndoing || e.isRedoing || e.isFlush) return;
    if (!changes.every(c => c.text === '' && c.rangeLength > 0)) return;
    if (!CONFIG.suggest.whileTyping || !editor.trigger) return;
    editor.__pllintReopen = setTimeout(() => {
      try {
        const model = editor.getModel();
        if (!model || !isAlive(editor) || !isCheckedEditor(editor) || (editor.hasTextFocus && !editor.hasTextFocus())) return;
        const position = editor.getPosition();
        const offset = model.getOffsetAt(position);
        const before = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column });
        const word = model.getWordUntilPosition(position).word || '';
        if (completionContext(model.getValue(), offset) || wantsTableList(before.slice(0, before.length - word.length))) {
          editor.trigger('pllint', 'editor.action.triggerSuggest', { auto: true });
        }
      } catch (err) { console.log("PLLint: could not reopen the suggestions", err); }
    }, REOPEN_DELAY);
  } catch (err) { console.log("PLLint: could not reopen the suggestions", err); }
}

// Editors can appear at any time (Page Designer creates them on demand): keep looking, forget the ones that are gone
let createListener = false;
function discoverEditors() {
  if (!window.monaco) return;
  if (!createListener && monaco.editor.onDidCreateEditor) { monaco.editor.onDidCreateEditor(attach); createListener = true; }
  monaco.editor.getEditors().forEach(attach);
  for (const ed of [...states.keys()]) { if (!isAlive(ed)) states.delete(ed); else syncSuggestOptions(ed); }
}
setInterval(discoverEditors, 500);
setTimeout(discoverEditors, 0);   // right away too, once the rest of this file has been read

const diagnosticsByModel = new WeakMap();   // model -> { version, list }
const registeredLanguages = new Set();

function registerQuickFixes(model) {
  const language = model.getLanguageId ? model.getLanguageId() : model.getModeId();
  if (registeredLanguages.has(language)) return;
  registeredLanguages.add(language);

  monaco.languages.registerCodeActionProvider(language, {
    provideCodeActions(m, range) {
      const info = diagnosticsByModel.get(m);
      // Text changed since the last analysis: positions are no longer reliable
      if (!info || info.version !== m.getVersionId()) return { actions: [], dispose() {} };

      const actions = [];
      for (const d of info.list) {
        if (!d.fix) continue;
        const zone = new monaco.Range(d.line, d.column, d.line, d.column + d.length);
        if (!monaco.Range.areIntersectingOrTouching(range, zone)) continue;
        actions.push({
          title: d.fix.title,
          kind: 'quickfix',
          isPreferred: true,
          edit: {
            edits: d.fix.edits.map(e => {
              const a = m.getPositionAt(e.start), b = m.getPositionAt(e.end);
              return {
                resource: m.uri,
                versionId: m.getVersionId(),
                textEdit: { range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column),
                            text: e.text }
              };
            })
          }
        });
      }
      return { actions, dispose() {} };
    }
  });
}

const states = new Map();   // editor -> { running, errors, counter }

function attach(editor) {
  if (editor.__pllint) return;
  editor.__pllint = true;
  console.log("PLLint: editor attached (language: " + (languageOf(editor) || "unknown") + ", checked: " + isCheckedEditor(editor) + ")");

  const state = { running: false, errors: [], counter: 0 };
  states.set(editor, state);
  syncSuggestOptions(editor);

  const toMarkers = (list) => list.map(p => ({
    startLineNumber: p.line,
    startColumn: p.column,
    endLineNumber: p.line,
    endColumn: p.column + p.length,
    message: p.message,
    source: 'PLLint',
    code: p.rule,
    severity: p.severity === 'error' ? monaco.MarkerSeverity.Error
            : p.severity === 'warning' ? monaco.MarkerSeverity.Warning
            : monaco.MarkerSeverity.Info
  }));

  const analyzeInternal = async (mine) => {
    const model = editor.getModel();
    if (!model) return;
    registerQuickFixes(model);
    syncSuggestOptions(editor);
    if (!isCheckedEditor(editor)) {            // another language (the editor can be reused for another property)
      monaco.editor.setModelMarkers(model, 'pllint', []);
      state.errors = [];
      return;
    }
    registerColumnCompletion(languageOf(editor));
    const code = model.getValue();
    const version = model.getVersionId();

    const verifiable = isVerifiable(code);

    const local = applyConfig(analyzeAll(code, CTX), CONFIG);
    monaco.editor.setModelMarkers(model, 'pllint', toMarkers(local));
    diagnosticsByModel.set(model, { version, list: local });
    state.errors = local.filter(isBlocking);

    const wantsServer = CONFIG.rules.oracle !== 'off';
    const [raw, columns] = await Promise.all([
      verifiable && wantsServer ? validateOnServer(code, editor) : [],
      columnDiagnostics(code)]);
    if (raw === null || mine !== state.counter) return;   // stale response
    const remote = applyConfig(raw, CONFIG);
    const all = [...local, ...applyConfig(columns, CONFIG), ...remote];
    monaco.editor.setModelMarkers(model, 'pllint', toMarkers(all));
    diagnosticsByModel.set(model, { version, list: all });
    state.errors = all.filter(isBlocking);
    console.log("PLLint: analysis done,", local.length, "local,",
      remote.length, "server" + (columns.length ? ", " + columns.length + " on columns" : ""));
  };

  const analyze = async () => {
    const mine = ++state.counter;
    state.running = true;
    try { await analyzeInternal(mine); }
    catch (e) { console.log("PLLint: analysis failed", e); }
    finally {
      if (mine === state.counter) { state.running = false; updateButtons(); }
    }
  };

  state.rerun = analyze;

  // Page Designer reuses one editor for several properties: a new model means new code to check
  if (editor.onDidChangeModel) editor.onDidChangeModel(() => { state.running = true; analyze(); });

  let timer;
  editor.onDidChangeModelContent((e) => {
    state.running = true;                 // an analysis will follow: do not let the save through yet
    clearTimeout(timer);
    timer = setTimeout(analyze, 500);
    reopenAfterDelete(editor, e);
  });

  analyze();
}

const BUTTON_SELECTOR = 'button, a, [role="button"], input[type="button"], input[type="submit"]';
const DIALOG_SELECTOR = '[role="dialog"], .ui-dialog, .a-Dialog';

// The tooltip is replaced while errors remain: the original title is kept, it can be the only label of an icon button
function buttonTexts(b) {
  const title = b.dataset && 'pllintTitle' in b.dataset ? b.dataset.pllintTitle : (b.getAttribute && b.getAttribute('title'));
  return [b.textContent, b.value, b.getAttribute && b.getAttribute('aria-label'), title];
}

function iconClasses(b) {
  const own = (b.getAttribute && b.getAttribute('class')) || '';
  const inner = b.querySelectorAll ? [...b.querySelectorAll('[class*="icon-"]')].map(n => n.getAttribute('class') || '') : [];
  return [own, ...inner];
}

// null: not a guarded button. { within }: only the editors inside that element count (null = every editor of the page).
// { unrelated }: an "OK" that is not in a dialog we can tie to an editor: never guarded.
function guardInfo(b) {
  const kind = guardKind(buttonTexts(b), iconClasses(b), CTX.scope, CONFIG.blocking.labels);
  if (!kind) return null;
  if (kind === 'global') return { within: null };
  const dialog = (b.closest && b.closest(DIALOG_SELECTOR)) || (IN_FRAME ? document.body : null);
  return dialog ? { within: dialog } : { unrelated: true };
}

function liveStates(within) {
  const out = [];
  for (const [ed, st] of [...states]) {
    if (!isAlive(ed)) { states.delete(ed); continue; }
    if (within && !(ed.getContainerDomNode && within.contains(ed.getContainerDomNode()))) continue;
    out.push([ed, st]);
  }
  return out;
}
const currentErrors = (within) => liveStates(within).flatMap(([ed, st]) => st.errors.map(d => ({ ed, d })));
const anyRunning = (within) => liveStates(within).some(([, st]) => st.running);

function updateButtons() {
  if (!CTX.scope) return;
  for (const b of document.querySelectorAll(BUTTON_SELECTOR)) {
    const info = guardInfo(b);
    if (!info || info.unrelated) continue;
    const n = CONFIG.blocking.enabled ? currentErrors(info.within).length : 0;
    if (!('pllintTitle' in b.dataset)) b.dataset.pllintTitle = b.getAttribute('title') || '';
    b.style.opacity = n ? '0.55' : '';
    b.title = n ? "PLLint: " + n + " error(s) to fix (Shift + click to force)" : b.dataset.pllintTitle;
  }
}

function waitForAnalyses(within) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const t = setInterval(() => {
      const done = !anyRunning(within);
      if (done || Date.now() - startedAt > 10000) { clearInterval(t); resolve(done); }
    }, 100);
  });
}

// Page Designer: APEX's page-level message area may be hidden behind a dialog, so the message is our own
// (it uses textContent only: error texts come from Oracle and are never interpreted as HTML)
function showToast(items) {
  const old = document.getElementById('pllint-toast');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'pllint-toast';
  box.setAttribute('role', 'alert');
  box.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(720px,90vw);' +
    'background:#fff;color:#8b0000;border:2px solid #c22;border-radius:8px;padding:10px 14px;' +
    'font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.35)';
  for (const text of items) { const line = document.createElement('div'); line.textContent = text; box.appendChild(line); }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 9000);
}

function showBlock(list) {
  // One message per real error: APEX prints "N errors have occurred" from the number of items
  const items = blockingItems(list.map(x => x.d));
  items[0] += "  (Shift + click the button to continue anyway)";
  if (CTX.scope === 'designer') {
    showToast(items);
  } else if (window.apex && apex.message && apex.message.showErrors) {
    if (apex.message.clearErrors) apex.message.clearErrors();
    apex.message.showErrors(items.map(m => ({ type: 'error', location: 'page', message: m, unsafe: false })));
  } else {
    alert(items.join('\n'));
  }
  const first = list[0];
  first.ed.revealLineInCenter(first.d.line);
  first.ed.setPosition({ lineNumber: first.d.line, column: first.d.column });
  first.ed.focus();
}

let bypass = false;
if (CTX.scope) {
  document.addEventListener('click', async (ev) => {
    if (bypass || !CONFIG.blocking.enabled) return;
    const target = ev.target && ev.target.closest ? ev.target.closest(BUTTON_SELECTOR) : null;
    const info = target && guardInfo(target);
    if (!info || info.unrelated) return;

    if (ev.shiftKey) { console.log("PLLint: save forced (Shift + click)"); return; }

    const running = anyRunning(info.within);
    if (!running && currentErrors(info.within).length === 0) return;

    ev.preventDefault();
    ev.stopImmediatePropagation();

    if (running) {
      const done = await waitForAnalyses(info.within);
      if (!done) console.log("PLLint: analysis too slow, not blocking on that basis");
    }
    const list = currentErrors(info.within);
    if (list.length === 0) {
      // No error left: replay the original click
      bypass = true;
      try { target.click(); } finally { bypass = false; }
      return;
    }
    showBlock(list);
    updateButtons();
  }, true);   // capture phase: runs before APEX's own handlers

  setTimeout(() => {
    const b = [...document.querySelectorAll(BUTTON_SELECTOR)].filter(x => { const i = guardInfo(x); return i && !i.unrelated; });
    console.log("PLLint: watched buttons (" + CTX.scope + "):", b.length,
      b.map(x => (x.id || '?') + ' = ' + (String(x.textContent).trim() || iconClasses(x).join(' ').trim())));
  }, 3000);
}

window.addEventListener("message", (ev) => {
  if (ev.source !== window || !ev.data || ev.data.type !== "pllint-config") return;
  CONFIG = normalizeConfig(ev.data.config);
  for (const st of states.values()) if (st.rerun) st.rerun();     // the analysis also puts the editor's options in line with the setting
  updateButtons();
});
window.postMessage({ type: "pllint-config-request" }, "*");   // content.js answers with the options

// (the OAuth secret is never here: it stays in background.js)
let messageCounter = 0;
const pending = new Map();

window.addEventListener("message", (ev) => {
  if (ev.source !== window || !ev.data || ev.data.type !== "pllint-response") return;
  const resolve = pending.get(ev.data.id);
  if (resolve) {
    pending.delete(ev.data.id);
    resolve(ev.data.reply);
  }
});

function askServer(code) {
  return new Promise((resolve) => {
    const id = ++messageCounter;
    pending.set(id, resolve);
    window.postMessage({ type: "pllint-request", id, code }, "*");
    setTimeout(() => {
      if (pending.delete(id)) resolve({ ok: false, error: "timeout" });
    }, 15000);
  });
}

async function validateOnServer(code, editor) {
  editor.__requestNumber = (editor.__requestNumber || 0) + 1;
  const mine = editor.__requestNumber;

  const prep = prepareForServer(maskLeadingComments(code));
  const reply = await askServer(prep.code);
  if (mine !== editor.__requestNumber) return null;   // stale response

  if (!reply.ok) {
    console.log("PLLint: server unavailable:", reply.error);
    // Keep the last known errors and warn that nothing is being verified
    return [...(editor.__lastRemote || []),
            serverUnavailableDiagnostic(code, reply.error)];
  }

  const diags = serverDiagnostics(reply.data, code, prep);
  editor.__lastRemote = diags;
  return diags;
}

// APEX already completes table names: only columns are added here. One table is asked at a time.
const SCHEMA_TTL = 5 * 60 * 1000;     // a table description is kept for 5 minutes (also "unknown table")
const SCHEMA_PAUSE = 15 * 1000;       // after a failure, the server is left alone for a moment
const schemaCache = new Map();        // TABLE -> { at, promise }
let schemaPausedUntil = 0;            // not installed (a longer pause), or the server does not answer

function askSchema(table) {
  return new Promise((resolve) => {
    const id = ++messageCounter;
    pending.set(id, resolve);
    window.postMessage({ type: "pllint-schema-request", id, table }, "*");
    setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, error: "timeout" }); }, 8000);
  });
}

// The description of a table, or null (unknown, excluded, not installed, server trouble)
function requestTable(table) {
  const now = Date.now();
  if (now < schemaPausedUntil) return Promise.resolve(null);
  const hit = schemaCache.get(table);
  if (hit && now - hit.at < SCHEMA_TTL) return hit.promise;
  const promise = askSchema(table).then((reply) => {
    if (!reply.ok) { schemaCache.delete(table); schemaPausedUntil = Date.now() + SCHEMA_PAUSE; return null; }
    const d = reply.data;
    if (d && d.found && d.table && Array.isArray(d.table.columns)) return d.table;
    if (d && d.installed === false) { schemaPausedUntil = Date.now() + SCHEMA_TTL; schemaCache.clear(); }
    return null;
  });
  schemaCache.set(table, { at: now, promise });
  return promise;
}

// The column rules: the tables the code names are described by the server (kept 5 minutes), and nothing is asked when all of them are off
const COLUMN_RULES = CATALOG.filter(r => /^(column-|not-null-|insert-missing-|index-defeated)/.test(r.id)).map(r => r.id);
const MAX_TABLES_PER_ANALYSIS = 8;

async function columnDiagnostics(code) {
  try {
    if (COLUMN_RULES.every(id => CONFIG.rules[id] === 'off')) return [];
    const names = referencedTables(code).slice(0, MAX_TABLES_PER_ANALYSIS);
    if (!names.length) return [];
    const found = new Map();
    await Promise.all(names.map(async (name) => { const d = await requestTable(name); if (d) found.set(name, d); }));
    return analyzeColumns(code, found);
  } catch (e) {
    console.log("PLLint: column rules unavailable", e);
    return [];
  }
}

// The names of the tables and views, kept 5 minutes. null when it cannot be had: not installed (or not run again
// since this list exists), server trouble. Same pauses as for the columns, but separate: the columns can work while this list does not.
const TABLES_PAUSE = 15 * 1000;
let tablesCache = null;               // { at, promise }
let tablesPausedUntil = 0;

function askTables() {
  return new Promise((resolve) => {
    const id = ++messageCounter;
    pending.set(id, resolve);
    window.postMessage({ type: "pllint-schema-tables-request", id }, "*");
    setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, error: "timeout" }); }, 10000);
  });
}

function requestTableList() {
  const now = Date.now();
  if (now < tablesPausedUntil) return Promise.resolve(null);
  if (tablesCache && now - tablesCache.at < SCHEMA_TTL) return tablesCache.promise;
  const promise = askTables().then((reply) => {
    if (!reply.ok) { tablesCache = null; tablesPausedUntil = Date.now() + TABLES_PAUSE; return null; }
    const d = reply.data;
    if (d && d.found && Array.isArray(d.tables)) {
      return d.tables.filter(t => t && typeof t.n === 'string' && t.n.length > 0 && t.n.length <= 128).slice(0, 5000);
    }
    tablesPausedUntil = Date.now() + (d && d.installed === false ? SCHEMA_TTL : TABLES_PAUSE);
    tablesCache = null;
    return null;
  });
  tablesCache = { at: now, promise };
  return promise;
}

// Right after the space typed after FROM / JOIN / INSERT INTO / MERGE INTO / UPDATE: the tables. The space is a trigger character of this
// provider, so Monaco opens an AUTOMATIC session and asks only the providers that declared it (APEX's own list is not asked, so no table
// appears twice). Ctrl+Space and typed words are left to APEX's list.
async function tableSuggestions(model, position) {
  if (!CONFIG.suggest.whileTyping || !isCheckedLanguage(languageOfModel(model))) return [];
  const before = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column });
  if (!wantsTableList(before)) return [];
  const tables = await requestTableList();
  if (!tables) return [];
  const keyword = (/([A-Za-z]+)\s+$/.exec(before) || [])[1] || '';
  const lower = keyword === keyword.toLowerCase();                  // "from" in lower case: the tables are written in lower case
  const word = model.getWordUntilPosition(position);
  const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
  const kinds = monaco.languages.CompletionItemKind;
  return tables.map(t => ({
    label: t.n, kind: t.t === 'V' ? kinds.Interface : kinds.Class, detail: t.t === 'V' ? 'VIEW' : 'TABLE',
    insertText: columnInsertText(t.n, lower), range, filterText: t.n }));
}

async function columnSuggestions(model, position) {
  if (!isCheckedLanguage(languageOfModel(model))) return [];
  const ctx = completionContext(model.getValue(), model.getOffsetAt(position));
  if (!ctx) return [];
  const table = await requestTable(ctx.table);
  if (!table) return [];
  const word = model.getWordUntilPosition(position);
  const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber,
                  startColumn: word.startColumn, endColumn: word.endColumn };
  const lower = !/[A-Z]/.test(ctx.qualifier + ctx.prefix);        // the user writes in lower case: so do we
  return table.columns.map((c, i) => ({
    label: c.n, kind: monaco.languages.CompletionItemKind.Field, detail: describeColumn(c),
    documentation: c.c || undefined, insertText: columnInsertText(c.n, lower), range,
    sortText: String(i).padStart(5, '0'), filterText: c.n }));
}

const completionLanguages = new Set();
function registerColumnCompletion(language) {
  if (!language || completionLanguages.has(language) || !monaco.languages.registerCompletionItemProvider) return;
  completionLanguages.add(language);
  const provider = {
    triggerCharacters: ['.', ' '],
    provideCompletionItems: async (model, position, context) => {
      try {
        const typedSpace = !!context && context.triggerKind === 1 && context.triggerCharacter === ' ';
        return { suggestions: typedSpace ? await tableSuggestions(model, position) : await columnSuggestions(model, position) };
      } catch (e) { console.log("PLLint: completion failed", e); return { suggestions: [] }; }
    }
  };
  monaco.languages.registerCompletionItemProvider(language, provider);
}
