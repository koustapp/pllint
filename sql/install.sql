-- ============================================================================
-- PLLint: DATABASE-SIDE INSTALLATION (Oracle APEX + ORDS): ONE SCRIPT
--
-- Where to run it: SQL Workshop > SQL Scripts (create a script, paste this, Run),
--   in the schema that owns your REST handlers: the code is verified with that
--   schema's privileges.
-- This script can be re-run safely: it recreates the REST module and updates the rest.
--   An existing key stays valid.
--
-- NOTE: SQL Scripts does NOT display DBMS_OUTPUT. Every step below must show
--   "Statement processed". Then, in SQL Commands, run:
--        SELECT client, pllint_key FROM pllint_keys;
--   to get your PLLint KEY (if the view could not be created, use the fallback
--   query at the very bottom of this file).
--
-- Creates: package PLLINT_PKG (code verification), table PLLINT_SCHEMA_EXCLUDE and package
--          PLLINT_SCHEMA_PKG (structure of this schema), the REST module "guard" with
--              POST /guard/validate
--              GET  /guard/schema/columns/:table_name
--              GET  /guard/schema/tables
--          role PLLINT_ROLE, privilege PLLINT_PRIV, OAuth client "pllint_team",
--          views PLLINT_KEYS (ready-to-copy keys) and PLLINT_ALIAS.
-- Uninstall: uninstall.sql
--
-- WHAT THE SCHEMA PART CHANGES FOR SECURITY: without it, a PLLint key can only make Oracle PARSE a
--   piece of code. With it, a key can also LIST the structure of this schema: the names of its tables
--   and views, their columns (types, lengths, NOT NULL, whether a default exists, comments) and their
--   indexes. Never any row data.
--   * To hide some objects:  INSERT INTO pllint_schema_exclude (pattern) VALUES ('SALARY\_%');  COMMIT;
--       (a LIKE pattern, "\" is the escape: an unescaped "_" matches any character)
--   * To NOT expose the structure at all: set c_expose_schema to FALSE in STEP 3, before running.
--
-- IMPORTANT: this script has not been run on every Oracle / APEX / ORDS version.
-- Run it on a test schema first and read the results.
-- ============================================================================

-- STEP 1/7: verification package (analyzes code WITHOUT executing it)
CREATE OR REPLACE PACKAGE pllint_pkg AUTHID DEFINER AS
  PROCEDURE validate_code(
    p_code    IN  CLOB,
    p_status  OUT VARCHAR2,   -- OK / ERROR / SKIPPED
    p_message OUT VARCHAR2);
END pllint_pkg;
/

CREATE OR REPLACE PACKAGE BODY pllint_pkg AS
  c_max CONSTANT PLS_INTEGER := 32767;

  PROCEDURE validate_code(
    p_code    IN  CLOB,
    p_status  OUT VARCHAR2,
    p_message OUT VARCHAR2) IS
    c       INTEGER;
    v_first VARCHAR2(30);
    v_sql   VARCHAR2(32767);
  BEGIN
    IF p_code IS NULL THEN
      p_status  := 'SKIPPED';
      p_message := 'No code to verify.';
      RETURN;
    END IF;

    -- More than 32,767 characters: too long for DBMS_SQL.PARSE (as VARCHAR2).
    -- (Do not use LENGTHB on a CLOB: ORA-22998 with a multibyte character set.)
    IF DBMS_LOB.GETLENGTH(p_code) > c_max THEN
      p_status  := 'SKIPPED';
      p_message := 'Code too long (more than 32,767 characters): not verified.';
      RETURN;
    END IF;

    BEGIN
      v_sql := p_code;                 -- can exceed 32,767 BYTES with accented characters
    EXCEPTION WHEN VALUE_ERROR THEN
      p_status  := 'SKIPPED';
      p_message := 'Code too long (more than 32,767 bytes): not verified.';
      RETURN;
    END;

    v_first := UPPER(REGEXP_SUBSTR(
                 LTRIM(v_sql, CHR(32) || CHR(9) || CHR(10) || CHR(13)),
                 '^[A-Za-z]+'));

    -- Safety: only PL/SQL blocks and SELECT are parsed.
    -- Parsing a DDL statement (DROP, CREATE...) actually EXECUTES it: everything else is refused.
    IF v_first IS NULL OR v_first NOT IN ('DECLARE','BEGIN','SELECT','WITH') THEN
      p_status  := 'SKIPPED';
      p_message := 'Code not verified (it must start with DECLARE, BEGIN, SELECT or WITH).';
      RETURN;
    END IF;

    -- A SELECT query must not end with ';'
    IF v_first IN ('SELECT','WITH') THEN
      v_sql := RTRIM(RTRIM(v_sql, CHR(10) || CHR(13) || ' '), ';');
    END IF;

    c := DBMS_SQL.OPEN_CURSOR;
    BEGIN
      DBMS_SQL.PARSE(c, v_sql, DBMS_SQL.NATIVE);   -- PARSE only, never EXECUTE
      p_status := 'OK';
    EXCEPTION WHEN OTHERS THEN
      p_status  := 'ERROR';
      p_message := SUBSTR(SQLERRM, 1, 1000);
    END;
    DBMS_SQL.CLOSE_CURSOR(c);
  EXCEPTION WHEN OTHERS THEN
    IF c IS NOT NULL AND DBMS_SQL.IS_OPEN(c) THEN DBMS_SQL.CLOSE_CURSOR(c); END IF;
    p_status  := 'ERROR';
    p_message := SUBSTR(SQLERRM, 1, 1000);
  END validate_code;
END pllint_pkg;
/

-- STEP 2/7 (a): the exclusion list (objects that must never be listed)
--           PATTERN is a LIKE pattern, "\" is the escape: 'SECRET\_%' hides SECRET_* (an
--           unescaped "_" matches any character). Example:
--             INSERT INTO pllint_schema_exclude (pattern) VALUES ('SALARY\_%');  COMMIT;
BEGIN
  EXECUTE IMMEDIATE 'CREATE TABLE pllint_schema_exclude (pattern VARCHAR2(128) NOT NULL)';
