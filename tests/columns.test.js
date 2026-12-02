// The rules that read the description of the tables (analyzeColumns): what they report, and above all what they leave alone.
const test = require('node:test');
const assert = require('node:assert');
const { analyzeColumns, referencedTables, analyzeAll, CATALOG, isBlocking } = require('../extension/rules.js');

const CLIENT = { tr: false, columns: [
  { n: 'CLIENT_ID', t: 'NUMBER', p: 10, s: 0, nn: true },
  { n: 'NOM', t: 'VARCHAR2', l: 5, u: 'C', nn: true },
  { n: 'CODE', t: 'VARCHAR2', l: 10 },
  { n: 'CREATED', t: 'DATE' },
  { n: 'STAMP', t: 'TIMESTAMP(6)' },
  { n: 'CA', t: 'NUMBER', p: 5, s: 2 }],
  indexes: [{ n: 'IX_NOM', cols: ['NOM'] }, { n: 'IX_CODE', cols: ['CODE'] }, { n: 'IX_CR', cols: ['CREATED', 'CA'] },
            { n: 'IX_UP', cols: ['SYS_NC00007$'], fb: ['UPPER("CODE")'] }] };
const CMD = { tr: true, columns: [{ n: 'ID', t: 'NUMBER', nn: true }, { n: 'CLIENT_ID', t: 'NUMBER' }, { n: 'CODE', t: 'VARCHAR2', l: 3 }], indexes: [] };
const TABLES = new Map([['CLIENT', CLIENT], ['CMD', CMD]]);

const run = (code, tables = TABLES) => analyzeColumns(code, tables, { strict: true });
const rules = (code, tables) => run(code, tables).map(d => d.rule);
const only = (code, rule, tables) => run(code, tables).filter(d => d.rule === rule);
const applyFix = (code, fix) => [...fix.edits].sort((a, b) => b.start - a.start).reduce((c, e) => c.slice(0, e.start) + e.text + c.slice(e.end), code);
const quiet = (code, tables) => assert.deepStrictEqual(run(code, tables).map(d => d.rule + ': ' + d.message.slice(0, 60)), [], code);

// ---------------- the value does not fit the column ----------------
test('INSERT ... VALUES: a text longer than the column is an error (ORA-12899), on the text itself', () => {
  const code = "BEGIN\n  INSERT INTO client (client_id, nom) VALUES (1, 'abcdefg');\nEND;";
  const [d] = run(code);
  assert.deepStrictEqual([d.rule, d.severity, d.line, d.column, d.length], ['column-value-too-long', 'error', 2, code.split('\n')[1].indexOf("'abcdefg'") + 1, 9]);
  assert.match(d.message, /7 characters long.*NOM VARCHAR2\(5\).*ORA-12899/);
  assert.ok(isBlocking(d));
  assert.strictEqual(code.split('\n')[1].slice(d.column - 1, d.column - 1 + d.length), "'abcdefg'");
});

test('a text that fits is fine, and accented letters count as one character each', () => {
  quiet("INSERT INTO client (client_id, nom) VALUES (1, 'abcde')");
  quiet("INSERT INTO client (client_id, nom) VALUES (1, 'éééée')");
  quiet("INSERT INTO client (client_id, nom) VALUES (1, 'it''s')");
  assert.strictEqual(run("INSERT INTO client (client_id, nom) VALUES (1, 'éééééé')").length, 1);
});

test('UPDATE ... SET: the same problem is only a warning (it fails when a row is touched)', () => {
  const [d] = run("UPDATE client SET nom = 'trop long' WHERE client_id = 3");
  assert.deepStrictEqual([d.rule, d.severity], ['column-value-too-long', 'warning']);
  assert.match(d.message, /this UPDATE fails once a row is touched/);
});

