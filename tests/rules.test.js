// Run with:  node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { analyzeAll, prepareForServer, isUncertainBindTypeError, maskLeadingComments,
  serverDiagnostics, serverUnavailableDiagnostic,
  isBlocking, isGuardedButton, guardKind, isVerifiable, blockingMessages, blockingItems,
  CATALOG, normalizeConfig, applyConfig, serializeConfig, parseConfigFile,
  parseTableRefs, completionContext, describeColumn, columnInsertText, wantsTableList } = require('../extension/rules.js');

const analyze = (code, ctx) => analyzeAll(code, Object.assign({ strict: true }, ctx));
const ids = (code, ctx) => analyze(code, ctx).map(d => d.rule).sort();

// Applies a fix's edits (from the end to the start so offsets stay valid)
function applyFix(code, fix) {
  return [...fix.edits].sort((a, b) => b.start - a.start)
    .reduce((c, e) => c.slice(0, e.start) + e.text + c.slice(e.end), code);
}

// 1) Short cases: { name, code, expected: [exact rule ids], ctx? }
//    To add a case: copy a line and adapt it. expected: [] = NO alert at all.
const CASES = [
  // ---- DML
  { name: 'DELETE without WHERE',
    code: 'BEGIN\n  DELETE FROM t;\nEND;',
    expected: ['dml-without-where', 'rowcount-unchecked'] },
  { name: 'UPDATE without WHERE',
    code: 'BEGIN\n  UPDATE t SET a = 1;\nEND;',
    expected: ['dml-without-where', 'rowcount-unchecked'] },
  { name: 'DELETE with WHERE and ROWCOUNT checked',
    code: 'BEGIN\n  DELETE FROM t WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\nEND;',
    expected: [] },
  { name: 'WHERE 1=1',
    code: 'BEGIN\n  DELETE FROM t WHERE 1=1;\nEND;',
    expected: ['rowcount-unchecked', 'where-always-true'] },
  { name: 'TRUNCATE inside an ORDS handler',
    code: 'BEGIN\n  TRUNCATE TABLE t;\nEND;',
    ctx: { ords: true },
    expected: ['ddl-in-handler'] },
  { name: 'DROP / TRUNCATE are normal in SQL Workshop (not flagged)',
    code: 'DROP TABLE t',
    ctx: { workshop: true },
    expected: [] },
  { name: 'SELECT * is ordinary in SQL Commands (not flagged in SQL Workshop)',
    code: 'SELECT * FROM t',
    ctx: { workshop: true },
    expected: [] },
  { name: 'SQL Workshop: UPDATE without WHERE is still flagged, ROWCOUNT noise is not',
    code: 'BEGIN\n  UPDATE t SET a = 1;\nEND;',
    ctx: { workshop: true },
    expected: ['dml-without-where'] },
  { name: 'SQL Workshop: an undeclared variable is still an error',
    code: "BEGIN\n  v := 1;\nEND;",
    ctx: { workshop: true },
    expected: ['undeclared-variable'] },
  { name: 'comments and strings are ignored',
    code: "DECLARE\n  v VARCHAR2(100);\nBEGIN\n  -- DELETE FROM t;\n  v := 'DELETE FROM t';\nEND;",
    expected: [] },
  { name: 'MERGE: no false alert on its UPDATE',
    code: 'BEGIN\n  MERGE INTO t USING s ON (t.id = s.id)\n  WHEN MATCHED THEN UPDATE SET t.a = s.a\n  WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a);\nEND;',
    expected: [] },
  { name: 'FOR UPDATE is not an UPDATE',
    code: 'BEGIN\n  SELECT a FROM t WHERE id = 1 FOR UPDATE;\nEND;',
    expected: [] },
  { name: 'ROWCOUNT missing after UPDATE',
    code: 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\nEND;',
    expected: ['rowcount-unchecked'] },

  // ---- SELECT
  { name: 'SELECT INTO without EXCEPTION',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEND;',
    expected: ['select-into-without-exception'] },
  { name: 'SELECT INTO with NO_DATA_FOUND',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEXCEPTION\n  WHEN NO_DATA_FOUND THEN v := 0;\nEND;',
    expected: [] },
  { name: 'SELECT INTO with WHEN OTHERS THEN NULL',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEXCEPTION\n  WHEN OTHERS THEN NULL;\nEND;',
    expected: ['when-others-null'] },
  { name: 'COUNT INTO: always one row',
    code: 'DECLARE\n  n NUMBER;\nBEGIN\n  SELECT COUNT(*) INTO n FROM t;\nEND;',
    expected: [] },
  { name: 'SELECT ... INTO ... FROM dual: always one row',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT 1 + 1 INTO v FROM dual;\nEND;',
    expected: [] },
  { name: 'SELECT INTO FROM dual with WHERE: stay careful',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT 1 INTO v FROM dual WHERE 1 = 0;\nEND;',
    expected: ['select-into-without-exception'] },
  { name: 'SELECT INTO inside a loop',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  FOR i IN 1..3 LOOP\n    SELECT COUNT(*) INTO v FROM t WHERE id = i;\n  END LOOP;\nEND;',
    expected: ['select-into-in-loop'] },
  { name: 'SELECT *',
    code: 'SELECT * FROM t',
    expected: ['select-star'] },
  { name: 'EXISTS (SELECT *) is ignored',
    code: 'BEGIN\n  IF EXISTS (SELECT * FROM t) THEN NULL; END IF;\nEND;',
    expected: [] },
  { name: 'NOT IN (SELECT ...)',
    code: 'SELECT a FROM t WHERE a NOT IN (SELECT b FROM u)',
    expected: ['not-in-subquery'] },
  { name: '= NULL',
    code: 'SELECT a FROM t WHERE a = NULL',
    expected: ['equals-null'] },
  { name: 'assignments to NULL are allowed',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  v := NULL;\n  UPDATE t SET a = NULL WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\nEND;',
    expected: [] },
  { name: 'unbalanced code (being typed): stay silent',
    code: 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\n',
    expected: [] },

  // ---- Variables
  { name: 'undeclared variable',
    code: "BEGIN\n  v_err_msg := 'x';\nEND;",
    expected: ['undeclared-variable'] },
  { name: 'declared variable',
    code: "DECLARE\n  v_err_msg VARCHAR2(400);\nBEGIN\n  v_err_msg := 'x';\nEND;",
    expected: [] },
  { name: ':status and record fields are ignored',
    code: 'DECLARE\n  r t%ROWTYPE;\nBEGIN\n  :status := 200;\n  r.a := 1;\nEND;',
    expected: [] },
  { name: 'FUNCTION is ... begin: variables rule stays silent',
    code: 'FUNCTION f RETURN NUMBER IS\n  l_x NUMBER;\nBEGIN\n  l_x := 1;\n  RETURN l_x;\nEND;',
    expected: [] },

  // ---- SQLERRM
  { name: 'SQLERRM inside an INSERT',
    code: 'DECLARE\n  p_id NUMBER;\nBEGIN\n  INSERT INTO log_t (msg) VALUES (SUBSTR(SQLERRM, 1, 400));\nEND;',
    expected: ['sqlerrm-in-sql'] },
  { name: 'SQLERRM inside a PL/SQL assignment',
    code: 'DECLARE\n  v_err_msg VARCHAR2(400);\nBEGIN\n  v_err_msg := SUBSTR(SQLERRM, 1, 400);\nEND;',
    expected: [] },

  // ---- COMMIT
  { name: 'COMMIT inside a loop',
    code: 'BEGIN\n  FOR i IN 1..3 LOOP\n    INSERT INTO t (a) VALUES (i);\n    COMMIT;\n  END LOOP;\nEND;',
    expected: ['commit-in-loop'] },
  { name: 'COMMIT after the loop',
    code: 'BEGIN\n  FOR i IN 1..3 LOOP\n    INSERT INTO t (a) VALUES (i);\n  END LOOP;\n  COMMIT;\nEND;',
    expected: [] },

  // ---- ORDS rules (need ctx.ords)
  { name: 'ORDS: data modified without :status',
    code: 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\nEND;',
    ctx: { ords: true },
    expected: ['status-never-set'] },
  { name: 'ORDS: :status set',
    code: 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN :status := 404; END IF;\nEND;',
    ctx: { ords: true },
    expected: [] },
  { name: 'ORDS: EXCEPTION without :status or RAISE',
    code: "BEGIN\n  :status := 200;\n  NULL;\nEXCEPTION\n  WHEN OTHERS THEN apex_json.write('err', 'x');\nEND;",
    ctx: { ords: true },
    expected: ['exception-without-status'] },
  { name: 'ORDS: EXCEPTION that re-raises',
    code: 'BEGIN\n  :status := 200;\n  NULL;\nEXCEPTION\n  WHEN OTHERS THEN RAISE;\nEND;',
    ctx: { ords: true },
    expected: [] },
  { name: 'outside ORDS: the ORDS rules stay silent',
    code: "BEGIN\n  NULL;\nEXCEPTION\n  WHEN OTHERS THEN apex_json.write('err', 'x');\nEND;",
    expected: [] },

  // ---- Dynamic SQL and conversions
  { name: 'EXECUTE IMMEDIATE with concatenation',
    code: "DECLARE\n  v VARCHAR2(100);\nBEGIN\n  EXECUTE IMMEDIATE 'DELETE FROM t WHERE id = ' || v;\nEND;",
    expected: ['execute-immediate-concat'] },
  { name: 'EXECUTE IMMEDIATE with USING',
    code: "DECLARE\n  v VARCHAR2(100);\nBEGIN\n  EXECUTE IMMEDIATE 'DELETE FROM t WHERE id = :1' USING v;\nEND;",
    expected: [] },
  { name: 'EXECUTE IMMEDIATE: concatenation of literals only (harmless)',
    code: "DECLARE\n  v VARCHAR2(100);\nBEGIN\n  EXECUTE IMMEDIATE 'SELECT 1 ' || 'FROM dual' INTO v;\nEND;",
    expected: [] },
  { name: 'EXECUTE IMMEDIATE: variable inside the query (dangerous)',
    code: "DECLARE\n  v VARCHAR2(100);\n  w VARCHAR2(100);\nBEGIN\n  EXECUTE IMMEDIATE 'SELECT ' || w || ' FROM dual' INTO v;\nEND;",
    expected: ['execute-immediate-concat'] },
  { name: 'EXECUTE IMMEDIATE: concatenation only inside USING (bind value)',
    code: "DECLARE\n  v VARCHAR2(100);\n  w VARCHAR2(100);\nBEGIN\n  EXECUTE IMMEDIATE 'SELECT :1 FROM dual' INTO v USING w || 'x';\nEND;",
    expected: [] },
  { name: 'TO_DATE without format',
    code: 'DECLARE\n  d DATE;\nBEGIN\n  d := TO_DATE(:x);\nEND;',
    expected: ['to-date-without-format'] },
  { name: 'TO_DATE with format',
    code: "DECLARE\n  d DATE;\nBEGIN\n  d := TO_DATE(:x, 'YYYY-MM-DD');\nEND;",
    expected: [] },
  { name: 'TO_NUMBER without format',
    code: 'DECLARE\n  n NUMBER;\nBEGIN\n  n := TO_NUMBER(:x);\nEND;',
    expected: ['to-number-without-format'] },
  { name: 'TO_NUMBER with DEFAULT ... ON CONVERSION ERROR',
    code: 'DECLARE\n  n NUMBER;\nBEGIN\n  n := TO_NUMBER(:x DEFAULT 0 ON CONVERSION ERROR);\nEND;',
    expected: [] },
];

