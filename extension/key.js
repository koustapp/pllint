/*
 * PLLint: connection key.
 *   key = "pll1." + base64( {"i":"<client_id>","s":"<client_secret>","a":"<ORDS alias>","n":"<schema name>","u":"<ORDS address>"} )
 *   "a" (ORDS alias), "n" (schema name: ORDS' default alias) and "u" (full address) are optional.
 *   Without "u", the server address is deduced from an APEX page URL that the user pastes in the options:
 *   a database does not know its public address, the browser does.
 * The extension contains no hard-coded address.
 * Loaded by the options page and the service worker (importScripts), and tested with Node.
 * Warning: base64 is NOT encryption. The key stays a secret.
 */
(function () {
  'use strict';
  const PREFIX = 'pll1.';
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

  // Validates the ORDS address. Returns { base, origin, pattern } or null.
  //   base    : full address without trailing "/" (e.g. https://host/ords/alias)
  //   origin  : https://host[:port]
  //   pattern : Chrome permission match pattern (ports are not allowed in it): https://host/*
  function validateBaseUrl(u) {
    let x;
    try { x = new URL(u); } catch (e) { return null; }
    const local = LOCAL_HOSTS.includes(x.hostname);
    if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) return null;
    if (x.username || x.password || x.search || x.hash) return null;   // no secret or trick in the address
    return {
      base: x.origin + x.pathname.replace(/\/+$/, ''),
      origin: x.origin,
      pattern: x.protocol + '//' + x.hostname + '/*'
    };
  }

  // baseUrl and alias are optional (null)
  function encodeKey(baseUrl, clientId, clientSecret, alias) {
    const o = { i: clientId, s: clientSecret };
    if (alias) o.a = alias;
    if (baseUrl) o.u = baseUrl;
    return PREFIX + btoa(JSON.stringify(o));
  }

  // Returns { baseUrl, origin, pattern, alias, schema, clientId, clientSecret } or null if the key is invalid.
  // baseUrl / origin / pattern are null when the key does not contain the server address.
  function decodeKey(key) {
    if (typeof key !== 'string') return null;
    const c = key.replace(/\s+/g, '');            // tolerates pasted line breaks and spaces
    if (!c.startsWith(PREFIX)) return null;
    let o;
    try { o = JSON.parse(atob(c.slice(PREFIX.length))); } catch (e) { return null; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    if (typeof o.i !== 'string' || typeof o.s !== 'string' || !o.i || !o.s) return null;

    // An alias / schema name that cannot be trusted in a URL path is IGNORED (never used), the key itself stays valid
    const safeName = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(v)) ? v : null;
    const alias = safeName(o.a);     // the exact ORDS alias, when the database could read it
    const schema = safeName(o.n);    // the schema name: ORDS' default alias, a good first guess
    let url = null;
    if (o.u !== undefined && o.u !== null) {
      if (typeof o.u !== 'string') return null;
      url = validateBaseUrl(o.u);
      if (!url) return null;
    }
    return { baseUrl: url ? url.base : null, origin: url ? url.origin : null,
             pattern: url ? url.pattern : null, alias, schema, clientId: o.i, clientSecret: o.s };
  }

  // Deduces the REST services address from an address pasted by the user:
  //  - an APEX page ( https://host/ords/r/ws/app/page  or  https://host/ords/f?p=... ) + known alias
  //  - the address of one of their own REST services ( https://host/ords/alias/... )
  //  - without alias: the pasted address must already be the REST services address
  // Returns the address (no trailing "/") or null.
  function deduceBase(address, alias) {
    let x;
    try { x = new URL(String(address).trim()); } catch (e) { return null; }
    if (x.username || x.password) return null;
    if (!validateBaseUrl(x.origin)) return null;
    const seg = x.pathname.split('/').filter(Boolean);
    const marker = seg.findIndex(t => t === 'r' || t === 'f');     // <context>/r/... or <context>/f?p=
    let path;
    if (alias) {
      let context;
      if (marker >= 0) context = seg.slice(0, marker);
      else { const j = seg.indexOf(alias); context = j >= 0 ? seg.slice(0, j) : seg; }
      path = [...context, alias];
    } else {
      if (marker >= 0) return null;                                 // APEX page: without alias we cannot guess
      path = seg;
      while (path.length && ['validate', 'guard'].includes(path[path.length - 1])) path = path.slice(0, -1);
      if (path.length === 0) return null;                           // a bare site address is never the REST services address
    }
    const r = validateBaseUrl(x.origin + '/' + path.join('/'));
    return r ? r.base : null;
  }

  // Names people commonly give to the REST alias of a schema (tried after the key's own hints)
  const COMMON_ALIASES = ['rest', 'api', 'apex', 'app', 'ords', 'v1'];
  const SAFE_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

  // Every plausible REST services address for a pasted address, most likely first (at most 80).
  // aliases: what the key knows (ORDS alias, schema name), a string or an array; common names come after.
  // Used to FIND the right address: the extension probes them one by one WITHOUT any credential, and only a real
  // answer from the guard module counts. All candidates stay on the same origin as the pasted address.
  function candidateBases(address, aliases) {
    let x;
    try { x = new URL(String(address).trim()); } catch (e) { return []; }
    if (x.username || x.password || !validateBaseUrl(x.origin)) return [];
    const known = (Array.isArray(aliases) ? aliases : [aliases]).filter(a => typeof a === 'string' && SAFE_NAME.test(a));
    const seg = x.pathname.split('/').filter(Boolean);
    const marker = seg.findIndex(t => t === 'r' || t === 'f');
    const out = [];
    const add = (parts) => {
      const r = validateBaseUrl(x.origin + '/' + parts.join('/'));
      if (r && !out.includes(r.base)) out.push(r.base);
    };
    for (const a of known) { const d = deduceBase(address, a); if (d && !out.includes(d)) out.push(d); }
    // The ORDS context (before the "/r/" of an APEX page, else the first segment), then known and common aliases
    const contexts = marker >= 0 ? [seg.slice(0, marker)] : [seg.slice(0, 1), []];
    for (const ctx of contexts) {
      for (const a of [...known, ...COMMON_ALIASES]) add([...ctx, a]);
    }
    for (let k = 0; k <= Math.min(seg.length, 2); k++) {            // context depth: 0, 1 or 2 segments
      for (let j = k; j < Math.min(seg.length, k + 6); j++) {        // context + one segment taken as the alias
        add([...seg.slice(0, k), seg[j]]);
      }
      if (k > 0) add(seg.slice(0, k));                              // the context alone
    }
    return out.slice(0, 80);
  }

  // What the connection test says about column completion and the list of tables
  function schemaNote(status, tables) {
    if (status === 'installed') {
      if (tables === 'missing') return ' Column completion is ready; the list of tables needs install.sql to be run again.';
      return tables === 'installed' ? ' Column completion and the list of tables are ready.' : ' Column completion is ready.';
    }
    if (status === 'missing') return ' Column completion is not installed: run install.sql again (c_expose_schema must be TRUE).';
    return '';
  }

  // What to do when the user pastes a key while looking at an APEX page (the toolbar popup):
  // the address comes from the open page, so the user only pastes the key. When the page cannot tell
  // (SQL Workshop pages do not contain the schema alias) the user gives the address of one REST service.
  // Returns { key, base, origin, pattern, hint } or { error }.
  function connectionPlan(tabUrl, keyText, restAddress) {
    const d = decodeKey(keyText);
    if (!d) return { error: 'invalid-key' };
    let x;
    try { x = new URL(String(tabUrl)); } catch (e) { return { error: 'not-an-apex-page' }; }
    if (!validateBaseUrl(x.origin) || x.username || x.password) return { error: 'not-an-apex-page' };

    let base = null, hint = x.origin + x.pathname;                      // the page, without its query string
    if (d.baseUrl) {
      base = d.baseUrl;
    } else if (restAddress) {
      base = deduceBase(restAddress, d.alias);
      if (!base) return { error: 'bad-address' };
      try { const r = new URL(String(restAddress).trim()); hint = r.origin + r.pathname; } catch (e) { /* kept: the page */ }
    } else {
      base = deduceBase(tabUrl, d.alias) || candidateBases(tabUrl, [d.alias, d.schema])[0] || null;
    }
    const url = base ? validateBaseUrl(base) : null;
    if (!url) return { error: 'no-address' };
    return { key: String(keyText).replace(/\s+/g, ''), base: url.base, origin: url.origin,
             pattern: url.pattern, hint };
  }

  const API = { encodeKey, decodeKey, validateBaseUrl, deduceBase, candidateBases, connectionPlan, schemaNote };
  if (typeof module === 'object' && module.exports) module.exports = API;
  else globalThis.PllintKey = API;
})();
