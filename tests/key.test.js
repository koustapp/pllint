const test = require('node:test');
const assert = require('node:assert');
const { schemaNote, encodeKey, decodeKey, validateBaseUrl, deduceBase, candidateBases, connectionPlan } = require('../extension/key.js');

const URL_ = 'https://apex.example.com/ords/my_alias';
const ID = 'AbCdEf123_-xyz..', SECRET = 'Zz9Yy8-Xx7_Ww6..';
const b = (o) => 'pll1.' + btoa(JSON.stringify(o));

test('round trip with address and alias', () => {
  const key = encodeKey(URL_, ID, SECRET, 'my_alias');
  assert.ok(key.startsWith('pll1.'));
  assert.deepStrictEqual(decodeKey(key), {
    baseUrl: URL_, origin: 'https://apex.example.com', pattern: 'https://apex.example.com/*',
    alias: 'my_alias', schema: null, clientId: ID, clientSecret: SECRET });
});

test('key without address (SQL script case): alias only, address to deduce', () => {
  const d = decodeKey(encodeKey(null, ID, SECRET, 'rest'));
  assert.strictEqual(d.baseUrl, null);
  assert.strictEqual(d.pattern, null);
  assert.strictEqual(d.alias, 'rest');
});

test('key with neither address nor alias: valid (the user will give the REST services address)', () => {
  const d = decodeKey(encodeKey(null, ID, SECRET));
  assert.deepStrictEqual([d.baseUrl, d.alias, d.clientId], [null, null, ID]);
});

test('format produced by the SQL script: JSON_OBJECT ... ABSENT ON NULL then BASE64_ENCODE', () => {
  // Oracle may escape "/" (\/) and wraps base64 every 64 columns
  const json = '{"i":"' + ID + '","s":"' + SECRET + '","a":"rest","u":"https:\\/\\/apex.example.com\\/ords\\/rest"}';
  const b64 = Buffer.from(json).toString('base64').replace(/(.{64})/g, '$1\r\n');
  const d = decodeKey('pll1.' + b64);
  assert.strictEqual(d.baseUrl, 'https://apex.example.com/ords/rest');
  assert.strictEqual(d.alias, 'rest');
  const withoutUrl = decodeKey('pll1.' + Buffer.from('{"i":"x","s":"y","a":"rest"}').toString('base64'));
  assert.strictEqual(withoutUrl.baseUrl, null);
});

test('explicit null values tolerated (NULL ON NULL)', () => {
  const d = decodeKey(b({ i: ID, s: SECRET, a: null, u: null }));
  assert.deepStrictEqual([d.baseUrl, d.alias], [null, null]);
});

test('spaces and line breaks pasted with the key: tolerated', () => {
  const key = encodeKey(URL_, ID, SECRET);
  assert.strictEqual(decodeKey('  ' + key.slice(0, 20) + '\n' + key.slice(20) + ' \n').clientId, ID);
});

test('the secret may contain ":" and quotes', () => {
  assert.strictEqual(decodeKey(encodeKey(URL_, 'id', 'a:b"c')).clientSecret, 'a:b"c');
});

test('an unusable alias is IGNORED, the key itself stays valid (never put in a path)', () => {
  for (const a of ['../x', 'a/b', 'a b', '', 'x'.repeat(101), 5, ['a'], { a: 1 }]) {
    const d = decodeKey(b({ i: ID, s: SECRET, a }));
    assert.ok(d, 'the key must stay valid: ' + JSON.stringify(a));
    assert.strictEqual(d.alias, null, JSON.stringify(a));
    assert.strictEqual(d.clientId, ID);
  }
});

test('invalid keys -> null', () => {
  for (const bad of [null, undefined, 42, '', 'pll1.', 'no-prefix',
                     'xx1.' + btoa('id:secret'),
                     'pll1.%%%not-base64%%%', 'pll1.' + btoa('not json'),
                     b({ i: ID }), b({ s: SECRET }), b({ i: '', s: SECRET }), b({ i: ID, s: '' }),
                     b({ i: 5, s: SECRET }), b(null), b([1, 2]),
                     b({ i: ID, s: SECRET, u: 'http://apex.example.com/x' }),    // address present but invalid
                     b({ i: ID, s: SECRET, u: 5 })]) {
    assert.strictEqual(decodeKey(bad), null, String(bad));
  }
});

test('non-Latin-1 characters: encoding fails instead of producing a wrong key', () => {
  assert.throws(() => encodeKey(URL_, 'id\u00e9\u20ac', 'x'));
});

