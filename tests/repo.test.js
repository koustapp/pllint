// Checks on the repository itself: nothing internal may leak, the manifest must stay healthy.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.name === 'node_modules' || e.name.startsWith('.') ? [] :
    e.isDirectory() ? filesIn(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}
const ALL = filesIn(ROOT).filter(f => !/\.(zip|png|jpg)$/.test(f));
const EXT = path.join(ROOT, 'extension');
const where = (f) => [ROOT, EXT, path.join(ROOT, 'sql')].map(d => path.join(d, f)).find(fs.existsSync) || path.join(ROOT, f);
const read = (f) => fs.readFileSync(where(f), 'utf8');

test('no internal address or name in the repository (file names included; skipped when no private list is given)', () => {
  // The private names live outside the repository: PLLINT_FORBIDDEN="name1|name2" (regex alternatives), or the git-ignored file .forbidden.
  const list = process.env.PLLINT_FORBIDDEN || (fs.existsSync(path.join(ROOT, '.forbidden')) ? fs.readFileSync(path.join(ROOT, '.forbidden'), 'utf8').trim().split(/\s*\n\s*/).join('|') : '');
  if (!list) return;                                                                 // nothing to check on this machine
  const forbidden = [new RegExp(list, 'i')];
  for (const f of ALL.filter(f => !f.endsWith('repo.test.js'))) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of forbidden) {
      assert.ok(!re.test(text), path.relative(ROOT, f) + ' contains ' + re);
      assert.ok(!re.test(path.basename(f)), 'file name ' + path.relative(ROOT, f) + ' contains ' + re);
    }
  }
});

const CREDIT_FILES = ['README.md', 'package.json', 'LICENSE', 'PRIVACY.md', path.join('store', 'listing.md'), path.join('extension', 'manifest.json')];
test('the brand name "Koust" only appears in the credit files', () => {
  for (const f of ALL.filter(f => !f.endsWith('repo.test.js'))) {
    const rel = path.relative(ROOT, f);
    if (CREDIT_FILES.includes(rel)) continue;
    assert.ok(!/koust/i.test(fs.readFileSync(f, 'utf8')), rel + ' mentions Koust (only ' + CREDIT_FILES.join(' and ') + ' may)');
  }
});

test('the credit is there, and says what is true: Koust directed and tested, Claude (Anthropic) wrote most of the code', () => {
  const r = read('README.md');
  assert.ok(/## Credits/.test(r) && /\*\*Koust\*\*/.test(r) && /\*\*Claude\*\*/.test(r) && /Anthropic/.test(r));
  assert.ok(/not affiliated with or endorsed by Anthropic/.test(r));
  assert.strictEqual(JSON.parse(read('package.json')).author, 'Koust');
});

test('no hard-coded secret (token, password, pll1 key)', () => {
  for (const f of ALL.filter(f => !f.includes(path.sep + 'tests' + path.sep))) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!/pll1\.[A-Za-z0-9+\/=]{20,}/.test(text), path.relative(ROOT, f) + ' contains a key');
    assert.ok(!/Bearer\s+[A-Za-z0-9._-]{15,}/.test(text), path.relative(ROOT, f) + ' contains a token');
  }
});

test('manifest: MV3, no permanent host permission, no resource exposed to sites', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.strictEqual(m.manifest_version, 3);
  assert.deepStrictEqual([...m.permissions].sort(), ['activeTab', 'scripting', 'storage']);   // activeTab: only the page the user clicked on
  assert.strictEqual(m.host_permissions, undefined);
  assert.strictEqual(m.content_scripts, undefined);                // injection only on the user's own site
  assert.strictEqual(m.web_accessible_resources, undefined);
  for (const o of m.optional_host_permissions) {
    assert.ok(/^https:\/\/\*\/\*$|^http:\/\/(localhost|127\.0\.0\.1)\/\*$/.test(o), 'unexpected optional host: ' + o);
  }
});

test('manifest: referenced files exist (and Firefox\'s background.scripts matches the service worker)', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.deepStrictEqual(m.background.scripts, ['key.js', m.background.service_worker]);
  assert.ok(/@/.test(m.browser_specific_settings.gecko.id) && m.browser_specific_settings.gecko.data_collection_permissions.required.length > 0);
  for (const f of [m.background.service_worker, m.options_page, m.action.default_popup]) assert.ok(fs.existsSync(path.join(EXT, f)), f);
});