for (const c of CASES) {
  test(c.name, () => {
    assert.deepStrictEqual(ids(c.code, c.ctx), [...c.expected].sort());
  });
}

// 2) Quick fixes: apply the fix, then analyze the fixed code again
test('fix = NULL -> IS NULL', () => {
  const code = 'SELECT a FROM t WHERE a = NULL';
  const d = analyze(code).find(x => x.rule === 'equals-null');
  assert.strictEqual(applyFix(code, d.fix), 'SELECT a FROM t WHERE a IS NULL');
});

test('fix <> NULL -> IS NOT NULL', () => {
  const code = 'SELECT a FROM t WHERE a <> NULL';
  const d = analyze(code).find(x => x.rule === 'equals-null');
  assert.strictEqual(applyFix(code, d.fix), 'SELECT a FROM t WHERE a IS NOT NULL');
});

test('fix undeclared variable (code starting with BEGIN)', () => {
  const code = 'BEGIN\n  v := 1;\nEND;';
  const d = analyze(code).find(x => x.rule === 'undeclared-variable');
  assert.strictEqual(applyFix(code, d.fix),
    'DECLARE\n  v NUMBER;\nBEGIN\n  v := 1;\nEND;');
});

test('fix undeclared variable (code with DECLARE)', () => {
  const code = 'DECLARE\n  a NUMBER;\nBEGIN\n  v := 1;\nEND;';
  const d = analyze(code).find(x => x.rule === 'undeclared-variable');
  const after = applyFix(code, d.fix);
  assert.strictEqual(after, 'DECLARE\n  v NUMBER;\n  a NUMBER;\nBEGIN\n  v := 1;\nEND;');
  assert.deepStrictEqual(ids(after), []);
});

test('fix SQLERRM: the fixed code produces no alert at all', () => {
  const code = 'DECLARE\n  p_id NUMBER;\nBEGIN\n  INSERT INTO log_t (msg) VALUES (SUBSTR(SQLERRM, 1, 400));\nEND;';
  const d = analyze(code).find(x => x.rule === 'sqlerrm-in-sql');
  const after = applyFix(code, d.fix);
  assert.ok(after.includes('v_err_msg := SUBSTR(SQLERRM, 1, 400);'));
  assert.ok(after.includes('v_err_msg VARCHAR2(400);'));
  assert.deepStrictEqual(ids(after), []);
});

test('fix SQLERRM without DECLARE or BEGIN: no fix offered', () => {
  const code = 'FUNCTION f RETURN NUMBER IS\nBEGIN\n  INSERT INTO t (a) VALUES (SQLERRM);\n  RETURN 1;\nEND;';
  const d = analyze(code).find(x => x.rule === 'sqlerrm-in-sql');
  assert.ok(!d.fix);
});