test('address: trailing slash removed, path and port kept', () => {
  assert.strictEqual(validateBaseUrl('https://h.example.com/ords/x/').base, 'https://h.example.com/ords/x');
  assert.strictEqual(validateBaseUrl('https://h.example.com').base, 'https://h.example.com');
  const p = validateBaseUrl('https://h.example.com:8443/ords/x');
  assert.strictEqual(p.base, 'https://h.example.com:8443/ords/x');
  assert.strictEqual(p.pattern, 'https://h.example.com/*');     // Chrome permission patterns have no port
});

test('http refused except for localhost', () => {
  assert.strictEqual(validateBaseUrl('http://apex.example.com/ords/x'), null);
  assert.ok(validateBaseUrl('http://localhost:8080/ords/x'));
  assert.ok(validateBaseUrl('http://127.0.0.1:8080/ords/x'));
});

test('dangerous or absurd addresses refused', () => {
  for (const u of ['javascript:alert(1)', 'ftp://h.example.com', 'https://user:pass@h.example.com/ords',
                   'https://h.example.com/ords?x=1', 'https://h.example.com/ords#a', 'not an address', '', null]) {
    assert.strictEqual(validateBaseUrl(u), null, String(u));
  }
});

test('builder page (real case) + alias -> REST services address', () => {
  assert.strictEqual(
    deduceBase('https://dev.example.com/ords/r/apex/rest/resource-handler?p0_selected_node=TH1&session=216808264991876', 'rest'),
    'https://dev.example.com/ords/rest');
});

test('application page and legacy f?p= form -> REST services address', () => {
  assert.strictEqual(deduceBase('https://h.example.com/ords/r/myws/myapp/home?session=1', 'my_alias'), 'https://h.example.com/ords/my_alias');
  assert.strictEqual(deduceBase('https://h.example.com/ords/f?p=4550:1:123', 'my_alias'), 'https://h.example.com/ords/my_alias');
});

test('address of one of their REST services + alias', () => {
  assert.strictEqual(deduceBase('https://h.example.com/ords/rest/guard/validate', 'rest'), 'https://h.example.com/ords/rest');
  assert.strictEqual(deduceBase('https://h.example.com/ords/rest/employees/', 'rest'), 'https://h.example.com/ords/rest');
});

test('ORDS root pasted + alias; custom context; port', () => {
  assert.strictEqual(deduceBase('https://h.example.com/ords/', 'rest'), 'https://h.example.com/ords/rest');
  assert.strictEqual(deduceBase('https://h.example.com/my_context/r/w/a/1', 'al'), 'https://h.example.com/my_context/al');
  assert.strictEqual(deduceBase('https://h.example.com:8443/ords/r/x/y', 'al'), 'https://h.example.com:8443/ords/al');
});

test('without alias: the pasted address must be the REST services one (/guard/validate is removed)', () => {
  assert.strictEqual(deduceBase('https://h.example.com/ords/rest', null), 'https://h.example.com/ords/rest');
  assert.strictEqual(deduceBase('https://h.example.com/ords/rest/guard/validate', null), 'https://h.example.com/ords/rest');
  assert.strictEqual(deduceBase('https://h.example.com/ords/rest/guard', null), 'https://h.example.com/ords/rest');
});

test('without alias, an APEX page cannot be used to guess: refused', () => {
  assert.strictEqual(deduceBase('https://h.example.com/ords/r/apex/rest/resource-handler', null), null);
  assert.strictEqual(deduceBase('https://h.example.com/ords/f?p=1', null), null);
});

test('deduction: invalid or dangerous addresses refused', () => {
  for (const u of ['', 'garbage', 'http://h.example.com/ords/r/x', 'javascript:alert(1)',
                   'https://user:pw@h.example.com/ords/r/x', null, undefined]) {
    assert.strictEqual(deduceBase(u, 'rest'), null, String(u));
  }
});

test('deduction: the result is always a valid address', () => {
  for (const u of ['https://h.example.com/ords/r/a/b', 'https://h.example.com/ords/', 'https://h.example.com']) {
    assert.ok(validateBaseUrl(deduceBase(u, 'rest')), u);
  }
});

const PAGE = 'https://dev.example.com/ords/r/apex/rest/resource-handler?p0_selected_node=TH1&session=216';

test('candidates: the deduced address comes first', () => {
  assert.strictEqual(candidateBases(PAGE, 'rest')[0], 'https://dev.example.com/ords/rest');
});

test('candidates: the right address is found even when the key\'s alias is wrong', () => {
  const c = candidateBases(PAGE, 'wrong_alias');
  assert.strictEqual(c[0], 'https://dev.example.com/ords/wrong_alias');   // tried first, will answer 404
  assert.ok(c.includes('https://dev.example.com/ords/rest'), 'the real address must be among the candidates');
});

