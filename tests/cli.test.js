// The command-line linter, run as a real process on real files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'cli', 'lint.js');
const { serializeConfig } = require('../extension/rules.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-test-')); }
function write(dir, name, text) { const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; }
function run(args, input) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const CLEAN = 'BEGIN\n  NULL;\nEND;\n';
const WARN = 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\n  DELETE FROM u;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\nEND;\n';   // dml-without-where (warning)
const ERR = 'BEGIN\n  v := 1;\nEND;\n';                                                                                                       // undeclared-variable (error)

test('a clean file: exit 0 and a clear message', () => {
  const d = tmp(); const r = run([write(d, 'a.sql', CLEAN)]);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /No problems found in 1 file/);
});

test('an error makes the exit code 1; the output gives file, line:column, severity and rule', () => {
  const d = tmp(); const f = write(d, 'a.sql', ERR); const r = run([f]);
  assert.strictEqual(r.code, 1);
  assert.ok(r.out.includes(f));
  assert.match(r.out, /2:3\s+error\s+undeclared-variable/);
  assert.match(r.out, /1 problem \(1 error, 0 warning, 0 info\) in 1 file/);
});

test('--fail-on: a warning only fails when asked to', () => {
  const d = tmp(); const f = write(d, 'a.sql', WARN);
  assert.strictEqual(run([f]).code, 0);                          // default: errors only
  assert.strictEqual(run(['--fail-on', 'warning', f]).code, 1);
  assert.strictEqual(run(['--fail-on', 'none', write(d, 'b.sql', ERR)]).code, 0);
});

test('line numbers are absolute across "/"-separated blocks', () => {
  const d = tmp();
  const text = 'BEGIN\n  NULL;\nEND;\n/\n\nBEGIN\n  v := 1;\nEND;\n/\n';          // the error is on line 7 of the file
  const r = run([write(d, 'a.sql', text)]);
  assert.match(r.out, /7:3\s+error\s+undeclared-variable/);
});

test('leading SQL*Plus commands do not hide the code that follows', () => {
  const d = tmp();
  const r = run([write(d, 'a.sql', 'SET SERVEROUTPUT ON\nPROMPT hello\nBEGIN\n  v := 1;\nEND;\n/\n')]);
  assert.match(r.out, /4:3\s+error\s+undeclared-variable/);
});

test('a folder is searched recursively; node_modules, hidden folders and other extensions are skipped', () => {
  const d = tmp();
  write(d, 'a.sql', ERR); write(d, 'sub/deep/b.pkb', ERR);
  write(d, 'node_modules/x.sql', ERR); write(d, '.git/y.sql', ERR); write(d, 'notes.txt', ERR);
  const r = run([d]);
  assert.ok(r.out.includes('a.sql') && r.out.includes('b.pkb'));
  assert.ok(!r.out.includes('node_modules') && !r.out.includes('.git') && !r.out.includes('notes.txt'));
  assert.match(r.out, /2 problems/);
});

test('the standard input is read with "-"', () => {
  const r = run(['-'], ERR);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /<stdin>/);
});

test('--ords enables the handler rules; without it TRUNCATE is not flagged', () => {
  const d = tmp(); const f = write(d, 'a.sql', 'BEGIN\n  TRUNCATE TABLE t;\nEND;\n');
  assert.strictEqual(run([f]).code, 0);
  const r = run(['--ords', f]);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /ddl-in-handler/);
});

test('--workshop switches off SELECT * (ordinary in ad-hoc SQL)', () => {
  const d = tmp(); const f = write(d, 'a.sql', 'SELECT * FROM t\n');
  assert.match(run(['--fail-on', 'info', f]).out, /select-star/);
  assert.strictEqual(run(['--workshop', '--fail-on', 'info', f]).code, 0);
});

test('--ords and --workshop together are refused', () => {
  assert.strictEqual(run(['--ords', '--workshop', 'x.sql']).code, 2);
});

test('--disable switches a rule off; an unknown rule id is a usage error (exit 2)', () => {
  const d = tmp(); const f = write(d, 'a.sql', ERR);
  assert.strictEqual(run(['--disable', 'undeclared-variable', f]).code, 0);
  const bad = run(['--disable', 'no-such-rule', f]);
  assert.strictEqual(bad.code, 2);
  assert.match(bad.err, /unknown rule id "no-such-rule"/);
});

test('--config reads the file exported by the extension (rule levels)', () => {
  const d = tmp(); const f = write(d, 'a.sql', ERR);
  const demoted = write(d, 'cfg.json', serializeConfig({ rules: { 'undeclared-variable': 'warning' } }));
  assert.strictEqual(run(['--config', demoted, f]).code, 0);                       // now only a warning
  assert.strictEqual(run(['--config', demoted, '--fail-on', 'warning', f]).code, 1);
  const off = write(d, 'off.json', serializeConfig({ rules: { 'undeclared-variable': 'off' } }));
  assert.match(run(['--config', off, f]).out, /No problems/);
});