// ---- More quick fixes: each fixed code must produce NO alert at all (neither the old one nor a new one)
test('fix SELECT INTO: adds an EXCEPTION section, the fixed code is clean', () => {
  const code = 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEND;';
  const d = analyze(code).find(x => x.rule === 'select-into-without-exception');
  const after = applyFix(code, d.fix);
  assert.strictEqual(after, 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEXCEPTION\n  WHEN NO_DATA_FOUND THEN\n    NULL;  -- TODO: handle "no row found"\nEND;');
  assert.deepStrictEqual(ids(after), []);
});

test('fix SELECT INTO in an ORDS handler: answers 404, no new alert', () => {
  const code = 'BEGIN\n  SELECT a INTO :out FROM t WHERE id = :id;\nEND;';
  const d = analyze(code, { ords: true }).find(x => x.rule === 'select-into-without-exception');
  const after = applyFix(code, d.fix);
  assert.ok(after.includes(':status := 404;'));
  assert.deepStrictEqual(ids(after, { ords: true }), []);
});

test('fix SELECT INTO: keeps the indentation of the END line', () => {
  const code = 'BEGIN\n  DECLARE\n    v NUMBER;\n  BEGIN\n    SELECT a INTO v FROM t WHERE id = 1;\n  END;\nEND;';
  const d = analyze(code).find(x => x.rule === 'select-into-without-exception');
  const after = applyFix(code, d.fix);
  assert.ok(after.includes('    SELECT a INTO v FROM t WHERE id = 1;\n  EXCEPTION\n    WHEN NO_DATA_FOUND THEN\n      NULL;'));
  assert.deepStrictEqual(ids(after), []);
});

test('fix SELECT INTO: no fix when the innermost block already has an EXCEPTION section', () => {
  const code = 'DECLARE\n  v NUMBER;\nBEGIN\n  SELECT a INTO v FROM t WHERE id = 1;\nEXCEPTION\n  WHEN TOO_MANY_ROWS THEN NULL;\nEND;';
  assert.ok(!analyze(code).some(x => x.fix && x.rule === 'select-into-without-exception'));
});

test('fix ROWCOUNT: inserts the test after the statement, clean afterwards', () => {
  const code = 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\nEND;';
  const d = analyze(code).find(x => x.rule === 'rowcount-unchecked');
  const after = applyFix(code, d.fix);
  assert.strictEqual(after, 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\n  IF SQL%ROWCOUNT = 0 THEN\n    NULL;  -- TODO: nothing was changed\n  END IF;\nEND;');
  assert.deepStrictEqual(ids(after), []);
});

test('fix ROWCOUNT in an ORDS handler: answers 404 and so also sets :status', () => {
  const code = 'BEGIN\n  DELETE FROM t WHERE id = :id;\nEND;';
  const before = ids(code, { ords: true });
  assert.deepStrictEqual(before, ['rowcount-unchecked', 'status-never-set']);
  const d = analyze(code, { ords: true }).find(x => x.rule === 'rowcount-unchecked');
  assert.deepStrictEqual(ids(applyFix(code, d.fix), { ords: true }), []);
});

test('fix ROWCOUNT: two statements, fixing the first does not disturb the second', () => {
  const code = 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\n  DELETE FROM u WHERE id = 2;\nEND;';
  let current = code;
  for (let i = 0; i < 5; i++) {
    const d = analyze(current).find(x => x.rule === 'rowcount-unchecked');
    if (!d) break;
    current = applyFix(current, d.fix);
  }
  assert.deepStrictEqual(ids(current), []);
  assert.strictEqual((current.match(/SQL%ROWCOUNT/g) || []).length, 2);
});

test('fix WHEN OTHERS THEN NULL: re-raises, clean afterwards', () => {
  const code = 'BEGIN\n  NULL;\nEXCEPTION\n  WHEN OTHERS THEN NULL;\nEND;';
  const d = analyze(code).find(x => x.rule === 'when-others-null');
  const after = applyFix(code, d.fix);
  assert.strictEqual(after, 'BEGIN\n  NULL;\nEXCEPTION\n  WHEN OTHERS THEN RAISE;\nEND;');
  assert.deepStrictEqual(ids(after), []);
});

test('settings: export then import gives the same configuration', () => {
  const config = normalizeConfig({ rules: { 'select-star': 'off', 'equals-null': 'error' }, blocking: { enabled: false, labels: ['Save'] } });
  const r = parseConfigFile(serializeConfig(config));
  assert.strictEqual(r.error, null);
  assert.deepStrictEqual(r.config, config);
  assert.strictEqual(r.ignored, 0);
});

test('settings: the exported file is readable JSON with a version', () => {
  const text = serializeConfig(null);
  const o = JSON.parse(text);
  assert.strictEqual(o.version, 1);
  assert.ok(text.endsWith('\n'));
});

test('settings: unknown rules and invalid levels are dropped and counted, never trusted', () => {
  const r = parseConfigFile(JSON.stringify({ rules: { 'select-star': 'off', nope: 'off', 'equals-null': 'loud' }, blocking: { enabled: true, labels: [] } }));
  assert.deepStrictEqual(r.config.rules, { 'select-star': 'off' });
  assert.strictEqual(r.ignored, 2);
});

test('settings: files that are not settings files are refused with a message', () => {
  for (const bad of ['', 'not json', '[1,2]', 'null', '42', '{}', '{"foo": 1}', '"text"']) {
    const r = parseConfigFile(bad);
    assert.strictEqual(r.config, null, bad);
    assert.ok(r.error && r.error.length > 5, bad);
  }
});

test('settings: a hostile file cannot inject anything (prototype keys, huge label lists)', () => {
  const r = parseConfigFile('{"rules":{"__proto__":"off","constructor":"error","select-star":"off"},"blocking":{"labels":' + JSON.stringify(Array.from({ length: 100 }, () => 'x'.repeat(300))) + '}}');
  assert.deepStrictEqual(r.config.rules, { 'select-star': 'off' });
  assert.strictEqual(r.config.blocking.labels.length, 20);
  assert.strictEqual(r.config.blocking.labels[0].length, 100);
  assert.strictEqual(({}).polluted, undefined);
});

test('guardKind: "OK" belongs to a dialog, "Run Page" is global, by text or by icon', () => {
  assert.strictEqual(guardKind(['OK'], [], 'designer'), 'dialog');
  assert.strictEqual(guardKind(['  ok \n'], [], 'designer'), 'dialog');
  assert.strictEqual(guardKind(['Run Page'], [], 'designer'), 'global');
  assert.strictEqual(guardKind(['', null, undefined, ''], ['a-Button a-Button--noLabel', 'a-Icon icon-run-page'], 'designer'), 'global');
  assert.strictEqual(guardKind([''], ['a-Icon icon-run-page'], 'designer'), 'global');
});

test('guardKind: an icon is matched as a whole class, not as a piece of one', () => {
  for (const c of ['a-Icon icon-run-pages', 'icon-run', 'my-icon-run-page', 'icon-run-page-fast']) assert.strictEqual(guardKind([''], [c], 'designer'), null, c);
});

test('guardKind: other buttons and other places are not guarded', () => {
  assert.strictEqual(guardKind(['Cancel'], [], 'designer'), null);
  assert.strictEqual(guardKind(['Save'], ['a-Icon icon-save'], 'designer'), null);
  assert.strictEqual(guardKind(['OK'], [], 'ords'), null);
  assert.strictEqual(guardKind(['OK'], [], 'workshop'), null);
  assert.strictEqual(guardKind([''], ['icon-run-page'], 'ords'), null);
  assert.strictEqual(guardKind(['OK'], ['icon-run-page'], null), null);
  assert.strictEqual(guardKind(['Run Page'], [], 'unknown'), null);
});

test('guardKind: the labels added in the options are guarded globally, only where a scope is known', () => {
  assert.strictEqual(guardKind(['Save Page'], [], 'designer', ['save page']), 'global');
  assert.strictEqual(guardKind(['Save Page'], [], 'designer', []), null);
  assert.strictEqual(guardKind(['Save Page'], [], null, ['save page']), null);
});

test('guardKind: the earlier pages keep their buttons', () => {
  assert.strictEqual(guardKind(['Apply Changes'], [], 'ords'), 'global');
  assert.strictEqual(guardKind(['Appliquer les modifications'], [], 'ords'), 'global');
  assert.strictEqual(guardKind(['Run'], [], 'workshop'), 'global');
  assert.strictEqual(guardKind(['Save and Compile'], [], 'workshop'), 'global');
  assert.strictEqual(guardKind(['Run'], [], 'ords'), null);
  assert.strictEqual(isGuardedButton(['OK'], 'designer'), true);
});

test('Page Designer code is ad-hoc: the handler-only rules (SELECT *, ROWCOUNT) are off, like in SQL Workshop', () => {
  const sel = 'SELECT * FROM t WHERE id = 1';
  assert.ok(analyzeAll(sel, {}).some(d => d.rule === 'select-star'));
  assert.ok(!analyzeAll(sel, { designer: true }).some(d => d.rule === 'select-star'));
  const upd = 'BEGIN\n  UPDATE t SET a = 1 WHERE id = 1;\nEND;';
  assert.ok(!analyzeAll(upd, { designer: true }).some(d => d.rule === 'rowcount-unchecked'));
  assert.ok(!analyzeAll('BEGIN\n  TRUNCATE TABLE t;\nEND;', { designer: true }).some(d => d.rule === 'ddl-in-handler'));
});

const oraErr = (msg) => ({ status: 'ERROR', message: 'ORA-06550: line 1, column 8:\n' + msg });

test('Oracle error on code with an &ITEM. substitution: an info, not an error', () => {
  const d = serverDiagnostics(oraErr('PLS-00103: Encountered the symbol "&"'), "SELECT * FROM t WHERE a = '&P1_X.'", null);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].rule, 'oracle-uncertain-context');
  assert.strictEqual(d[0].severity, 'info');
  assert.match(d[0].message, /PLS-00103/);
});

test('Oracle error on code with a #COLUMN# substitution: an info', () => {
  const d = serverDiagnostics(oraErr('ORA-00903: invalid table name'), 'SELECT a FROM #OWNER#.t', null);
  assert.strictEqual(d[0].rule, 'oracle-uncertain-context');
});

test('Oracle error PLS-00372 (a function body: RETURN with a value): an info', () => {
  const d = serverDiagnostics(oraErr('PLS-00372: In a procedure, RETURN statement cannot contain an expression'), 'BEGIN RETURN 1; END;', null);
  assert.strictEqual(d[0].rule, 'oracle-uncertain-context');
  assert.strictEqual(d[0].severity, 'info');
});

test('the same Oracle error without any substitution stays a real error', () => {
  const d = serverDiagnostics(oraErr("PLS-00201: identifier 'X' must be declared"), 'BEGIN\n  x;\nEND;', null);
  assert.strictEqual(d[0].rule, 'oracle');
  assert.strictEqual(d[0].severity, 'error');
});

test('what looks a little like a substitution is not one (a lone "&", a "#" in names, "&&" operators)', () => {
  for (const code of ["BEGIN\n  x := 'a & b';\nEND;", 'SELECT col#, other# FROM t', 'SELECT a#b FROM t WHERE c# = 1']) {
    const d = serverDiagnostics(oraErr("PLS-00201: identifier 'X' must be declared"), code, null);
    assert.strictEqual(d[0].rule, 'oracle', code);
  }
});

test('fix undeclared variable: the declared type follows the value', () => {
  const guess = (rhs) => {
    const code = 'BEGIN\n  v := ' + rhs + ';\nEND;';
    const d = analyze(code).find(x => x.rule === 'undeclared-variable');
    const after = applyFix(code, d.fix);
    return { type: /v ([A-Z0-9()]+);/.exec(after)[1], clean: ids(after) };
  };
  assert.deepStrictEqual(guess('42'), { type: 'NUMBER', clean: [] });
  assert.deepStrictEqual(guess('-3.5'), { type: 'NUMBER', clean: [] });
  assert.deepStrictEqual(guess("'abc'"), { type: 'VARCHAR2(4000)', clean: [] });
  assert.deepStrictEqual(guess('SYSDATE'), { type: 'DATE', clean: [] });
  assert.deepStrictEqual(guess("TO_DATE('2026-01-01', 'YYYY-MM-DD')"), { type: 'DATE', clean: [] });
  assert.deepStrictEqual(guess('SYSTIMESTAMP'), { type: 'TIMESTAMP', clean: [] });
  assert.deepStrictEqual(guess('TRUE'), { type: 'BOOLEAN', clean: [] });
  assert.deepStrictEqual(guess('some_function(1)'), { type: 'VARCHAR2(4000)', clean: [] });   // unknown: text, "adjust the type"
});

const DECL = (decl, body) => 'DECLARE\n  ' + decl + '\nBEGIN\n  ' + body + '\nEND;';
const typeDiags = (code, ctx) => analyze(code, ctx).filter(d => /type-mismatch$/.test(d.rule));
const fixedClean = (code, d) => { const after = applyFix(code, d.fix); return { after, remaining: ids(after) }; };

test('type: a text in a NUMBER variable (the reported case) is a warning, fixed by removing the quotes', () => {
  const code = 'declare\ntest_b number;\nbegin\ntest_b := \'33\';\n\nend;';
  const d = typeDiags(code);
  assert.strictEqual(d.length, 1);
  assert.deepStrictEqual([d[0].rule, d[0].severity, d[0].line, d[0].column], ['assign-type-mismatch', 'warning', 4, 11]);
  const f = fixedClean(code, d[0]);
  assert.strictEqual(f.after, 'declare\ntest_b number;\nbegin\ntest_b := 33;\n\nend;');
  assert.deepStrictEqual(f.remaining, []);
});

test('type: text that looks like a number but depends on the settings is a warning without fix; text that never converts is an error', () => {
  const plainDecimal = typeDiags(DECL('n NUMBER;', "n := '3.5';"))[0];
  assert.ok(plainDecimal.fix); assert.ok(applyFix(DECL('n NUMBER;', "n := '3.5';"), plainDecimal.fix).includes('n := 3.5;'));
  const comma = typeDiags(DECL('n NUMBER;', "n := '1,5';"))[0];
  assert.deepStrictEqual([comma.severity, !!comma.fix], ['warning', false]);
  for (const text of ['abc', '12abc', ' ', '-', '0x1F']) {
    const d = typeDiags(DECL('n NUMBER;', "n := '" + text + "';"));
    assert.deepStrictEqual([d.length, d[0].severity, !!d[0].fix], [1, 'error', false], text);
    assert.match(d[0].message, /ORA-06502/);
  }
});

