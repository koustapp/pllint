# Contributing

```bash
node --test                          # Node 18+, nothing to install
node --test --test-reporter=spec     # one line per test
```

## Layout

```
extension/   the Chrome / Edge / Firefox extension (load this folder unpacked)
  rules.js     the rules, pure code (tested)         key.js        key format, address discovery
  page.js      Monaco wiring                         background.js service worker      content.js  relay
  options.*    options page                          popup.*       toolbar popup
sql/         install.sql (the only script to run), uninstall.sql, new_key.sql
cli/lint.js  command-line linter (same rules)
tests/       *.test.js, and handlers/ (one real-looking handler per .sql file)
assets/      logo master (1024 px)
store/       Chrome Web Store listing text
```

`npm run pack` builds `pllint-extension.zip` (the `extension/` folder) for the Web Store.

## Adding a rule: three places

1. `extension/rules.js`: the rule (its id in `makeDiag(...)`).
2. `extension/rules.js`: its entry in `CATALOG` (id, default severity, category, title, description). A test checks the catalog holds
   exactly the ids the code produces.
3. `tests/rules.test.js`: a case in `CASES`:

```js
{ name: 'DELETE without WHERE', code: 'BEGIN\n  DELETE FROM t;\nEND;', expected: ['dml-without-where', 'rowcount-unchecked'] },
```
`expected` is the exact list of ids (`[]` = no alert; add `ctx: { ords: true }` for handler rules). Write the **valid-code case first**: a rule
must stay silent on correct code. Then the cases that must fire, with the fix applied and re-analysed (no alert left). Then **break the rule on
purpose** (flip a `>`, remove a guard): if no test fails, the guard is dead code or untested.

Rules take the *original* code as a fourth argument: `stripNoise` blanks the content of strings.
The rules on columns (`analyzeColumns`) are tested in `tests/columns.test.js` with fake table descriptions; write the silent cases first.

## A real handler as a test

Put it in `tests/handlers/name.sql` with a header: `-- expected: rule-a, rule-b` (or `-- expected: none`) and `-- ctx: ords` for a REST handler.
Only add code you have the right to publish, anonymised (table names, keys, URLs). Never put a secret in this folder.

## A false positive

Find the rule id in the tooltip, reduce the code to the smallest piece, add it as a short case with `expected: []` (it must fail), fix the rule, run the suite.

## What the tests cannot cover (check by hand)

- The display in Monaco (underlines, lightbulb), the real Page Designer, the buttons' labels in your APEX version.
- The SQL scripts (no database here): `tests/repo.test.js` only checks what must never change (only ORDS calls already proven, read-only,
  `user_*` views only, protected module, self-test that raises). Run `sql/install.sql` on a test schema: each step says "Statement processed";
  the `curl` without a key answers `401`; running it twice gives no error; `sql/uninstall.sql` removes everything.
- `tests/page.test.js` runs `page.js` against a fake Monaco, DOM and server. When you change `page.js`, break it on purpose and check a test fails.
- Never open the suggestion list by hand (`editor.action.triggerSuggest` without `auto`): the session freezes on "No suggestions". A test fails if the editor's `trigger` is called.

## Conventions

- Comments explain **why** (a gotcha, a guarantee, a result shape), never what. No banners. The comments of the SQL scripts are usage instructions: keep them.
- Icons: 16 / 32 px use the simplified shield, 48 / 128 px the full logo (`assets/logo.png`); real transparency, amber badge (never Oracle red). Tests read the pixels.
- Keep the repository free of private names and secrets: set `PLLINT_FORBIDDEN="name1|name2"` (or a git-ignored `.forbidden` file, one name per line) and `tests/repo.test.js` fails if any appears.
