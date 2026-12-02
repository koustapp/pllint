#!/usr/bin/env node
/*
 * Command-line linter: the same rules as the browser extension, for .sql / PL/SQL files.
 * Offline: it applies the local rules only (it cannot ask Oracle to parse the code).
 *
 *   node cli/lint.js [options] <file|folder|-> ...
 *
 * Exit codes: 0 = nothing at or above --fail-on, 1 = problems found, 2 = usage or file error.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const rules = require('../extension/rules.js');

const EXTENSIONS = new Set(['.sql', '.pls', '.plsql', '.pks', '.pkb', '.pck', '.fnc', '.prc', '.trg', '.tps', '.tpb']);
const SKIP_DIRS = new Set(['node_modules', '.git']);
const LEVELS = { info: 1, warning: 2, error: 3 };
// Quick fixes that never change what the code does (the others are opt-in with --fix=all)
const SAFE_FIXES = new Set(['equals-null', 'sqlerrm-in-sql']);

const HELP = `Usage: node cli/lint.js [options] <file|folder|-> ...

Checks PL/SQL / SQL files with the same local rules as the browser extension.
A folder is searched recursively (${[...EXTENSIONS].join(' ')}); "-" reads the standard input.

Options:
  --ords               the code is a REST (ORDS) handler: enables the handler rules (TRUNCATE/DROP, :status...)
  --workshop           the code is ad-hoc SQL (SQL Workshop): switches off SELECT * and SQL%ROWCOUNT alerts
  --config <file>      settings file (the one exported by the extension: rule levels)
  --disable <ids>      comma-separated rule ids to switch off
  --fail-on <level>    error (default) | warning | info | none : the level that makes the exit code 1
  --format <name>      text (default) | json | github (GitHub Actions annotations)
  --fix                apply the quick fixes that never change behaviour (= NULL, SQLERRM in SQL)
  --fix=all            apply every quick fix (also: declare variables, EXCEPTION sections, ROWCOUNT tests, RAISE)
  --list-rules         list the rules and their default severity
  --version, -h, --help

Exit codes: 0 ok, 1 problems found, 2 usage or file error.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { paths: [], ords: false, workshop: false, config: null, disable: [], failOn: 'error', format: 'text', fix: null, list: false, help: false, version: false };
  const need = (i, flag) => { if (i + 1 >= argv.length) throw new UsageError(flag + ' needs a value'); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--version') o.version = true;
    else if (a === '--ords') o.ords = true;
    else if (a === '--workshop') o.workshop = true;
    else if (a === '--list-rules') o.list = true;
    else if (a === '--fix') o.fix = 'safe';
    else if (a === '--fix=all') o.fix = 'all';
    else if (a === '--config') { o.config = need(i, a); i++; }
    else if (a === '--disable') { o.disable.push(...need(i, a).split(',').map(s => s.trim()).filter(Boolean)); i++; }
    else if (a === '--fail-on') { o.failOn = need(i, a); i++; }
    else if (a === '--format') { o.format = need(i, a); i++; }
    else if (a === '-') o.paths.push('-');
    else if (a.startsWith('-')) throw new UsageError('unknown option ' + a);
    else o.paths.push(a);
  }
  if (!['error', 'warning', 'info', 'none'].includes(o.failOn)) throw new UsageError('--fail-on must be error, warning, info or none');
  if (!['text', 'json', 'github'].includes(o.format)) throw new UsageError('--format must be text, json or github');
  if (o.ords && o.workshop) throw new UsageError('--ords and --workshop cannot be combined');
  return o;
}

function buildConfig(o) {
  let raw = { rules: {} };
  if (o.config) {
    let text;
    try { text = fs.readFileSync(o.config, 'utf8'); } catch (e) { throw new UsageError('cannot read ' + o.config + ': ' + e.message); }
    const r = rules.parseConfigFile(text);
    if (r.error) throw new UsageError(o.config + ': ' + r.error);
    raw = r.config;
  }
  const known = new Set(rules.CATALOG.map(r => r.id));
  const cfg = rules.normalizeConfig(raw);
  for (const id of o.disable) {
    if (!known.has(id)) throw new UsageError('unknown rule id "' + id + '" (see --list-rules)');
    cfg.rules[id] = 'off';
  }
  return cfg;
}

function collectFiles(paths) {
  const out = [];
  const walk = (p, explicit) => {
    let st;
    try { st = fs.statSync(p); } catch (e) { throw new UsageError('cannot read ' + p + ': ' + (e.code === 'ENOENT' ? 'no such file or folder' : e.message)); }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
        walk(path.join(p, name), false);
      }
    } else if (explicit || EXTENSIONS.has(path.extname(p).toLowerCase())) {
      out.push(p);
    }
  };
  for (const p of paths) { if (p === '-') out.push('-'); else walk(p, true); }
  return out;
}

// A SQL*Plus script is made of blocks ended by a line holding only "/". Each block is analysed on its own,
// so one file can hold many handlers / packages. Leading SQL*Plus commands (SET, PROMPT...) are blanked.
function splitBlocks(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let current = [], startLine = 1;
  lines.forEach((line, i) => {
    if (/^\s*\/\s*$/.test(line)) { blocks.push({ lines: current, startLine, sep: line }); current = []; startLine = i + 2; }
    else current.push(line);
  });
  blocks.push({ lines: current, startLine, sep: null });
  return { blocks, eol };
}

function blankLeadingSqlplus(lines) {
  const out = lines.slice();
  const blanked = [];                                   // indexes of the lines replaced by an empty line
  for (let i = 0; i < out.length; i++) {
    if (/^\s*$/.test(out[i]) || /^\s*--/.test(out[i])) continue;
    if (/^(SET\s+\w+|PROMPT\b|REM(ARK)?\b|@@?|WHENEVER\b|SPOOL\b|DEFINE\b|EXIT\b|SHOW\b|COLUMN\b)/i.test(out[i])) { out[i] = ''; blanked.push(i); continue; }
    break;
  }
  return { lines: out, blanked };
}

function analyzeText(text, ctx, config, fixMode) {
  const { blocks, eol } = splitBlocks(text);
  const findings = [];
  let fixed = 0;
  const rebuilt = [];
  for (const b of blocks) {
    const prepared = blankLeadingSqlplus(b.lines);
    let code = prepared.lines.join('\n');
    if (fixMode) {
      for (let guard = 0; guard < 200; guard++) {
        const d = rules.applyConfig(rules.analyzeAll(code, ctx), config)
          .find(x => x.fix && (fixMode === 'all' || SAFE_FIXES.has(x.rule)));
        if (!d) break;
        const next = [...d.fix.edits].sort((p, q) => q.start - p.start)
          .reduce((c, e) => c.slice(0, e.start) + e.text + c.slice(e.end), code);
        if (next === code) break;
        code = next; fixed++;
      }
    }
    for (const d of rules.applyConfig(rules.analyzeAll(code, ctx), config)) {
      findings.push({ line: d.line + b.startLine - 1, column: d.column, severity: d.severity, rule: d.rule, message: d.message, fixable: !!d.fix });
    }
    // Put back the SQL*Plus lines that were blanked for the analysis: they sit above every fix, so their index is unchanged
    if (prepared.blanked.length) {
      const restored = code.split('\n');
      for (const i of prepared.blanked) restored[i] = b.lines[i];
      code = restored.join('\n');
    }
    rebuilt.push(code, b.sep);
  }
  // rebuild the file: blocks (fixed or not) and their "/" separators, original line endings
  let outLines = [];
  for (let i = 0; i < rebuilt.length; i += 2) {
    const code = rebuilt[i];
    outLines.push(...code.split('\n'));
    if (rebuilt[i + 1] !== null) outLines.push(rebuilt[i + 1]);
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return { findings, fixed, text: outLines.join(eol) };
}

function escapeGithub(s) { return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'); }

function render(results, o, out) {
  const all = results.flatMap(r => r.findings.map(f => Object.assign({ file: r.file }, f)));
  if (o.format === 'json') { out(JSON.stringify(all, null, 2)); return all; }
  if (o.format === 'github') {
    const level = { error: 'error', warning: 'warning', info: 'notice' };
    for (const f of all) out('::' + level[f.severity] + ' file=' + escapeGithub(f.file) + ',line=' + f.line + ',col=' + f.column +
      ',title=' + escapeGithub(f.rule) + '::' + escapeGithub(f.message));
    return all;
  }
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (sev, t) => color ? ({ error: '\x1b[31m', warning: '\x1b[33m', info: '\x1b[36m' }[sev] + t + '\x1b[0m') : t;
  for (const r of results) {
    if (!r.findings.length && !r.fixed) continue;
    out(r.file + (r.fixed ? '   (' + r.fixed + ' fix' + (r.fixed > 1 ? 'es' : '') + ' applied)' : ''));
    for (const f of r.findings) {
      out('  ' + String(f.line) + ':' + String(f.column) + '  ' + paint(f.severity, f.severity.padEnd(7)) + '  ' + f.rule.padEnd(32) + ' ' + f.message);
    }
  }
  const count = (s) => all.filter(f => f.severity === s).length;
  const files = new Set(all.map(f => f.file)).size;
  const fixedTotal = results.reduce((n, r) => n + r.fixed, 0);
  out(all.length === 0
    ? 'No problems found in ' + results.length + ' file' + (results.length === 1 ? '' : 's') + '.' + (fixedTotal ? ' (' + fixedTotal + ' fixed)' : '')
    : all.length + ' problem' + (all.length === 1 ? '' : 's') + ' (' + count('error') + ' error, ' + count('warning') + ' warning, ' + count('info') + ' info) in ' +
      files + ' file' + (files === 1 ? '' : 's') + '.' + (fixedTotal ? ' (' + fixedTotal + ' fixed)' : ''));
  return all;
}

function main(argv, io) {
  io = io || { out: (s) => console.log(s), err: (s) => console.error(s), readStdin: () => fs.readFileSync(0, 'utf8') };
  let o;
  try {
    o = parseArgs(argv);
    if (o.help || (argv.length === 0)) { io.out(HELP); return argv.length === 0 ? 2 : 0; }
    if (o.version) { io.out(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8')).version); return 0; }
    if (o.list) {
      for (const r of rules.CATALOG) io.out(r.id.padEnd(34) + r.severity.padEnd(8) + r.title);
      return 0;
    }
    if (o.paths.length === 0) throw new UsageError('no file given (use --help)');
    const config = buildConfig(o);
    const ctx = { ords: o.ords, workshop: o.workshop };
    if (o.fix && o.paths.includes('-')) throw new UsageError('--fix cannot be used with the standard input');
    const files = collectFiles(o.paths);

    const results = [];
    for (const f of files) {
      const text = f === '-' ? io.readStdin() : fs.readFileSync(f, 'utf8');
      const r = analyzeText(text, ctx, config, o.fix);
      if (o.fix && r.fixed > 0 && r.text !== text) fs.writeFileSync(f, r.text);
      results.push({ file: f === '-' ? '<stdin>' : f, findings: r.findings, fixed: r.fixed });
    }
    const all = render(results, o, io.out);
    if (o.failOn === 'none') return 0;
    return all.some(f => LEVELS[f.severity] >= LEVELS[o.failOn]) ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError) { io.err('lint: ' + e.message); return 2; }
    throw e;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main, analyzeText, splitBlocks, parseArgs };