test('type: the empty text is NULL in Oracle: nothing to say; so are NULL, a number, an expression, a call', () => {
  for (const rhs of ["''", 'NULL', '33', "'a' || 'b'", 'some_func(1)', 'n + 1', ':p_x', "SUBSTR(:Authorization, 8)"]) {
    assert.deepStrictEqual(typeDiags(DECL('n NUMBER;', 'n := ' + rhs + ';')), [], rhs);
  }
});

test('type: every numeric type is a number', () => {
  for (const t of ['NUMBER', 'INTEGER', 'INT', 'PLS_INTEGER', 'BINARY_INTEGER', 'NUMBER(10,2)', 'DECIMAL(5,2)', 'FLOAT', 'SMALLINT', 'NATURAL', 'DOUBLE PRECISION']) {
    assert.strictEqual(typeDiags(DECL('n ' + t + ';', "n := '33';")).length, 1, t);
  }
});

test('type: a text that is too long for a VARCHAR2 / CHAR is an error (characters, never bytes)', () => {
  for (const [t, text, bad] of [['VARCHAR2(5)', 'toolong', true], ['VARCHAR2(5)', 'short', false], ['VARCHAR2(5 CHAR)', 'abcdef', true], ['VARCHAR2(5 BYTE)', 'abcdef', true],
    ['CHAR(3)', 'abcd', true], ['VARCHAR2(5)', 'ééééé', false], ['VARCHAR2(5)', 'éééééé', true], ['VARCHAR2(4)', "it''s", false], ['VARCHAR2(3)', "it''s", true]]) {
    const d = typeDiags(DECL('v ' + t + ';', "v := '" + text + "';"));
    assert.strictEqual(d.length, bad ? 1 : 0, t + ' ' + text);
    if (bad) assert.deepStrictEqual([d[0].severity, !!d[0].fix], ['error', false]);
  }
  assert.strictEqual(typeDiags(DECL('v VARCHAR2;', "v := 'anything long';")).length, 0);
});

test('type: a number in a text variable is an info, with a fix; a number too long for it is an error', () => {
  const code = DECL('v VARCHAR2(10);', 'v := 5;');
  const d = typeDiags(code)[0];
  assert.deepStrictEqual([d.severity, d.rule], ['info', 'assign-type-mismatch']);
  assert.deepStrictEqual(fixedClean(code, d), { after: DECL('v VARCHAR2(10);', "v := '5';"), remaining: [] });
  assert.strictEqual(typeDiags(DECL('v VARCHAR2(2);', 'v := 123;'))[0].severity, 'error');
  assert.strictEqual(typeDiags(DECL('v VARCHAR2(3);', 'v := 007;'))[0].severity, 'info');       // 007 is converted to the text 7: it fits
  assert.ok(!typeDiags(DECL('v VARCHAR2(10);', 'v := 5.50;'))[0].fix);                            // a decimal depends on the settings: no automatic fix
});

test('type: a number that does not fit NUMBER(p,s) is an error', () => {
  for (const [t, v, bad] of [['NUMBER(3)', '12345', true], ['NUMBER(3)', '999', false], ['NUMBER(5,2)', '123.456', false], ['NUMBER(5,2)', '1234.5', true], ['NUMBER(5,2)', '0.12345', false], ['NUMBER(1)', '-10', true]]) {
    assert.strictEqual(typeDiags(DECL('n ' + t + ';', 'n := ' + v + ';')).length, bad ? 1 : 0, t + ' ' + v);
  }
  assert.strictEqual(typeDiags(DECL('n INTEGER;', 'n := 99999999999;')).length, 0);              // no declared precision: nothing to say
  // a scale larger than the precision (values below 0.01 for NUMBER(3,5)): the leading zeros decide, so do not judge
  assert.strictEqual(typeDiags(DECL('n NUMBER(3,5);', 'n := 0.00123;')).length, 0);
  assert.strictEqual(typeDiags(DECL('n NUMBER(3,5);', 'n := 0.5;')).length, 0);
  assert.strictEqual(typeDiags(DECL('n NUMBER(3,3);', 'n := 0.5;')).length, 0);
  assert.strictEqual(typeDiags(DECL('n NUMBER(3,3);', 'n := 5;')).length, 1);                    // 5 does not fit NUMBER(3,3)
});

test('type: a text in a DATE variable depends on NLS_DATE_FORMAT: warning, fixed with an exact literal when it is ISO', () => {
  const code = DECL('d DATE;', "d := '2026-12-02';");
  const d = typeDiags(code)[0];
  assert.deepStrictEqual([d.severity, d.rule], ['warning', 'assign-type-mismatch']);
  assert.match(d.message, /NLS_DATE_FORMAT/);
  assert.deepStrictEqual(fixedClean(code, d), { after: DECL('d DATE;', "d := DATE '2026-12-02';"), remaining: [] });
  const dt = DECL('d DATE;', "d := '2026-12-02 10:30:00';");
  assert.deepStrictEqual(fixedClean(dt, typeDiags(dt)[0]), { after: DECL('d DATE;', "d := TO_DATE('2026-12-02 10:30:00', 'YYYY-MM-DD HH24:MI:SS');"), remaining: [] });
  assert.ok(!typeDiags(DECL('d DATE;', "d := '02/12/2026';"))[0].fix);                          // a format only the author knows
  assert.ok(!typeDiags(DECL('d DATE;', "d := '2026-02-30';"))[0].fix);                          // not a real date: no fix
  assert.ok(!typeDiags(DECL('d DATE;', "d := '2026-12-02 25:00:00';"))[0].fix);
});

test('type: a TIMESTAMP variable follows NLS_TIMESTAMP_FORMAT', () => {
  const code = DECL('t TIMESTAMP(6);', "t := '2026-12-02 10:30:00';");
  const d = typeDiags(code)[0];
  assert.match(d.message, /NLS_TIMESTAMP_FORMAT/);
  assert.deepStrictEqual(fixedClean(code, d), { after: DECL('t TIMESTAMP(6);', "t := TIMESTAMP '2026-12-02 10:30:00';"), remaining: [] });
  assert.ok(!typeDiags(DECL('t TIMESTAMP;', "t := '2026-12-02';"))[0].fix);
});

test('type: dates written correctly, and SYSDATE, say nothing', () => {
  for (const rhs of ["DATE '2026-12-02'", "TO_DATE('2026-12-02', 'YYYY-MM-DD')", 'SYSDATE', 'SYSDATE + 1', "TIMESTAMP '2026-12-02 10:30:00'"]) {
    assert.deepStrictEqual(typeDiags(DECL('d DATE;', 'd := ' + rhs + ';')), [], rhs);
  }
});

test('type: initial values are checked too (":=" and DEFAULT, CONSTANT, NOT NULL)', () => {
  const code = "DECLARE\n  a NUMBER := '33';\n  b CONSTANT VARCHAR2(3) := 'abcd';\n  c DATE DEFAULT '2026-12-02';\n  d NUMBER NOT NULL := '1';\n  e NUMBER := 5;\nBEGIN\n  NULL;\nEND;";
  const d = typeDiags(code);
  assert.deepStrictEqual(d.map(x => [x.line, x.severity]), [[2, 'warning'], [3, 'error'], [4, 'warning'], [5, 'warning']]);
  assert.ok(applyFix(code, d[0].fix).includes("a NUMBER := 33;"));
  assert.ok(applyFix(code, d[2].fix).includes("c DATE DEFAULT DATE '2026-12-02';"));
});

test('type: assignments inside IF, loops and nested blocks are found', () => {
  const code = "DECLARE\n  n NUMBER;\nBEGIN\n  IF 1 = 1 THEN\n    n := '1';\n  END IF;\n  FOR i IN 1..3 LOOP\n    n := '2';\n  END LOOP;\n  BEGIN\n    n := '3';\n  END;\nEND;";
  assert.deepStrictEqual(typeDiags(code).map(d => d.line), [5, 8, 11]);
});

test('type: nothing is said when the type is not certain', () => {
  const cases = [
    "DECLARE\n  v t.col%TYPE;\nBEGIN\n  v := '33';\nEND;",                                   // %TYPE
    "DECLARE\n  r t%ROWTYPE;\nBEGIN\n  r.a := '33';\nEND;",                                // a record field
    "DECLARE\n  n NUMBER;\n  n VARCHAR2(10);\nBEGIN\n  n := '33';\nEND;",                // declared twice with other types
    "DECLARE\n  n NUMBER;\nBEGIN\n  DECLARE\n    n VARCHAR2(10);\n  BEGIN\n    n := '33';\n  END;\nEND;",   // shadowed in a nested block
    "DECLARE\n  n NUMBER;\n  PROCEDURE p IS BEGIN NULL; END;\nBEGIN\n  n := '33';\nEND;",   // a local subprogram: scopes are not followed
    "DECLARE\n  TYPE t IS TABLE OF NUMBER;\n  v t;\nBEGIN\n  v := '33';\nEND;",           // a collection
    "DECLARE\n  b BOOLEAN;\nBEGIN\n  b := 'Y';\nEND;",                                     // Oracle itself refuses this one at compile time
    "BEGIN\n  :x := '33';\nEND;",                                                          // a bind: its type is unknown
    "BEGIN\n  other := '33';\nEND;",                                                       // not declared: another rule's business
    "CREATE OR REPLACE FUNCTION f RETURN NUMBER IS n NUMBER; BEGIN n := '33'; RETURN n; END;",   // not an anonymous block
    "DECLARE\n  n NUMBER;\nBEGIN\n  -- n := '33';\n  NULL;\nEND;",                          // a comment
    "DECLARE\n  n NUMBER;\n  s VARCHAR2(30);\nBEGIN\n  s := 'n := ''33'';';\nEND;"];        // inside a string
  for (const c of cases) assert.deepStrictEqual(typeDiags(c), [], c);
});

