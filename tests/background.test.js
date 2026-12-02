// The service worker (background.js) run in a sandbox with a fake Chrome and a fake ORDS server.
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { encodeKey } = require('../extension/key.js');

const ROOT = path.join(__dirname, '..', 'extension');
const SQL_PAGE = 'https://dev.example.com/ords/r/apex/sql-workshop/sqlcommandprocessor';   // contains no alias

// server: { real: 'https://host/ords/rest', blanket: [bases protected as a whole] }
function worker(store, server) {
  const state = { calls: [], withAuth: [], store, handlers: {}, registered: new Set(), updated: [] };
  const ctx = { console, btoa, atob, Date, JSON, Promise, Error, setTimeout, URL,
    importScripts: (f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx),
    chrome: {
      storage: { local: {
        get: async (k) => { const r = {}; (Array.isArray(k) ? k : [k]).forEach(x => { if (x in state.store) r[x] = state.store[x]; }); return r; },
        set: async (o) => { Object.assign(state.store, o); } }, onChanged: { addListener() {} } },
      permissions: { contains: async () => true, onAdded: { addListener() {} } },
      // like Chrome: the same id twice is an error, and nothing happens in a single tick
      scripting: {
        registerContentScripts: async (list) => { await Promise.resolve(); for (const c of list) { if (state.registered.has(c.id)) throw new Error("Duplicate script ID '" + c.id + "'"); state.registered.add(c.id); } },
        unregisterContentScripts: async ({ ids }) => {                  // like Chrome: one unknown id fails the whole call, nothing is removed
          await Promise.resolve();
          const missing = ids.find(i => !state.registered.has(i));
          if (missing) throw new Error("Nonexistent script ID '" + missing + "'");
          ids.forEach(i => state.registered.delete(i));
        },
        updateContentScripts: async (list) => { await Promise.resolve(); for (const c of list) { if (!state.registered.has(c.id)) throw new Error("Nonexistent script ID '" + c.id + "'"); state.updated.push(c.id); } } },
      runtime: { onMessage: { addListener: (f) => { state.handlers.msg = f; } }, onInstalled: { addListener: (f) => { state.handlers.installed = f; } }, onStartup: { addListener() {} } } },
    fetch: async (url, opt) => {
      const auth = (opt.headers || {}).Authorization;
      state.calls.push(url); if (auth) state.withAuth.push(url);
      const json = async () => ({ access_token: 'T', expires_in: 3600, status: 'OK' });
      if ((server.blanket || []).some(b => url.startsWith(b + '/'))) return { ok: false, status: 401, json };
      if (url === server.real + '/oauth/token') return auth ? { ok: true, status: 200, json } : { ok: false, status: 401, json };
      if (url === server.real + '/guard/validate') return auth ? { ok: true, status: 200, json } : { ok: false, status: 401, json };
      if (server.schema && url.startsWith(server.real + '/guard/schema/columns/')) return server.schema(url, auth, json);
      if (server.tablesAnswer && url === server.real + '/guard/schema/tables') return server.tablesAnswer(url, auth, json);
      if (url === server.root + '/oauth/token') return { ok: false, status: 405, json };       // the ORDS root exists, is not OAuth
      return { ok: false, status: 404, json };
    } };
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), ctx);
  state.send = (m) => new Promise(r => state.handlers.msg(m, {}, r));
  state.chrome = ctx.chrome;
  return state;
}
test('the content scripts are registered once, even when the install, the permission and the key change arrive together', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC', 'rest'), server: 'https://dev.example.com/ords/rest' }, SERVER);
  await Promise.all([w.handlers.installed(), w.handlers.installed(), w.handlers.installed()]);   // would throw "Duplicate script ID" without the queue
  assert.deepStrictEqual([...w.registered].sort(), ['pllint-main', 'pllint-relay']);
});

test('only one of the two scripts is already registered (saved copy of an earlier session): both end up registered, no error', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC', 'rest'), server: 'https://dev.example.com/ords/rest' }, SERVER);
  w.registered.add('pllint-main');
  await w.handlers.installed();
  assert.deepStrictEqual([...w.registered].sort(), ['pllint-main', 'pllint-relay']);
  assert.deepStrictEqual(w.updated, [], 'the saved copy was removed first, nothing to take over');
});

test('another registration error is not mistaken for a duplicate: no update is tried', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC', 'rest'), server: 'https://dev.example.com/ords/rest' }, SERVER);
  w.registered.add('pllint-main');
  w.chrome.scripting.registerContentScripts = async (list) => { w.registered.add(list[0].id); throw new Error('Invalid match pattern'); };
  await w.handlers.installed();
  assert.deepStrictEqual(w.updated, []);
});

