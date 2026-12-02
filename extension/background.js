if (typeof importScripts === 'function') importScripts('key.js');   // Chrome service worker; Firefox loads key.js through background.scripts

const SCRIPT_IDS = ['pllint-main', 'pllint-relay'];
let token = null;
let expiresAt = 0;
let tokenFor = null;          // "client_id@address" the token was obtained for

// The server is the one saved by the options page (deduced from a pasted page, or repaired by
// "Test connection"); otherwise the one contained in the key.
async function readConfig() {
  const { key, server } = await chrome.storage.local.get(["key", "server"]);
  if (!key) throw new Error("Key missing: open the PLLint options.");
  const d = PllintKey.decodeKey(key);
  if (!d) throw new Error("Invalid PLLint key: check it in the options.");
  const srv = server ? PllintKey.validateBaseUrl(server)
                     : (d.baseUrl ? PllintKey.validateBaseUrl(d.baseUrl) : null);
  if (!srv) throw new Error("Server address missing: open the PLLint options.");
  return Object.assign({}, d, { baseUrl: srv.base, origin: srv.origin, pattern: srv.pattern });
}

function requestToken(k, base) {
  return fetch(base + "/oauth/token", {
    method: "POST",
    headers: {
      "Authorization": "Basic " + btoa(k.clientId + ":" + k.clientSecret),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: "grant_type=client_credentials"
  });
}

async function getToken(force) {
  const k = await readConfig();
  const forKey = k.clientId + "@" + k.baseUrl;
  // A token obtained with another key or another server must never be reused
  if (!force && token && tokenFor === forKey && Date.now() < expiresAt - 60000) return token;

  const r = await requestToken(k, k.baseUrl);
  if (!r.ok) {
    // 404 / 405: the path is not an OAuth endpoint, so the address is wrong (a wrong key gives 401)
    const hint = (r.status === 404 || r.status === 405)
      ? " - the server address looks wrong: open the PLLint options and click Test connection" : "";
    throw new Error("Token refused (HTTP " + r.status + ") at " + k.baseUrl + "/oauth/token" + hint);
  }

  const d = await r.json();
  token = d.access_token;
  tokenFor = forKey;
  expiresAt = Date.now() + (d.expires_in || 3600) * 1000;
  return token;
}

function probe(url) {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    .then(r => r.status);
}

// HTTP 404 or 405 on the token request = the address is wrong (a wrong key would give 401).
// Probe the plausible addresses on the same site WITHOUT any credential: the guard module is protected,
// so it answers 401 at the right address (anywhere else: 404). A 401 could also come from a schema protected as a
// whole, so a path that cannot exist is probed too: it must answer 404 there. The key is never sent to a guess.
async function discoverBase(k, hint) {
  const candidates = PllintKey.candidateBases(hint || k.baseUrl, [k.alias, k.schema])
    .filter(c => c !== k.baseUrl);
  let weak = null;                                   // answered 401 but also protects everything: only if nothing better
  for (const c of candidates) {
    try {
      if ((await probe(c + "/guard/validate")) !== 401) continue;
      if ((await probe(c + "/__pllint_probe__")) === 404) return c;
      if (!weak) weak = c;
    } catch (e) { /* unreachable candidate: next */ }
  }
  return weak;
}

async function callValidate(code, t) {
  const k = await readConfig();
  return fetch(k.baseUrl + "/guard/validate", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + t,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ code })
  });
}

async function validate(code) {
  let r = await callValidate(code, await getToken(false));
  if (r.status === 401) {                       // expired or revoked token
    r = await callValidate(code, await getToken(true));
  }
  if (!r.ok) throw new Error("Validation refused (HTTP " + r.status + ")");
  return r.json();
}