test('scripts injected by the service worker: files exist, in the right order', () => {
  const bg = read('background.js');
  const main = /id: 'pllint-main'[^]*?js: \[([^\]]*)\]/.exec(bg)[1].match(/'([^']+)'/g).map(x => x.slice(1, -1));
  assert.deepStrictEqual(main, ['rules.js', 'page.js']);             // page.js needs rules.js
  const relay = /id: 'pllint-relay'[^]*?js: \[([^\]]*)\]/.exec(bg)[1].match(/'([^']+)'/g).map(x => x.slice(1, -1));
  for (const f of [...main, ...relay]) assert.ok(fs.existsSync(path.join(EXT, f)), f);
});

test('options.html and popup.html: loaded scripts exist', () => {
  for (const page of ['options.html', 'popup.html']) {
    for (const m of read(page).matchAll(/<script src="([^"]+)"/g)) {
      assert.ok(fs.existsSync(path.join(EXT, m[1])), page + ' loads ' + m[1]);
    }
  }
});

test('SQL scripts: no "&" character (SQL*Plus substitution) and blocks separated by "/"', () => {
  for (const f of ALL.filter(f => f.endsWith('.sql') && !f.includes('handlers'))) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes('&'), path.relative(ROOT, f) + ' contains &');
    assert.ok(/^\/\s*$/m.test(t), path.relative(ROOT, f) + ' has no / separator');
  }
});

test('install script: the module is deleted if it is not protected', () => {
  const t = read('install.sql');
  assert.ok(t.includes('DEFINE_PRIVILEGE'));
  const after = t.slice(t.indexOf('IF n = 0 THEN'));
  assert.ok(/IF n = 0 THEN\s+ORDS\.DELETE_MODULE/.test(after), 'the module must be deleted when no privilege protects it');
});

test('SQL package: no LENGTHB on a CLOB (ORA-22998 with a multibyte character set)', () => {
  const sql = read('install.sql');
  assert.ok(!/LENGTHB\s*\(/i.test(sql.replace(/--[^\n]*/g, '')), 'LENGTHB is forbidden: use DBMS_LOB.GETLENGTH');
  assert.ok(sql.includes('DBMS_LOB.GETLENGTH'));
});

test('install script: a failed self-test raises a visible error (DBMS_OUTPUT is hidden in SQL Scripts)', () => {
  assert.ok(/RAISE_APPLICATION_ERROR\(-20004/.test(read('install.sql')));
});

test('SQL scripts: no GRANT (the keys view contains secrets)', () => {
  for (const f of ['install.sql', 'new_key.sql', 'uninstall.sql']) {
    assert.ok(!/\bGRANT\s+(SELECT|ALL|EXECUTE)\b/i.test(read(f).replace(/--[^\n]*/g, '')), f + ' grants a privilege');
  }
});

test('keys view: the fragile ORDS dictionary read is isolated in PLLINT_ALIAS, with a fallback without alias', () => {
  const sql = read('install.sql');
  assert.strictEqual((sql.match(/CREATE OR REPLACE VIEW pllint_alias/g) || []).length, 2);   // with the dictionary, then NULL fallback
  assert.strictEqual((sql.match(/CREATE OR REPLACE VIEW pllint_keys/g) || []).length, 1);
  assert.ok(sql.includes('CROSS JOIN pllint_alias'));
  assert.ok(sql.includes("ESCAPE '\\'"));
});

test('the uninstall script removes both views', () => {
  const u = read('uninstall.sql');
  assert.ok(u.includes("'pllint_keys'") && u.includes("'pllint_alias'") && u.includes('DROP VIEW'));
});

test('discovery never sends the key to a guessed address (credential-free probe)', () => {
  const bg = read('background.js');
  const fn = bg.slice(bg.indexOf('async function discoverBase'), bg.indexOf('async function callValidate'));
  assert.ok(fn.includes('/guard/validate'));
  assert.ok(!/Authorization|requestToken|clientSecret/.test(fn), 'discoverBase must not use credentials');
});

test('the linter has a command name and the file is executable with a shebang', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.name, 'pllint');
  assert.strictEqual(pkg.bin['pllint'], 'cli/lint.js');
  fs.accessSync(path.join(ROOT, pkg.bin['pllint']), fs.constants.X_OK);
  assert.ok(read('cli/lint.js').startsWith('#!/usr/bin/env node'));
});