test('the browser brings back its saved copy between the removal and the registration: the script is updated, not an error', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC', 'rest'), server: 'https://dev.example.com/ords/rest' }, SERVER);
  const original = w.chrome.scripting.registerContentScripts;
  let first = true;
  w.chrome.scripting.registerContentScripts = async (list) => { if (first) { first = false; w.registered.add('pllint-main'); } return original(list); };
  await w.handlers.installed();
  assert.deepStrictEqual([...w.registered].sort(), ['pllint-main', 'pllint-relay']);
  assert.deepStrictEqual(w.updated, ['pllint-main']);
});

const SERVER = { real: 'https://dev.example.com/ords/rest', root: 'https://dev.example.com/ords' };

test('SQL Workshop page, key without alias: the address is found by itself (the real case)', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC'), server: 'https://dev.example.com/ords', serverHint: SQL_PAGE }, SERVER);
  const r = await w.send({ type: 'pllint-test' });
  // (the reply comes from another VM context: compare values, not object identity)
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.repaired, 'https://dev.example.com/ords/rest');
  assert.strictEqual(w.store.server, 'https://dev.example.com/ords/rest');
});

test('the search never sends the key to a guessed address', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC'), server: 'https://dev.example.com/ords', serverHint: SQL_PAGE }, SERVER);
  await w.send({ type: 'pllint-test' });
  const probes = w.calls.filter(u => u.endsWith('/guard/validate') || u.endsWith('/__pllint_probe__'));
  assert.ok(probes.length > 1, 'candidates were probed');
  // credentials only went to: the saved address (the user\'s own approved site) and the address finally found
  for (const u of w.withAuth) {
    assert.ok(u.startsWith('https://dev.example.com/ords/oauth/token') || u.startsWith(SERVER.real), 'credentials sent to ' + u);
  }
  assert.ok(!w.withAuth.some(u => /__pllint_probe__/.test(u)));
});

test('a schema protected as a whole (401 everywhere) does not win over the clean answer', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC', 'api'), server: 'https://dev.example.com/ords/zzz', serverHint: SQL_PAGE },
    Object.assign({ blanket: ['https://dev.example.com/ords/api'] }, SERVER));
  const r = await w.send({ type: 'pllint-test' });
  assert.strictEqual(r.repaired, 'https://dev.example.com/ords/rest');
  const order = w.calls.filter(u => /\/guard\/validate$/.test(u)).map(u => u.replace('https://dev.example.com/ords/', ''));
  assert.strictEqual(order[0], 'api/guard/validate', 'the decoy is really tried first');
});

test('the schema name carried by the key is tried before the common names', async () => {
  const key = 'pll1.' + btoa(JSON.stringify({ i: 'ID', s: 'SEC', n: 'rest' }));
  const w = worker({ key, server: 'https://dev.example.com/ords', serverHint: SQL_PAGE }, SERVER);
  const r = await w.send({ type: 'pllint-test' });
  assert.strictEqual(r.repaired, 'https://dev.example.com/ords/rest');
  assert.strictEqual(w.calls.filter(u => /\/guard\/validate$/.test(u) && !u.startsWith(SERVER.real)).length, 0, 'found on the first probe');
});

test('an alias nobody could guess: no false success, a clear message (the popup then asks for an address)', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC'), server: 'https://dev.example.com/ords', serverHint: SQL_PAGE },
    { real: 'https://dev.example.com/ords/zz_custom_9', root: SERVER.root });
  const r = await w.send({ type: 'pllint-test' });
  assert.strictEqual(r.ok, false);
  assert.ok(/Server not found/.test(r.error));
});

test('a 401 on the saved address (wrong secret): reported as is, no search is started', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC'), server: 'https://dev.example.com/ords/protected' },
    { real: 'https://dev.example.com/ords/elsewhere', root: SERVER.root, blanket: ['https://dev.example.com/ords/protected'] });
  const r = await w.send({ type: 'pllint-test' });
  assert.ok(/HTTP 401/.test(r.error) && !/Server not found/.test(r.error));
  assert.strictEqual(w.calls.filter(u => /__pllint_probe__/.test(u)).length, 0, 'no discovery on a 401');
});

test('the saved address is used for normal validation afterwards', async () => {
  const w = worker({ key: encodeKey(null, 'ID', 'SEC'), server: 'https://dev.example.com/ords', serverHint: SQL_PAGE }, SERVER);
  await w.send({ type: 'pllint-test' });
  const r = await w.send({ type: 'pllint-validate', code: 'BEGIN NULL; END;' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(w.calls[w.calls.length - 1], 'https://dev.example.com/ords/rest/guard/validate');
});

const TABLE = { table: 'DET_INVENTAIRE', type: 'TABLE', columns: [{ n: 'ID', t: 'NUMBER', p: 10, s: 0, nn: true }], indexes: [] };
const schemaServer = (answer) => Object.assign({ schemaCalls: [] }, SERVER, {
  schema(url, auth) { this.schemaCalls.push({ url, auth }); return answer(url, auth); }
});
const KEYSTORE = () => ({ key: encodeKey(null, 'ID', 'SEC'), server: SERVER.real });
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new Error('not json'); return body; } });