test('a number with too many digits for NUMBER(p,s) is ORA-01438; the digits after the point are not counted', () => {
  assert.match(only('INSERT INTO client (client_id, nom, ca) VALUES (1, \'a\', 12345)', 'column-value-too-long')[0].message, /NUMBER\(5,2\).*at most 3 digits.*ORA-01438/);
  quiet("INSERT INTO client (client_id, nom, ca) VALUES (1, 'a', 123.45)");
  quiet("INSERT INTO client (client_id, nom, ca) VALUES (1, 'a', 999.999)");
  quiet("INSERT INTO client (client_id, nom, ca) VALUES (1, 'a', 1e9)");
  assert.strictEqual(only("INSERT INTO client (client_id, nom) VALUES (12345678901, 'a')", 'column-value-too-long').length, 1, 'NUMBER(10,0): 11 digits');
  assert.strictEqual(only("INSERT INTO client (client_id, nom) VALUES (1234567890, 'a')", 'column-value-too-long').length, 0);
});

test('several rows in one INSERT are all checked', () => {
  const d = run("INSERT INTO client (client_id, nom, ca) VALUES (1, 'a', 1.5), (2, 'toolong', 12345)");
  assert.deepStrictEqual(d.map(x => x.rule).sort(), ['column-value-too-long', 'column-value-too-long']);
});

test('a value list that does not match the column list is left alone', () => {
  quiet("INSERT INTO client (client_id, nom) VALUES (1, 'toolong', 3)");
  quiet("INSERT INTO client VALUES (1, 'toolong')");
});

// ---------------- NULL for a NOT NULL column ----------------
test('NULL or an empty text for a NOT NULL column: an error in an INSERT, a warning in an UPDATE', () => {
  const ins = run("INSERT INTO client (client_id, nom) VALUES (NULL, '')");
  assert.deepStrictEqual(ins.map(d => [d.rule, d.severity]), [['not-null-violation', 'error'], ['not-null-violation', 'error']]);
  assert.match(ins[0].message, /CLIENT_ID is NOT NULL: NULL.*ORA-01400/);
  assert.match(ins[1].message, /empty text is NULL in Oracle/);
  const upd = run('UPDATE client SET nom = NULL WHERE client_id = 1');
  assert.deepStrictEqual([upd[0].rule, upd[0].severity], ['not-null-violation', 'warning']);
  assert.match(upd[0].message, /ORA-01407/);
});

test('NULL is fine for a nullable, an identity or a virtual column, and in a comparison', () => {
  quiet("INSERT INTO client (client_id, nom, code) VALUES (1, 'a', NULL)");
  quiet("UPDATE client SET code = NULL WHERE nom = 'a'");
  quiet('SELECT * FROM client WHERE nom = NULL');                               // another rule's business
  const t = new Map([['T', { tr: false, columns: [{ n: 'ID', t: 'NUMBER', nn: true, i: true }, { n: 'V', t: 'NUMBER', nn: true, v: true }], indexes: [] }]]);
  quiet('INSERT INTO t (id, v) VALUES (NULL, NULL)', t);
});

// ---------------- the INSERT that forgets a column ----------------
test('INSERT without a NOT NULL column that has no default and no insert trigger: ORA-01400, on the table name', () => {
  const [d] = run("INSERT INTO client (nom) VALUES ('ok')");
  assert.deepStrictEqual([d.rule, d.severity, d.column, d.length], ['insert-missing-column', 'warning', 13, 6]);
  assert.match(d.message, /CLIENT_ID is NOT NULL.*no insert trigger.*ORA-01400/);
  assert.match(run("INSERT INTO client (code) VALUES ('x')")[0].message, /CLIENT_ID, NOM are NOT NULL/);
});

test('...but only when the server says the table has no insert trigger (silent when it does, and when it does not say)', () => {
  quiet('INSERT INTO cmd (client_id) VALUES (1)');                               // tr: true
  const unknown = new Map([['CLIENT', { columns: CLIENT.columns, indexes: [] }]]);
  quiet("INSERT INTO client (nom) VALUES ('ok')", unknown);                     // an older server: no "tr"
  assert.strictEqual(rules("INSERT INTO client (nom) VALUES ('ok')").length, 1);
});