test('candidates: the right address is found even without any alias', () => {
  assert.ok(candidateBases(PAGE, null).includes('https://dev.example.com/ords/rest'));
});

test('candidates: from a REST service address too', () => {
  const c = candidateBases('https://h.example.com/ords/rest/guard/validate', 'other');
  assert.ok(c.includes('https://h.example.com/ords/rest'));
});

test('candidates: valid, unique, same origin, limited', () => {   // (up to 80)
  for (const a of [PAGE, 'https://h.example.com:8443/a/b/c/d/e/f/g/h/i/j/k', 'https://h.example.com']) {
    const c = candidateBases(a, 'rest');
    assert.ok(c.length > 0 && c.length <= 80);
    assert.strictEqual(new Set(c).size, c.length);
    const origin = new URL(a).origin;
    for (const x of c) {
      assert.ok(validateBaseUrl(x), x);
      assert.strictEqual(new URL(x).origin, origin, 'candidate left the site: ' + x);
    }
  }
});

test('candidates: nothing for invalid or dangerous addresses', () => {
  for (const a of ['', 'garbage', 'http://h.example.com/ords/r/x', 'https://user:pw@h.example.com/ords', null, undefined]) {
    assert.deepStrictEqual(candidateBases(a, 'rest'), [], String(a));
  }
});

test('without alias, a bare site address (no path) is never the REST services address', () => {
  assert.strictEqual(deduceBase('https://h.example.com', null), null);
  assert.strictEqual(deduceBase('https://h.example.com/', null), null);
  assert.strictEqual(deduceBase('https://h.example.com/guard/validate', null), null);   // nothing left once /guard/validate is removed
});

const TAB = 'https://dev.example.com/ords/r/apex/rest/resource-handler?p0_selected_node=TH1&session=216';

test('popup: key with alias + open APEX page -> REST address, nothing else to type', () => {
  const p = connectionPlan(TAB, encodeKey(null, ID, SECRET, 'rest'));
  assert.strictEqual(p.base, 'https://dev.example.com/ords/rest');
  assert.strictEqual(p.origin, 'https://dev.example.com');
  assert.strictEqual(p.pattern, 'https://dev.example.com/*');
  assert.strictEqual(p.hint, 'https://dev.example.com/ords/r/apex/rest/resource-handler');   // no session id kept
  assert.ok(p.key.startsWith('pll1.'));
});

test('popup: key WITHOUT alias still works (the address is searched later from the page)', () => {
  const p = connectionPlan(TAB, encodeKey(null, ID, SECRET));
  assert.ok(!p.error);
  assert.ok(candidateBases(p.hint, null).includes('https://dev.example.com/ords/rest'));
  assert.strictEqual(p.origin, 'https://dev.example.com');
});

test('popup: the key\'s own address wins over the page', () => {
  const p = connectionPlan(TAB, encodeKey('https://dev.example.com/ords/other', ID, SECRET, 'other'));
  assert.strictEqual(p.base, 'https://dev.example.com/ords/other');
});

test('popup: pasted key with line breaks is cleaned', () => {
  const k = encodeKey(null, ID, SECRET, 'rest');
  assert.strictEqual(connectionPlan(TAB, '  ' + k.slice(0, 15) + '\n' + k.slice(15) + ' ').key, k);
});

test('popup: invalid key and non-APEX pages are refused', () => {
  assert.deepStrictEqual(connectionPlan(TAB, 'pll1.garbage'), { error: 'invalid-key' });
  assert.deepStrictEqual(connectionPlan(TAB, ''), { error: 'invalid-key' });
  const k = encodeKey(null, ID, SECRET, 'rest');
  for (const u of ['chrome://extensions', 'about:blank', 'http://dev.example.com/ords/r/x', 'https://u:p@dev.example.com/', 'garbage', '', null, undefined]) {
    assert.deepStrictEqual(connectionPlan(u, k), { error: 'not-an-apex-page' }, String(u));
  }
});

const SQL_PAGE = 'https://dev.example.com/ords/r/apex/sql-workshop/sqlcommandprocessor?session=203553704478834';

test('popup: key with alias works from ANY page, even one that does not contain the alias', () => {
  const p = connectionPlan(SQL_PAGE, encodeKey(null, ID, SECRET, 'rest'));
  assert.strictEqual(p.base, 'https://dev.example.com/ords/rest');
});

