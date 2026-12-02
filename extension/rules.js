/*
 * PLLint: rules engine.
 * No browser dependency: the same file is loaded by the extension (window.PllintRules)
 * and by the Node tests (require).
 *
 * Each diagnostic: { line, column, length, severity, rule, message, fix? }
 * fix: { title, edits: [{ start, end, text }] }  (positions = offsets in the original code)
 */
(function () {
  'use strict';

  // Replaces comments and strings by spaces (length and line breaks are preserved)
  function stripNoise(code) {
    return code.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g,
      m => m.replace(/[^\n]/g, ' '));
  }

  function positionOf(text, index) {
    const lines = text.slice(0, index).split('\n');
    return { line: lines.length, column: lines[lines.length - 1].length + 1 };
  }

  function isStatementStart(text, idx) {
    let i = idx - 1;
    while (i >= 0 && /\s/.test(text[i])) i--;
    if (i < 0 || text[i] === ';') return true;
    const before = text.slice(Math.max(0, i - 10), i + 1);
    return /(?:\b(?:BEGIN|LOOP|THEN|ELSE|DECLARE|EXCEPTION)|>>)$/i.test(before);
  }

  function statementBeginOf(text, idx) {
    return text.lastIndexOf(';', Math.max(0, idx - 1)) + 1;
  }

  function makeDiag(clean, index, length, severity, rule, message, fix) {
    const d = Object.assign(positionOf(clean, index), { length, severity, rule, message });
    if (fix) d.fix = fix;
    return d;
  }

  // Edit that adds declarations to an anonymous block (DECLARE... or BEGIN...)
  function declarationEdit(clean, declLines) {
    const m = /^\s*(DECLARE|BEGIN)\b/i.exec(clean);
    if (!m) return null;
    const start = m.index + m[0].length - m[1].length;
    const txt = declLines.map(l => '  ' + l).join('\n');
    if (m[1].toUpperCase() === 'DECLARE') {
      return { start: start + 7, end: start + 7, text: '\n' + txt };
    }
    return { start, end: start + 5, text: 'DECLARE\n' + txt + '\nBEGIN' };
  }

  function analyzeStructure(clean) {
    const blocks = [], loops = [], stack = [];
    const consumed = new Set();
    let balanced = true;
    const reStruct = /\b(BEGIN|CASE|LOOP|END|EXCEPTION)\b/gi;
    let m;
    while ((m = reStruct.exec(clean))) {
      if (consumed.has(m.index)) continue;
      const word = m[1].toUpperCase();
      if (word === 'BEGIN') {
        const obj = { start: m.index, end: clean.length, exception: null };
        blocks.push(obj);
        stack.push({ type: 'begin', obj });
      } else if (word === 'LOOP') {
        const obj = { start: m.index, end: clean.length };
        loops.push(obj);
        stack.push({ type: 'loop', obj });
      } else if (word === 'CASE') {
        stack.push({ type: 'case', obj: null });
      } else if (word === 'END') {
        const next = /^\s*(IF|LOOP|CASE)\b/i.exec(clean.slice(m.index + 3));
        if (next) {
          if (next[1].toUpperCase() === 'IF') continue;
          consumed.add(m.index + 3 + next[0].length - next[1].length);
        }
        const top = stack.pop();
        if (!top) { balanced = false; continue; }
        if (top.obj) top.obj.end = m.index;
      } else {
        if (/^\s*;/.test(clean.slice(m.index + 9))) continue;   // "name EXCEPTION;" = variable
        const top = stack[stack.length - 1];
        if (top && top.type === 'begin' && top.obj.exception === null) {
          top.obj.exception = m.index;
        }
      }
    }
    if (stack.length > 0) balanced = false;
    return { blocks, loops, balanced };
  }

  function analyzeDml(clean, ctx) {
    const issues = [];
    const re = /\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE\s+TABLE|DROP\s+TABLE)\b[^;]*;?/gi;
    let m;
    while ((m = re.exec(clean))) {
      if (m[1].toUpperCase() === 'UPDATE') {
        if (/\bFOR\s+$/i.test(clean.slice(0, m.index))) continue;          // FOR UPDATE
      }
      // UPDATE / DELETE inside a MERGE: the ON join already filters
      if (/\bMERGE\b/i.test(clean.slice(statementBeginOf(clean, m.index), m.index))) continue;

      const stmt = m[0];
      const keyword = m[1].toUpperCase().replace(/\s+/g, ' ');
      const length = m[1].length;
      const hasWhere = /\bWHERE\b/i.test(stmt);

      if ((keyword === 'UPDATE' || keyword === 'DELETE FROM') && !hasWhere) {
        issues.push(makeDiag(clean, m.index, length, 'warning', 'dml-without-where',
          keyword + " without WHERE: every row of the table will be affected."));
      } else if (/\bWHERE\s+1\s*=\s*1/i.test(stmt)) {
        issues.push(makeDiag(clean, m.index, length, 'warning', 'where-always-true',
          "WHERE is always true (1=1): every row will be affected."));
      }
      // TRUNCATE / DROP are normal in SQL Commands: only flagged inside an ORDS handler
      if ((keyword === 'TRUNCATE TABLE' || keyword === 'DROP TABLE') && ctx && ctx.ords) {
        issues.push(makeDiag(clean, m.index, length, 'error', 'ddl-in-handler',
          keyword + ": implicit commit, cannot be rolled back."));
      }
    }
    return issues;
  }

  function analyzeSelect(clean, ctx, struct) {
    const issues = [];
    const { blocks, loops, balanced } = struct;
    let m;

    const reStart = /\b(SELECT|WITH)\b/gi;
    while ((m = reStart.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;
      const p = m.index;

      let depth = 0, topLevel = '';
      for (let i = p; i < clean.length; i++) {
        const c = clean[i];
        if (c === '(') depth++;
        if (c === ';' && depth === 0) break;
        topLevel += depth === 0 ? c : ' ';
        if (c === ')' && depth > 0) depth--;
      }

      const mInto = /\bINTO\b/i.exec(topLevel);
      if (!mInto) continue;
      if (/\bBULK\s+COLLECT\s*$/i.test(topLevel.slice(0, mInto.index))) continue;
      if (!balanced) continue;

      const intoPos = p + mInto.index;
      const selectList = clean.slice(p, intoPos);
      const aggregate = /\b(COUNT|SUM|MIN|MAX|AVG)\s*\(/i.test(selectList)
                     && !/\bOVER\b/i.test(selectList)
                     && !/\b(GROUP\s+BY|HAVING)\b/i.test(topLevel);

      const enclosing = blocks.filter(b => b.start < p && p < b.end);

      // SELECT ... FROM DUAL (no WHERE): always exactly one row
      const fromDual = /\bFROM\s+DUAL\b/i.test(topLevel) && !/\bWHERE\b/i.test(topLevel);

      if (!aggregate && !fromDual) {
        const protectedBy = enclosing.filter(b => b.exception !== null && p < b.exception);
        const handled = protectedBy.some(b =>
          /\b(NO_DATA_FOUND|OTHERS)\b/i.test(clean.slice(b.exception, b.end)));
        if (!handled) {
          if (protectedBy.length === 0) {
            // Quick fix: an EXCEPTION section at the end of the innermost block (only when it has none yet)
            const inner = enclosing.length ? enclosing.reduce((a, b) => (b.start > a.start ? b : a)) : null;
            let fix = null;
            if (inner && inner.exception === null) {
              const lineStart = clean.lastIndexOf('\n', inner.end - 1) + 1;
              const before = clean.slice(lineStart, inner.end);
              const indent = /^[ \t]*$/.test(before) ? before : '';
              const body = ctx.ords ? ':status := 404;' : 'NULL;  -- TODO: handle "no row found"';
              fix = { title: 'Add EXCEPTION WHEN NO_DATA_FOUND' + (ctx.ords ? ' (answer 404)' : ''),
                edits: [{ start: inner.end, end: inner.end,
                  text: 'EXCEPTION\n' + indent + '  WHEN NO_DATA_FOUND THEN\n' + indent + '    ' + body + '\n' + indent }] };
            }
            issues.push(makeDiag(clean, intoPos, 4, 'warning', 'select-into-without-exception',
              "SELECT INTO without EXCEPTION: 0 rows = NO_DATA_FOUND, 2 or more rows = TOO_MANY_ROWS. The API will fail.", fix));
          } else {
            issues.push(makeDiag(clean, intoPos, 4, 'info', 'select-into-incomplete-exception',
              "This block has an EXCEPTION section, but neither NO_DATA_FOUND nor WHEN OTHERS."));
          }
        }
      }

      if (loops.some(l => l.start < p && p < l.end)) {
        issues.push(makeDiag(clean, intoPos, 4, 'info', 'select-into-in-loop',
          "SELECT INTO inside a loop: one query per iteration. A join in the loop query is often faster."));
      }
    }

    // ---- SELECT * (except EXISTS and SELECT * INTO)
    const reStar = /\bSELECT\s+(?:DISTINCT\s+|UNIQUE\s+)?\*/gi;
    while ((m = reStar.exec(clean))) {
      if (/^\s*INTO\b/i.test(clean.slice(m.index + m[0].length))) continue;
      if (/\bEXISTS\s*\(\s*$/i.test(clean.slice(Math.max(0, m.index - 30), m.index))) continue;
      issues.push(makeDiag(clean, m.index, m[0].length, 'info', 'select-star',
        "SELECT *: list the columns. A column added later would change the API response (and could expose sensitive data)."));
    }

    const reNotIn = /\bNOT\s+IN\s*\(\s*SELECT\b/gi;
    while ((m = reNotIn.exec(clean))) {
      const length = /^NOT\s+IN/i.exec(m[0])[0].length;
      issues.push(makeDiag(clean, m.index, length, 'warning', 'not-in-subquery',
        "NOT IN (SELECT ...): a single NULL in the subquery makes the result empty. Use NOT EXISTS (harmless if the column is NOT NULL)."));
    }

    // ---- = NULL / != NULL / <> NULL (outside assignments)
    const reNull = /(!=|<>|(?<![:<>!=])=)\s*NULL\b/gi;
    while ((m = reNull.exec(clean))) {
      const stmtStart = clean.lastIndexOf(';', m.index) + 1;
      const words = clean.slice(stmtStart, m.index)
        .match(/\b(SET|WHERE|AND|OR|ON|HAVING|IF|ELSIF|WHEN|WHILE)\b/gi);
      if (!words || words[words.length - 1].toUpperCase() === 'SET') continue;
      const negative = m[1] === '!=' || m[1] === '<>';
      const replacement = negative ? 'IS NOT NULL' : 'IS NULL';
      const prefix = /\s/.test(clean[m.index - 1] || ' ') ? '' : ' ';
      issues.push(makeDiag(clean, m.index, m[0].length, 'warning', 'equals-null',
        "Comparison with NULL: \"= NULL\" is never true. Use IS NULL or IS NOT NULL.",
        { title: 'Replace with ' + replacement,
          edits: [{ start: m.index, end: m.index + m[0].length, text: prefix + replacement }] }));
    }
    return issues;
  }

  function analyzeVariables(clean, ctx, struct, code) {
    // Anonymous blocks only (ORDS handlers). FUNCTION / PROCEDURE / CREATE: stay silent.
    const first = (clean.trim().match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
    if (first !== 'DECLARE' && first !== 'BEGIN') return [];
    if (!/\bBEGIN\b/i.test(clean)) return [];

    const declared = new Set();
    let m;
    const reDecl = /\bDECLARE\b([\s\S]*?)\bBEGIN\b/gi;
    while ((m = reDecl.exec(clean))) {
      if (/\b(PROCEDURE|FUNCTION)\b/i.test(m[1])) return [];
      for (const piece of m[1].split(';')) {
        const words = piece.trim().split(/\s+/);
        let name = words[0];
        if (/^(CURSOR|TYPE|SUBTYPE|PRAGMA)$/i.test(name)) name = words[1];
        if (name) declared.add(name.toLowerCase());
      }
    }
    const reFor = /\bFOR\s+([A-Za-z][\w$#]*)\s+IN\b/gi;
    while ((m = reFor.exec(clean))) declared.add(m[1].toLowerCase());

    const issues = [];
    const reAssign = /([A-Za-z][\w$#]*)\s*:=/g;
    while ((m = reAssign.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;
      if (declared.has(m[1].toLowerCase())) continue;
      const type = guessTypeOfValue(clean, code, m.index + m[0].length);
      const e = declarationEdit(clean, [m[1] + ' ' + type + ';']);
      issues.push(makeDiag(clean, m.index, m[1].length, 'error', 'undeclared-variable',
        "Variable \"" + m[1] + "\" is not declared: add it to the DECLARE section (PLS-00201).",
        e ? { title: 'Declare ' + m[1] + ' ' + type + ' (adjust the type)', edits: [e] } : null));
    }
    return issues;
  }

  // The type to declare for a variable that receives this value: a number, a date or a boolean when the value says so,
  // otherwise text (a guess: the title of the quick fix says "adjust the type")
  function guessTypeOfValue(clean, code, from) {
    const end = clean.indexOf(';', from);
    const raw = typeof code === 'string' && end !== -1 ? code.slice(from, end).trim() : '';
    const lit = parseLiteral(raw);
    if (lit && lit.kind === 'number') return 'NUMBER';
    if (/^(TRUE|FALSE)$/i.test(raw)) return 'BOOLEAN';
    if (/^(SYSDATE|CURRENT_DATE|TRUNC\s*\(\s*SYSDATE\s*\)|TO_DATE\s*\()/i.test(raw)) return 'DATE';
    if (/^(SYSTIMESTAMP|CURRENT_TIMESTAMP|LOCALTIMESTAMP|TO_TIMESTAMP\s*\()/i.test(raw)) return 'TIMESTAMP';
    return 'VARCHAR2(4000)';
  }

  const ERR_INFO = {
    SQLERRM: { variable: 'v_err_msg',  decl: 'v_err_msg VARCHAR2(400);', expr: 'SUBSTR(SQLERRM, 1, 400)' },
    SQLCODE: { variable: 'v_err_code', decl: 'v_err_code NUMBER;',        expr: 'SQLCODE' }
  };

  function errorFix(clean, stmtIndex, name, occurrences) {
    const info = ERR_INFO[name];
    const alreadyDeclared = new RegExp('\\b' + info.variable + '\\b', 'i').test(clean);
    const edits = [];
    if (!alreadyDeclared) {
      const decl = declarationEdit(clean, [info.decl]);
      if (!decl) return null;                       // cannot declare here: no quick fix
      edits.push(decl);
    }
    const lineStart = clean.lastIndexOf('\n', stmtIndex - 1) + 1;
    const indent = /^[ \t]*/.exec(clean.slice(lineStart, stmtIndex))[0];
    edits.push({ start: stmtIndex, end: stmtIndex,
      text: info.variable + ' := ' + info.expr + ';\n' + indent });
    for (const o of occurrences) {
      edits.push({ start: o.start, end: o.start + o.length, text: info.variable });
    }
    return { title: 'Use variable ' + info.variable + ' (declared and assigned beforehand)', edits };
  }

  function analyzeSqlerrm(clean) {
    const issues = [];
    const reStart = /\b(INSERT|UPDATE|DELETE|MERGE|SELECT)\b/gi;
    let m;
    while ((m = reStart.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;
      let end = clean.indexOf(';', m.index);
      if (end === -1) end = clean.length;
      const stmt = clean.slice(m.index, end);

      const occ = { SQLERRM: [], SQLCODE: [] };
      const reErr = /\b(SQLERRM|SQLCODE)\b/gi;
      let e;
      while ((e = reErr.exec(stmt))) {
        occ[e[1].toUpperCase()].push({ start: m.index + e.index, length: e[1].length });
      }
      for (const name of ['SQLERRM', 'SQLCODE']) {
        if (!occ[name].length) continue;
        const fix = errorFix(clean, m.index, name, occ[name]);
        for (const o of occ[name]) {
          issues.push(makeDiag(clean, o.start, o.length, 'error', 'sqlerrm-in-sql',
            name + " cannot be used inside a SQL statement (PLS-00231). " +
            "Put it in a variable first, then use that variable in the SQL.", fix));
        }
      }
    }
    return issues;
  }

  function analyzeExceptions(clean) {
    const issues = [];
    const re = /\bWHEN\s+OTHERS\s+THEN\s+NULL\s*;/gi;
    let m;
    while ((m = re.exec(clean))) {
      const nullAt = m.index + m[0].search(/NULL\s*;$/i);
      issues.push(makeDiag(clean, m.index, /^WHEN\s+OTHERS/i.exec(m[0])[0].length, 'info',
        'when-others-null',
        "WHEN OTHERS THEN NULL: the error is silently swallowed. If that is intended, keep it; " +
        "otherwise log it (SQLERRM into a variable) or re-raise it with RAISE.",
        { title: 'Re-raise the error (RAISE) instead of swallowing it',
          edits: [{ start: nullAt, end: nullAt + 4, text: 'RAISE' }] }));
    }
    return issues;
  }

  function analyzeCommit(clean, ctx, struct) {
    if (!struct.balanced) return [];
    const issues = [];
    const re = /\bCOMMIT\b/gi;
    let m;
    while ((m = re.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;
      if (struct.loops.some(l => l.start < m.index && m.index < l.end)) {
        issues.push(makeDiag(clean, m.index, 6, 'warning', 'commit-in-loop',
          "COMMIT inside a loop: slow, breaks atomicity, and can cause ORA-01555 or ORA-01002 " +
          "when the loop reads a cursor. A single COMMIT after the loop is usually better."));
      }
    }
    return issues;
  }

  function analyzeRowcount(clean, ctx) {
  ctx = ctx || {};
    const issues = [];
    const re = /\b(UPDATE|DELETE)\b/gi;
    let m;
    while ((m = re.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;          // excludes FOR UPDATE
      if (/\bMERGE\b/i.test(clean.slice(statementBeginOf(clean, m.index), m.index))) continue;
      const end = clean.indexOf(';', m.index);
      if (end === -1) continue;                                  // incomplete code: stay silent
      const rest = clean.slice(end + 1);
      let limit = rest.length;
      const reNext = /\b(UPDATE|DELETE|INSERT|MERGE)\b/gi;
      let n;
      while ((n = reNext.exec(rest))) {
        if (isStatementStart(rest, n.index)) { limit = n.index; break; }
      }
      if (!/\bSQL\s*%\s*ROWCOUNT\b/i.test(rest.slice(0, limit))) {
        // Quick fix: the test, inserted right after the statement, with the statement's indentation
        const lineStart = clean.lastIndexOf('\n', m.index - 1) + 1;
        const indent = /^[ \t]*/.exec(clean.slice(lineStart, m.index))[0];
        const body = ctx.ords ? ':status := 404;' : 'NULL;  -- TODO: nothing was changed';
        const fix = { title: 'Add the SQL%ROWCOUNT test' + (ctx.ords ? ' (answer 404)' : ''),
          edits: [{ start: end + 1, end: end + 1,
            text: '\n' + indent + 'IF SQL%ROWCOUNT = 0 THEN\n' + indent + '  ' + body + '\n' + indent + 'END IF;' }] };
        issues.push(makeDiag(clean, m.index, m[1].length, 'info', 'rowcount-unchecked',
          "Number of affected rows not checked: if 0 rows are changed, the API still answers as if all went well. " +
          "Test SQL%ROWCOUNT right after.", fix));
      }
    }
    return issues;
  }

  function analyzeOrds(clean, ctx, struct) {
    if (!ctx.ords) return [];
    const first = (clean.trim().match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
    if (first !== 'DECLARE' && first !== 'BEGIN') return [];
    const issues = [];
    const setsStatus = /:status\s*:=/i;

    // Data is modified but :status is never set
    if (!setsStatus.test(clean)) {
      const reDml = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/gi;
      let m;
      while ((m = reDml.exec(clean))) {
        if (!isStatementStart(clean, m.index)) continue;
        if (/\bMERGE\b/i.test(clean.slice(statementBeginOf(clean, m.index), m.index))) continue;
        issues.push(makeDiag(clean, m.index, m[1].length, 'info', 'status-never-set',
          "This handler modifies data but never sets :status: " +
          "the client cannot tell success from failure (404, 400, 500...)."));
        break;                                                   // one alert per handler
      }
    }

    // Main block's EXCEPTION neither re-raises nor sets :status
    const main = struct.blocks[0];
    if (struct.balanced && main && main.exception !== null) {
      const section = clean.slice(main.exception, main.end);
      if (!setsStatus.test(section) && !/\bRAISE(_APPLICATION_ERROR)?\b/i.test(section)) {
        issues.push(makeDiag(clean, main.exception, 9, 'warning', 'exception-without-status',
          "This EXCEPTION section catches errors without setting :status or re-raising: " +
          "the client receives a success response although processing failed."));
      }
    }
    return issues;
  }

  function analyzeDynamicSql(clean) {
    const issues = [];
    const re = /\bEXECUTE\s+IMMEDIATE\b/gi;
    let m;
    while ((m = re.exec(clean))) {
      let end = clean.indexOf(';', m.index);
      if (end === -1) end = clean.length;
      const stmt = clean.slice(m.index + m[0].length, end);
      // Only the query text matters (before USING / INTO / RETURNING: those are bind variables)
      const query = stmt.split(/\b(?:USING|INTO|RETURNING|RETURN|BULK)\b/i)[0];
      // Strings are blanked by stripNoise(): if only || and spaces remain,
      // it is a plain concatenation of literals (no variable data)
      const onlyLiterals = query.replace(/\|\||\s+/g, '') === '';
      if (/\|\|/.test(query) && !onlyLiterals && !/\bDBMS_ASSERT\b/i.test(query)) {
        issues.push(makeDiag(clean, m.index, m[0].length, 'warning', 'execute-immediate-concat',
          "EXECUTE IMMEDIATE with concatenation (||): SQL injection risk. " +
          "Use bind variables (USING) or DBMS_ASSERT for object names."));
      }
    }
    return issues;
  }

  function analyzeConversions(clean) {
    const issues = [];
    const re = /\b(TO_NUMBER|TO_DATE)\s*\(/gi;
    let m;
    while ((m = re.exec(clean))) {
      const open = m.index + m[0].length - 1;
      let depth = 0, commas = 0, close = -1;
      for (let i = open; i < clean.length; i++) {
        const c = clean[i];
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) { close = i; break; } }
        else if (c === ',' && depth === 1) commas++;
      }
      if (close === -1 || commas > 0) continue;
      const arg = clean.slice(open + 1, close);
      if (/\bDEFAULT\b/i.test(arg)) continue;
      const name = m[1].toUpperCase();
      if (name === 'TO_NUMBER') {
        if (arg.trim() === '') continue;           // text literal: cannot judge
        issues.push(makeDiag(clean, m.index, m[1].length, 'info', 'to-number-without-format',
          "TO_NUMBER without format: the decimal separator depends on NLS_NUMERIC_CHARACTERS (ORA-01722 elsewhere). " +
          "Add a format, or DEFAULT ... ON CONVERSION ERROR."));
      } else {
        issues.push(makeDiag(clean, m.index, m[1].length, 'warning', 'to-date-without-format',
          "TO_DATE without format: depends on the session NLS_DATE_FORMAT, so it can work for you and fail elsewhere (ORA-01861). " +
          "Specify the format: TO_DATE(x, 'YYYY-MM-DD')."));
      }
    }
    return issues;
  }


  // Types of the variables: a literal that does not fit. Only what the block itself says is used (its DECLARE
  // sections): no database needed. Anything uncertain stays silent: %TYPE, records, expressions, local subprograms.
  const NUMERIC_BASES = new Set(['NUMBER', 'NUMERIC', 'DECIMAL', 'DEC', 'INTEGER', 'INT', 'SMALLINT', 'FLOAT', 'REAL',
    'DOUBLE PRECISION', 'BINARY_INTEGER', 'PLS_INTEGER', 'SIMPLE_INTEGER', 'BINARY_FLOAT', 'BINARY_DOUBLE',
    'NATURAL', 'NATURALN', 'POSITIVE', 'POSITIVEN', 'SIGNTYPE']);
  const CHAR_BASES = new Set(['VARCHAR2', 'VARCHAR', 'CHAR', 'NVARCHAR2', 'NCHAR', 'STRING', 'CHARACTER']);
  const PRECISE_NUMBER_BASES = new Set(['NUMBER', 'NUMERIC', 'DECIMAL', 'DEC']);

  // { family: 'number' | 'char' | 'date' | 'timestamp', ... } or null when the type is not simple and certain
  function parseType(text) {
    const t = text.trim();
    // anchored: anything that is not exactly a simple type (t.col%TYPE, a record, a collection...) does not match
    const m = /^([A-Za-z][\w$#]*(?:\s+PRECISION)?)\s*(?:\(\s*(\d+)\s*(?:,\s*(-?\d+)\s*)?(?:CHAR|BYTE)?\s*\))?\s*(?:WITH\s+(?:LOCAL\s+)?TIME\s+ZONE)?$/i.exec(t);
    if (!m) return null;
    const base = m[1].toUpperCase().replace(/\s+/g, ' ');
    const first = m[2] === undefined ? null : Number(m[2]);
    const second = m[3] === undefined ? null : Number(m[3]);
    if (NUMERIC_BASES.has(base)) return { family: 'number', base, precision: PRECISE_NUMBER_BASES.has(base) ? first : null, scale: second || 0 };
    if (CHAR_BASES.has(base)) return { family: 'char', base, length: first };
    if (base === 'DATE') return { family: 'date', base };
    if (base === 'TIMESTAMP') return { family: 'timestamp', base };
    return null;
  }

  // A single literal, nothing else: 'text', N'text', 12, -3.5, 1e3. An expression ('a' || 'b', f(1), x + 1) is not one.
  function parseLiteral(text) {
    const t = text.trim();
    const str = /^[nN]?'((?:[^']|'')*)'$/.exec(t);
    if (str) return { kind: 'string', value: str[1].replace(/''/g, "'"), text: t };
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return { kind: 'number', text: t };
    return null;
  }

  // 'plain': a real number; 'never': can never be converted; 'maybe': depends on the session settings (NLS)
  function textToNumber(value) {
    if (/^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(value)) return 'plain';
    if (/[A-DF-Za-df-z]/.test(value) || !/\d/.test(value)) return 'never';
    return 'maybe';
  }

  function isRealDate(y, mo, d) {
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
  }

  // The exact ISO forms can be written as unambiguous literals; anything else needs a human choice of format
  function dateLiteralFix(type, value, start, length) {
    const v = value.trim();
    const edit = (title, text) => ({ title, edits: [{ start, end: start + length, text }] });
    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m && type.family === 'date' && isRealDate(+m[1], +m[2], +m[3])) return edit("Write DATE '" + v + "'", "DATE '" + v + "'");
    m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(v);
    if (m && isRealDate(+m[1], +m[2], +m[3]) && +m[4] < 24 && +m[5] < 60 && +m[6] < 60) {
      return type.family === 'date'
        ? edit('Use TO_DATE with an explicit format', "TO_DATE('" + v + "', 'YYYY-MM-DD HH24:MI:SS')")
        : edit("Write TIMESTAMP '" + v + "'", "TIMESTAMP '" + v + "'");
    }
    return null;
  }

  // What a variable of this type receives from this literal: a diagnostic or null.
  // where: 'assign' (:= or an initial value) or 'compare' (IF / ELSIF / WHILE condition)
  const TYPE_CHECK = {
    assign:  { rule: 'assign-type-mismatch',  verb: 'This assignment fails', prep: 'assigned to' },
    compare: { rule: 'compare-type-mismatch', verb: 'This comparison fails', prep: 'compared with' }
  };

  function checkLiteral(clean, type, lit, start, where) {
    const { rule, verb, prep } = TYPE_CHECK[where];
    const length = lit.text.length;
    const at = (severity, message, fix) => makeDiag(clean, start, length, severity, rule, message, fix || null);
    const fixTo = (title, text) => ({ title, edits: [{ start, end: start + length, text }] });

    if (type.family === 'number') {
      if (lit.kind === 'string') {
        if (lit.value === '') return null;                                  // '' is NULL in Oracle
        const k = textToNumber(lit.value);
        const t = lit.value.trim();
        if (k === 'plain') {
          return at('warning', 'The text ' + lit.text + ' is ' + prep +
            ' a number variable: Oracle converts it implicitly. Write ' + t + ' (no quotes).', fixTo('Remove the quotes (' + t + ')', t));
        }
        if (k === 'never') return at('error', 'The text ' + lit.text + ' can never be converted to a number: ' + verb + ' at run time (ORA-06502).');
        return at('warning', 'The text ' + lit.text + ' is ' + prep +
          ' a number variable: the implicit conversion depends on the session settings (NLS_NUMERIC_CHARACTERS) and may fail.');
      }
      if (where === 'assign' && lit.kind === 'number' && type.precision !== null && !/[eE]/.test(lit.text)) {
        const digits = lit.text.replace(/^[+-]/, '').split('.')[0].replace(/^0+/, '').length;
        const room = type.precision - type.scale;
        if (room >= 0 && digits > room) return at('error', 'The value ' + lit.text + ' does not fit in NUMBER(' + type.precision + (type.scale ? ',' + type.scale : '') +
          ') (at most ' + room + ' digit' + (room === 1 ? '' : 's') + ' before the decimal point): this assignment fails at run time (ORA-06502).');
      }
      return null;
    }

    if (type.family === 'char') {
      if (where === 'assign' && lit.kind === 'string') {
        const n = [...lit.value].length;
        if (type.length !== null && n > type.length) {
          return at('error', 'The text is ' + n + ' characters long and does not fit in ' + type.base + '(' + type.length + '): this assignment fails at run time (ORA-06502).');
        }
        return null;
      }
      if (where === 'assign' && lit.kind === 'number') {
        const asText = /^[+-]?\d+$/.test(lit.text) && Number.isSafeInteger(Number(lit.text)) ? String(Number(lit.text)) : null;
        if (asText !== null && type.length !== null && asText.length > type.length) {
          return at('error', 'The number ' + lit.text + ' needs ' + asText.length + ' characters and does not fit in ' + type.base + '(' + type.length + '): this assignment fails at run time (ORA-06502).');
        }
        return at('info', 'A number is assigned to a text variable: Oracle converts it implicitly. Write \'' + lit.text + '\' (with quotes).',
          asText !== null ? fixTo("Write '" + lit.text + "' (text)", "'" + lit.text + "'") : null);
      }
      if (where === 'compare' && lit.kind === 'number') {
        return at('warning', 'A text variable is compared with the number ' + lit.text + ': Oracle converts the VARIABLE to a number, which fails (ORA-06502) as soon as it holds something like \'abc\'. Compare it with \'' + lit.text + '\' (text) if that is what you mean.');
      }
      return null;
    }

    if ((type.family === 'date' || type.family === 'timestamp') && lit.kind === 'string' && lit.value !== '') {
      const setting = type.family === 'date' ? 'NLS_DATE_FORMAT' : 'NLS_TIMESTAMP_FORMAT';
      return at('warning', 'The text ' + lit.text + ' is ' + prep + ' a ' + type.family.toUpperCase() +
        ' variable: the conversion depends on the session\'s ' + setting + ' and fails when it differs (ORA-01861). Write ' +
        (type.family === 'date' ? "DATE 'YYYY-MM-DD'" : "TIMESTAMP 'YYYY-MM-DD HH24:MI:SS'") + ' or use TO_DATE / TO_TIMESTAMP with a format.',
        dateLiteralFix(type, lit.value, start, length));
    }
    return null;
  }

  // name -> [{ type, key, init? }] over every DECLARE section; null when the block has local subprograms (scopes get complicated)
  function declaredLocals(clean) {
    const out = new Map();
    const re = /\bDECLARE\b([\s\S]*?)\bBEGIN\b/gi;
    let m;
    while ((m = re.exec(clean))) {
      if (/\b(PROCEDURE|FUNCTION)\b/i.test(m[1])) return null;
      const sectionStart = m.index + 'DECLARE'.length;
      let offset = 0;
      for (const piece of m[1].split(';')) {
        const base = sectionStart + offset;
        offset += piece.length + 1;
        const head = /^\s*([A-Za-z][\w$#]*)\s+(CONSTANT\s+)?/i.exec(piece);
        if (!head || /^(CURSOR|TYPE|SUBTYPE|PRAGMA)$/i.test(head[1])) continue;
        const rest = piece.slice(head[0].length);
        const sp = /(:=|\bDEFAULT\b)/i.exec(rest);
        const typeText = (sp ? rest.slice(0, sp.index) : rest).replace(/\bNOT\s+NULL\b/i, '').trim();
        const entry = { type: parseType(typeText), key: typeText.toLowerCase().replace(/\s+/g, ' ') };
        if (sp) entry.init = { from: base + head[0].length + sp.index + sp[0].length, to: base + piece.length };
        const name = head[1].toLowerCase();
        if (!out.has(name)) out.set(name, []);
        out.get(name).push(entry);
      }
    }
    return out;
  }

  // The type of a variable, only if it is declared with one certain type everywhere (no shadowing with another type)
  function certainType(locals, name) {
    const list = locals.get(name.toLowerCase());
    if (!list || list.some(e => !e.type || e.key !== list[0].key)) return null;
    return list[0].type;
  }

  // The literal of the source text between two offsets (the content of strings is only in the original code)
  function literalAt(code, from, to) {
    const raw = code.slice(from, to);
    const lit = parseLiteral(raw);
    return lit ? { lit, start: from + (raw.length - raw.trimStart().length) } : null;
  }

  function analyzeTypes(clean, ctx, struct, code) {
    const first = (clean.trim().match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
    if ((first !== 'DECLARE' && first !== 'BEGIN') || !/\bBEGIN\b/i.test(clean) || typeof code !== 'string') return [];
    const locals = declaredLocals(clean);
    if (!locals || locals.size === 0) return [];
    const issues = [];
    const add = (d) => { if (d) issues.push(d); };

    for (const [name, list] of locals) {
      const type = certainType(locals, name);
      if (!type) continue;
      for (const e of list) {
        const at = e.init && literalAt(code, e.init.from, e.init.to);
        if (at) add(checkLiteral(clean, type, at.lit, at.start, 'assign'));
      }
    }

    const reAssign = /([A-Za-z][\w$#]*)\s*:=/g;
    let m;
    while ((m = reAssign.exec(clean))) {
      if (!isStatementStart(clean, m.index)) continue;
      const type = certainType(locals, m[1]);
      const end = clean.indexOf(';', m.index + m[0].length);
      if (!type || end === -1) continue;
      const at = literalAt(code, m.index + m[0].length, end);
      if (at) add(checkLiteral(clean, type, at.lit, at.start, 'assign'));
    }

    // conditions: IF / ELSIF / WHILE  name <op> literal  (or the reverse), parts joined by AND / OR
    const reCond = /\b(IF|ELSIF|WHILE)\b([\s\S]*?)\b(THEN|LOOP)\b/gi;
    while ((m = reCond.exec(clean))) {
      if (/\bEND\s+$/i.test(clean.slice(0, m.index))) continue;              // "END IF" / "END LOOP"
      const condStart = m.index + m[1].length;
      const cond = m[2];
      if (/\b(CASE|SELECT|EXISTS|BETWEEN|IN|LIKE)\b/i.test(cond)) continue;
      let from = 0;
      for (const part of [...cond.split(/\b(?:AND|OR)\b/i)]) {
        const partStart = condStart + from;
        from += part.length + (cond.slice(from + part.length).match(/^\s*\b(?:AND|OR)\b/i) || [''])[0].length;
        const op = '(?:=|<>|!=|~=|\\^=|<=|>=|<|>)';
        const name = '[A-Za-z][\\w$#]*';
        const raw = code.slice(partStart, partStart + part.length);
        let r = new RegExp('^(\\s*\\(*\\s*(?:NOT\\s+)?)(' + name + ')\\s*' + op + '\\s*([^()]+?)\\s*\\)*\\s*$', 'i').exec(raw);
        let varName = null, litText = null, litOffset = 0;
        if (r) { varName = r[2]; litText = r[3]; litOffset = raw.lastIndexOf(r[3]); }
        else {
          r = new RegExp('^(\\s*\\(*\\s*(?:NOT\\s+)?)([^()]+?)\\s*' + op + '\\s*(' + name + ')\\s*\\)*\\s*$', 'i').exec(raw);
          if (r) { varName = r[3]; litText = r[2]; litOffset = raw.indexOf(r[2], r[1].length); }
        }
        if (!varName) continue;
        const lit = parseLiteral(litText);
        const type = certainType(locals, varName);
        if (lit && type) add(checkLiteral(clean, type, lit, partStart + litOffset + (litText.length - litText.trimStart().length), 'compare'));
      }
    }
    return issues;
  }

  // Words that can follow a table name without being its alias
  const NOT_AN_ALIAS = new Set(['WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING',
    'GROUP', 'ORDER', 'HAVING', 'UNION', 'MINUS', 'INTERSECT', 'SET', 'VALUES', 'SELECT', 'FROM', 'CONNECT', 'START', 'FETCH',
    'FOR', 'OFFSET', 'LIMIT', 'RETURNING', 'RETURN', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT', 'LOOP', 'INTO',
    'PARTITION', 'SAMPLE', 'PIVOT', 'UNPIVOT', 'MODEL', 'AS', 'WITH', 'LATERAL', 'APPLY', 'OF', 'NOWAIT', 'WAIT', 'SKIP',
    'LOCKED', 'BULK', 'COLLECT', 'IN', 'IS', 'LIKE', 'BETWEEN', 'EXISTS', 'DESC', 'ASC', 'WINDOW']);

  // One table reference at "from": { table, alias, end }. table is null for a subquery or a table of another schema
  // (the server only knows the tables of its own schema). Returns null when nothing that looks like one is there.
  function readTableRef(clean, from) {
    let i = from;
    while (i < clean.length && /\s/.test(clean[i])) i++;
    if (i >= clean.length) return null;
    let table = null;
    if (clean[i] === '(') {                                   // a subquery: it has an alias, not a table
      let depth = 0, j = i;
      for (; j < clean.length; j++) {
        if (clean[j] === '(') depth++;
        else if (clean[j] === ')' && --depth === 0) break;
      }
      if (j >= clean.length) return null;                     // not closed yet: still being typed
      i = j + 1;
    } else {
      const m = /^([A-Za-z][\w$#]*)(\s*\.\s*[A-Za-z][\w$#]*)?/.exec(clean.slice(i));
      if (!m) return null;
      if (!m[2]) table = m[1];
      i += m[0].length;
    }
    const a = /^\s+(?:AS\s+)?([A-Za-z][\w$#]*)/i.exec(clean.slice(i));
    let alias = null;
    if (a && !NOT_AN_ALIAS.has(a[1].toUpperCase())) { alias = a[1]; i += a[0].length; }
    return { table, alias, end: i };
  }

  // Every table a statement reads or writes: [{ table, alias }]
  function parseTableRefs(clean) {
    const refs = [];
    const re = /\b(INSERT\s+INTO|MERGE\s+INTO|FROM|JOIN|UPDATE|USING)\b/gi;
    const isMerge = /^\s*MERGE\b/i.test(clean);
    let m;
    while ((m = re.exec(clean))) {
      const kw = m[1].toUpperCase().replace(/\s+/g, ' ');
      if (kw === 'USING' && !isMerge) continue;               // EXECUTE IMMEDIATE ... USING binds
      if (kw === 'UPDATE' && /\bFOR\s+$/i.test(clean.slice(0, m.index))) continue;   // SELECT ... FOR UPDATE
      let pos = re.lastIndex;
      for (;;) {                                              // FROM a x, b y: a list
        const ref = readTableRef(clean, pos);
        if (!ref) break;
        refs.push({ table: ref.table, alias: ref.alias });
        const comma = kw === 'FROM' ? /^\s*,/.exec(clean.slice(ref.end)) : null;
        if (!comma) break;
        pos = ref.end + comma[0].length;
      }
    }
    return refs;
  }

  // At "offset" (the cursor) of "code": the table whose columns "qualifier." asks for, or null.
  //   -> { qualifier: 'di', prefix: 'no' (what was already typed after the dot), table: 'DET_INVENTAIRE' }
  // Strings and comments are blanked, so nothing is ever found in them; the statement is the text between two ";".
  function completionContext(code, offset) {
    if (typeof code !== 'string' || !(offset >= 1 && offset <= code.length)) return null;
    const clean = stripNoise(code);
    const start = clean.lastIndexOf(';', offset - 1) + 1;
    let end = clean.indexOf(';', offset);
    if (end === -1) end = clean.length;
    const m = /(?:^|[^\w$#.])([A-Za-z][\w$#]*)\.([\w$#]*)$/.exec(clean.slice(start, offset));
    if (!m) return null;                                      // also "a.b.": only one level of qualifier
    const qualifier = m[1].toLowerCase();
    const refs = parseTableRefs(clean.slice(start, end));
    const byAlias = refs.filter(r => r.alias && r.alias.toLowerCase() === qualifier);
    // a table that has an alias must be called by it: its own name only counts when it has none
    const found = byAlias.length ? byAlias : refs.filter(r => !r.alias && r.table && r.table.toLowerCase() === qualifier);
    const tables = [...new Set(found.map(r => (r.table ? r.table.toUpperCase() : null)))];
    if (tables.length !== 1 || tables[0] === null) return null;   // unknown, a subquery, or the same alias for two tables
    return { qualifier: m[1], prefix: m[2], table: tables[0] };
  }

  // Does the code before the cursor end where a TABLE NAME is expected, right after a typed space: "from ", "join ",
  // "insert into ", "merge into ", "update "?  (not EXTRACT(year FROM ...), FOR UPDATE, a trigger's BEFORE UPDATE, SELECT ... INTO var)
  function wantsTableList(before) {
    if (typeof before !== 'string' || !/\s$/.test(before)) return false;
    const clean = stripNoise(before);                                 // a keyword inside a string or a comment does not count
    if (/'/.test(clean) || /\/\*/.test(clean)) return false;             // what is left is a string or a comment still open: we are inside it
    if (/\b(?:EXTRACT|TRIM|SUBSTRING|OVERLAY)\s*\([^()]*$/i.test(clean)) return false;     // the FROM of a function, not of a query
    if (/\b(?:FROM|JOIN)\s+$/i.test(clean)) return true;
    if (/\b(?:INSERT|MERGE)\s+INTO\s+$/i.test(clean)) return true;
    return /\bUPDATE\s+$/i.test(clean) && !/\b(?:FOR|BEFORE|AFTER|OF|ON|OR)\s+UPDATE\s+$/i.test(clean);
  }

  // "VARCHAR2(30 CHAR) NOT NULL", "NUMBER(10,2)", "DATE"... for the suggestion list
  function describeColumn(c) {
    let t = String(c.t || '?');
    if (/^(VARCHAR2|NVARCHAR2|CHAR|NCHAR)$/.test(t) && c.l) t += '(' + c.l + (c.u === 'C' ? ' CHAR' : '') + ')';
    else if (t === 'NUMBER' && c.p != null) t += '(' + c.p + (c.s ? ',' + c.s : '') + ')';
    return t + (c.nn ? ' NOT NULL' : '') + (c.i ? ' IDENTITY' : '') + (c.v ? ' VIRTUAL' : '');
  }

  // What to insert for a column: the plain name (in the case the user writes in), or a quoted name when it needs one
  function columnInsertText(name, lower) {
    if (/^[A-Z][A-Z0-9_$#]*$/.test(name)) return lower ? name.toLowerCase() : name;
    return '"' + String(name).replace(/"/g, '""') + '"';
  }

  // Rules on columns: the description of the tables comes from the server
  // tables: Map TABLE -> { columns: [{ n, t, l, p, s, nn, d, i, v }], indexes: [{ n, cols, fb? }], tr? }.
  // Only what the description proves is reported: an unknown table, an alias that cannot be resolved or a column
  // without qualifier in a statement with several tables stays silent.
  const COL = { type: { rule: 'column-literal-type' }, tooLong: { rule: 'column-value-too-long' },
                nullValue: { rule: 'not-null-violation' }, missing: { rule: 'insert-missing-column' },
                index: { rule: 'index-defeated' } };
  const INDEX_FUNCS = ['TRUNC', 'UPPER', 'LOWER', 'TO_CHAR', 'TO_NUMBER', 'TO_DATE', 'SUBSTR', 'INSTR', 'LENGTH', 'TRIM',
    'LTRIM', 'RTRIM', 'NVL', 'NVL2', 'COALESCE', 'REPLACE', 'ROUND', 'FLOOR', 'CEIL', 'ABS'];
  const NUM_RE = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
  const OPS = '<>|!=|<=|>=|=|<|>';
  const COMPARE_OP = '(' + OPS + ')(?![>=])';
  const LITERAL_AT = new RegExp("^\\s*([nN]?'(?:[^']|'')*'|" + NUM_RE + ")(?![\\w$#.'])");

  function columnFamily(c) {
    const t = String(c.t || '').toUpperCase();
    if (/^(NUMBER|FLOAT|BINARY_FLOAT|BINARY_DOUBLE)$/.test(t)) return 'number';
    if (/^(VARCHAR2|NVARCHAR2|CHAR|NCHAR)$/.test(t)) return 'char';
    if (t === 'DATE') return 'date';
    if (/^TIMESTAMP/.test(t)) return 'timestamp';
    return null;
  }

  // Like stripNoise, but the strings stay: their text is what these rules read
  function blankComments(code) {
    return code.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, m => m[0] === "'" ? m : m.replace(/[^\n]/g, ' '));
  }

  function sqlRegions(clean) {
    const out = [];
    let from = 0;
    for (;;) {
      const semi = clean.indexOf(';', from);
      const stop = semi === -1 ? clean.length : semi;
      const m = /\b(SELECT|INSERT|UPDATE|DELETE|MERGE)\b/i.exec(clean.slice(from, stop));
      if (m) out.push({ start: from + m.index, end: stop, kind: m[1].toUpperCase() });
      if (semi === -1) return out;
      from = semi + 1;
    }
  }

  // Tables read or written by the SQL statements of this code (what the browser has to ask the server about)
  function referencedTables(code) {
    if (typeof code !== 'string') return [];
    const clean = stripNoise(code), names = new Set();
    for (const r of sqlRegions(clean)) {
      for (const ref of parseTableRefs(clean.slice(r.start, r.end))) if (ref.table) names.add(ref.table.toUpperCase());
    }
    return [...names];
  }

  // depth[i]: how many parentheses are open at i (a parenthesis itself counts as outside)
  function depthMap(s) {
    const d = new Array(s.length);
    let n = 0;
    for (let i = 0; i < s.length; i++) { if (s[i] === ')') n--; d[i] = n; if (s[i] === '(') n++; }
    return d;
  }

  function topMatch(s, depth, re, from) {
    re.lastIndex = from;
    for (let m; (m = re.exec(s));) if (depth[m.index] === 0) return m;
    return null;
  }

  function splitTop(rc, depth, from, to, level) {
    const parts = [];
    let s = from;
    for (let i = from; i < to; i++) if (rc[i] === ',' && depth[i] === level) { parts.push([s, i]); s = i + 1; }
    parts.push([s, to]);
    return parts;
  }

  // Is the text at i the start of a whole operand, and not the tail of an expression (a + 5, f(x) 5...)?
  function startsOperand(rc, i) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(rc[j])) j--;
    if (j < 0 || rc[j] === '(' || rc[j] === ',') return true;
    const w = /([A-Za-z_]+)$/.exec(rc.slice(Math.max(0, j - 10), j + 1));
    return !!w && /^(WHERE|AND|OR|ON|NOT|WHEN|HAVING)$/i.test(w[1]);
  }
  const endsOperand = (rc, i) => !/^\s*(?:[|+\-*\/%]|\.)/.test(rc.slice(i, i + 20));

  function parseElement(text) {
    return /^NULL$/i.test(text) ? { kind: 'null', text } : parseLiteral(text);
  }

  // where: 'compare' (WHERE / ON), 'insert' (INSERT ... VALUES: it always runs, so what fails there fails for sure) or 'update' (SET:
  // it only fails when a row is touched). Returns one diagnostic or null.
  function checkColumnLiteral(clean, col, lit, start, where) {
    const family = columnFamily(col);
    const length = lit.text.length;
    const severity = where === 'insert' ? 'error' : 'warning';
    const doing = where === 'compare' ? 'compared with' : 'assigned to';
    const fails = where === 'compare' ? 'the query fails' : where === 'insert' ? 'this INSERT fails' : 'this UPDATE fails once a row is touched';
    const make = (rule, sev, message, fix) => makeDiag(clean, start, length, sev, rule, message, fix || null);
    const fixTo = (title, text) => ({ title, edits: [{ start, end: start + length, text }] });

    if (where !== 'compare' && col.nn && !col.i && !col.v && (lit.kind === 'null' || (lit.kind === 'string' && lit.value === ''))) {
      return make(COL.nullValue.rule, severity, col.n + ' is NOT NULL: ' +
        (lit.kind === 'null' ? 'NULL' : "'' (an empty text is NULL in Oracle)") + ' is refused, ' + fails + ' (' +
        (where === 'insert' ? 'ORA-01400' : 'ORA-01407') + ').');
    }
    if (lit.kind === 'null') return null;

    if (family === 'number') {
      if (lit.kind === 'string') {
        if (lit.value === '') return null;
        const k = textToNumber(lit.value), t = lit.value.trim();
        if (k === 'plain') {
          return make(COL.type.rule, 'warning', 'The text ' + lit.text + ' is ' + doing + ' the number column ' + col.n +
            ': Oracle converts it implicitly. Write ' + t + ' (no quotes).', fixTo('Remove the quotes (' + t + ')', t));
        }
        if (k === 'never') {
          return make(COL.type.rule, severity, 'The text ' + lit.text + ' can never be converted to a number: ' + fails + ' (ORA-01722).');
        }
        return make(COL.type.rule, 'warning', 'The text ' + lit.text + ' is ' + doing + ' the number column ' + col.n +
          ': the implicit conversion depends on the session settings (NLS_NUMERIC_CHARACTERS) and may fail.');
      }
      if (where !== 'compare' && lit.kind === 'number' && col.p != null && !/[eE]/.test(lit.text)) {
        const digits = lit.text.replace(/^[+-]/, '').split('.')[0].replace(/^0+/, '').length;
        const room = col.p - (col.s || 0);
        if (room >= 0 && digits > room) {
          return make(COL.tooLong.rule, severity, 'The value ' + lit.text + ' does not fit in ' + col.n + ' NUMBER(' + col.p + (col.s ? ',' + col.s : '') +
            ') (at most ' + room + ' digit' + (room === 1 ? '' : 's') + ' before the decimal point): ' + fails + ' (ORA-01438).');
        }
      }
      return null;
    }

    if (family === 'char') {
      if (where === 'compare' && lit.kind === 'number') {
        const quotable = /^-?(?:0|[1-9]\d*)$/.test(lit.text);
        return make(COL.type.rule, 'warning', col.n + ' is text, but it is compared with the number ' + lit.text +
          ': Oracle converts the COLUMN to a number, so no index on it can be used, and ' + fails +
          ' (ORA-01722) as soon as a row holds text that is not a number.' + (quotable ? ' Write \'' + lit.text + '\'.' : ''),
          quotable ? fixTo("Write '" + lit.text + "' (text)", "'" + lit.text + "'") : null);
      }
      if (where !== 'compare' && lit.kind === 'string' && col.l != null) {
        const n = [...lit.value].length;
        if (n > col.l) {
          return make(COL.tooLong.rule, severity, 'The text is ' + n + ' characters long and does not fit in ' + col.n + ' ' + col.t + '(' + col.l +
            (col.u === 'B' ? ' BYTE' : '') + '): ' + fails + ' (ORA-12899).');
        }
      }
      return null;
    }

    if ((family === 'date' || family === 'timestamp') && lit.kind === 'string' && lit.value !== '') {
      const setting = family === 'date' ? 'NLS_DATE_FORMAT' : 'NLS_TIMESTAMP_FORMAT';
      return make(COL.type.rule, 'warning', 'The text ' + lit.text + ' is ' + doing + ' the ' + family.toUpperCase() + ' column ' + col.n +
        ': the conversion depends on the session\'s ' + setting + ' and fails when it differs (ORA-01861). Write ' +
        (family === 'date' ? "DATE 'YYYY-MM-DD'" : "TIMESTAMP 'YYYY-MM-DD HH24:MI:SS'") + ' or use TO_DATE / TO_TIMESTAMP with a format.',
        dateLiteralFix({ family }, lit.value, start, length));
    }
    return null;
  }

  function analyzeColumnRegion(clean, nc, strings, r, tables, out) {
    const rc = clean.slice(r.start, r.end), rn = nc.slice(r.start, r.end);
    const depth = depthMap(rc);
    const refs = parseTableRefs(rc);
    const named = new Map();
    for (const ref of refs) {
      if (!ref.table) continue;
      const key = (ref.alias || ref.table).toUpperCase();
      named.set(key, named.has(key) ? null : (tables.get(ref.table.toUpperCase()) || null));
    }
    const sole = refs.length === 1 && refs[0].table ? (tables.get(refs[0].table.toUpperCase()) || null) : null;
    const lookup = (q, name) => {
      const d = q ? named.get(q.toUpperCase()) : sole;
      const col = d && d.columns.find(c => c.n === name.toUpperCase());
      return col ? { d, col } : null;
    };
    const add = (d) => { if (d) out.push(d); };

    // SET clauses: assignments, not comparisons
    const zones = [];
    for (const m of rc.matchAll(/\bSET\b/gi)) {
      if (depth[m.index] !== 0) continue;
      const end = topMatch(rc, depth, /\b(?:WHERE|RETURNING|RETURN|WHEN|DELETE|LOG)\b/gi, m.index + 3);
      zones.push([m.index + 3, end ? end.index : rc.length]);
    }
    const inZone = (i) => zones.some(([a, b]) => i >= a && i < b);

    if (r.kind === 'UPDATE' && refs[0] && refs[0].table && zones[0]) {
      const target = tables.get(refs[0].table.toUpperCase());
      const own = (refs[0].alias || refs[0].table).toUpperCase();
      if (target) {
        for (const [a, b] of splitTop(rc, depth, zones[0][0], zones[0][1], 0)) {
          const m = /^\s*(?:([A-Za-z][\w$#]*)\s*\.\s*)?([A-Za-z][\w$#]*)\s*=(?![>=])\s*/.exec(rn.slice(a, b));   // rn: the blanks of rc could be a string
          if (!m || (m[1] && m[1].toUpperCase() !== own)) continue;
          const col = target.columns.find(c => c.n === m[2].toUpperCase());
          const value = rn.slice(a + m[0].length, b);
          const lit = col && parseElement(value.trim());
          if (lit) add(checkColumnLiteral(clean, col, lit, r.start + a + m[0].length + (value.length - value.trimStart().length), 'update'));
        }
      }
    }

    if (r.kind === 'INSERT') {
      const m = /^INSERT\s+INTO\s+([A-Za-z][\w$#]*)(?:\s+(?:AS\s+)?(?!(?:VALUES|SELECT|WITH)\b)[A-Za-z][\w$#]*)?\s*\(([^()]*)\)/i.exec(rc);
      const desc = m && tables.get(m[1].toUpperCase());
      const cols = m && m[2].split(',').map(s => s.trim().toUpperCase());
      if (desc && cols.every(c => /^[A-Z][\w$#]*$/.test(c)) && cols.every(c => desc.columns.some(x => x.n === c))) {
        // ORA-01400: a column that must have a value and has no way to get one (no default, no identity, no insert trigger)
        if (desc.tr === false) {
          const missing = desc.columns.filter(c => c.nn && !c.d && !c.i && !c.v && !cols.includes(c.n)).map(c => c.n);
          if (missing.length) {
            const at = /^INSERT\s+INTO\s+/i.exec(rc)[0].length;
            out.push(makeDiag(clean, r.start + at, m[1].length, 'warning', COL.missing.rule,
              'The column' + (missing.length > 1 ? 's ' : ' ') + missing.join(', ') + (missing.length > 1 ? ' are' : ' is') +
              ' NOT NULL, ' + (missing.length > 1 ? 'have' : 'has') + ' no default value and ' + (missing.length > 1 ? 'are' : 'is') +
              ' not in this INSERT, and ' + m[1].toUpperCase() + ' has no insert trigger that could fill ' + (missing.length > 1 ? 'them' : 'it') +
              ': this INSERT fails (ORA-01400).'));
          }
        }
        const vm = /^\s*VALUES\b/i.exec(rc.slice(m[0].length));
        let pos = vm ? m[0].length + vm[0].length : -1;
        while (pos >= 0) {
          const open = /^\s*\(/.exec(rc.slice(pos));
          if (!open) break;
          const from = pos + open[0].length;
          let close = -1;
          for (let i = from; i < rc.length; i++) if (rc[i] === ')' && depth[i] === depth[from - 1]) { close = i; break; }
          if (close < 0) break;
          const parts = splitTop(rc, depth, from, close, depth[from - 1] + 1);
          if (parts.length === cols.length) {
            parts.forEach(([a, b], k) => {
              const col = desc.columns.find(c => c.n === cols[k]);
              const value = rn.slice(a, b);
              const lit = parseElement(value.trim());
              if (lit) add(checkColumnLiteral(clean, col, lit, r.start + a + (value.length - value.trimStart().length), 'insert'));
            });
          }
          const comma = /^\s*,/.exec(rc.slice(close + 1));
          pos = comma ? close + 1 + comma[0].length : -1;
        }
      }
    }

    // column <op> literal, and literal <op> column, in conditions
    const compare = (q, name, lit, litStart) => {
      const f = lookup(q, name);
      if (f) add(checkColumnLiteral(clean, f.col, lit, r.start + litStart, 'compare'));
    };
    const forward = new RegExp('(?<![\\w$#.])(?:([A-Za-z][\\w$#]*)\\s*\\.\\s*)?([A-Za-z][\\w$#]*)\\s*' + COMPARE_OP, 'g');
    for (const m of rc.matchAll(forward)) {
      if (inZone(m.index) || !startsOperand(rc, m.index)) continue;
      const after = m.index + m[0].length;
      const lm = LITERAL_AT.exec(rn.slice(after));
      if (!lm || !endsOperand(rc, after + lm[0].length)) continue;
      const lit = parseLiteral(lm[1]);
      if (lit) compare(m[1], m[2], lit, after + lm[0].length - lm[1].length);
    }
    const reverseTail = new RegExp('^\\s*' + COMPARE_OP + '\\s*(?:([A-Za-z][\\w$#]*)\\s*\\.\\s*)?([A-Za-z][\\w$#]*)(?![\\w$#]*\\s*[.(])');
    const reverse = (litStart, litEnd, lit) => {
      const m = reverseTail.exec(rc.slice(litEnd));
      if (m && !inZone(litStart) && startsOperand(rc, litStart)) compare(m[2], m[3], lit, litStart);
    };
    for (const s of strings) {
      if (s.start < r.start || s.end > r.end) continue;
      const quote = s.start - r.start, end = s.end - r.start;
      const start = /[nN]/.test(rc[quote - 1] || '') && !/[\w$#]/.test(rc[quote - 2] || ' ') ? quote - 1 : quote;
      const lit = parseLiteral(rn.slice(start, end));
      if (lit) reverse(start, end, lit);
    }
    for (const m of rc.matchAll(new RegExp('(?<![\\w$#.])(' + NUM_RE + ')(?![\\w$#.])', 'g'))) {
      reverse(m.index, m.index + m[0].length, parseLiteral(m[1]));
    }

    // a function applied to an indexed column in a condition: the index cannot be used for it
    const clauses = [...rc.matchAll(/\b(SELECT|FROM|WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|ON|SET|VALUES|WHEN|CONNECT\s+BY|START\s+WITH)\b/gi)];
    const call = new RegExp('(?<![\\w$#.])(' + INDEX_FUNCS.join('|') + ')\\s*\\(\\s*(?:([A-Za-z][\\w$#]*)\\s*\\.\\s*)?([A-Za-z][\\w$#]*)\\s*(?=[,)])', 'gi');
    for (const m of rc.matchAll(call)) {
      const before = clauses.filter(c => c.index < m.index).pop();
      if (!before || !/^(WHERE|ON)$/i.test(before[1]) || !startsOperand(rc, m.index)) continue;
      const open = m.index + m[0].indexOf('(');
      let close = -1;
      for (let i = open + 1; i < rc.length; i++) if (rc[i] === ')' && depth[i] === depth[open]) { close = i; break; }
      if (close < 0 || !new RegExp('^\\s*(?:(?:' + OPS + ')(?![>=])|LIKE\\b|IN\\b|BETWEEN\\b|NOT\\s+(?:LIKE|IN|BETWEEN)\\b)', 'i').test(rc.slice(close + 1))) continue;
      const f = lookup(m[2], m[3]);
      if (!f || !Array.isArray(f.d.indexes)) continue;
      const fn = m[1].toUpperCase(), name = f.col.n;
      const covered = f.d.indexes.some(ix => (ix.fb || []).some(e => String(e).replace(/[\s"]/g, '').toUpperCase().includes(fn + '(' + name)));
      const lead = f.d.indexes.find(ix => Array.isArray(ix.cols) && ix.cols[0] === name);
      if (lead && !covered) {
        const shown = m[0].replace(/\s+$/, '');
        out.push(makeDiag(clean, r.start + m.index, shown.length, 'warning', COL.index.rule,
          fn + ' is applied to ' + name + ', which starts the index ' + lead.n + ': Oracle cannot use that index for this condition and reads every row. ' +
          'Compare the column itself (for a date, a range: ' + name + ' >= ... AND ' + name + ' < ...), or create a function-based index on ' + fn + '(' + name + ').'));
      }
    }
  }

  // tables: Map TABLE -> description (the tables the server knows). Never throws, unless ctx.strict (tests).
  function analyzeColumns(code, tables, ctx) {
    if (typeof code !== 'string' || !(tables instanceof Map) || tables.size === 0) return [];
    const clean = stripNoise(code), nc = blankComments(code), out = [];
    const strings = [...code.matchAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g)]
      .filter(m => m[0][0] === "'").map(m => ({ start: m.index, end: m.index + m[0].length }));
    let first = 0;                                        // the texts and the statements are both in order: each statement only looks at its own texts
    for (const r of sqlRegions(clean)) {
      while (first < strings.length && strings[first].end <= r.start) first++;
      let last = first;
      while (last < strings.length && strings[last].start < r.end) last++;
      try { analyzeColumnRegion(clean, nc, strings.slice(first, last), r, tables, out); }
      catch (e) { if (ctx && ctx.strict) throw e; console.log('PLLint: column rules failed', e); }
    }
    return out;
  }

  const RULES = [analyzeDml, analyzeSelect, analyzeVariables, analyzeSqlerrm,
    analyzeExceptions, analyzeCommit, analyzeRowcount, analyzeOrds,
    analyzeDynamicSql, analyzeConversions, analyzeTypes];

  const HANDLER_ONLY_RULES = new Set(['select-star', 'rowcount-unchecked']);

  // ctx: { ords: true inside an ORDS handler, workshop: true in SQL Workshop, designer: true in Page Designer,
  //        strict: rethrow exceptions (tests) }
  function analyzeAll(code, ctx) {
    ctx = ctx || {};
    const clean = stripNoise(code);
    const struct = analyzeStructure(clean);
    const result = [];
    for (const rule of RULES) {
      try {
        result.push(...rule(clean, ctx, struct, code));
      } catch (e) {
        if (ctx.strict) throw e;
        console.log('PLLint: rule ' + rule.name + ' failed', e);
      }
    }
    // SQL Workshop and Page Designer: ad-hoc SQL (a report query, a process), not an API response.
    // These rules are about handlers and would only add noise there.
    return (ctx.workshop || ctx.designer) ? result.filter(d => !HANDLER_ONLY_RULES.has(d.rule)) : result;
  }

  // Can the server verify this code? It must start with DECLARE / BEGIN / SELECT / WITH,
  // and a query must be a single statement (a script with several statements would be
  // reported as an error although each statement is fine).
  function isVerifiable(code) {
    const clean = stripNoise(code).trim();
    const first = (clean.match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
    if (!['DECLARE', 'BEGIN', 'SELECT', 'WITH'].includes(first)) return false;
    if (first === 'SELECT' || first === 'WITH') {
      return !/;\s*\S/.test(clean);     // a ";" followed by more text = several statements
    }
    return true;
  }

  // The server only accepts code that starts with DECLARE / BEGIN / SELECT / WITH:
  // leading comments and blank lines are replaced by spaces
  // (same length and line count, so error positions stay correct)
  function maskLeadingComments(code) {
    return code.replace(/^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)+/, m => m.replace(/[^\n]/g, ' '));
  }

  const ORDS_BIND_TYPES = { body: 'BLOB' };

  // Variables of the DECLARE section: name -> type (as written)
  function declaredTypes(clean) {
    const types = new Map();
    const m = /\bDECLARE\b([\s\S]*?)\bBEGIN\b/i.exec(clean);
    if (!m || /\b(PROCEDURE|FUNCTION)\b/i.test(m[1])) return types;
    for (const piece of m[1].split(';')) {
      const d = /^\s*([A-Za-z][\w$#]*)\s+(?:CONSTANT\s+)?([\s\S]+?)\s*(?::=|\bDEFAULT\b|\bNOT\s+NULL\b|$)/i.exec(piece);
      if (!d || /^(CURSOR|TYPE|SUBTYPE|PRAGMA)$/i.test(d[1])) continue;
      types.set(d[1].toLowerCase(), d[2].trim());
    }
    return types;
  }

  // Guesses a bind's type from  "variable := :bind;"  or  ":bind := variable;"
  function bindTypes(clean) {
    const declared = declaredTypes(clean);
    const res = new Map();
    let m;
    const r1 = /([A-Za-z][\w$#]*)\s*:=\s*:([A-Za-z][\w$#]*)\s*;/g;
    while ((m = r1.exec(clean))) {
      const before = clean[m.index - 1];
      if (before === '.' || before === ':') continue;
      const t = declared.get(m[1].toLowerCase());
      if (t && !res.has(m[2].toLowerCase())) res.set(m[2].toLowerCase(), t);
    }
    const r2 = /:([A-Za-z][\w$#]*)\s*:=\s*([A-Za-z][\w$#]*)\s*;/g;
    while ((m = r2.exec(clean))) {
      const t = declared.get(m[2].toLowerCase());
      if (t && !res.has(m[1].toLowerCase())) res.set(m[1].toLowerCase(), t);
    }
    return res;
  }

  // Safety net: a TYPE error on a statement containing a bind is unreliable
  // (the real type of the bind is not always known)
  const TYPE_ERRORS = /PLS-00382|PLS-00306|ORA-00932/;
  function isUncertainBindTypeError(message, line, column, code) {
    if (!TYPE_ERRORS.test(message || '')) return false;
    const clean = stripNoise(code);
    const lines = clean.split('\n');
    let index = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i++) index += lines[i].length + 1;
    index += Math.max(0, column - 1);
    const start = clean.lastIndexOf(';', index) + 1;
    let end = clean.indexOf(';', index);
    if (end === -1) end = clean.length;
    return /:[A-Za-z]/.test(clean.slice(start, end));
  }

  const APEX_SUBSTITUTION = /&[A-Za-z][\w$#]*\.|#[A-Z][A-Z0-9_$]*#/;

  function firstLineLength(code) {
    return Math.max(1, (code.split('\n')[0] || '').length);
  }

  // data: JSON response of /guard/validate; prep: result of prepareForServer
  function serverDiagnostics(data, code, prep) {
    if (!data || data.status === 'OK') return [];

    if (data.status === 'SKIPPED') {
      return [{ line: 1, column: 1, length: firstLineLength(code), severity: 'info', rule: 'not-verified',
        message: "Not verified by Oracle: the server only checks code that starts with " +
                 "DECLARE, BEGIN, SELECT or WITH. No error here guarantees nothing." }];
    }
    if (data.status !== 'ERROR') return [];

    const m = /line\s+(\d+),\s*column\s+(\d+)/i.exec(data.message || '');
    const line = m ? parseInt(m[1], 10) : 1;
    let column = m ? parseInt(m[2], 10) : 1;

    // Correct the shift caused by the declarations inserted on this line
    const d = prep && prep.shift;
    if (d && line === d.line && column >= d.column) column = Math.max(1, column - d.n);

    const text = (data.message || '').split('\n').slice(1).join(' ').trim() || data.message;
    const rest = (code.split('\n')[line - 1] || '').slice(column - 1);
    const word = /^[A-Za-z0-9_$#]+/.exec(rest);
    const length = word ? word[0].length : 10;

    // Code that APEX transforms before Oracle sees it (&ITEM. and #COLUMN# substitutions), or a function body
    // (RETURN with a value is not allowed in an anonymous block): Oracle's complaint may not be real
    if (APEX_SUBSTITUTION.test(code) || /PLS-00372/.test(data.message || '')) {
      return [{ line, column, length, severity: 'info', rule: 'oracle-uncertain-context',
        message: "Oracle reports a problem, but this looks like APEX code that is transformed before Oracle runs it " +
                 "(a &ITEM. or #NAME# substitution, or a function body): please check. (" + text + ")" }];
    }

    // Type error on a statement with a bind: assert nothing
    if (isUncertainBindTypeError(data.message, line, column, code)) {
      return [{ line, column, length, severity: 'info', rule: 'oracle-uncertain-type',
        message: "Oracle reports a type problem, but this statement uses a bind (:name) " +
                 "whose type PLLint does not know: please check. (" + text + ")" }];
    }
    return [{ line, column, length, severity: 'error', rule: 'oracle',
      message: 'Oracle: ' + text }];
  }

  function serverUnavailableDiagnostic(code, reason) {
    return { line: 1, column: 1, length: firstLineLength(code), severity: 'info', rule: 'server-unavailable',
      message: "PLLint: server unreachable (" + reason + "). Oracle errors are not being verified." };
  }

  const CAT = { dml: 'Data (INSERT / UPDATE / DELETE)', sel: 'SELECT queries',
    err: 'Variables and errors', ords: 'ORDS handlers', conv: 'Conversions and dynamic SQL',
    col: 'Columns and indexes (from your schema, browser only)', ora: 'Oracle verification (server)' };

  const CATALOG = [
    { id: 'dml-without-where', severity: 'warning', category: CAT.dml, title: 'UPDATE / DELETE without WHERE', description: 'Every row of the table would be affected.' },
    { id: 'where-always-true', severity: 'warning', category: CAT.dml, title: 'WHERE always true (1=1)', description: 'Same as having no filter.' },
    { id: 'ddl-in-handler', severity: 'error', category: CAT.dml, title: 'TRUNCATE / DROP in a handler', description: 'Implicit commit, cannot be rolled back (REST handlers only: normal in SQL Workshop).' },
    { id: 'rowcount-unchecked', severity: 'info', category: CAT.dml, title: 'SQL%ROWCOUNT not checked', description: 'The API answers as if all went well even when 0 rows were changed (quick fix available).' },
    { id: 'commit-in-loop', severity: 'warning', category: CAT.dml, title: 'COMMIT inside a loop', description: 'Slow, breaks atomicity, risk of ORA-01555 / ORA-01002.' },
    { id: 'select-into-without-exception', severity: 'warning', category: CAT.sel, title: 'SELECT INTO without EXCEPTION', description: 'NO_DATA_FOUND (0 rows) or TOO_MANY_ROWS: the handler fails (quick fix available).' },
    { id: 'select-into-incomplete-exception', severity: 'info', category: CAT.sel, title: 'EXCEPTION without NO_DATA_FOUND or OTHERS', description: 'The block has an EXCEPTION section that does not cover this case.' },
    { id: 'select-into-in-loop', severity: 'info', category: CAT.sel, title: 'SELECT INTO inside a loop', description: 'One query per iteration (N+1).' },
    { id: 'select-star', severity: 'info', category: CAT.sel, title: 'SELECT *', description: 'A column added later changes the API response.' },
    { id: 'not-in-subquery', severity: 'warning', category: CAT.sel, title: 'NOT IN (SELECT ...)', description: 'A single NULL in the subquery makes the result empty.' },
    { id: 'equals-null', severity: 'warning', category: CAT.sel, title: '= NULL instead of IS NULL', description: '"= NULL" is never true (quick fix available).' },
    { id: 'undeclared-variable', severity: 'error', category: CAT.err, title: 'Undeclared variable', description: 'Assignment to a variable missing from DECLARE (quick fix available).' },
    { id: 'sqlerrm-in-sql', severity: 'error', category: CAT.err, title: 'SQLERRM / SQLCODE inside SQL', description: 'PLS-00231: go through a variable (quick fix available).' },
    { id: 'when-others-null', severity: 'info', category: CAT.err, title: 'WHEN OTHERS THEN NULL', description: 'The error is silently swallowed (quick fix available).' },
    { id: 'status-never-set', severity: 'info', category: CAT.ords, title: ':status never set', description: 'The handler changes data without reporting success or failure.' },
    { id: 'exception-without-status', severity: 'warning', category: CAT.ords, title: 'EXCEPTION without :status or RAISE', description: 'The client gets a success response although processing failed.' },
    { id: 'execute-immediate-concat', severity: 'warning', category: CAT.conv, title: 'EXECUTE IMMEDIATE with concatenation', description: 'SQL injection risk.' },
    { id: 'assign-type-mismatch', severity: 'warning', category: CAT.conv, title: 'Literal of the wrong type assigned to a variable', description: 'An implicit conversion (text in a NUMBER, text in a DATE...) or a value that does not fit: it fails, or changes with the session settings (quick fix available).' },
    { id: 'compare-type-mismatch', severity: 'warning', category: CAT.conv, title: 'Variable compared with a literal of another type', description: 'Oracle converts one side implicitly: the comparison may fail or depend on the session settings (quick fix available).' },
    { id: 'column-literal-type', severity: 'warning', category: CAT.col, title: 'Literal of the wrong type for a column', description: 'A text compared with a number column (or the reverse), or a text for a DATE: implicit conversion, ORA-01722 / ORA-01861, and an index that cannot be used (quick fix available).' },
    { id: 'column-value-too-long', severity: 'error', category: CAT.col, title: 'Value too large for its column', description: 'ORA-12899 (text longer than the column) or ORA-01438 (too many digits). An error in INSERT ... VALUES, a warning in an UPDATE, which only fails when a row is touched.' },
    { id: 'not-null-violation', severity: 'error', category: CAT.col, title: 'NULL for a NOT NULL column', description: 'ORA-01400 / ORA-01407 ("" is NULL in Oracle). An error in INSERT ... VALUES, a warning in an UPDATE.' },
    { id: 'insert-missing-column', severity: 'warning', category: CAT.col, title: 'INSERT without a NOT NULL column', description: 'A column that must have a value, has no default and no identity, and the table has no insert trigger: ORA-01400. Needs the latest install.sql (it reports the triggers).' },
    { id: 'index-defeated', severity: 'warning', category: CAT.col, title: 'Function on an indexed column', description: 'WHERE UPPER(name) = ... or TRUNC(date) = ...: the index that starts with that column cannot be used (unless a function-based index covers it).' },
    { id: 'to-date-without-format', severity: 'warning', category: CAT.conv, title: 'TO_DATE without format', description: 'Depends on the session NLS_DATE_FORMAT.' },
    { id: 'to-number-without-format', severity: 'info', category: CAT.conv, title: 'TO_NUMBER without format', description: 'Depends on NLS_NUMERIC_CHARACTERS.' },
    { id: 'oracle', severity: 'error', category: CAT.ora, title: 'Oracle compilation errors', description: '"Disabled" = the code is no longer sent to the server.' },
    { id: 'oracle-uncertain-type', severity: 'info', category: CAT.ora, title: 'Type error on a bind (uncertain)', description: 'Oracle reports an incompatible type, but the bind type is guessed.' },
    { id: 'oracle-uncertain-context', severity: 'info', category: CAT.ora, title: 'Error on APEX-transformed code (uncertain)', description: 'Substitutions such as &ITEM. or #COLUMN#, or a function body: the complaint may not be real.' },
    { id: 'not-verified', severity: 'info', category: CAT.ora, title: 'Code "not verified by Oracle"', description: 'The server only checks code that starts with DECLARE, BEGIN, SELECT or WITH.' },
    { id: 'server-unavailable', severity: 'info', category: CAT.ora, title: 'Server unreachable', description: 'Token refused, missing key, ORDS down.' }
  ];
  const CATALOG_IDS = new Set(CATALOG.map(r => r.id));
  const LEVELS = ['off', 'info', 'warning', 'error'];

  // Cleans a configuration read from storage (never trusts its content)
  function normalizeConfig(c) {
    const out = { rules: {}, blocking: { enabled: true, labels: [] }, suggest: { whileTyping: true } };
    if (!c || typeof c !== 'object') return out;
    if (c.rules && typeof c.rules === 'object') {
      for (const id of Object.keys(c.rules)) {
        if (CATALOG_IDS.has(id) && LEVELS.includes(c.rules[id])) out.rules[id] = c.rules[id];
      }
    }
    if (c.suggest && typeof c.suggest === 'object' && c.suggest.whileTyping === false) out.suggest.whileTyping = false;
    if (c.blocking && typeof c.blocking === 'object') {
      if (c.blocking.enabled === false) out.blocking.enabled = false;
      if (Array.isArray(c.blocking.labels)) {
        out.blocking.labels = c.blocking.labels
          .filter(x => typeof x === 'string').map(x => x.trim().slice(0, 100))
          .filter(Boolean).slice(0, 20);
      }
    }
    return out;
  }

  // Applies the configuration: disabled rule = removed; otherwise severity overridden if set
  function applyConfig(diags, config) {
    const rules = (config && config.rules) || {};
    const out = [];
    for (const d of diags) {
      const level = Object.prototype.hasOwnProperty.call(rules, d.rule) ? rules[d.rule] : undefined;
      if (level === 'off') continue;
      out.push(level && level !== d.severity ? Object.assign({}, d, { severity: level }) : d);
    }
    return out;
  }

  // The exported file is plain JSON: { "version": 1, "rules": { "<rule id>": "off|info|warning|error" }, "blocking": {...} }
  function serializeConfig(config) {
    return JSON.stringify(Object.assign({ version: 1 }, normalizeConfig(config)), null, 2) + '\n';
  }

  // Parses a settings file. Never throws. Returns { config, ignored, error }:
  //   ignored = number of rule settings that were dropped (unknown id or invalid level)
  function parseConfigFile(text) {
    let raw;
    try { raw = JSON.parse(String(text)); } catch (e) { return { config: null, ignored: 0, error: 'This is not a valid JSON file.' }; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { config: null, ignored: 0, error: 'This file does not look like a settings file.' };
    }
    if (raw.rules === undefined && raw.blocking === undefined && raw.suggest === undefined) {
      return { config: null, ignored: 0, error: 'This file does not look like a settings file (no "rules", "blocking" or "suggest").' };
    }
    const config = normalizeConfig(raw);
    const given = raw.rules && typeof raw.rules === 'object' ? Object.keys(raw.rules).length : 0;
    return { config, ignored: given - Object.keys(config.rules).length, error: null };
  }

  // Only errors (red) block; warnings and infos never do
  function isBlocking(d) { return d.severity === 'error'; }

  // Buttons that save or run the code, by place:
  //   ords      : the REST handler page            -> "Apply Changes"
  //   workshop  : SQL Workshop pages               -> "Run" (SQL Commands), "Save and Compile" (Object Browser)
  //   designer  : Page Designer                    -> "Run Page" (an icon-only button), "OK" of a code editor dialog
  // (the French labels are examples; everyone can add their own in the options)
  const GUARDED_LABELS = {
    ords: /^(apply changes|appliquer les modifications|appliquer les changements)$/i,
    workshop: /^(run|save (and|&) compile)$/i,
    designer: /^run page$/i
  };
  // "OK" exists on dozens of dialogs: it is only guarded by the errors of the editor inside the SAME dialog
  const DIALOG_LABELS = { designer: /^ok$/i };
  const GUARDED_ICONS = { designer: ['icon-run-page'] };

  // 'global': blocked by an error in any editor of the page; 'dialog': only by the editors of its own dialog;
  // null: not a guarded button. iconClasses: the class attributes of the button and of the icons inside it.
  function guardKind(texts, iconClasses, scope, extra) {
    if (!(scope in GUARDED_LABELS)) return null;
    const norm = t => String(t || '').replace(/\s+/g, ' ').trim();
    const names = (texts || []).map(norm).filter(Boolean);
    if (DIALOG_LABELS[scope] && names.some(n => DIALOG_LABELS[scope].test(n))) return 'dialog';
    const more = (extra || []).map(x => norm(x).toLowerCase()).filter(Boolean);
    if (names.some(n => GUARDED_LABELS[scope].test(n) || more.includes(n.toLowerCase()))) return 'global';
    const icons = GUARDED_ICONS[scope] || [];
    const hasIcon = (iconClasses || []).some(c => String(c).split(/\s+/).some(token => icons.includes(token)));
    return hasIcon ? 'global' : null;
  }

  function isGuardedButton(texts, scope, extra) {
    return guardKind(texts, [], scope, extra) !== null;
  }

  function blockingMessages(diags, max) {
    max = max || 5;
    const list = diags.filter(isBlocking);
    const msgs = list.slice(0, max).map(d => 'Line ' + d.line + ': ' + d.message);
    if (list.length > max) msgs.push('... and ' + (list.length - max) + ' more.');
    return msgs;
  }

  // One item per real error, for the message box (APEX counts every item as an error, so no header item
  // and no separate "and N more" item: the overflow note is folded into the last line)
  function blockingItems(diags, max) {
    max = max || 5;
    const list = diags.filter(isBlocking);
    const items = list.slice(0, max).map(d => 'Line ' + d.line + ': ' + d.message);
    if (list.length > max) items[items.length - 1] += ' (+' + (list.length - max) + ' more error(s))';
    return items;
  }

  // Oracle stops reporting errors for a block that contains binds (:name), so we replace
  // them by declared variables (same length: columns are unchanged)
  function prepareForServer(code) {
    const clean = stripNoise(code);
    const start = /^\s*(DECLARE|BEGIN)\b/i.exec(clean);
    if (!start) return { code, shift: null };

    const re = /:([A-Za-z][A-Za-z0-9_$#]*)/g;
    const names = new Map();
    const positions = [];
    let m;
    while ((m = re.exec(clean))) {
      positions.push(m.index);
      names.set(m[1].toLowerCase(), m[1]);
    }
    if (names.size === 0) return { code, shift: null };

    let c = code;
    for (const i of positions) c = c.slice(0, i) + 'p' + c.slice(i + 1);

    const guessed = bindTypes(clean);
    const decl = [...names.values()].map(n => 'p' + n + ' ' +
      (guessed.get(n.toLowerCase()) || ORDS_BIND_TYPES[n.toLowerCase()] || 'VARCHAR2(32767)') + ';').join(' ');
    const wordStart = start.index + start[0].length - start[1].length;
    const isDeclare = start[1].toUpperCase() === 'DECLARE';
    const insertAt = isDeclare ? wordStart + 7 : wordStart;
    const insertion = isDeclare ? ' ' + decl : 'DECLARE ' + decl + ' ';

    const pos = positionOf(clean, insertAt);
    return {
      code: c.slice(0, insertAt) + insertion + c.slice(insertAt),
      shift: { line: pos.line, column: pos.column, n: insertion.length }
    };
  }

  const API = { analyzeAll, prepareForServer, stripNoise, isUncertainBindTypeError, maskLeadingComments,
    serverDiagnostics, serverUnavailableDiagnostic,
    isBlocking, isGuardedButton, guardKind, isVerifiable, blockingMessages, blockingItems,
    CATALOG, normalizeConfig, applyConfig, serializeConfig, parseConfigFile,
    parseTableRefs, completionContext, describeColumn, columnInsertText, wantsTableList,
    analyzeColumns, referencedTables };
  if (typeof window === 'undefined') module.exports = API;
  else window.PllintRules = API;
})();