test('a default value, an identity, a virtual column or a column that may be NULL is not missing', () => {
  const t = new Map([['T', { tr: false, columns: [{ n: 'A', t: 'NUMBER', nn: true }, { n: 'B', t: 'NUMBER', nn: true, d: true },
    { n: 'C', t: 'NUMBER', nn: true, i: true }, { n: 'D', t: 'NUMBER', nn: true, v: true }, { n: 'E', t: 'NUMBER' }], indexes: [] }]]);
  quiet('INSERT INTO t (a) VALUES (1)', t);
  assert.strictEqual(rules('INSERT INTO t (e) VALUES (1)', t).length, 1);
});

test('the column list is read with care: an alias, a SELECT as the source, a list that is not a list of columns', () => {
  assert.strictEqual(rules("INSERT INTO client c (nom) VALUES ('ok')").length, 1);
  assert.strictEqual(rules('INSERT INTO client (nom) SELECT code FROM cmd').filter(r => r === 'insert-missing-column').length, 1);
  quiet('INSERT INTO client (SELECT 1, 2 FROM dual)');
  quiet("INSERT INTO client (client_id, nom, nope) VALUES (1, 'a', 3)");       // a column the table does not have
  quiet("INSERT INTO other (nom) VALUES ('ok')");                              // a table the server did not describe
});

// ---------------- a literal of the wrong type, in a condition or an assignment ----------------
test('a text column compared with a number: the COLUMN is converted (no index, ORA-01722), with a quick fix', () => {
  const code = 'SELECT * FROM client c WHERE c.code = 5';
  const [d] = run(code);
  assert.deepStrictEqual([d.rule, d.severity], ['column-literal-type', 'warning']);
  assert.match(d.message, /CODE is text.*compared with the number 5.*no index on it can be used.*ORA-01722/);
  assert.strictEqual(code.slice(d.column - 1, d.column), '5');
  assert.strictEqual(applyFix(code, d.fix), "SELECT * FROM client c WHERE c.code = '5'");
  quiet(applyFix(code, d.fix));
});

test('the number may come first, and without a qualifier when the statement has one table', () => {
  assert.strictEqual(only('SELECT * FROM client WHERE 7 = code', 'column-literal-type').length, 1);
  assert.strictEqual(only('SELECT * FROM client WHERE code <> 7', 'column-literal-type').length, 1);
  assert.strictEqual(only('DELETE FROM client WHERE code >= 7', 'column-literal-type').length, 1);
});

test('the text may come first too, in any statement of a block, with its own position', () => {
  const code = "BEGIN\n  INSERT INTO client (client_id, nom) VALUES (1, 'a');\n  DELETE FROM client WHERE '33' = client_id;\n  DELETE FROM client WHERE N'abc' <> client_id;\nEND;";
  const d = run(code);
  assert.deepStrictEqual(d.map(x => [x.line, x.rule, x.severity]), [[3, 'column-literal-type', 'warning'], [4, 'column-literal-type', 'warning']]);
  assert.strictEqual(code.split('\n')[2].slice(d[0].column - 1, d[0].column + 3), "'33'");
  assert.strictEqual(applyFix(code, d[0].fix).split('\n')[2], '  DELETE FROM client WHERE 33 = client_id;');
  assert.match(d[1].message, /can never be converted/);
  assert.strictEqual(code.split('\n')[3].slice(d[1].column - 1, d[1].column + 5), "N'abc'");
  quiet("SELECT * FROM client WHERE 'a' || 'b' = nom");
  quiet("SELECT * FROM client WHERE 'x' = nom || 'y'");
});

test('no quick fix when quoting the number would change what it means', () => {
  for (const n of ['5.5', '007', '1e3']) assert.strictEqual(run('SELECT * FROM client WHERE code = ' + n)[0].fix, undefined, n);
  assert.ok(run('SELECT * FROM client WHERE code = -5')[0].fix);
});