test('type: a comparison of a variable with a literal of another type (IF / ELSIF / WHILE)', () => {
  const code = "DECLARE\n  n NUMBER;\nBEGIN\n  IF n = '33' THEN\n    NULL;\n  END IF;\nEND;";
  const d = typeDiags(code);
  assert.deepStrictEqual([d.length, d[0].rule, d[0].severity, d[0].line, d[0].column], [1, 'compare-type-mismatch', 'warning', 4, 10]);   // the quoted text
  assert.deepStrictEqual(fixedClean(code, d[0]), { after: "DECLARE\n  n NUMBER;\nBEGIN\n  IF n = 33 THEN\n    NULL;\n  END IF;\nEND;", remaining: [] });
});

test('type: comparison variants: ELSIF, WHILE, the reverse order, AND / OR, parentheses, every operator', () => {
  const body = (cond, kw = 'IF') => DECL("n NUMBER;\n  v VARCHAR2(10);\n  d DATE;", kw + ' ' + cond + (kw === 'WHILE' ? ' LOOP NULL; END LOOP;' : ' THEN NULL; END IF;'));
  assert.strictEqual(typeDiags(body("n = 1 AND n = '2'")).length, 1);
  assert.strictEqual(typeDiags(body("(n = '1') OR (n > '2')")).length, 2);
  assert.strictEqual(typeDiags(body("'33' = n")).length, 1);
  assert.strictEqual(typeDiags(body("n < '10'", 'WHILE')).length, 1);
  assert.strictEqual(typeDiags(DECL('n NUMBER;', "IF 1 = 2 THEN NULL; ELSIF n >= '5' THEN NULL; END IF;")).length, 1);
  for (const op of ['=', '<>', '!=', '<', '>', '<=', '>=']) assert.strictEqual(typeDiags(body('n ' + op + " '7'")).length, 1, op);
  assert.strictEqual(typeDiags(body("NOT n = '1'")).length, 1);
});

test('type: a text variable compared with a number is a warning without fix (the variable is converted, not the number)', () => {
  const d = typeDiags(DECL('v VARCHAR2(10);', 'IF v = 5 THEN NULL; END IF;'));
  assert.deepStrictEqual([d.length, d[0].severity, !!d[0].fix], [1, 'warning', false]);
  assert.match(d[0].message, /converts the VARIABLE to a number/);
});

test('type: a DATE variable compared with a text', () => {
  const code = DECL('d DATE;', "IF d = '2026-12-02' THEN NULL; END IF;");
  assert.deepStrictEqual(fixedClean(code, typeDiags(code)[0]), { after: DECL('d DATE;', "IF d = DATE '2026-12-02' THEN NULL; END IF;"), remaining: [] });
});

test('type: comparisons that are fine, or too complex to judge, say nothing', () => {
  for (const cond of ["n = 33", "n = other_var", "v = 'x'", "n = '33' || 'x'", "n BETWEEN '1' AND '5'", "n IN ('1', '2')", "v LIKE '5%'", "n IS NULL",
    "CASE WHEN n = '1' THEN 1 ELSE 0 END = 1", "EXISTS (SELECT 1 FROM t WHERE a = '33')", "f(n) = '33'", "n + 1 = '33'"]) {
    assert.deepStrictEqual(typeDiags(DECL("n NUMBER;\n  v VARCHAR2(10);", 'IF ' + cond + ' THEN NULL; END IF;')), [], cond);
  }
});

test('type: "END IF" and "END LOOP" are not taken for the start of a condition', () => {
  const code = DECL('n NUMBER;', "IF n = 1 THEN\n    NULL;\n  END IF;\n  n := 2;\n  FOR i IN 1..2 LOOP NULL; END LOOP;");
  assert.deepStrictEqual(typeDiags(code), []);
});

test('type: a variable named like a column inside SQL is not confused with the PL/SQL variable', () => {
  const code = DECL('n NUMBER;', "SELECT COUNT(*) INTO n FROM t WHERE n = '33';");
  assert.deepStrictEqual(typeDiags(code), []);
});

test('type: a record field named like a variable is not that variable', () => {
  assert.deepStrictEqual(typeDiags(DECL("f NUMBER;\n  r t%ROWTYPE;", "r.f := '33';")), []);
  assert.deepStrictEqual(typeDiags(DECL("f NUMBER;\n  r t%ROWTYPE;", "r.f := '33';\n  f := 1;")), []);
});

test('type: SQL inside a condition is not judged (a column can be named like a variable)', () => {
  const sql = "IF EXISTS (SELECT 1 FROM t WHERE x = 1 AND n = '33') THEN NULL; END IF;";
  assert.deepStrictEqual(typeDiags(DECL('n NUMBER;', sql)), []);
  assert.deepStrictEqual(typeDiags(DECL('n NUMBER;', "IF (SELECT COUNT(*) FROM t WHERE n = '5') > 0 THEN NULL; END IF;")), []);
  assert.deepStrictEqual(typeDiags(DECL('n NUMBER;', "IF CASE WHEN n = '1' THEN 1 ELSE 0 END = 1 THEN NULL; END IF;")), []);
});

test('type: "END IF" is never the start of a condition (lexical check, on purpose with odd code)', () => {
  assert.deepStrictEqual(typeDiags(DECL('n NUMBER;', "IF 1 = 1 THEN NULL; END IF n = '33' THEN NULL;")), []);
});

test('type: valid, realistic code produces no type alert (no false alarm)', () => {
  const valid = [
    `DECLARE
  l_count   NUMBER := 0;
  l_name    VARCHAR2(100) := 'x';
  l_flag    BOOLEAN := TRUE;
  l_date    DATE := SYSDATE;
  l_ts      TIMESTAMP := SYSTIMESTAMP;
  l_id      NUMBER;
  l_text    CLOB;
  l_big     NUMBER(10,2) := 12345678.12;
  c_max     CONSTANT PLS_INTEGER := 100;
BEGIN
  l_count := l_count + 1;
  l_name := 'Hello ' || l_name;
  l_name := UPPER(l_name);
  l_id := TO_NUMBER('42');
  l_date := TO_DATE('2026-12-02', 'YYYY-MM-DD');
  l_date := TRUNC(SYSDATE) + 1;
  l_text := 'some text';
  l_flag := l_count > 5;
  IF l_count > 0 AND l_name = 'x' THEN
    l_count := 0;
  ELSIF l_count = c_max OR l_name <> 'y' THEN
    NULL;
  END IF;
  WHILE l_count < 10 LOOP
    l_count := l_count + 1;
  END LOOP;
  IF l_name IS NOT NULL AND l_date >= DATE '2026-01-01' THEN NULL; END IF;
  IF l_id = :p_id OR l_id = l_count THEN NULL; END IF;
  IF l_flag THEN NULL; END IF;
  IF l_name = 'It''s' THEN NULL; END IF;
END;`,
    `BEGIN
  APEX_JSON.OPEN_OBJECT;
  APEX_JSON.WRITE('status', 'ok');
  APEX_JSON.WRITE('count', 5);
  APEX_JSON.CLOSE_OBJECT;
  :status := 200;
END;`,
    `DECLARE
  l_sql VARCHAR2(4000) := 'select * from t where a = ''33''';
  l_v   VARCHAR2(50);
BEGIN
  SELECT name INTO l_v FROM t WHERE id = 33;
  l_v := '33';
  l_sql := l_sql || ' and b = 1';
END;`
  ];
  for (const code of valid) assert.deepStrictEqual(typeDiags(code, { ords: true }), [], code.slice(0, 40));
  for (const code of valid) assert.deepStrictEqual(typeDiags(code, { designer: true }), [], code.slice(0, 40));
});

test('type rules follow the options like any other (switched off, demoted)', () => {
  const diags = analyze(DECL('n NUMBER;', "n := '33';"));
  assert.deepStrictEqual(applyConfig(diags, normalizeConfig({ rules: { 'assign-type-mismatch': 'off' } })).filter(d => d.rule === 'assign-type-mismatch'), []);
  assert.strictEqual(applyConfig(diags, normalizeConfig({ rules: { 'assign-type-mismatch': 'error' } })).find(d => d.rule === 'assign-type-mismatch').severity, 'error');
});

const at = (code, marker = '|') => { const i = code.indexOf(marker); return [code.replace(marker, ''), i]; };
const ctxOf = (codeWithBar) => { const [code, i] = at(codeWithBar); return completionContext(code, i); };

test('completion: the reported case (an unfinished select list, the table comes after the cursor)', () => {
  assert.deepStrictEqual(ctxOf('select di.| from det_inventaire di'), { qualifier: 'di', prefix: '', table: 'DET_INVENTAIRE' });
});

test('completion: what was already typed after the dot is returned, and the qualifier keeps its case', () => {
  assert.deepStrictEqual(ctxOf('select DI.no| from det_inventaire di'), { qualifier: 'DI', prefix: 'no', table: 'DET_INVENTAIRE' });
});