test('the extension is named PLLint', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.strictEqual(m.name, 'PLLint');
  assert.strictEqual(m.action.default_title, 'PLLint');
  assert.ok(read('popup.html').includes('<h1>PLLint</h1>'));
});

test('the README carries the Oracle disclaimer', () => {
  const r = read('README.md');
  assert.ok(/not affiliated with, endorsed by or sponsored by Oracle/.test(r));
});

const zlib = require('node:zlib');
function readPng(file) {
  const buf = fs.readFileSync(file);
  assert.strictEqual(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file + ' is not a PNG');
  let pos = 8, ihdr = null; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('ascii', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colorType: data[9], interlace: data[12] };
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  assert.ok(ihdr, file + ': no IHDR');
  if (ihdr.depth !== 8 || ihdr.colorType !== 6 || ihdr.interlace !== 0) return { ...ihdr, pixels: null };   // reported by the callers
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = ihdr.width * 4;
  const px = Buffer.alloc(stride * ihdr.height);
  for (let y = 0; y < ihdr.height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[x - 4] : 0, b = y > 0 ? px[(y - 1) * stride + x] : 0, c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0;
      let v = line[x];
      if (filter === 1) v += a; else if (filter === 2) v += b; else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      out[x] = v & 255;
    }
  }
  return { ...ihdr, pixels: px };
}
const pixel = (png, x, y) => Array.from(png.pixels.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));

test('the manifest declares the four icon sizes, and the toolbar icons', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.deepStrictEqual(Object.keys(m.icons).sort(), ['128', '16', '32', '48']);
  assert.deepStrictEqual(Object.keys(m.action.default_icon).sort(), ['16', '32']);
  for (const f of [...Object.values(m.icons), ...Object.values(m.action.default_icon)]) assert.ok(fs.existsSync(path.join(EXT, f)), f);
});

test('each icon is a square PNG of the declared size, 8-bit RGBA', () => {
  const m = JSON.parse(read('manifest.json'));
  for (const [size, f] of Object.entries(m.icons)) {
    const png = readPng(path.join(EXT, f));
    assert.deepStrictEqual([png.width, png.height], [+size, +size], f + ' has the wrong dimensions');
    assert.ok(png.pixels, f + ' must be 8-bit RGBA, not interlaced (it has no real alpha channel otherwise)');
  }
});

test('the icons have a REAL transparent background (not a painted checkerboard), and an opaque shield', () => {
  const m = JSON.parse(read('manifest.json'));
  for (const [size, f] of Object.entries(m.icons)) {
    const png = readPng(path.join(EXT, f)), n = +size;
    for (const [x, y] of [[0, 0], [n - 1, 0], [0, n - 1]]) assert.strictEqual(pixel(png, x, y)[3], 0, f + ': the corner (' + x + ',' + y + ') must be transparent');
    assert.strictEqual(pixel(png, n >> 1, n >> 1)[3], 255, f + ': the centre must be opaque');
    let transparent = 0; for (let i = 3; i < png.pixels.length; i += 4) if (png.pixels[i] === 0) transparent++;
    assert.ok(transparent / (n * n) > 0.08, f + ': the transparent area is too small (' + transparent + ' px)');
    // a painted checkerboard would show many opaque light-grey pixels
    let paintedGrey = 0; for (let i = 0; i < png.pixels.length; i += 4) {
      const [r, g, b, a] = [png.pixels[i], png.pixels[i + 1], png.pixels[i + 2], png.pixels[i + 3]];
      if (a === 255 && r > 200 && Math.abs(r - g) < 6 && Math.abs(g - b) < 6 && r < 245) paintedGrey++;
    }
    assert.ok(paintedGrey / (n * n) < 0.02, f + ': it looks like a checkerboard is painted in the picture');
  }
});

test('the icons use no Oracle red (the badge is amber on purpose: the project is not an Oracle product)', () => {
  const files = [...Object.values(JSON.parse(read('manifest.json')).icons), '../assets/logo.png'];
  for (const f of files) {
    const png = readPng(path.join(EXT, f)); assert.ok(png.pixels, f);
    let red = 0, opaque = 0;
    for (let i = 0; i < png.pixels.length; i += 4) {
      if (png.pixels[i + 3] < 200) continue; opaque++;
      const [r, g, b] = [png.pixels[i], png.pixels[i + 1], png.pixels[i + 2]];
      if (r > 170 && g < 90 && b < 90) red++;
    }
    assert.ok(red / opaque < 0.002, f + ' contains red pixels (' + red + '): use the amber badge');
  }
});