test('a number column compared with a text: warning with the fix when the text is a number, and a warning when it never converts', () => {
  const plain = run("SELECT * FROM client WHERE client_id = '33'")[0];
  assert.strictEqual(plain.severity, 'warning');
  assert.strictEqual(applyFix("SELECT * FROM client WHERE client_id = '33'", plain.fix), 'SELECT * FROM client WHERE client_id = 33');
  const never = run("SELECT * FROM client WHERE client_id = 'abc'")[0];
  assert.deepStrictEqual([never.severity, never.fix], ['warning', undefined]);
  assert.match(never.message, /can never be converted.*ORA-01722/);
  assert.match(run("SELECT * FROM client WHERE client_id = '1,5'")[0].message, /NLS_NUMERIC_CHARACTERS/);
  quiet("SELECT * FROM client WHERE client_id = ''");
});

test('...and a text that never converts is an error in an INSERT, which always runs', () => {
  const d = run("INSERT INTO client (client_id, nom) VALUES ('abc', 'a')")[0];
  assert.deepStrictEqual([d.rule, d.severity], ['column-literal-type', 'error']);
});

test('a DATE or TIMESTAMP column and a text: depends on the session (ORA-01861), with a quick fix for the ISO forms', () => {
  const code = "SELECT * FROM client WHERE created = '2026-12-02'";
  const [d] = run(code);
  assert.match(d.message, /DATE column CREATED.*NLS_DATE_FORMAT.*ORA-01861/);
  assert.strictEqual(applyFix(code, d.fix), "SELECT * FROM client WHERE created = DATE '2026-12-02'");
  assert.strictEqual(run("UPDATE client SET created = '2026-12-02' WHERE client_id = 1")[0].rule, 'column-literal-type');
  assert.strictEqual(run("SELECT * FROM client WHERE created = '02/12/2026'")[0].fix, undefined);
  const ts = run("SELECT * FROM client WHERE stamp = '2026-12-02 10:00:00'")[0];
  assert.match(ts.message, /TIMESTAMP column STAMP/);
  assert.match(ts.fix.title, /TIMESTAMP '2026-12-02 10:00:00'/);
  quiet("SELECT * FROM client WHERE created = DATE '2026-12-02'");
  quiet("SELECT * FROM client WHERE created = TO_DATE('2026-12-02', 'YYYY-MM-DD')");
});

test('what Oracle converts without trouble is not reported: a number given to a text column, a literal of the right type', () => {
  quiet('UPDATE client SET code = 5 WHERE client_id = 1');
  quiet("SELECT * FROM client WHERE code = '5' AND client_id = 5 AND nom = 'x' AND created > SYSDATE");
});

// ---------------- the cases that must stay silent ----------------
test('an expression is not a literal', () => {
  quiet('SELECT * FROM client WHERE code = 5 + 1');
  quiet('SELECT * FROM client WHERE code = 5 || 1');
  quiet('SELECT * FROM client WHERE 1 + 5 = code');
  quiet("SELECT * FROM client WHERE 2 * client_id = '33'");                    // the column is part of an expression
  quiet('SELECT * FROM client WHERE nom || code = 5');
  quiet('SELECT * FROM client WHERE -code = 5');
  quiet('SELECT * FROM client WHERE code = TO_CHAR(5)');
  quiet("SELECT * FROM client WHERE client_id = '1' || '2'");
  quiet('SELECT * FROM client WHERE code = 5.x');
});

test('comments and the inside of texts are not code', () => {
  quiet("SELECT * FROM client WHERE nom = 'it''s = 5'");
  quiet("SELECT * FROM client WHERE code = 'a' -- code = 5");
  quiet("SELECT * FROM client WHERE code = 'a' /* code = 5 */");
  quiet("SELECT 'code = 5' FROM client");
  quiet("SELECT * FROM client WHERE nom = 'x and code = 5 or y'");              // a text that looks like a condition
  quiet("SELECT * FROM client WHERE nom = 'a' || ' and 5 = code '");
});

