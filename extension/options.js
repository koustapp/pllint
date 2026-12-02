const R = window.PllintRules;

// Show the installed version (helps to be sure the latest zip is the one that is loaded)
try { document.querySelector('h1').textContent += ' (v' + chrome.runtime.getManifest().version + ')'; } catch (e) { /* not available */ }

const keyField = document.getElementById("key");
const serverField = document.getElementById("server");
const serverBlock = document.getElementById("serverBlock");
const aliasHint = document.getElementById("aliasHint");
const keyStatus = document.getElementById("keyStatus");
const instanceBlock = document.getElementById("instance");
const instanceUrl = document.getElementById("instanceUrl");

function keyMessage(text, isError) {
  keyStatus.textContent = " " + text;
  keyStatus.className = isError ? "error" : "";
}

// Effective server: the key's, otherwise the one deduced from the pasted address.
// Returns { base, origin, pattern } or null.
function currentServer(d) {
  if (!d) return null;
  if (d.baseUrl) return PllintKey.validateBaseUrl(d.baseUrl);
  const base = PllintKey.deduceBase(serverField.value, d.alias);
  return base ? PllintKey.validateBaseUrl(base) : null;
}

function refresh() {
  const d = PllintKey.decodeKey(keyField.value);
  serverBlock.hidden = !(d && !d.baseUrl);
  aliasHint.textContent = d && !d.baseUrl && !d.alias
    ? " (Your key does not contain the alias either: paste the address of one of your REST services instead, for example https://host/ords/alias.)"
    : "";
  const s = currentServer(d);
  instanceBlock.hidden = !s;
  instanceUrl.textContent = s ? s.base : "";
  return { d, s };
}

async function loadKey() {
  const v = await chrome.storage.local.get(["key", "server"]);
  if (v.key) {
    keyField.value = v.key;
    serverField.value = v.server || "";
    const { d } = refresh();
    if (!d) keyMessage("Invalid key.", true);
  }
}

keyField.addEventListener("input", refresh);
serverField.addEventListener("input", refresh);

document.getElementById("saveKey").addEventListener("click", async () => {
  const raw = keyField.value.trim();
  if (raw === "") {
    await chrome.storage.local.remove(["key", "server", "serverHint"]);
    refresh();
    return keyMessage("Key removed: PLLint is disabled.");
  }
  const { d, s } = refresh();
  if (!d) return keyMessage("Invalid key: it must start with pll1. and be copied in full.", true);
  if (!s) {
    return keyMessage(d.baseUrl
      ? "The server address contained in the key is invalid (https is required)."
      : "Server address missing or not understood: paste the address of a page of your APEX (https).", true);
  }

  // Site permission (must be requested directly after the click)
  let granted = false;
  try { granted = await chrome.permissions.request({ origins: [s.pattern] }); } catch (e) { granted = false; }
  if (!granted) return keyMessage("Permission refused: PLLint cannot work on " + s.origin + ".", true);

  await chrome.storage.local.set({ key: raw.replace(/\s+/g, ""), server: s.base });
  // Keep what was pasted: if the deduced address turns out wrong, "Test connection" searches from it
  if (serverField.value.trim()) await chrome.storage.local.set({ serverHint: serverField.value.trim() });
  else await chrome.storage.local.remove("serverHint");
  runTest("Key saved ✓ — ");      // verify right away: a wrong address is found now, not at the first use
});

// Runs the connection test (which also searches the right address when the deduced one is wrong)
function runTest(prefix) {
  prefix = prefix || "";
  keyMessage(prefix + "Testing the connection…");
  chrome.runtime.sendMessage({ type: "pllint-test" }, (reply) => {
    if (chrome.runtime.lastError) return keyMessage(prefix + chrome.runtime.lastError.message, true);
    if (reply && reply.ok && reply.repaired) {
      instanceBlock.hidden = false;
      instanceUrl.textContent = reply.repaired;
      keyMessage(prefix + "Connection OK ✓ — the server address was wrong, PLLint found and saved " + reply.repaired + PllintKey.schemaNote(reply.schema, reply.tables));
    } else if (reply && reply.ok) {
      keyMessage(prefix + "Connection OK ✓" + (prefix ? " — reload your APEX page to activate PLLint." : "") + PllintKey.schemaNote(reply.schema, reply.tables));
    } else {
      keyMessage(prefix + "Failed: " + ((reply && reply.error) || "no reply"), true);
    }
  });
}