test('the master logo is there (to export the sizes again) and transparent', () => {
  for (const f of ['assets/logo.png']) {
    const png = readPng(path.join(ROOT, f));
    assert.deepStrictEqual([png.width, png.height], [1024, 1024], f);
    assert.ok(png.pixels && pixel(png, 2, 2)[3] === 0 && pixel(png, 1021, 1021)[3] === 0, f + ' must have a transparent background');
  }
});

test('the README shows the logo', () => {
  const m = /<img src="(assets\/[^"]+)"/.exec(read('README.md'));
  assert.ok(m, 'the README has no logo image');
  assert.ok(fs.existsSync(path.join(ROOT, m[1])), m[1]);
});

test('the MIT licence is there, complete, and consistent with the README and package.json', () => {
  const lic = read('LICENSE').replace(/\s+/g, ' ');
  assert.ok(lic.startsWith('MIT License Copyright (c) 2026 Koust Permission is hereby granted, free of charge'));
  for (const phrase of ['to deal in the Software without restriction', 'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND', 'IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY']) {
    assert.ok(lic.includes(phrase), 'the licence text lacks: ' + phrase);
  }
  assert.strictEqual(JSON.parse(read('package.json')).license, 'MIT');
  assert.ok(/\[MIT License\]\(LICENSE\)/.test(read('README.md')));
  assert.ok(!/To be defined by the author/.test(read('README.md')), 'the README still says the licence is undecided');
});

function codeOnly(sql) { return sql.replace(/--[^\n]*/g, ''); }
const INSTALL = () => read('install.sql');
const schemaRegion = (sql) => sql.slice(sql.indexOf('STEP 2/7 (a)'), sql.indexOf('STEP 3/7'));
const moduleBlock = (sql) => /DECLARE\n  c_expose_schema[\s\S]*?\nEND;\n\//.exec(sql)[0];
const handlersOf = (block) => [...block.matchAll(/p_pattern\s*=>\s*'([^']+)',\s*p_method\s*=>\s*'([A-Z]+)',\s*p_source_type\s*=>\s*ORDS\.source_type_plsql,\s*p_source\s*=>\s*q'\[([\s\S]*?)\]'\);/g)]
  .map(m => ({ pattern: m[1], method: m[2], source: m[3] }));
const schemaSelfTest = (sql) => { const a = sql.indexOf('v_name   user_objects'); return sql.slice(a, sql.indexOf('\n/\n', a)); };

test('there is ONE install script: the optional schema script no longer exists', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'sql', 'install.sql')));
  assert.ok(!fs.existsSync(path.join(ROOT, 'sql', 'install_schema.sql')), 'install_schema.sql was merged into install.sql');
  for (const f of ['README.md', 'CONTRIBUTING.md', 'options.html', 'background.js', 'key.js', 'page.js']) {
    assert.ok(!/install_schema/.test(read(f)), f + ' still names the removed script');
  }
});