test('completion: aliases with AS, lists with commas, joins', () => {
  assert.strictEqual(ctxOf('select a.| from orders AS a').table, 'ORDERS');
  assert.strictEqual(ctxOf('select b.| from orders a, customers b, items c').table, 'CUSTOMERS');
  assert.strictEqual(ctxOf('select c.| from orders a, customers b, items c').table, 'ITEMS');
  assert.strictEqual(ctxOf('select * from orders o join customers c on c.id = o.cid left outer join items i on i.| = o.id').table, 'ITEMS');
  assert.strictEqual(ctxOf('select * from orders o inner join customers c on o.cid = c.| where 1 = 1').table, 'CUSTOMERS');
});

test('completion: a table without alias is called by its own name; with an alias it is not', () => {
  assert.strictEqual(ctxOf('select orders.| from orders').table, 'ORDERS');
  assert.strictEqual(ctxOf('select orders.| from orders o'), null);
  assert.strictEqual(ctxOf('select * from orders where orders.| = 1').table, 'ORDERS');
});

test('completion: a keyword after the table is not its alias', () => {
  for (const kw of ['where', 'join', 'group by', 'order by', 'left join', 'cross join', 'union', 'having', 'connect by', 'for update']) {
    const refs = parseTableRefs('select * from orders ' + kw + ' x');
    assert.strictEqual(refs[0].alias, null, kw);
  }
});

test('completion: UPDATE, DELETE, INSERT and MERGE', () => {
  assert.strictEqual(ctxOf('update emp e set e.| = 1').table, 'EMP');
  assert.strictEqual(ctxOf('update emp set emp.| = 1').table, 'EMP');
  assert.strictEqual(ctxOf('delete from emp d where d.|').table, 'EMP');
  assert.strictEqual(ctxOf('insert into emp e (e.|) values (1)').table, 'EMP');
  assert.strictEqual(ctxOf('merge into target t using source s on (t.| = s.id)').table, 'TARGET');
  assert.strictEqual(ctxOf('merge into target t using source s on (t.id = s.|)').table, 'SOURCE');
});

test('completion: FOR UPDATE, SELECT INTO, EXTRACT(.. FROM ..) and EXECUTE IMMEDIATE ... USING are not tables', () => {
  assert.deepStrictEqual(parseTableRefs("select * from t x where x.a = 1 for update of x.a").map(r => r.table), ['t']);
  assert.deepStrictEqual(parseTableRefs('select a into v from t x').map(r => r.table), ['t']);
  assert.strictEqual(ctxOf('select extract(year from x.d) from t x where x.|').table, 'T');
  assert.deepStrictEqual(parseTableRefs("execute immediate 'x' using v_a, v_b").map(r => r.table), []);
});

test('completion: inside a PL/SQL block, only the statement around the cursor counts', () => {
  const code = 'DECLARE v NUMBER;\nBEGIN\n  SELECT a.x INTO v FROM first_t a WHERE a.id = 1;\n  SELECT b.| INTO v FROM second_t b;\nEND;';
  assert.strictEqual(ctxOf(code).table, 'SECOND_T');
  assert.strictEqual(ctxOf(code.replace('b.|', 'a.|')), null, 'alias "a" belongs to the other statement');
});

test('completion: subqueries and scalar subqueries', () => {
  assert.strictEqual(ctxOf('select (select count(*) from items i where i.| = o.id) from orders o').table, 'ITEMS');
  assert.strictEqual(ctxOf('select (select count(*) from items i where i.id = o.|) from orders o').table, 'ORDERS');
  assert.strictEqual(ctxOf('select x.| from (select a from t) x'), null, 'a subquery alias has no table');
  assert.strictEqual(ctxOf('select * from (select a from t) x, orders o where o.|').table, 'ORDERS');
});

test('completion: the same alias for two different tables is ambiguous: nothing is suggested', () => {
  assert.strictEqual(ctxOf('select a.| from t1 a where exists (select 1 from t2 a)'), null);
  assert.strictEqual(ctxOf('select a.| from t1 a where exists (select 1 from t1 a)').table, 'T1', 'the same table twice is not ambiguous');
});

test('completion: nothing for a table of another schema, an unknown qualifier, or a CTE name', () => {
  assert.strictEqual(ctxOf('select e.| from hr.employees e'), null);
  assert.strictEqual(ctxOf('select z.| from orders o'), null);
  assert.strictEqual(ctxOf('with big as (select * from orders) select b.| from big b').table, 'BIG');   // the server will answer 404: nothing shown
});

test('completion: nothing inside a string or a comment, after "a.b.", without a dot, or out of range', () => {
  assert.strictEqual(ctxOf("select 'a. di.| x' from t di"), null);
  assert.strictEqual(ctxOf('select 1 -- di.|\nfrom t di'), null);
  assert.strictEqual(ctxOf('select /* di.| */ 1 from t di'), null);
  assert.strictEqual(ctxOf('select hr.di.| from t di'), null);
  assert.strictEqual(ctxOf('select di| from t di'), null);
  assert.strictEqual(completionContext('select di. from t di', 0), null);
  assert.strictEqual(completionContext('select di. from t di', 999), null);
  assert.strictEqual(completionContext(null, 3), null);
});

test('completion: the dollar and hash characters of Oracle names, numbers in the prefix', () => {
  assert.strictEqual(ctxOf('select t$1.c#2| from my$tab t$1').table, 'MY$TAB');
  assert.strictEqual(ctxOf('select t.col_1| from tab t').prefix, 'col_1');
});

test('completion: what is displayed for a column', () => {
  assert.strictEqual(describeColumn({ t: 'VARCHAR2', l: 30 }), 'VARCHAR2(30)');
  assert.strictEqual(describeColumn({ t: 'VARCHAR2', l: 30, u: 'C', nn: true }), 'VARCHAR2(30 CHAR) NOT NULL');
  assert.strictEqual(describeColumn({ t: 'NUMBER', p: 10, s: 2 }), 'NUMBER(10,2)');
  assert.strictEqual(describeColumn({ t: 'NUMBER', p: 10, s: 0, nn: true, i: true }), 'NUMBER(10) NOT NULL IDENTITY');
  assert.strictEqual(describeColumn({ t: 'NUMBER' }), 'NUMBER');
  assert.strictEqual(describeColumn({ t: 'DATE', v: true }), 'DATE VIRTUAL');
  assert.strictEqual(describeColumn({ t: 'TIMESTAMP(6)' }), 'TIMESTAMP(6)');
  assert.strictEqual(describeColumn({}), '?');
});

test('completion: the inserted text follows the case the user writes in, and quotes the names that need it', () => {
  assert.strictEqual(columnInsertText('DATE_EXP', true), 'date_exp');
  assert.strictEqual(columnInsertText('DATE_EXP', false), 'DATE_EXP');
  assert.strictEqual(columnInsertText('Mixed Case', true), '"Mixed Case"');
  assert.strictEqual(columnInsertText('a"b', false), '"a""b"');
  assert.strictEqual(columnInsertText('1ST', true), '"1ST"');
});

test('table list: right after "from ", "join ", "insert into ", "merge into ", "update "', () => {
  for (const code of ['select * from ', 'SELECT * FROM ', 'select *\n  from\n  ', 'select * from t1 a join ', 'select * from t1 left outer join ', 'delete from ',
    'insert into ', 'INSERT   INTO\n', 'merge into ', 'update ', 'select * from (select a from ', 'with x as (select * from ', 'begin\n  update ']) {
    assert.strictEqual(wantsTableList(code), true, JSON.stringify(code));
  }
});

test('table list: not after a word typed, nor after other keywords', () => {
  for (const code of ['select * from t', 'select * from t ', 'select * from t where ', 'select ', 'select a, ', 'from', 'join', '', ' ',
    'select * from t order by ', 'insert into t (a) values ', 'update t set ', 'select * from t1, ', 'drop table ', 'alter table ', 'create table ']) {
    assert.strictEqual(wantsTableList(code), false, JSON.stringify(code));
  }
  assert.strictEqual(wantsTableList(null), false);
  assert.strictEqual(wantsTableList(undefined), false);
  assert.strictEqual(wantsTableList(42), false);
});

test('table list: the FROM of a function is not the FROM of a query', () => {
  for (const code of ['select extract(year from ', 'select EXTRACT ( month FROM ', "select trim(both 'x' from ", 'select substring(a from ', 'select overlay(a placing b from ']) {
    assert.strictEqual(wantsTableList(code), false, code);
  }
  assert.strictEqual(wantsTableList('select extract(year from d) from '), true, 'the real FROM after the function is one');
});

test('table list: UPDATE that is not an update of a table, and INTO that is a variable', () => {
  for (const code of ['select * from t for update ', 'create trigger tr before update ', 'create trigger tr after insert or update ', 'create trigger tr instead of update ',
    'alter table t add constraint f foreign key (a) references p (a) on update ', 'select a into ', 'select a, b into ']) {
    assert.strictEqual(wantsTableList(code), false, code);
  }
});

test('table list: nothing inside a string or a comment', () => {
  for (const code of ["select ' from ", "select ' join ' || ", '-- from ', '/* from ', 'select 1 -- insert into ']) {
    assert.strictEqual(wantsTableList(code), false, code);
  }
  assert.strictEqual(wantsTableList("select 'a' from "), true);
  assert.strictEqual(wantsTableList('/* x */ select * from '), true);
});

// 3) Bind preprocessing (what is sent to the server)
test('binds replaced without shifting lines or columns', () => {
  const code = "BEGIN\n  :status := 200;\n  x := :a || :b;\nEND;";
  const { code: c, shift } = prepareForServer(code);
  const before = code.split('\n'), after = c.split('\n');
  assert.strictEqual(before.length, after.length);
  for (let i = 1; i < before.length; i++) assert.strictEqual(after[i].length, before[i].length);
  assert.ok(after[0].startsWith('DECLARE '));
  assert.ok(c.includes('pstatus := 200'));
  assert.ok(shift && shift.line === 1);
});