document.getElementById("test").addEventListener("click", () => runTest());

loadKey();

const LEVELS = [
  ["off", "Disabled"],
  ["info", "Info (blue)"],
  ["warning", "Warning (orange)"],
  ["error", "Error (red, blocks the button)"]
];
const LEVEL_NAME = { info: "Info", warning: "Warning", error: "Error" };

const rulesContainer = document.getElementById("rules");
const blockingBox = document.getElementById("blockingEnabled");
const suggestBox = document.getElementById("suggestWhileTyping");
const labelsArea = document.getElementById("labels");
const status = document.getElementById("status");
const selects = [];

function build() {
  let category = null, table = null;
  for (const r of R.CATALOG) {
    if (r.category !== category) {
      category = r.category;
      const h = document.createElement("h3");
      h.textContent = category;
      rulesContainer.appendChild(h);
      table = document.createElement("table");
      rulesContainer.appendChild(table);
    }
    const tr = table.insertRow();
    const name = tr.insertCell();
    name.className = "name";
    const title = document.createElement("b");
    title.textContent = r.title;
    const desc = document.createElement("small");
    desc.textContent = r.description;
    const code = document.createElement("code");
    code.textContent = r.id;
    name.append(title, desc, code);

    const lvl = tr.insertCell();
    lvl.className = "level";
    const sel = document.createElement("select");
    sel.dataset.id = r.id;
    sel.add(new Option("Default (" + LEVEL_NAME[r.severity] + ")", "default"));
    for (const [v, l] of LEVELS) sel.add(new Option(l, v));
    sel.addEventListener("change", save);
    lvl.appendChild(sel);
    selects.push(sel);
  }
}

function show(config) {
  blockingBox.checked = config.blocking.enabled;
  suggestBox.checked = config.suggest.whileTyping;
  labelsArea.value = config.blocking.labels.join("\n");
  for (const sel of selects) {
    sel.value = config.rules[sel.dataset.id] || "default";
    sel.classList.toggle("modified", sel.value !== "default");
  }
}

async function save() {
  const raw = {
    rules: {},
    blocking: { enabled: blockingBox.checked, labels: labelsArea.value.split("\n") },
    suggest: { whileTyping: suggestBox.checked }
  };
  for (const sel of selects) {
    if (sel.value !== "default") raw.rules[sel.dataset.id] = sel.value;
  }
  const config = R.normalizeConfig(raw);
  await chrome.storage.local.set({ config });
  show(config);
  status.textContent = " Saved ✓";
}

blockingBox.addEventListener("change", save);
suggestBox.addEventListener("change", save);
labelsArea.addEventListener("change", save);
document.getElementById("reset").addEventListener("click", async () => {
  await chrome.storage.local.remove("config");
  show(R.normalizeConfig(null));
  status.textContent = " Reset ✓";
});

const shareStatus = document.getElementById("shareStatus");
function shareMessage(text, isError) { shareStatus.textContent = " " + text; shareStatus.className = isError ? "error" : ""; }

document.getElementById("export").addEventListener("click", async () => {
  const { config } = await chrome.storage.local.get("config");
  const blob = new Blob([R.serializeConfig(config)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "pllint-settings.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  shareMessage("Exported ✓");
});

document.getElementById("importBtn").addEventListener("click", () => document.getElementById("importFile").click());

document.getElementById("importFile").addEventListener("change", (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onerror = () => shareMessage("Could not read this file.", true);
  reader.onload = async () => {
    const result = R.parseConfigFile(reader.result);
    if (result.error) return shareMessage(result.error, true);          // nothing is changed on error
    await chrome.storage.local.set({ config: result.config });
    show(result.config);
    const n = Object.keys(result.config.rules).length;
    shareMessage("Imported ✓ — " + n + " rule setting" + (n === 1 ? "" : "s") +
                 (result.ignored ? " (" + result.ignored + " unknown or invalid ignored)" : ""));
  };
  reader.readAsText(file);
  ev.target.value = "";                                                  // allows importing the same file again
});

build();
chrome.storage.local.get("config").then(v => show(R.normalizeConfig(v.config)));