EXCEPTION WHEN OTHERS THEN
  IF SQLCODE != -955 THEN RAISE; END IF;            -- ORA-00955: the table already exists: normal
END;
/

-- STEP 2/7 (b): the package that describes THIS schema (reads its dictionary, writes JSON)
CREATE OR REPLACE PACKAGE pllint_schema_pkg AUTHID DEFINER AS
  -- Writes, with APEX_JSON, the description of one table or view of this schema.
  -- p_status: 200 = written, 400 = not a valid name, 404 = unknown or excluded (nothing written)
  PROCEDURE write_table(p_name IN VARCHAR2, p_status OUT NUMBER);

  -- Writes, with APEX_JSON, the names of the tables and views of this schema, without the excluded ones:
  -- { "tables": [ { "n": "NAME", "t": "T" (table) or "V" (view) } ] }.  p_status: always 200
  PROCEDURE write_tables(p_status OUT NUMBER);
END pllint_schema_pkg;
/

CREATE OR REPLACE PACKAGE BODY pllint_schema_pkg AS
  c_max_columns CONSTANT PLS_INTEGER := 1000;
  c_max_indexes CONSTANT PLS_INTEGER := 100;
  c_max_tables  CONSTANT PLS_INTEGER := 5000;

  TYPE t_comments IS TABLE OF VARCHAR2(4000) INDEX BY VARCHAR2(128);

  FUNCTION is_excluded(p_table IN VARCHAR2) RETURN BOOLEAN IS
    n NUMBER;
  BEGIN
    SELECT COUNT(*) INTO n
      FROM pllint_schema_exclude
     WHERE p_table LIKE UPPER(pattern) ESCAPE '\';
    RETURN n > 0;
  END is_excluded;

  PROCEDURE write_table(p_name IN VARCHAR2, p_status OUT NUMBER) IS
    v_table    user_objects.object_name%TYPE;
    v_type     user_objects.object_type%TYPE;
    v_count    PLS_INTEGER := 0;
    v_trg      PLS_INTEGER := 0;
    v_comments t_comments;
  BEGIN
    p_status := 200;

    IF p_name IS NULL OR NOT REGEXP_LIKE(p_name, '^[A-Za-z][A-Za-z0-9_$#]{0,127}$') THEN
      p_status := 400;
      RETURN;
    END IF;

    BEGIN
      SELECT object_name, object_type INTO v_table, v_type
        FROM user_objects
       WHERE object_name = UPPER(p_name)
         AND object_type IN ('TABLE', 'VIEW')
         AND ROWNUM = 1;
    EXCEPTION WHEN NO_DATA_FOUND THEN
      p_status := 404;
      RETURN;
    END;

    IF is_excluded(v_table) THEN
      p_status := 404;                               -- an excluded object looks like an unknown one
      RETURN;
    END IF;

    FOR cm IN (SELECT column_name, comments
                 FROM user_col_comments
                WHERE table_name = v_table AND comments IS NOT NULL) LOOP
      v_comments(cm.column_name) := SUBSTR(cm.comments, 1, 200);
    END LOOP;

    APEX_JSON.OPEN_OBJECT;
    APEX_JSON.WRITE('table', v_table);
    APEX_JSON.WRITE('type',  v_type);

    -- tr: an enabled trigger can fill columns on INSERT (before each row, or compound). Tables only: a view has none to rely on.
    IF v_type = 'TABLE' THEN
      SELECT COUNT(*) INTO v_trg
        FROM user_triggers
       WHERE table_name = v_table
         AND status = 'ENABLED'
         AND triggering_event LIKE '%INSERT%'
         AND trigger_type IN ('BEFORE EACH ROW', 'COMPOUND');
      IF v_trg > 0 THEN APEX_JSON.WRITE('tr', TRUE); ELSE APEX_JSON.WRITE('tr', FALSE); END IF;
    END IF;

    -- Columns: n name, t type, l length, u 'B'(ytes) / 'C'(haracters), p precision, s scale,
    --          nn NOT NULL, d has a default, i identity, v virtual, c comment
    APEX_JSON.OPEN_ARRAY('columns');
    FOR c IN (SELECT column_name, data_type, char_length, char_used, data_precision, data_scale,
                     nullable, default_length, identity_column, virtual_column
                FROM user_tab_cols
               WHERE table_name = v_table AND hidden_column = 'NO'
               ORDER BY column_id) LOOP
      EXIT WHEN v_count >= c_max_columns;
      v_count := v_count + 1;
      APEX_JSON.OPEN_OBJECT;
      APEX_JSON.WRITE('n', c.column_name);
      APEX_JSON.WRITE('t', c.data_type);
      IF c.data_type IN ('VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR') THEN
        APEX_JSON.WRITE('l', c.char_length);
        IF c.char_used IS NOT NULL THEN APEX_JSON.WRITE('u', c.char_used); END IF;
      END IF;
      IF c.data_precision IS NOT NULL THEN APEX_JSON.WRITE('p', c.data_precision); END IF;
      IF c.data_scale     IS NOT NULL THEN APEX_JSON.WRITE('s', c.data_scale);     END IF;
      IF c.nullable = 'N'                  THEN APEX_JSON.WRITE('nn', TRUE); END IF;
      IF NVL(c.default_length, 0) > 0      THEN APEX_JSON.WRITE('d',  TRUE); END IF;
      IF c.identity_column = 'YES'         THEN APEX_JSON.WRITE('i',  TRUE); END IF;
      IF c.virtual_column  = 'YES'         THEN APEX_JSON.WRITE('v',  TRUE); END IF;
      IF v_comments.EXISTS(c.column_name)  THEN APEX_JSON.WRITE('c', v_comments(c.column_name)); END IF;
      APEX_JSON.CLOSE_OBJECT;
    END LOOP;
    APEX_JSON.CLOSE_ARRAY;

    -- Indexes that the optimizer can use (usable and visible): n name, u unique, cols the columns in
    -- order, fb the expressions of a function-based index (the "columns" of such an index are internal)
    APEX_JSON.OPEN_ARRAY('indexes');
    IF v_type = 'TABLE' THEN
      v_count := 0;
      FOR ix IN (SELECT index_name, uniqueness, index_type
                   FROM user_indexes
                  WHERE table_name = v_table
                    AND index_type <> 'LOB'
                    AND status <> 'UNUSABLE'
                    AND visibility = 'VISIBLE'
                  ORDER BY index_name) LOOP
        EXIT WHEN v_count >= c_max_indexes;
        v_count := v_count + 1;
        APEX_JSON.OPEN_OBJECT;
        APEX_JSON.WRITE('n', ix.index_name);
        IF ix.uniqueness = 'UNIQUE' THEN APEX_JSON.WRITE('u', TRUE); ELSE APEX_JSON.WRITE('u', FALSE); END IF;
        APEX_JSON.OPEN_ARRAY('cols');
        FOR ic IN (SELECT column_name
                     FROM user_ind_columns
                    WHERE index_name = ix.index_name AND table_name = v_table
                    ORDER BY column_position) LOOP
          APEX_JSON.WRITE(ic.column_name);
        END LOOP;
        APEX_JSON.CLOSE_ARRAY;
        IF ix.index_type LIKE 'FUNCTION-BASED%' THEN
          APEX_JSON.OPEN_ARRAY('fb');
          FOR ex IN (SELECT column_expression
                       FROM user_ind_expressions
                      WHERE index_name = ix.index_name AND table_name = v_table
                      ORDER BY column_position) LOOP
            BEGIN
              APEX_JSON.WRITE(SUBSTR(ex.column_expression, 1, 200));   -- a LONG: PL/SQL reads it as text
            EXCEPTION WHEN OTHERS THEN
              NULL;                                                    -- an expression too long to read: skipped
            END;
          END LOOP;
          APEX_JSON.CLOSE_ARRAY;
        END IF;
        APEX_JSON.CLOSE_OBJECT;
      END LOOP;
    END IF;
    APEX_JSON.CLOSE_ARRAY;

    APEX_JSON.CLOSE_OBJECT;
  END write_table;

  PROCEDURE write_tables(p_status OUT NUMBER) IS
    v_count PLS_INTEGER := 0;
  BEGIN
    p_status := 200;
    APEX_JSON.OPEN_OBJECT;
    APEX_JSON.OPEN_ARRAY('tables');
    FOR t IN (SELECT o.object_name, o.object_type
                FROM user_objects o
               WHERE o.object_type IN ('TABLE', 'VIEW')
                 AND o.object_name NOT LIKE 'BIN$%'                       -- the recycle bin
                 AND o.object_name NOT LIKE 'PLLINT\_%' ESCAPE '\'        -- PLLint's own objects
                 AND NOT EXISTS (SELECT 1
                                   FROM pllint_schema_exclude e
                                  WHERE o.object_name LIKE UPPER(e.pattern) ESCAPE '\')
               ORDER BY o.object_name) LOOP
      EXIT WHEN v_count >= c_max_tables;
      v_count := v_count + 1;
      APEX_JSON.OPEN_OBJECT;
      APEX_JSON.WRITE('n', t.object_name);
      APEX_JSON.WRITE('t', CASE t.object_type WHEN 'VIEW' THEN 'V' ELSE 'T' END);
      APEX_JSON.CLOSE_OBJECT;
    END LOOP;
    APEX_JSON.CLOSE_ARRAY;
    APEX_JSON.CLOSE_OBJECT;
  END write_tables;
END pllint_schema_pkg;
/

-- STEP 3/7: REST module "guard": POST /guard/validate and, unless c_expose_schema is FALSE, the structure of the schema
DECLARE
  c_expose_schema CONSTANT BOOLEAN := TRUE;   -- FALSE: the structure of the schema is NOT exposed (no table / column completion)
BEGIN
  BEGIN
    ORDS.DELETE_MODULE(p_module_name => 'guard');   -- start from a clean module when re-running
  EXCEPTION WHEN OTHERS THEN
    NULL;                                            -- it did not exist yet: normal
  END;

  ORDS.DEFINE_MODULE(
    p_module_name    => 'guard',
    p_base_path      => '/guard/',
    p_items_per_page => 0);

  ORDS.DEFINE_TEMPLATE(
    p_module_name => 'guard',
    p_pattern     => 'validate');

  ORDS.DEFINE_HANDLER(
    p_module_name => 'guard',
    p_pattern     => 'validate',
    p_method      => 'POST',
    p_source_type => ORDS.source_type_plsql,
    p_source      => q'[
DECLARE
  v_code    CLOB := JSON_VALUE(:body_text, '$.code' RETURNING CLOB);
  v_status  VARCHAR2(20);
  v_message VARCHAR2(1000);
BEGIN
  pllint_pkg.validate_code(v_code, v_status, v_message);
  APEX_JSON.OPEN_OBJECT;
  APEX_JSON.WRITE('status',  v_status);
  APEX_JSON.WRITE('message', v_message);
  APEX_JSON.CLOSE_OBJECT;
END;]');

  IF c_expose_schema THEN
    ORDS.DEFINE_TEMPLATE(
      p_module_name => 'guard',
      p_pattern     => 'schema/columns/:table_name');

    ORDS.DEFINE_HANDLER(
      p_module_name => 'guard',
      p_pattern     => 'schema/columns/:table_name',
      p_method      => 'GET',
      p_source_type => ORDS.source_type_plsql,
      p_source      => q'[
DECLARE
  v_status NUMBER;
BEGIN
  pllint_schema_pkg.write_table(:table_name, v_status);
  IF v_status <> 200 THEN
    APEX_JSON.OPEN_OBJECT;
    APEX_JSON.WRITE('error', CASE v_status WHEN 400 THEN 'bad-name' ELSE 'not-found' END);
    APEX_JSON.CLOSE_OBJECT;
  END IF;
  :status_code := v_status;
END;]');

    ORDS.DEFINE_TEMPLATE(
      p_module_name => 'guard',
      p_pattern     => 'schema/tables');

    ORDS.DEFINE_HANDLER(
      p_module_name => 'guard',
      p_pattern     => 'schema/tables',
      p_method      => 'GET',
      p_source_type => ORDS.source_type_plsql,
      p_source      => q'[
DECLARE
  v_status NUMBER;
BEGIN
  pllint_schema_pkg.write_tables(v_status);
  :status_code := v_status;
END;]');
  END IF;
  COMMIT;
END;
/

-- STEP 4/7: protect the module (role + privilege)
--           Without this, anyone could call the endpoint.
BEGIN
  BEGIN
    ORDS.CREATE_ROLE(p_role_name => 'pllint_role');
  EXCEPTION WHEN OTHERS THEN
    NULL;                                            -- the role already exists: normal
  END;

  ORDS.DEFINE_PRIVILEGE(
    p_privilege_name => 'pllint_priv',
    p_roles          => owa.vc_arr('pllint_role'),
    p_patterns       => owa.vc_arr('/guard/*'),
    p_modules        => owa.vc_arr('guard'),
    p_label          => 'PLLint',
    p_description    => 'Access to the PLLint validator');
  COMMIT;
END;
/

-- Safety check: is the module really protected?
-- If not, the module is DELETED rather than left open to everyone.
DECLARE
  n NUMBER;
BEGIN
  BEGIN
    EXECUTE IMMEDIATE
      'SELECT COUNT(*) FROM user_ords_privilege_modules ' ||
      'WHERE privilege_name = ''pllint_priv'' AND module_name = ''guard'''
      INTO n;
  EXCEPTION WHEN OTHERS THEN
    RETURN;   -- check not possible here: the curl test at the bottom of this file is then mandatory
  END;

  IF n = 0 THEN
    ORDS.DELETE_MODULE(p_module_name => 'guard');
    COMMIT;
    RAISE_APPLICATION_ERROR(-20001,
      'The guard module was not protected: it has been deleted. Re-run the script; if it persists, do not use it.');
  END IF;
END;
/

-- STEP 5/7: the team's OAuth2 client (a single one, created once)
--           One key per person: see new_key.sql
DECLARE
  c_name CONSTANT VARCHAR2(100) := 'pllint_team';
  n      NUMBER;
BEGIN
  SELECT COUNT(*) INTO n FROM user_ords_clients WHERE name = c_name;
  IF n = 0 THEN
    OAUTH.CREATE_CLIENT(
      p_name            => c_name,
      p_grant_type      => 'client_credentials',
      p_owner           => 'PLLint',
      p_description     => 'PLLint key shared by the team',
      p_support_email   => 'pllint@example.com',
      p_privilege_names => 'pllint_priv');
    OAUTH.GRANT_CLIENT_ROLE(
      p_client_name => c_name,
      p_role_name   => 'pllint_role');
    COMMIT;
  END IF;
END;
/

-- STEP 6/7: self-tests (the package, then the schema). A failed test RAISES AN ERROR
-- (SQL Scripts does not display DBMS_OUTPUT: a failure must show up as an error).
DECLARE
  v_status  VARCHAR2(20);
  v_message VARCHAR2(1000);
  v_failures VARCHAR2(1000);
  PROCEDURE check_case(p_name VARCHAR2, p_code CLOB, p_expected VARCHAR2) IS
  BEGIN
    pllint_pkg.validate_code(p_code, v_status, v_message);
    IF v_status <> p_expected THEN
      v_failures := SUBSTR(v_failures || p_name || ' (expected ' || p_expected || ', got ' || v_status ||
                           CASE WHEN v_message IS NOT NULL THEN ': ' || v_message END || '); ', 1, 1000);
    END IF;
  END;
BEGIN
  check_case('correct code',        'BEGIN NULL; END;',                           'OK');
  check_case('accented characters', 'BEGIN NULL; -- caf' || TO_CHAR(UNISTR('\00E9')) || CHR(10) || 'END;', 'OK');
  check_case('unknown object',      'BEGIN zzz_pllint_unknown; END;',          'ERROR');
  check_case('DDL refused',         'DR' || 'OP TABLE table_that_does_not_exist', 'SKIPPED');   -- in two pieces on purpose: the script runner of APEX labels a statement from the words it finds
  IF v_failures IS NOT NULL THEN
    RAISE_APPLICATION_ERROR(-20004, 'PLLint self-test failed: ' || v_failures);
  END IF;
END;
/

DECLARE
  v_name   user_objects.object_name%TYPE;
  v_status NUMBER;
  v_json   CLOB;
  n        NUMBER;
BEGIN
  -- 0) the list of tables is valid JSON with a "tables" array (it may be empty)
  APEX_JSON.INITIALIZE_CLOB_OUTPUT;
  pllint_schema_pkg.write_tables(v_status);
  v_json := APEX_JSON.GET_CLOB_OUTPUT;
  SELECT COUNT(*) INTO n FROM dual WHERE JSON_EXISTS(v_json, '$.tables');
  APEX_JSON.FREE_OUTPUT;
  IF v_status <> 200 OR n = 0 THEN
    RAISE_APPLICATION_ERROR(-20014, 'PLLint schema self-test failed: the list of tables is not valid JSON with a "tables" array.');
  END IF;

  BEGIN
    SELECT object_name INTO v_name
      FROM user_objects
     WHERE object_type = 'TABLE' AND object_name NOT LIKE 'PLLINT%'
       AND REGEXP_LIKE(object_name, '^[A-Z][A-Z0-9_$#]*$')      -- a plain name: an odd one would be refused (400) and fail the test for nothing
       AND ROWNUM = 1;
  EXCEPTION WHEN NO_DATA_FOUND THEN
    RETURN;                                          -- no such table in this schema: nothing to describe
  END;

  -- 1) an existing table is described (unless a pattern of PLLINT_SCHEMA_EXCLUDE hides it)
  APEX_JSON.INITIALIZE_CLOB_OUTPUT;
  pllint_schema_pkg.write_table(v_name, v_status);
  v_json := APEX_JSON.GET_CLOB_OUTPUT;               -- read it BEFORE freeing the output
  IF v_status = 200 THEN
    SELECT COUNT(*) INTO n FROM dual WHERE JSON_EXISTS(v_json, '$.columns[0]');
    IF n = 0 OR JSON_VALUE(v_json, '$.table') IS NULL THEN
      APEX_JSON.FREE_OUTPUT;
      RAISE_APPLICATION_ERROR(-20012, 'PLLint schema self-test failed: the description of ' || v_name || ' is not valid JSON with columns.');
    END IF;
  ELSIF v_status <> 404 THEN
    APEX_JSON.FREE_OUTPUT;
    RAISE_APPLICATION_ERROR(-20012, 'PLLint schema self-test failed on ' || v_name || ' (status ' || v_status || ').');
  END IF;
  APEX_JSON.FREE_OUTPUT;

  -- 2) a bad name is refused, and nothing is looked up with it
  APEX_JSON.INITIALIZE_CLOB_OUTPUT;
  pllint_schema_pkg.write_table('bad name; x', v_status);
  APEX_JSON.FREE_OUTPUT;
  IF v_status <> 400 THEN
    RAISE_APPLICATION_ERROR(-20013, 'PLLint schema self-test failed: a bad name was not refused (status ' || v_status || ').');
  END IF;