test('code without binds: unchanged', () => {
  const code = 'BEGIN\n  NULL;\nEND;';
  assert.strictEqual(prepareForServer(code).code, code);
});

test('bind type guessed: l_blob := :body  ->  pbody blob', () => {
  const code = 'DECLARE\n  l_blob blob;\nBEGIN\n  l_blob := :body;\nEND;';
  assert.ok(/pbody blob;/.test(prepareForServer(code).code));
});

test('bind type guessed: :output := variable', () => {
  const code = 'DECLARE\n  v_n NUMBER;\nBEGIN\n  :result := v_n;\nEND;';
  assert.ok(/presult NUMBER;/.test(prepareForServer(code).code));
});

test(':body is a BLOB even without a declaration', () => {
  const code = 'BEGIN\n  process(:body);\nEND;';
  assert.ok(/pbody BLOB;/.test(prepareForServer(code).code));
});

test('bind inside a compound expression: VARCHAR2 by default', () => {
  const code = "DECLARE\n  x VARCHAR2(10);\nBEGIN\n  x := :a || :b;\nEND;";
  const c = prepareForServer(code).code;
  assert.ok(/pa VARCHAR2\(32767\);/.test(c) && /pb VARCHAR2\(32767\);/.test(c));
});

test('guessed type: column shift stays consistent', () => {
  const code = 'DECLARE\n  l_blob blob;\nBEGIN\n  l_blob := :body;\nEND;';
  const { code: c } = prepareForServer(code);
  const before = code.split('\n'), after = c.split('\n');
  for (let i = 1; i < before.length; i++) assert.strictEqual(after[i].length, before[i].length);
});

test('type error on a statement with a bind: judged uncertain', () => {
  const code = 'DECLARE\n  n NUMBER;\nBEGIN\n  n := f(:x);\nEND;';
  assert.strictEqual(isUncertainBindTypeError('ORA-06550: line 4, column 8:\nPLS-00382: expression is of wrong type', 4, 8, code), true);
});

test('type error without a bind: reliable', () => {
  const code = 'DECLARE\n  n NUMBER;\nBEGIN\n  n := f(1);\nEND;';
  assert.strictEqual(isUncertainBindTypeError('ORA-06550: line 4, column 8:\nPLS-00382: expression is of wrong type', 4, 8, code), false);
});

test('other error (PLS-00201) with a bind: never uncertain', () => {
  const code = 'BEGIN\n  zzz(:x);\nEND;';
  assert.strictEqual(isUncertainBindTypeError("ORA-06550: line 2, column 3:\nPLS-00201: identifier 'ZZZ' must be declared", 2, 3, code), false);
});

test('leading comments masked: same lines, same length, starts with DECLARE', () => {
  const code = '-- my handler\n/* note */\n\nDECLARE\n  f_count number;\nBEGIN\n  xxx;\nEND;';
  const m = maskLeadingComments(code);
  assert.strictEqual(m.length, code.length);
  assert.strictEqual(m.split('\n').length, code.split('\n').length);
  assert.ok(/^[ \n]*DECLARE/.test(m));
});

test('comments in the middle: untouched', () => {
  const code = 'BEGIN\n  -- note\n  NULL;\nEND;';
  assert.strictEqual(maskLeadingComments(code), code);
});

test('server OK: no diagnostic', () => {
  assert.deepStrictEqual(serverDiagnostics({ status: 'OK' }, 'BEGIN NULL; END;', null), []);
});

test('server SKIPPED: "not verified" info', () => {
  const d = serverDiagnostics({ status: 'SKIPPED' }, '-- x\nBEGIN NULL; END;', null);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].rule, 'not-verified');
  assert.strictEqual(d[0].severity, 'info');
  assert.strictEqual(d[0].line, 1);
});

test('server ERROR: line, column and underlined word', () => {
  const code = 'BEGIN\n  zzz_unknown;\nEND;';
  const d = serverDiagnostics({ status: 'ERROR',
    message: "ORA-06550: line 2, column 3:\nPLS-00201: identifier 'ZZZ_UNKNOWN' must be declared" }, code, null);
  assert.strictEqual(d[0].line, 2);
  assert.strictEqual(d[0].column, 3);
  assert.strictEqual(d[0].length, 'zzz_unknown'.length);
  assert.strictEqual(d[0].severity, 'error');
});

test('server ERROR on the first line: column corrected for the inserted declarations', () => {
  const code = 'BEGIN zzz(:x); END;';
  const prep = prepareForServer(code);
  // column seen by Oracle = original column + length of the insertion
  const oracleColumn = 7 + prep.shift.n;
  const d = serverDiagnostics({ status: 'ERROR',
    message: "ORA-06550: line 1, column " + oracleColumn + ":\nPLS-00201: identifier 'ZZZ' must be declared" }, code, prep);
  assert.strictEqual(d[0].column, 7);
});

test('server type ERROR with a bind: info instead of error', () => {
  const code = 'DECLARE\n  n NUMBER;\nBEGIN\n  n := f(:x);\nEND;';
  const d = serverDiagnostics({ status: 'ERROR',
    message: 'ORA-06550: line 4, column 8:\nPLS-00382: expression is of wrong type' }, code, null);
  assert.strictEqual(d[0].rule, 'oracle-uncertain-type');
  assert.strictEqual(d[0].severity, 'info');
});

test('server unreachable: info with the reason', () => {
  const d = serverUnavailableDiagnostic('BEGIN NULL; END;', 'Token refused (HTTP 401)');
  assert.strictEqual(d.rule, 'server-unavailable');
  assert.ok(d.message.includes('Token refused (HTTP 401)'));
});

test('only errors (red) block', () => {
  assert.strictEqual(isBlocking({ severity: 'error' }), true);
  assert.strictEqual(isBlocking({ severity: 'warning' }), false);
  assert.strictEqual(isBlocking({ severity: 'info' }), false);
});

test('the "not verified" and "server unreachable" infos do not block', () => {
  const diags = [
    ...serverDiagnostics({ status: 'SKIPPED' }, 'BEGIN NULL; END;', null),
    serverUnavailableDiagnostic('BEGIN NULL; END;', 'HTTP 500')
  ];
  assert.strictEqual(diags.filter(isBlocking).length, 0);
});

test('an Oracle error blocks, an uncertain type error does not', () => {
  const sure = serverDiagnostics({ status: 'ERROR',
    message: "ORA-06550: line 2, column 3:\nPLS-00201: identifier 'X' must be declared" }, 'BEGIN\n  x;\nEND;', null);
  const uncertain = serverDiagnostics({ status: 'ERROR',
    message: 'ORA-06550: line 4, column 8:\nPLS-00382: expression is of wrong type' },
    'DECLARE\n  n NUMBER;\nBEGIN\n  n := f(:x);\nEND;', null);
  assert.strictEqual(sure.filter(isBlocking).length, 1);
  assert.strictEqual(uncertain.filter(isBlocking).length, 0);
});

test('code with warnings only does not block', () => {
  const diags = analyze('BEGIN\n  UPDATE t SET a = 1;\nEND;');
  assert.ok(diags.length > 0);
  assert.strictEqual(diags.filter(isBlocking).length, 0);
});

test('an undeclared variable blocks', () => {
  assert.strictEqual(analyze("BEGIN\n  v := 1;\nEND;").filter(isBlocking).length, 1);
});

test('guarded buttons: "Apply Changes" on a REST handler page', () => {
  assert.strictEqual(isGuardedButton(['  Apply   Changes \n', null, undefined], 'ords'), true);
  assert.strictEqual(isGuardedButton(['Appliquer les modifications'], 'ords'), true);
  assert.strictEqual(isGuardedButton(['Cancel'], 'ords'), false);
  assert.strictEqual(isGuardedButton(['Delete'], 'ords'), false);
  assert.strictEqual(isGuardedButton([], 'ords'), false);
});

test('guarded buttons: "Run" and "Save and Compile" in SQL Workshop', () => {
  assert.strictEqual(isGuardedButton(['Run'], 'workshop'), true);
  assert.strictEqual(isGuardedButton([' run '], 'workshop'), true);
  assert.strictEqual(isGuardedButton(['Save and Compile'], 'workshop'), true);
  assert.strictEqual(isGuardedButton(['Save & Compile'], 'workshop'), true);
  assert.strictEqual(isGuardedButton(['Save'], 'workshop'), false);
  assert.strictEqual(isGuardedButton(['Run Page'], 'workshop'), false);        // only the exact label
  assert.strictEqual(isGuardedButton(['Run Script'], 'workshop'), false);
});

test('guarded buttons: each label only counts in its own place', () => {
  assert.strictEqual(isGuardedButton(['Run'], 'ords'), false);                  // "Run" does not block a REST handler page
  assert.strictEqual(isGuardedButton(['Apply Changes'], 'workshop'), false);    // nor "Apply Changes" in SQL Workshop
  assert.strictEqual(isGuardedButton(['Run'], null), false);                    // other pages: no blocking at all
  assert.strictEqual(isGuardedButton(['Run'], undefined), false);
});