test('schema part: no GRANT, only reads, only the user\'s own dictionary, no row data', () => {
  const sql = codeOnly(schemaRegion(INSTALL()));
  assert.ok(!/\bGRANT\b/i.test(sql));
  const noText = sql.replace(/'(?:[^']|'')*'/g, "''");
  assert.ok(!/\b(DROP|TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|ALTER)\b/i.test(noText), 'it only reads');
  assert.ok(!/\b(all|dba|cdb)_(tab|ind|objects|col|users)/i.test(sql), 'only the user_* views: what THIS schema owns');
  const pkg = /CREATE OR REPLACE PACKAGE BODY pllint_schema_pkg[\s\S]*?END pllint_schema_pkg;/.exec(sql);
  assert.ok(pkg, 'the package body is there');
  for (const m of pkg[0].matchAll(/\bFROM\s+([a-z_$#]+)/gi)) {
    assert.ok(/^(user_[a-z_]+|pllint_schema_exclude|dual)$/i.test(m[1]), 'the package reads ' + m[1] + ': only the dictionary and the exclusion list are allowed');
  }
  assert.ok(/CREATE OR REPLACE PACKAGE pllint_schema_pkg AUTHID DEFINER AS/i.test(sql), 'it runs with the owner\'s rights, as the dictionary views of the owner are read');
});

test('schema part: every EXECUTE IMMEDIATE is made of fixed text only (no input can reach it)', () => {
  const sql = codeOnly(schemaRegion(INSTALL()));
  const statements = [...sql.matchAll(/EXECUTE\s+IMMEDIATE\s+([\s\S]*?)(?:\bINTO\b|;)/gi)];
  assert.ok(statements.length >= 1);
  for (const m of statements) assert.ok(/^\s*'(?:[^']|'')*'(?:\s*\|\|\s*'(?:[^']|'')*')*\s*$/.test(m[1]), 'not a fixed text: ' + m[1].slice(0, 70));
});

test('schema part: the package body cannot run SQL text at all (no EXECUTE IMMEDIATE, no DBMS_SQL, no dynamic cursor)', () => {
  const pkg = /CREATE OR REPLACE PACKAGE BODY pllint_schema_pkg[\s\S]*?END pllint_schema_pkg;/.exec(codeOnly(INSTALL()))[0];
  assert.ok(!/EXECUTE\s+IMMEDIATE|DBMS_SQL|\bOPEN\b[^;]*\bFOR\b/i.test(pkg));
});

test('schema part: the name is validated before anything else, and the exclusion list is honoured', () => {
  const sql = codeOnly(schemaRegion(INSTALL()));
  assert.ok(sql.includes("REGEXP_LIKE(p_name, '^[A-Za-z][A-Za-z0-9_$#]{0,127}$')"));
  assert.ok(sql.indexOf('REGEXP_LIKE') < sql.indexOf('FROM user_objects'), 'validated before the first lookup');
  assert.ok(/LIKE UPPER\(pattern\) ESCAPE '\\'/.test(sql));
  assert.ok(/IF is_excluded\(v_table\) THEN\s+p_status := 404;/.test(sql), 'an excluded object looks like an unknown one');
  assert.ok(sql.includes('c_max_columns') && sql.includes('c_max_indexes'), 'the size of the answer is capped');
});

test('the REST module: recreated first, one module, three templates, validate in POST, the schema ones in GET only', () => {
  const sql = codeOnly(INSTALL()), block = moduleBlock(sql);
  assert.ok(block.indexOf('ORDS.DELETE_MODULE') >= 0 && block.indexOf('ORDS.DELETE_MODULE') < block.indexOf('ORDS.DEFINE_MODULE'), 'the module is deleted first: no template ever pre-exists');
  assert.strictEqual((sql.match(/ORDS\.DEFINE_MODULE/g) || []).length, 1);
  assert.deepStrictEqual([...block.matchAll(/DEFINE_TEMPLATE\(\s*p_module_name\s*=>\s*'guard',\s*p_pattern\s*=>\s*'([^']+)'/g)].map(m => m[1]),
    ['validate', 'schema/columns/:table_name', 'schema/tables']);
  assert.deepStrictEqual(handlersOf(block).map(h => [h.pattern, h.method]), [['validate', 'POST'], ['schema/columns/:table_name', 'GET'], ['schema/tables', 'GET']]);
  assert.ok(!/p_method\s*=>\s*'(?:PUT|DELETE|PATCH)'/i.test(sql), 'nothing writes');
  for (const m of block.matchAll(/p_module_name\s*=>\s*'([^']+)'/g)) assert.strictEqual(m[1], 'guard');
  assert.ok(!/DEFINE_PRIVILEGE|CREATE_CLIENT|CREATE_ROLE/i.test(block), 'the protection is a separate step');
});

test('the switch: the structure of the schema is exposed unless c_expose_schema is FALSE, and only the schema templates depend on it', () => {
  const block = codeOnly(moduleBlock(INSTALL()));
  assert.ok(block.includes('c_expose_schema CONSTANT BOOLEAN := TRUE;'), 'exposed by default: the completion works out of the box');
  const inside = /IF c_expose_schema THEN([\s\S]*)\n  END IF;\n  COMMIT;/.exec(block);     // (the handlers contain END IF; of their own: take the one before COMMIT)
  assert.ok(inside, 'the switch');
  assert.ok(inside[1].includes("'schema/columns/:table_name'") && inside[1].includes("'schema/tables'"));
  assert.ok(!inside[1].includes("'validate'"), 'the validation never depends on it');
  assert.ok(block.indexOf("'validate'") < block.indexOf('IF c_expose_schema THEN'));
  assert.strictEqual((block.match(/c_expose_schema/g) || []).length, 2, 'declared once, tested once');
});

test('the module is protected, and deleted if it is not (the schema templates are in the same module)', () => {
  const sql = codeOnly(INSTALL());
  assert.ok(/p_patterns\s*=>\s*owa\.vc_arr\('\/guard\/\*'\)/.test(sql) && /p_modules\s*=>\s*owa\.vc_arr\('guard'\)/.test(sql), 'one privilege covers /guard/*, so the schema templates too');
  const protect = sql.slice(sql.indexOf("privilege_name = ''pllint_priv''"));
  assert.ok(/IF n = 0 THEN\s+ORDS\.DELETE_MODULE\(p_module_name => 'guard'\);\s+COMMIT;\s+RAISE_APPLICATION_ERROR\(-20001/.test(protect), 'the module is deleted when NO privilege protects it');
  assert.ok(/privilege_name = ''pllint_priv'' AND module_name = ''guard''/.test(protect));
  assert.ok(sql.indexOf('DEFINE_PRIVILEGE') < sql.indexOf("privilege_name = ''pllint_priv''"), 'checked after being defined');
});

test('only ORDS and OAUTH calls that were already proven on a real server are used (ORDS.DELETE_TEMPLATE has another signature: PLS-00306)', () => {
  const proven = new Set(['ORDS.CREATE_ROLE', 'ORDS.DEFINE_HANDLER', 'ORDS.DEFINE_MODULE', 'ORDS.DEFINE_PRIVILEGE', 'ORDS.DEFINE_TEMPLATE', 'ORDS.DELETE_MODULE',
    'ORDS.SOURCE_TYPE_PLSQL', 'OAUTH.CREATE_CLIENT', 'OAUTH.GRANT_CLIENT_ROLE']);
  const used = new Set([...codeOnly(INSTALL()).matchAll(/\b(ORDS|OAUTH)\.([A-Za-z_]+)/g)].map(m => (m[1] + '.' + m[2]).toUpperCase()));
  for (const name of used) assert.ok(proven.has(name), name + ' was never run on a real server: its signature is unverified');
  assert.ok(used.size >= 8);
});

test('the two schema handlers only call the package and set the status; the list of tables reads nothing from the request', () => {
  const handlers = Object.fromEntries(handlersOf(moduleBlock(INSTALL())).map(h => [h.pattern, h.source]));
  for (const pattern of ['schema/columns/:table_name', 'schema/tables']) {
    assert.ok(!/\bSELECT\b|\bFROM\b|\bEXECUTE\b|\bINSERT\b|\bUPDATE\b/i.test(handlers[pattern]), pattern + ': no SQL in the handler');
    assert.ok(handlers[pattern].includes(':status_code := v_status'), pattern);
  }
  assert.ok(handlers['schema/columns/:table_name'].includes('pllint_schema_pkg.write_table(:table_name, v_status)'));
  assert.ok(handlers['schema/tables'].includes('pllint_schema_pkg.write_tables(v_status)'));
  assert.ok(!/:table_name|:body|:p_/.test(handlers['schema/tables']), 'the list of tables reads nothing from the request');
  assert.ok(handlers.validate.includes('pllint_pkg.validate_code('), 'the validation handler is the one that was validated');
});

test('schema part: the list of tables gives names and a kind only, never a column or a row, and hides what must be hidden', () => {
  const proc = /PROCEDURE write_tables\(p_status OUT NUMBER\) IS[\s\S]*?END write_tables;/.exec(codeOnly(INSTALL()));
  assert.ok(proc);
  assert.deepStrictEqual([...proc[0].matchAll(/APEX_JSON\.WRITE\('([a-z]+)'/g)].map(m => m[1]), ['n', 't'], 'only the name and the kind');
  assert.ok(!/user_tab_cols|user_col_comments|user_indexes/i.test(proc[0]), 'no columns, comments or indexes here');
  assert.ok(/object_type IN \('TABLE', 'VIEW'\)/.test(proc[0]));
  assert.ok(/NOT LIKE 'BIN\$%'/.test(proc[0]), 'not the recycle bin');
  assert.ok(/NOT LIKE 'PLLINT\\_%' ESCAPE '\\'/.test(proc[0]), "not PLLint's own objects");
  assert.ok(/NOT EXISTS \(SELECT 1\s+FROM pllint_schema_exclude e\s+WHERE o\.object_name LIKE UPPER\(e\.pattern\) ESCAPE '\\'\)/.test(proc[0]), 'the exclusion list is honoured');
  assert.ok(/EXIT WHEN v_count >= c_max_tables/.test(proc[0]), 'the size of the answer is capped');
});

test('the schema self-test raises an error on failure, checks the list of tables, and checks that a bad name is refused', () => {
  const test_ = codeOnly(schemaSelfTest(INSTALL()));
  for (const code of ['-20012', '-20013', '-20014']) assert.ok(test_.includes(code), code);
  assert.ok(test_.includes('write_tables(v_status)') && test_.includes("JSON_EXISTS(v_json, '$.tables')"), 'the list of tables is checked');
  assert.ok(test_.includes("write_table('bad name; x', v_status)"), 'a name with a space and a semicolon is refused');
  assert.ok(test_.includes("REGEXP_LIKE(object_name, '^[A-Z][A-Z0-9_$#]*$')"), 'the test table has a plain name (an odd one would fail the test for nothing)');
  assert.ok(test_.lastIndexOf('GET_CLOB_OUTPUT') < test_.lastIndexOf('FREE_OUTPUT'), 'the CLOB is read before the output is freed');
});

test('no scary word anywhere in the code of the script: the script runner of APEX labels a statement from the words it finds ("Table dropped.")', () => {
  const sql = codeOnly(INSTALL()).replace(/RAISE_APPLICATION_ERROR\([^;]*;/g, '');
  assert.ok(!/\b(DROP|TRUNCATE|DELETE|GRANT)\b/i.test(sql), (/\b(DROP|TRUNCATE|DELETE|GRANT)\b/i.exec(sql) || [])[0]);
  assert.ok(/'DR' \|\| 'OP TABLE table_that_does_not_exist'/.test(sql), 'the DDL that must be refused is still tested, written in two pieces');
});

test('the header tells how to hide objects and how not to expose the structure at all', () => {
  const head = INSTALL().slice(0, INSTALL().indexOf('STEP 1/7'));
  assert.ok(head.includes('pllint_schema_exclude') && head.includes('c_expose_schema') && /LIST the structure of this schema/.test(head));
  assert.ok(/Never any row data/.test(head));
});

test('the table description tells whether an insert trigger exists: tables only, the user\'s own triggers, a plain count, nothing else', () => {
  const body = /PROCEDURE write_table\(p_name[\s\S]*?END write_table;/.exec(codeOnly(INSTALL()));
  assert.ok(body, 'write_table is there');
  const m = /SELECT COUNT\(\*\) INTO v_trg\s+FROM user_triggers([\s\S]*?);/.exec(body[0]);
  assert.ok(m, 'the trigger flag is a count on USER_TRIGGERS');
  assert.ok(/table_name = v_table/.test(m[1]) && /status = 'ENABLED'/.test(m[1]) && /triggering_event LIKE '%INSERT%'/.test(m[1]));
  assert.ok(/trigger_type IN \('BEFORE EACH ROW', 'COMPOUND'\)/.test(m[1]), 'only the triggers that can change :NEW');
  assert.ok(/IF v_type = 'TABLE' THEN\s+SELECT COUNT\(\*\) INTO v_trg/.test(body[0]), 'a view has no such flag: the extension then stays silent');
  assert.deepStrictEqual([...body[0].matchAll(/APEX_JSON\.WRITE\('tr'/g)].length, 2, 'true or false, never absent for a table');
  assert.ok(!/user_trigger_cols|trigger_body|description/i.test(body[0]), 'only whether one exists, never the code of a trigger');
});

test('the uninstall script removes what the schema part adds', () => {
  const u = read('uninstall.sql');
  assert.ok(u.includes('DROP PACKAGE pllint_schema_pkg') && u.includes('DROP TABLE pllint_schema_exclude PURGE'));
});

test('the README starts with its title, and each of its sections appears once (a bad edit once put a bullet on top of the file)', () => {
  const r = read('README.md');
  assert.ok(r.startsWith('# PLLint\n'), 'the first line of the README is not its title');
  const headings = [...r.matchAll(/^## (.+)$/gm)].map(m => m[1]);
  assert.strictEqual(new Set(headings).size, headings.length, 'a section appears twice');
  assert.ok(headings.includes('Installation in 3 steps') && headings.includes('Known limitations') && headings.includes('Credits'));
});