END;
/

-- STEP 7/7: views PLLINT_ALIAS and PLLINT_KEYS, to get the keys with a simple query:
--               SELECT client, pllint_key FROM pllint_keys;
--   One row per "pllint_*" OAuth client (the team key, and those created by new_key.sql).
--   WARNING: PLLINT_KEYS contains the keys' secrets, like the ORDS view USER_ORDS_CLIENTS.
--   NEVER grant any privilege on it to another schema (this script grants nothing).
--
--   The key carries your ORDS ALIAS (the "rest" of /ords/rest/) when the database can read it, and your
--   SCHEMA NAME (ORDS' default alias) as a first guess: the extension verifies them against your server. The fragile part (reading the ORDS dictionary) is isolated
--   in the small view PLLINT_ALIAS. To see what your database gives:
--               SELECT * FROM pllint_alias;
--   If it is empty, the extension asks once for the address of one of your REST services: no harm done.
BEGIN
  BEGIN
    EXECUTE IMMEDIATE q'~
CREATE OR REPLACE VIEW pllint_alias AS
SELECT CAST(MAX(CASE WHEN REGEXP_LIKE(url_mapping_pattern, '^[A-Za-z0-9_.-]+$')
                     THEN url_mapping_pattern END) AS VARCHAR2(100)) AS alias
FROM   user_ords_schemas~';
  EXCEPTION WHEN OTHERS THEN
    -- the ORDS dictionary is not readable here: a view with no alias
    EXECUTE IMMEDIATE q'~
CREATE OR REPLACE VIEW pllint_alias AS
SELECT CAST(NULL AS VARCHAR2(100)) AS alias FROM dual~';
  END;

  EXECUTE IMMEDIATE q'~
CREATE OR REPLACE VIEW pllint_keys AS
SELECT c.name AS client,
       'pll1.' || REPLACE(REPLACE(UTL_RAW.CAST_TO_VARCHAR2(UTL_ENCODE.BASE64_ENCODE(UTL_RAW.CAST_TO_RAW(
         JSON_OBJECT('i' VALUE c.client_id, 's' VALUE c.client_secret, 'a' VALUE a.alias,
                     'n' VALUE LOWER(SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'))
                     ABSENT ON NULL)))), CHR(10)), CHR(13)) AS pllint_key
FROM   user_ords_clients c
CROSS JOIN pllint_alias a
WHERE  c.name LIKE 'pllint\_%' ESCAPE '\'~';
END;
/

-- WHAT TO DO NEXT
--
--   1. In SQL Commands:   SELECT client, pllint_key FROM pllint_keys;
--
--   2. SECURITY TEST (do it, it takes ten seconds). Without any key, this call MUST answer 401:
--        curl -i -X POST '<address of your REST services>/guard/validate' \
--             -H 'Content-Type: application/json' -d '{"code":"BEGIN NULL; END;"}'
--      If it answers 200, do NOT use the module.
--
--   3. In the options of the extension, "Test connection" must say that column completion and the list of
--      tables are ready (unless you set c_expose_schema to FALSE).
--
--   FALLBACK if the view could not be created (ORA-00942 on the SELECT above). Remove the "--" in
--   front of the lines, replace 'rest' by your ORDS alias (the "rest" of /ords/rest/), and optionally
--   add the full address of your REST services (then the extension asks for nothing):
--
-- SELECT 'pll1.' || REPLACE(REPLACE(UTL_RAW.CAST_TO_VARCHAR2(UTL_ENCODE.BASE64_ENCODE(UTL_RAW.CAST_TO_RAW(
--          JSON_OBJECT('i' VALUE client_id, 's' VALUE client_secret, 'a' VALUE 'rest',
--                      'u' VALUE 'https://my-server.example.com/ords/rest' ABSENT ON NULL)))),
--          CHR(10)), CHR(13)) AS pllint_key
-- FROM   user_ords_clients WHERE name = 'pllint_team';