test('single-statement check before asking the server', () => {
  assert.strictEqual(isVerifiable('BEGIN NULL; END;'), true);
  assert.strictEqual(isVerifiable('DECLARE\n  v NUMBER;\nBEGIN\n  v := 1;\nEND;'), true);
  assert.strictEqual(isVerifiable('SELECT * FROM t'), true);
  assert.strictEqual(isVerifiable('SELECT * FROM t;'), true);                   // trailing ";" is fine
  assert.strictEqual(isVerifiable('SELECT * FROM t;\n\n'), true);
  assert.strictEqual(isVerifiable('SELECT 1 FROM dual;\nSELECT 2 FROM dual;'), false);   // two statements: not verifiable
  assert.strictEqual(isVerifiable("SELECT ';' FROM dual"), true);               // a ";" inside a string is not a separator
  assert.strictEqual(isVerifiable('-- comment\nSELECT 1 FROM dual'), true);
  assert.strictEqual(isVerifiable('CREATE TABLE t (a NUMBER)'), false);
  assert.strictEqual(isVerifiable('DROP TABLE t'), false);
  assert.strictEqual(isVerifiable(''), false);
});

test('blocking messages: line numbers and limit', () => {
  const diags = Array.from({ length: 7 }, (_, i) =>
    ({ severity: 'error', line: i + 1, message: 'err' + i }));
  const msgs = blockingMessages(diags, 5);
  assert.strictEqual(msgs.length, 6);
  assert.strictEqual(msgs[0], 'Line 1: err0');
  assert.ok(msgs[5].includes('2 more'));
});

test('message box: one item per real error, so APEX counts them right (1 error = "1 error")', () => {
  const one = blockingItems([{ severity: 'error', line: 2, message: "Oracle: PLS-00201: identifier 'X' must be declared" },
                             { severity: 'warning', line: 9, message: 'not an error' }]);
  assert.deepStrictEqual(one, ["Line 2: Oracle: PLS-00201: identifier 'X' must be declared"]);
  assert.strictEqual(blockingItems([]).length, 0);
});

test('message box: the overflow note is folded into the last line, never a separate item', () => {
  const diags = Array.from({ length: 8 }, (_, i) => ({ severity: 'error', line: i + 1, message: 'e' + i }));
  const items = blockingItems(diags, 5);
  assert.strictEqual(items.length, 5);
  assert.ok(items[4].endsWith('(+3 more error(s))'));
  assert.ok(!items.slice(0, 4).some(x => /more error/.test(x)));
});

test('catalog: complete fields and valid severities', () => {
  const seen = new Set();
  for (const r of CATALOG) {
    assert.ok(r.id && r.title && r.description && r.category, 'missing field: ' + r.id);
    assert.ok(['info', 'warning', 'error'].includes(r.severity), 'invalid severity: ' + r.id);
    assert.ok(!seen.has(r.id), 'duplicate id: ' + r.id);
    seen.add(r.id);
  }
});

test('catalog: exactly the rules produced by rules.js (nothing forgotten, nothing invented)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'extension', 'rules.js'), 'utf8');
  const produced = new Set();
  for (const m of source.matchAll(/'(?:error|warning|info)',\s*'([a-z-]+)'/g)) produced.add(m[1]);
  for (const m of source.matchAll(/rule: '([a-z-]+)'/g)) produced.add(m[1]);
  for (const level of ['info', 'warning', 'error', 'off']) produced.delete(level);   // level lists, not rules
  assert.deepStrictEqual([...produced].sort(), CATALOG.map(r => r.id).sort());
});

test('catalog: the default severity matches the one actually produced', () => {
  const expected = { 'undeclared-variable': 'error', 'dml-without-where': 'warning', 'select-star': 'info' };
  const codes = { 'undeclared-variable': 'BEGIN\n  v := 1;\nEND;',
                  'dml-without-where': 'BEGIN\n  DELETE FROM t;\nEND;', 'select-star': 'SELECT * FROM t' };
  for (const id of Object.keys(expected)) {
    const d = analyze(codes[id]).find(x => x.rule === id);
    assert.strictEqual(d.severity, expected[id]);
    assert.strictEqual(CATALOG.find(r => r.id === id).severity, expected[id]);
  }
});

test('config: absent or invalid value -> default configuration', () => {
  const defaults = { rules: {}, blocking: { enabled: true, labels: [] }, suggest: { whileTyping: true } };
  assert.deepStrictEqual(normalizeConfig(null), defaults);
  assert.deepStrictEqual(normalizeConfig('x'), defaults);
  assert.deepStrictEqual(normalizeConfig(42), defaults);
});

test('config: "suggestions while typing" is on by default, off only when explicitly false, and nothing else is trusted', () => {
  assert.strictEqual(normalizeConfig({}).suggest.whileTyping, true);
  assert.strictEqual(normalizeConfig({ suggest: { whileTyping: false } }).suggest.whileTyping, false);
  for (const junk of ['false', 0, null, undefined, 'off', [], {}, { whileTyping: 'false' }, { whileTyping: 0 }, { whileTyping: null }, 'x', 5]) {
    assert.strictEqual(normalizeConfig({ suggest: junk }).suggest.whileTyping, true, JSON.stringify(junk));
  }
  assert.deepStrictEqual(Object.keys(normalizeConfig({ suggest: { whileTyping: false, extra: 1 } }).suggest), ['whileTyping'], 'no other key gets through');
});

test('settings file: the "suggest" setting survives an export and an import, and a file holding only it is accepted', () => {
  const config = normalizeConfig({ suggest: { whileTyping: false } });
  const r = parseConfigFile(serializeConfig(config));
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.config.suggest.whileTyping, false);
  const only = parseConfigFile('{"suggest":{"whileTyping":false}}');
  assert.deepStrictEqual([only.error, only.config.suggest.whileTyping], [null, false]);
  assert.ok(parseConfigFile('{"foo":1}').error, 'a file with none of the three sections is refused');
});

test('config: unknown ids, invalid levels and dangerous keys are ignored', () => {
  const raw = JSON.parse('{"rules":{"select-star":"off","unknown":"off","equals-null":"whatever","__proto__":"off","constructor":"error"},' +
                         '"blocking":{"enabled":false,"labels":["  Save ", 5, "", null]}}');
  const c = normalizeConfig(raw);
  assert.deepStrictEqual(c.rules, { 'select-star': 'off' });
  assert.strictEqual(c.blocking.enabled, false);
  assert.deepStrictEqual(c.blocking.labels, ['Save']);
});

test('config: labels limited in number and length', () => {
  const c = normalizeConfig({ blocking: { labels: Array.from({ length: 50 }, () => 'x'.repeat(500)) } });
  assert.strictEqual(c.blocking.labels.length, 20);
  assert.strictEqual(c.blocking.labels[0].length, 100);
});

test('config: disabled rule -> alert removed', () => {
  const diags = analyze('SELECT * FROM t');
  const c = normalizeConfig({ rules: { 'select-star': 'off' } });
  assert.deepStrictEqual(applyConfig(diags, c), []);
});

test('config: severity changed, originals untouched, fix kept', () => {
  const diags = analyze('SELECT a FROM t WHERE a = NULL');
  const c = normalizeConfig({ rules: { 'equals-null': 'error' } });
  const after = applyConfig(diags, c);
  assert.strictEqual(after[0].severity, 'error');
  assert.strictEqual(diags[0].severity, 'warning');
  assert.ok(after[0].fix);
});

test('config: a rule promoted to error blocks, a demoted rule no longer blocks', () => {
  const promoted = applyConfig(analyze('BEGIN\n  DELETE FROM t;\n  IF SQL%ROWCOUNT = 0 THEN NULL; END IF;\nEND;'),
    normalizeConfig({ rules: { 'dml-without-where': 'error' } }));
  assert.strictEqual(promoted.filter(isBlocking).length, 1);
  const demoted = applyConfig(analyze("BEGIN\n  v := 1;\nEND;"),
    normalizeConfig({ rules: { 'undeclared-variable': 'warning' } }));
  assert.strictEqual(demoted.filter(isBlocking).length, 0);
});

test('config: the "oracle" rule can be demoted', () => {
  const d = serverDiagnostics({ status: 'ERROR',
    message: "ORA-06550: line 2, column 3:\nPLS-00201: identifier 'X' must be declared" }, 'BEGIN\n  x;\nEND;', null);
  const after = applyConfig(d, normalizeConfig({ rules: { oracle: 'warning' } }));
  assert.strictEqual(after[0].severity, 'warning');
});

test('button: additional labels are configurable, and still scoped', () => {
  assert.strictEqual(isGuardedButton(['Save'], 'ords', []), false);
  assert.strictEqual(isGuardedButton([' save '], 'ords', ['Save']), true);
  assert.strictEqual(isGuardedButton([' save '], 'workshop', ['Save']), true);
  assert.strictEqual(isGuardedButton([' save '], null, ['Save']), false);       // no scope: never
  assert.strictEqual(isGuardedButton(['Cancel'], 'ords', ['Save']), false);
  assert.strictEqual(isGuardedButton([''], 'ords', ['']), false);
});

// 4) Real handlers: tests/handlers/*.sql
//    Line 1:   -- expected: id1, id2   (or "none")
//    Optional: -- ctx: ords
const folder = path.join(__dirname, 'handlers');
for (const f of fs.readdirSync(folder).filter(n => n.endsWith('.sql'))) {
  test('real handler: ' + f, () => {
    const code = fs.readFileSync(path.join(folder, f), 'utf8');
    const line = /^--\s*expected:\s*(.*)$/m.exec(code);
    assert.ok(line, f + ': the "-- expected: ..." line is missing at the top of the file');
    const expected = /^\s*none\s*$/i.test(line[1]) ? []
      : line[1].split(',').map(s => s.trim()).filter(Boolean).sort();
    const ords = /^--\s*ctx:\s*ords/m.test(code);
    assert.deepStrictEqual(ids(code, { ords }), expected);
  });
}