// The columns of ONE table of the schema (GET /guard/schema/columns/:table_name). Answers:
//   { found: true, table }                      the description of the table
//   { found: false, installed: true }           unknown or excluded table (or a bad name)
//   { found: false, installed: false }          nothing answers like the install script at that address: not installed
const TABLE_NAME = /^[A-Za-z][A-Za-z0-9_$#]{0,127}$/;

async function callSchemaPath(path, t) {
  const k = await readConfig();
  return fetch(k.baseUrl + "/guard/schema/" + path, { headers: { "Authorization": "Bearer " + t } });
}
const callSchema = (table, t) => callSchemaPath("columns/" + encodeURIComponent(table), t);

async function schemaFor(table) {
  if (typeof table !== "string" || !TABLE_NAME.test(table)) throw new Error("Invalid table name");   // not String(table): null would pass as "null"
  let r = await callSchema(table, await getToken(false));
  if (r.status === 401) r = await callSchema(table, await getToken(true));
  if (r.status === 404 || r.status === 400) {
    let body = null;
    try { body = await r.json(); } catch (e) { /* not JSON: ORDS' own error page */ }
    return { found: false, installed: !!body && (body.error === "not-found" || body.error === "bad-name") };
  }
  if (!r.ok) throw new Error("Schema refused (HTTP " + r.status + ")");
  return { found: true, table: await r.json() };
}

// The names of the tables and views (GET /guard/schema/tables). That list never answers 404 when installed, so a 404
// means ORDS' own "not found": the script was not run (again) at that address.
//   { found: true, tables: [{ n, t }] }  |  { found: false, installed: false }
async function schemaTables() {
  let r = await callSchemaPath("tables", await getToken(false));
  if (r.status === 401) r = await callSchemaPath("tables", await getToken(true));
  if (r.status === 404) return { found: false, installed: false };
  if (!r.ok) throw new Error("Schema refused (HTTP " + r.status + ")");
  let body = null;
  try { body = await r.json(); } catch (e) { /* not JSON */ }
  return { found: true, tables: body && Array.isArray(body.tables) ? body.tables : null };
}

// 'installed' | 'missing' | 'unknown': for the connection test
async function schemaStatus() {
  try { return (await schemaFor("PLLINT_PROBE")).installed ? "installed" : "missing"; }
  catch (e) { return "unknown"; }
}
async function tablesStatus() {
  try { return (await schemaTables()).installed === false ? "missing" : "installed"; }
  catch (e) { return "unknown"; }
}

// The extension is only active on the key's site, and only if the user granted
// the permission (requested in the options page).
// One id at a time: unregistering a list fails as a whole when one of its ids is unknown, and the other would stay registered.
async function deactivate() {
  for (const id of SCRIPT_IDS) {
    try { await chrome.scripting.unregisterContentScripts({ ids: [id] }); } catch (e) { /* not registered */ }
  }
}

async function activate(pattern) {
  await deactivate();
  const scripts = [
    { id: 'pllint-main', matches: [pattern], js: ['rules.js', 'page.js'],
      world: 'MAIN', allFrames: true, runAt: 'document_idle', persistAcrossSessions: true },
    { id: 'pllint-relay', matches: [pattern], js: ['content.js'],
      world: 'ISOLATED', allFrames: true, runAt: 'document_idle', persistAcrossSessions: true }
  ];
  for (const script of scripts) {
    try { await chrome.scripting.registerContentScripts([script]); }
    catch (e) {
      if (!/Duplicate/i.test(e.message)) throw e;
      await chrome.scripting.updateContentScripts([script]);          // the browser brought back its saved copy in between: take it over
    }
  }
}

async function synchronizeNow() {
  try {
    let k = null;
    try { k = await readConfig(); } catch (e) { return await deactivate(); }   // no key / no address: inactive
    const allowed = await chrome.permissions.contains({ origins: [k.pattern] });
    await (allowed ? activate(k.pattern) : deactivate());
  } catch (e) {
    console.log("PLLint: synchronization failed", e);
  }
}

// One at a time: the install, the permission and the key change can arrive together, and two registrations of the same ids at once fail
// with "Duplicate script ID".
let synchronizing = Promise.resolve();
function synchronize() {
  synchronizing = synchronizing.then(synchronizeNow);
  return synchronizing;
}

chrome.runtime.onInstalled.addListener(synchronize);
// The user granted the site: activate right away (guarded: a missing event must never break the whole worker)
if (chrome.permissions && chrome.permissions.onAdded) chrome.permissions.onAdded.addListener(synchronize);
chrome.runtime.onStartup.addListener(synchronize);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.key || changes.server)) synchronize();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "pllint-validate") {
    validate(msg.code)
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;   // asynchronous response
  }
  if (msg.type === "pllint-schema") {
    schemaFor(msg.table)
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === "pllint-schema-tables") {
    schemaTables()
      .then(data => sendResponse({ ok: true, data }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === "pllint-test") {          // "Test connection" button of the options page
    testConnection()
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});

async function testConnection() {
  const check = async () => {
    await getToken(true);
    const data = await validate("BEGIN NULL; END;");
    if (!data || data.status !== "OK") {
      throw new Error("Unexpected server response: " + JSON.stringify(data));
    }
  };
  try {
    await check();
    return { ok: true, schema: await schemaStatus(), tables: await tablesStatus() };
  } catch (e) {
    if (!/HTTP (404|405)/.test(e.message)) throw e;
  }

  const k = await readConfig();
  const { serverHint } = await chrome.storage.local.get("serverHint");
  const found = await discoverBase(k, serverHint);
  if (!found) {
    throw new Error("Server not found at " + k.baseUrl + ", and no other plausible address answered. " +
                    "Paste the address of one of your REST services in the options.");
  }
  await chrome.storage.local.set({ server: found });
  await check();
  return { ok: true, repaired: found, schema: await schemaStatus(), tables: await tablesStatus() };
}