test('popup: no alias + SQL Workshop page: the right address is among the candidates (common names), never first by luck', () => {
  // the real case of the screenshot: nothing in the page says "rest", the alias is a common name
  const cands = candidateBases(SQL_PAGE, null);
  assert.ok(cands.includes('https://dev.example.com/ords/rest'));
  assert.ok(candidateBases(SQL_PAGE, null).every(c => c.startsWith('https://dev.example.com')));
});

test('candidates: the key\'s own hints (alias, schema name) come before the common names', () => {
  const c = candidateBases(SQL_PAGE, ['special_alias', 'my_schema']);
  assert.strictEqual(c[0], 'https://dev.example.com/ords/special_alias');
  assert.strictEqual(c[1], 'https://dev.example.com/ords/my_schema');
  assert.ok(c.indexOf('https://dev.example.com/ords/my_schema') < c.indexOf('https://dev.example.com/ords/rest'));
});

test('key: the schema name travels in the key as an optional hint (and is ignored when unsafe)', () => {
  const ok = decodeKey(b({ i: ID, s: SECRET, a: 'rest', n: 'my_schema_ws' }));
  assert.deepStrictEqual([ok.alias, ok.schema], ['rest', 'my_schema_ws']);
  const bad = decodeKey(b({ i: ID, s: SECRET, n: '../x' }));
  assert.ok(bad); assert.strictEqual(bad.schema, null);
  assert.strictEqual(decodeKey(b({ i: ID, s: SECRET })).schema, null);
});

test('popup: no alias, schema name known: the provisional address is built from it', () => {
  const p = connectionPlan(SQL_PAGE, b({ i: ID, s: SECRET, n: 'my_schema_ws' }));
  assert.strictEqual(p.base, 'https://dev.example.com/ords/my_schema_ws');
});

test('popup: the user then gives one REST address and the base is deduced from it', () => {
  const k = encodeKey(null, ID, SECRET);
  const p = connectionPlan(SQL_PAGE, k, 'https://dev.example.com/ords/rest/guard/validate');
  assert.strictEqual(p.base, 'https://dev.example.com/ords/rest');
  assert.strictEqual(p.hint, 'https://dev.example.com/ords/rest/guard/validate');   // later searches start from it
  // Without an alias, the end of the alias cannot be known from another service address: the first guess is the
  // pasted prefix, and the credential-free search (which starts from the hint) must reach the right address.
  const other = connectionPlan(SQL_PAGE, k, 'https://dev.example.com/ords/rest/employees/');
  assert.ok(candidateBases(other.hint, null).includes('https://dev.example.com/ords/rest'));
});

test('popup: a REST address with an alias-bearing key also works', () => {
  const p = connectionPlan(SQL_PAGE, encodeKey(null, ID, SECRET, 'rest'), 'https://dev.example.com/ords/rest/guard/validate');
  assert.strictEqual(p.base, 'https://dev.example.com/ords/rest');
});

test('popup: unusable REST addresses are refused, not guessed', () => {
  const k = encodeKey(null, ID, SECRET);
  for (const a of ['garbage', 'http://dev.example.com/ords/rest', 'https://u:p@dev.example.com/ords/rest', 'https://dev.example.com']) {
    assert.deepStrictEqual(connectionPlan(SQL_PAGE, k, a), { error: 'bad-address' }, a);
  }
});

test('a key with another prefix is refused, never half-accepted', () => {
  const old = (prefix) => prefix + btoa(JSON.stringify({ i: 'ID', s: 'SEC', a: 'rest' }));
  assert.strictEqual(decodeKey(old('xx1.')), null);
  assert.ok(decodeKey(old('pll1.')), 'the same content with the right prefix is a valid key');
  assert.ok(encodeKey(null, 'ID', 'SEC', 'rest').startsWith('pll1.'));
});

test('the connection test sentence about the list of tables: it tells when install.sql has to be run again', () => {
  assert.match(schemaNote('installed', 'installed'), /Column completion and the list of tables are ready/);
  assert.match(schemaNote('installed', 'missing'), /list of tables needs install\.sql to be run again/);
  assert.match(schemaNote('installed', 'unknown'), /^ Column completion is ready\.$/);
  assert.match(schemaNote('installed'), /^ Column completion is ready\.$/, 'without the second status: the old sentence');
  assert.match(schemaNote('missing', 'installed'), /not installed/, 'no columns: the main message wins');
  assert.strictEqual(schemaNote('unknown', 'installed'), '');
});

test('the connection test sentence about column completion', () => {
  assert.match(schemaNote('installed'), /ready/);
  assert.match(schemaNote('missing'), /not installed.*install\.sql/);
  assert.strictEqual(schemaNote('unknown'), '');
  assert.strictEqual(schemaNote(undefined), '');
});
