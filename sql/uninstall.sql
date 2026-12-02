-- ============================================================================
-- PLLint: DATABASE-SIDE UNINSTALLATION
-- Run it in the schema where the installation was done.
-- Removes: the "pllint_*" OAuth clients, the privilege, the role, the REST module,
-- the PLLINT_KEYS and PLLINT_ALIAS views, the package.
-- The results are written with DBMS_OUTPUT (hidden in SQL Scripts): afterwards, check in
-- SQL Workshop > RESTful Services that everything is gone.
-- ============================================================================
BEGIN
  FOR c IN (SELECT name FROM user_ords_clients WHERE name LIKE 'pllint\_%' ESCAPE '\') LOOP
    BEGIN
      OAUTH.DELETE_CLIENT(p_name => c.name);
      DBMS_OUTPUT.PUT_LINE('Client removed: ' || c.name);
    EXCEPTION WHEN OTHERS THEN
      DBMS_OUTPUT.PUT_LINE('Client NOT removed (' || c.name || '): ' || SQLERRM);
    END;
  END LOOP;

  BEGIN
    ORDS.DELETE_MODULE(p_module_name => 'guard');
    DBMS_OUTPUT.PUT_LINE('Module guard removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Module NOT removed: ' || SQLERRM);
  END;

  BEGIN
    ORDS.DELETE_PRIVILEGE(p_name => 'pllint_priv');
    DBMS_OUTPUT.PUT_LINE('Privilege removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Privilege NOT removed: ' || SQLERRM);
  END;

  BEGIN
    ORDS.DELETE_ROLE(p_role_name => 'pllint_role');
    DBMS_OUTPUT.PUT_LINE('Role removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Role NOT removed: ' || SQLERRM);
  END;

  COMMIT;

  FOR v IN (SELECT 'pllint_keys' AS name FROM dual UNION ALL SELECT 'pllint_alias' FROM dual) LOOP
    BEGIN
      EXECUTE IMMEDIATE 'DROP VIEW ' || DBMS_ASSERT.SIMPLE_SQL_NAME(v.name);
      DBMS_OUTPUT.PUT_LINE('View removed: ' || v.name);
    EXCEPTION WHEN OTHERS THEN
      DBMS_OUTPUT.PUT_LINE('View NOT removed (' || v.name || ', it may not exist): ' || SQLERRM);
    END;
  END LOOP;

  BEGIN
    EXECUTE IMMEDIATE 'DROP PACKAGE pllint_pkg';
    DBMS_OUTPUT.PUT_LINE('Package removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Package NOT removed: ' || SQLERRM);
  END;

  -- the schema part (its REST templates left with the module above)
  BEGIN
    EXECUTE IMMEDIATE 'DROP PACKAGE pllint_schema_pkg';
    DBMS_OUTPUT.PUT_LINE('Schema package removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Schema package not removed (it may not exist): ' || SQLERRM);
  END;

  BEGIN
    EXECUTE IMMEDIATE 'DROP TABLE pllint_schema_exclude PURGE';
    DBMS_OUTPUT.PUT_LINE('Schema exclusion list removed.');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE('Schema exclusion list not removed (it may not exist): ' || SQLERRM);
  END;
END;
/