test('a name that cannot be resolved is not guessed: no table, another schema, two tables without a qualifier, a table called by its name though it has an alias', () => {
  quiet('SELECT * FROM unknown WHERE code = 5');
  quiet('SELECT * FROM hr.client WHERE code = 5');
  quiet('SELECT * FROM client c JOIN cmd d ON d.client_id = c.client_id WHERE code = 5');   // CODE exists in both tables
  quiet('SELECT * FROM client c WHERE client.code = 5');
  quiet('SELECT * FROM (SELECT code FROM client) s WHERE s.code = 5');
  quiet('SELECT * FROM client a, client a WHERE a.code = 5');                               // the same alias twice
  assert.strictEqual(only('SELECT * FROM client c JOIN cmd d ON d.client_id = c.client_id WHERE c.code = 5', 'column-literal-type').length, 1);
  assert.strictEqual(only('SELECT * FROM client c JOIN cmd d ON d.client_id = c.client_id WHERE d.code = 5', 'column-literal-type').length, 1, 'CMD.CODE is VARCHAR2(3): a text too');
});

test('SET is an assignment, not a comparison; a named parameter is not a comparison either', () => {
  quiet('UPDATE client SET code = 5 WHERE client_id = 1');
  quiet('UPDATE client SET client_id = client_id + 1, code = 7 WHERE nom = :n');
  quiet('BEGIN p(code => 5); END;');
  quiet('SELECT * FROM client WHERE code = :code');
});

test('PL/SQL outside a SQL statement is not looked at', () => {
  quiet("DECLARE code NUMBER; BEGIN IF code = 5 THEN NULL; END IF; END;");
  quiet("BEGIN SELECT nom INTO v FROM client WHERE client_id = 1; IF code = 5 THEN NULL; END IF; END;");
});

test('a table that is not in the Map, or an empty one, or a wrong argument: nothing, and no error', () => {
  assert.deepStrictEqual(analyzeColumns('SELECT * FROM client WHERE code = 5', new Map()), []);
  assert.deepStrictEqual(analyzeColumns('SELECT * FROM client WHERE code = 5', null), []);
  assert.deepStrictEqual(analyzeColumns('SELECT * FROM client WHERE code = 5', { CLIENT }), []);
  assert.deepStrictEqual(analyzeColumns(null, TABLES), []);
  assert.deepStrictEqual(analyzeColumns('', TABLES), []);
});

test('a description of the wrong shape does not crash the analysis (and does in strict mode, where the tests want to know)', () => {
  const broken = new Map([['CLIENT', { columns: 'nope' }]]);
  assert.deepStrictEqual(analyzeColumns('SELECT * FROM client WHERE code = 5', broken, {}), []);
  assert.throws(() => analyzeColumns('SELECT * FROM client WHERE code = 5', broken, { strict: true }));
});

// ---------------- a function on an indexed column ----------------
test('a function applied to the first column of an index in a condition: that index cannot be used', () => {
  const code = "SELECT * FROM client WHERE UPPER(nom) = 'X'";
  const [d] = run(code);
  assert.deepStrictEqual([d.rule, d.severity, d.column, d.length], ['index-defeated', 'warning', 28, 9]);
  assert.strictEqual(code.slice(d.column - 1, d.column - 1 + d.length), 'UPPER(nom');
  assert.match(d.message, /UPPER is applied to NOM, which starts the index IX_NOM/);
  assert.strictEqual(only('SELECT * FROM client WHERE TRUNC(created) = TRUNC(SYSDATE)', 'index-defeated').length, 1);
  assert.strictEqual(only("SELECT * FROM client c JOIN cmd d ON d.client_id = c.client_id AND LOWER(c.nom) LIKE 'a%'", 'index-defeated').length, 1);
  assert.strictEqual(only("SELECT * FROM client WHERE TO_CHAR(created, 'YYYY') = '2026'", 'index-defeated').length, 1);
  assert.strictEqual(only("SELECT * FROM client WHERE NVL(code, 'x') IN ('a', 'b')", 'index-defeated').length, 1);
  assert.strictEqual(only('DELETE FROM client WHERE LENGTH(nom) > 3', 'index-defeated').length, 1);
});

