// Relay (isolated world) between page.js (page world) and the service worker.
// page.js and rules.js are injected into the page by background.js (world: MAIN).

function sendConfig() {
  try {
    chrome.storage.local.get('config').then(({ config }) =>
      window.postMessage({ type: 'pllint-config', config: config || null }, '*'));
  } catch (e) { /* extension reloaded: reload the page */ }
}

window.addEventListener("message", (ev) => {
  if (ev.source !== window || !ev.data) return;

  if (ev.data.type === "pllint-config-request") { sendConfig(); return; }

  // Both kinds of request are answered with a "pllint-response" carrying the same id
  const relay = (message) => chrome.runtime.sendMessage(message, (reply) => {
    window.postMessage({
      type: "pllint-response",
      id: ev.data.id,
      reply: reply || { ok: false, error: chrome.runtime.lastError?.message || "no reply" }
    }, "*");
  });
  if (ev.data.type === "pllint-request") relay({ type: "pllint-validate", code: ev.data.code });
  if (ev.data.type === "pllint-schema-request") relay({ type: "pllint-schema", table: ev.data.table });
  if (ev.data.type === "pllint-schema-tables-request") relay({ type: "pllint-schema-tables" });
});

// Both scripts start in no guaranteed order: each one announces itself to the other
sendConfig();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.config) sendConfig();
});