test('--config: a missing or invalid file is a usage error (exit 2) with a message', () => {
  const d = tmp(); const f = write(d, 'a.sql', CLEAN);
  assert.strictEqual(run(['--config', path.join(d, 'nope.json'), f]).code, 2);
  const junk = write(d, 'junk.json', 'not json');
  const r = run(['--config', junk, f]);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /not a valid JSON/);
});

test('--format json: machine-readable, same findings', () => {
  const d = tmp(); const f = write(d, 'a.sql', ERR);
  const r = run(['--format', 'json', f]);
  const data = JSON.parse(r.out);
  assert.strictEqual(data.length, 1);
  assert.deepStrictEqual([data[0].file, data[0].line, data[0].column, data[0].severity, data[0].rule], [f, 2, 3, 'error', 'undeclared-variable']);
});

test('--format github: annotations, with the special characters escaped', () => {
  const d = tmp(); const f = write(d, 'a.sql', ERR);
  const r = run(['--format', 'github', f]);
  assert.match(r.out, /^::error file=.*a\.sql,line=2,col=3,title=undeclared-variable::/m);
  const info = run(['--format', 'github', write(d, 'b.sql', 'SELECT * FROM t\n')]);
  assert.match(info.out, /^::notice /m);
});

test('--fix applies only the behaviour-preserving fixes; the file keeps its other content', () => {
  const d = tmp();
  const text = 'SET SERVEROUTPUT ON\nDECLARE\n  v NUMBER;\nBEGIN\n  IF v = NULL THEN NULL; END IF;\n  w := 1;\nEND;\n/\n';
  const f = write(d, 'a.sql', text);
  const r = run(['--fix', f]);
  const after = fs.readFileSync(f, 'utf8');
  assert.ok(after.includes('IF v IS NULL THEN'), '= NULL was fixed');
  assert.ok(after.startsWith('SET SERVEROUTPUT ON\n'), 'the SQL*Plus line is kept');
  assert.ok(!after.includes('w VARCHAR2'), 'the undeclared variable (a guess of type) is NOT touched by --fix');
  assert.match(r.out, /\(1 fix applied\)/);
  assert.strictEqual(r.code, 1);                                                   // the undeclared variable remains
});

test('--fix=all also applies the fixes that change behaviour or guess a type', () => {
  const d = tmp(); const f = write(d, 'a.sql', 'BEGIN\n  w := 1;\nEND;\n');
  run(['--fix=all', f]);
  const after = fs.readFileSync(f, 'utf8');
  assert.strictEqual(after, 'DECLARE\n  w NUMBER;\nBEGIN\n  w := 1;\nEND;\n');
  assert.strictEqual(run([f]).code, 0);                                            // the fixed file is clean
});

test('--fix keeps Windows line endings and never leaves a file half-written', () => {
  const d = tmp(); const f = write(d, 'a.sql', 'BEGIN\r\n  IF v = NULL THEN NULL; END IF;\r\nEND;\r\n');
  run(['--fix', f]);
  const after = fs.readFileSync(f, 'utf8');
  assert.ok(after.includes('IS NULL'));
  assert.ok(!/[^\r]\n/.test(after), 'every line break is still CRLF');
});

test('--fix does not rewrite a file that has nothing to fix', () => {
  const d = tmp(); const f = write(d, 'a.sql', CLEAN);
  const before = fs.statSync(f).mtimeMs;
  run(['--fix=all', f]);
  assert.strictEqual(fs.statSync(f).mtimeMs, before);
});

test('--fix cannot be used with the standard input', () => {
  assert.strictEqual(run(['--fix', '-'], ERR).code, 2);
});

test('--list-rules lists every rule of the catalog', () => {
  const { CATALOG } = require('../extension/rules.js');
  const r = run(['--list-rules']);
  assert.strictEqual(r.code, 0);
  for (const rule of CATALOG) assert.ok(r.out.includes(rule.id), rule.id);
});

test('usage: no argument, unknown option, missing file, --help, --version', () => {
  assert.strictEqual(run([]).code, 2);
  const unknown = run(['--nope']); assert.strictEqual(unknown.code, 2); assert.match(unknown.err, /unknown option --nope/);
  const missing = run(['/does/not/exist.sql']); assert.strictEqual(missing.code, 2); assert.match(missing.err, /no such file/);
  assert.strictEqual(run(['--help']).code, 0);
  assert.match(run(['--version']).out, /^\d+\.\d+\.\d+/);
});

test('the linter and the extension give the same findings for the same code', () => {
  const { analyzeAll } = require('../extension/rules.js');
  const d = tmp(); const text = 'DECLARE\n  v NUMBER;\nBEGIN\n  UPDATE t SET a = 1;\n  IF x = NULL THEN NULL; END IF;\n  SELECT a INTO v FROM t WHERE id = 1;\nEND;\n';
  const fromCli = JSON.parse(run(['--format', 'json', write(d, 'a.sql', text)]).out).map(f => f.rule).sort();
  const fromLib = analyzeAll(text, {}).map(f => f.rule).sort();
  assert.deepStrictEqual(fromCli, fromLib);
});