test('...but not when a function-based index covers it, when the column does not start an index, or outside a condition', () => {
  quiet("SELECT * FROM client WHERE UPPER(code) = 'X'");                           // IX_UP is on UPPER("CODE")
  assert.strictEqual(only("SELECT * FROM client WHERE LOWER(code) = 'x'", 'index-defeated').length, 1, 'IX_UP is on UPPER, not on LOWER');
  quiet('SELECT * FROM client WHERE ABS(ca) = 5');                                // CA is second in IX_CR
  quiet('SELECT * FROM client WHERE UPPER(client_id) = 5');                       // no index on CLIENT_ID
  quiet('SELECT UPPER(nom) FROM client ORDER BY UPPER(nom)');
  quiet('SELECT UPPER(nom), COUNT(*) FROM client GROUP BY UPPER(nom) HAVING UPPER(nom) > \'A\'');
  quiet("SELECT CASE WHEN UPPER(nom) = 'A' THEN 1 END FROM client");
  quiet("SELECT * FROM client WHERE nom = UPPER('x')");                           // the function is on the value
  quiet('SELECT * FROM client WHERE UPPER(nom) IS NULL');
  quiet("SELECT * FROM client WHERE 1 + UPPER(nom) = 'X'");
  quiet("SELECT * FROM client WHERE UPPER(nom || 'x') = 'X'");                    // not a column alone
});

test('a description without a list of indexes does not say anything about indexes', () => {
  const t = new Map([['CLIENT', { tr: false, columns: CLIENT.columns }]]);
  quiet("SELECT * FROM client WHERE UPPER(nom) = 'X'", t);
});

// ---------------- which tables the browser has to ask about ----------------
test('referencedTables: the tables of the SQL statements, in capitals, once each', () => {
  assert.deepStrictEqual(referencedTables("SELECT * FROM client c JOIN cmd d ON d.id = c.id WHERE c.nom = 'from nowhere'").sort(), ['CLIENT', 'CMD']);
  assert.deepStrictEqual(referencedTables('BEGIN\n  INSERT INTO client (nom) VALUES (:a);\n  UPDATE client SET nom = :b;\n  DELETE FROM cmd;\nEND;').sort(), ['CLIENT', 'CMD']);
  assert.deepStrictEqual(referencedTables('SELECT * FROM hr.employees e'), []);
  assert.deepStrictEqual(referencedTables('SELECT * FROM (SELECT 1 FROM dual) x'), ['DUAL']);
  assert.deepStrictEqual(referencedTables('-- from client\nBEGIN NULL; END;'), []);
  assert.deepStrictEqual(referencedTables(null), []);
});

// ---------------- the catalog and the other rules ----------------
test('the five rules are in the catalog, with their own category, and the other analysis does not produce them', () => {
  const ids = ['column-literal-type', 'column-value-too-long', 'not-null-violation', 'insert-missing-column', 'index-defeated'];
  for (const id of ids) {
    const r = CATALOG.find(x => x.id === id);
    assert.ok(r, id);
    assert.match(r.category, /Columns and indexes/);
  }
  const local = analyzeAll("INSERT INTO client (nom) VALUES ('toolong'); SELECT * FROM client WHERE code = 5 AND UPPER(nom) = 'X';", { strict: true });
  assert.deepStrictEqual(local.filter(d => ids.includes(d.rule)), [], 'without the table description, the local analysis says nothing about columns');
});

test('every diagnostic has a position inside the code, and every fix edits inside it', () => {
  const code = "BEGIN\n  INSERT INTO client (nom) VALUES ('toolong');\n  UPDATE client SET created = '2026-12-02', nom = NULL WHERE code = 5 AND UPPER(nom) = 'A';\nEND;";
  const all = run(code);
  assert.ok(all.length >= 5);
  const lines = code.split('\n');
  for (const d of all) {
    assert.ok(d.line >= 1 && d.line <= lines.length && d.column >= 1 && d.column - 1 + d.length <= lines[d.line - 1].length, d.rule);
    if (d.fix) for (const e of d.fix.edits) assert.ok(e.start >= 0 && e.end <= code.length && e.start < e.end);
  }
});
