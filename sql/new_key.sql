-- ============================================================================
-- PLLint: create ONE person's key (or issue it again) without touching the others.
-- Prerequisite: install.sql already run, in the same schema.
-- Run one statement at a time in SQL Commands (or the whole file in SQL Scripts).
-- Not run on every version: try it on a test client first.
-- ============================================================================

-- ---- 1) Create the person's client (change the name)
DECLARE
  c_person CONSTANT VARCHAR2(60) := 'first.last';
  v_name   VARCHAR2(100);
  n        NUMBER;
BEGIN
  v_name := 'pllint_' || REGEXP_REPLACE(LOWER(c_person), '[^a-z0-9_]', '_');
  SELECT COUNT(*) INTO n FROM user_ords_clients WHERE name = v_name;
  IF n = 0 THEN
    OAUTH.CREATE_CLIENT(
      p_name            => v_name,
      p_grant_type      => 'client_credentials',
      p_owner           => 'PLLint',
      p_description     => 'PLLint key of ' || c_person,
      p_support_email   => 'pllint@example.com',
      p_privilege_names => 'pllint_priv');
    OAUTH.GRANT_CLIENT_ROLE(p_client_name => v_name, p_role_name => 'pllint_role');
    COMMIT;
  END IF;
END;
/

-- ---- 2) Show the key (in SQL Commands). The client name is "pllint_" + the name above,
--         lower-cased, with every character other than a-z, 0-9 and _ replaced by "_".
--
-- SELECT client, pllint_key FROM pllint_keys WHERE client = 'pllint_first_last';
--
-- Send it through a private channel (not a ticket, not a shared chat).

-- ---- 3) REVOKE a person's key (departure, lost or exposed key)
-- The other people are not affected.
-- BEGIN
--   OAUTH.DELETE_CLIENT(p_name => 'pllint_first_last');
--   COMMIT;
-- END;
-- /
-- Team key rotation: same principle with the client "pllint_team"; then re-run step 4 of
-- install.sql. Everyone pastes the new key.
