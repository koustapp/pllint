const KEY = window.PllintKey;
const el = (id) => document.getElementById(id);
let tab = null;

function say(text, kind) {
  el("message").textContent = text;
  el("message").className = kind || "";
}

function show(connect) {
  el("connect").hidden = !connect;
  el("ready").hidden = connect;
}

function originOf(url) {
  try { const x = new URL(url); return KEY.validateBaseUrl(x.origin) ? x.origin : null; } catch (e) { return null; }
}

// The address could not be worked out: ask for one REST address instead of guessing
async function askForAddress(message) {
  const { key } = await chrome.storage.local.get("key");
  show(true);
  if (key && !el("key").value) el("key").value = key;      // one click on Connect is then enough
  el("addressRow").hidden = false;
  say(message, "error");
}

// okPrefix only decorates a SUCCESS ("Connected ✓ — ..."): a failure must never start with a green tick
function runTest(okPrefix) {
  okPrefix = okPrefix || "";
  say("Testing the connection…");
  chrome.runtime.sendMessage({ type: "pllint-test" }, (reply) => {
    if (chrome.runtime.lastError) return say(chrome.runtime.lastError.message, "error");
    if (reply && reply.ok) {
      say(okPrefix + "Connection OK ✓" + (reply.repaired ? " (address found: " + reply.repaired + ")" : "") + PllintKey.schemaNote(reply.schema, reply.tables), "ok");
      el("reloadBtn").hidden = false;                // the page must be reloaded to load PLLint in it
    } else if (reply && /Server not found|HTTP (404|405)/.test(reply.error || "")) {
      askForAddress("I could not find your REST address from this page. Paste the address of one of your REST services below, then click Connect.");
    } else {
      say("Failed: " + ((reply && reply.error) || "no reply"), "error");
    }
  });
}

async function connect(keyText) {
  const plan = KEY.connectionPlan(tab && tab.url, keyText, el("address").value.trim() || null);
  if (plan.error === "invalid-key") return say("Invalid key: it must start with pll1. and be copied in full.", "error");
  if (plan.error === "not-an-apex-page") return say("Open your APEX page (https) in this tab, then click the PLLint icon.", "error");
  if (plan.error === "bad-address") {
    el("addressRow").hidden = false;
    return say("That address was not understood. Use the full address, for example https://my-server.example.com/ords/my_alias/guard/validate", "error");
  }
  if (plan.error) return askForAddress("Could not work out the server address from this page.");

  // Save first: Chrome's permission prompt may close this popup, so nothing may depend on it staying open.
  // The service worker activates PLLint on its own as soon as the permission is granted.
  await chrome.storage.local.set({ key: plan.key, server: plan.base, serverHint: plan.hint });
  say("Allow PLLint on " + plan.origin + " in the Chrome prompt…");
  let granted = false;
  try { granted = await chrome.permissions.request({ origins: [plan.pattern] }); } catch (e) { granted = false; }
  if (!granted) {
    await chrome.storage.local.remove(["key", "server", "serverHint"]);     // do not leave a half-configured state
    return say("Permission refused: PLLint cannot work on " + plan.origin + ".", "error");
  }

  show(false);
  runTest("Connected ✓ — ");
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = tab && tab.url ? originOf(tab.url) : null;
  el("site").textContent = origin ? "This page: " + origin : "";

  const stored = await chrome.storage.local.get(["key", "server"]);
  const d = stored.key ? KEY.decodeKey(stored.key) : null;
  const server = stored.server ? KEY.validateBaseUrl(stored.server) : (d && d.baseUrl ? KEY.validateBaseUrl(d.baseUrl) : null);

  // A saved key is not enough: Chrome must also have granted the site (the prompt may have been closed or refused)
  let allowed = false;
  if (d && server) {
    try { allowed = await chrome.permissions.contains({ origins: [server.pattern] }); } catch (e) { allowed = false; }
  }

  if (d && server && !allowed) {
    show(true);
    el("key").value = stored.key;
    say("PLLint is not allowed on " + server.origin + " yet: click Connect to allow it.");
  } else if (d && server) {
    show(false);
    if (origin && server.origin === origin) say("PLLint is set up for this site.", "ok");
    else if (origin) say("PLLint is set up for " + server.origin + ", not for this page.");
    else say("PLLint is set up for " + server.origin + ".");
    if (origin && server.origin !== origin) {
      el("changeKey").textContent = "Use this site instead (paste the key again)";
    }
  } else {
    show(true);
    if (!origin) say("Open your APEX page (https) in this tab, then click the PLLint icon.");
  }
}

el("connectBtn").addEventListener("click", () => connect(el("key").value));
el("testBtn").addEventListener("click", () => runTest());
el("reloadBtn").addEventListener("click", () => { if (tab) chrome.tabs.reload(tab.id); window.close(); });
el("changeKey").addEventListener("click", () => { show(true); say(""); });
el("optionsLink").addEventListener("click", () => chrome.runtime.openOptionsPage());

init();