test('schema: one table is asked by its name, with the token, and described', async () => {
  const server = schemaServer(() => reply(200, TABLE));
  const w = worker(KEYSTORE(), server);
  const r = await w.send({ type: 'pllint-schema', table: 'DET_INVENTAIRE' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.found, true);
  assert.strictEqual(r.data.table.columns[0].n, 'ID');
  assert.strictEqual(server.schemaCalls[0].url, SERVER.real + '/guard/schema/columns/DET_INVENTAIRE');
  assert.ok(/^Bearer /.test(server.schemaCalls[0].auth));
});

test('schema: an unknown or excluded table (the handler answers 404 {error}) is "not found" on an installed server', async () => {
  const w = worker(KEYSTORE(), schemaServer(() => reply(404, { error: 'not-found' })));
  const r = await w.send({ type: 'pllint-schema', table: 'NOPE' });
  assert.deepStrictEqual([r.ok, r.data.found, r.data.installed], [true, false, true]);
});

test('schema: a bad name refused by the server is also "installed, not found"', async () => {
  const w = worker(KEYSTORE(), schemaServer(() => reply(400, { error: 'bad-name' })));
  assert.strictEqual((await w.send({ type: 'pllint-schema', table: 'X' })).data.installed, true);
});

test('schema: ORDS\' own 404 (nothing installed at that address) means "not installed"', async () => {
  for (const answer of [() => reply(404, { code: 'NotFound', message: 'Not Found' }), () => reply(404)]) {
    const w = worker(KEYSTORE(), schemaServer(answer));
    const r = await w.send({ type: 'pllint-schema', table: 'T' });
    assert.deepStrictEqual([r.ok, r.data.found, r.data.installed], [true, false, false]);
  }
});

test('schema: an expired token is renewed once, then the answer is used', async () => {
  let n = 0;
  const server = schemaServer(() => (++n === 1 ? reply(401) : reply(200, TABLE)));
  const w = worker(KEYSTORE(), server);
  const r = await w.send({ type: 'pllint-schema', table: 'DET_INVENTAIRE' });
  assert.strictEqual(r.data.found, true);
  assert.strictEqual(server.schemaCalls.length, 2);
});

test('schema: a name that could alter the address is refused before any request', async () => {
  const server = schemaServer(() => reply(200, TABLE));
  const w = worker(KEYSTORE(), server);
  for (const bad of ['', 'a/b', '../x', 'x; DROP TABLE y', 'a b', '1abc', 'x'.repeat(129), null, undefined, 42, { toString: () => 'ok' }]) {
    const r = await w.send({ type: 'pllint-schema', table: bad });
    assert.strictEqual(r.ok, false, JSON.stringify(bad));
  }
  assert.strictEqual(server.schemaCalls.length, 0, 'nothing was sent to the server');
});

test('schema: the dollar and the hash of an Oracle name are encoded in the address', async () => {
  const server = schemaServer(() => reply(200, TABLE));
  const w = worker(KEYSTORE(), server);
  await w.send({ type: 'pllint-schema', table: 'A$B#C' });
  assert.strictEqual(server.schemaCalls[0].url, SERVER.real + '/guard/schema/columns/A%24B%23C');
});

test('schema: a server error is reported, not taken for "not installed"', async () => {
  const w = worker(KEYSTORE(), schemaServer(() => reply(500, { error: 'boom' })));
  const r = await w.send({ type: 'pllint-schema', table: 'T' });
  assert.deepStrictEqual([r.ok, /HTTP 500/.test(r.error)], [false, true]);
});

test('schema: the key is only sent to the saved server (never to a guessed address)', async () => {
  const server = schemaServer(() => reply(200, TABLE));
  const w = worker(KEYSTORE(), server);
  await w.send({ type: 'pllint-schema', table: 'T' });
  for (const u of w.withAuth) assert.ok(u.startsWith(SERVER.real), 'credentials sent to ' + u);
});

test('the connection test tells whether column completion is installed', async () => {
  const installed = worker(KEYSTORE(), schemaServer(() => reply(404, { error: 'not-found' })));
  assert.strictEqual((await installed.send({ type: 'pllint-test' })).schema, 'installed');
  const missing = worker(KEYSTORE(), schemaServer(() => reply(404)));
  assert.strictEqual((await missing.send({ type: 'pllint-test' })).schema, 'missing');
  const broken = worker(KEYSTORE(), schemaServer(() => reply(500, {})));
  const r = await broken.send({ type: 'pllint-test' });
  assert.deepStrictEqual([r.ok, r.schema], [true, 'unknown']);                  // the connection itself is fine
});

test('the connection test still works on a server with no schema answer at all', async () => {
  const w = worker(KEYSTORE(), SERVER);
  const r = await w.send({ type: 'pllint-test' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.schema, 'missing');
});

const tablesServer = (answer) => Object.assign({ tableCalls: [] }, SERVER, {
  tablesAnswer(url, auth) { this.tableCalls.push({ url, auth }); return answer(url, auth); }
});
const LIST = { tables: [{ n: 'DET_INVENTAIRE', t: 'T' }, { n: 'V_STOCK', t: 'V' }] };

test('tables: the list is asked with the token and returned as it is', async () => {
  const server = tablesServer(() => reply(200, LIST));
  const w = worker(KEYSTORE(), server);
  const r = await w.send({ type: 'pllint-schema-tables' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.found, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.data.tables)), LIST.tables);
  assert.strictEqual(server.tableCalls[0].url, SERVER.real + '/guard/schema/tables');
  assert.ok(/^Bearer /.test(server.tableCalls[0].auth));
});

test('tables: ORDS\' own 404 means the install script was not run (again) at that address', async () => {
  const w = worker(KEYSTORE(), tablesServer(() => reply(404, { code: 'NotFound' })));
  const r = await w.send({ type: 'pllint-schema-tables' });
  assert.deepStrictEqual([r.ok, r.data.found, r.data.installed], [true, false, false]);
});

test('tables: an expired token is renewed once, then the answer is used', async () => {
  let n = 0;
  const server = tablesServer(() => (++n === 1 ? reply(401) : reply(200, LIST)));
  const w = worker(KEYSTORE(), server);
  assert.strictEqual((await w.send({ type: 'pllint-schema-tables' })).data.found, true);
  assert.strictEqual(server.tableCalls.length, 2);
});

test('tables: a server error is reported, not taken for "not installed"', async () => {
  const w = worker(KEYSTORE(), tablesServer(() => reply(500, {})));
  const r = await w.send({ type: 'pllint-schema-tables' });
  assert.deepStrictEqual([r.ok, /HTTP 500/.test(r.error)], [false, true]);
});

test('tables: an answer that is not the expected JSON gives a list that is null, never a broken one', async () => {
  for (const answer of [() => reply(200), () => reply(200, {}), () => reply(200, { tables: 'x' }), () => reply(200, { tables: { n: 'T' } }), () => reply(200, null)]) {
    const w = worker(KEYSTORE(), tablesServer(answer));
    const r = await w.send({ type: 'pllint-schema-tables' });
    assert.deepStrictEqual([r.ok, r.data.found, r.data.tables], [true, true, null]);
  }
});

test('tables: nothing the page sends changes the request, and the key only goes to the saved server', async () => {
  const server = tablesServer(() => reply(200, LIST));
  const w = worker(KEYSTORE(), server);
  await w.send({ type: 'pllint-schema-tables', table: '../../x', url: 'https://evil.example/', path: '../oauth/token' });
  assert.strictEqual(server.tableCalls.length, 1);
  assert.strictEqual(server.tableCalls[0].url, SERVER.real + '/guard/schema/tables');
  for (const u of w.withAuth) assert.ok(u.startsWith(SERVER.real), 'credentials sent to ' + u);
});

test('the connection test tells whether the list of tables is installed too (it needs install.sql to be run again)', async () => {
  const both = Object.assign(tablesServer(() => reply(200, LIST)), { schema: () => reply(404, { error: 'not-found' }) });
  const a = await worker(KEYSTORE(), both).send({ type: 'pllint-test' });
  assert.deepStrictEqual([a.schema, a.tables], ['installed', 'installed']);

  const columnsOnly = Object.assign(tablesServer(() => reply(404)), { schema: () => reply(404, { error: 'not-found' }) });
  const b = await worker(KEYSTORE(), columnsOnly).send({ type: 'pllint-test' });
  assert.deepStrictEqual([b.schema, b.tables], ['installed', 'missing'], 'the first script was run, not the new one');

  const broken = Object.assign(tablesServer(() => reply(500, {})), { schema: () => reply(404, { error: 'not-found' }) });
  const c = await worker(KEYSTORE(), broken).send({ type: 'pllint-test' });
  assert.deepStrictEqual([c.ok, c.tables], [true, 'unknown']);
});
