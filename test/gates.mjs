// Gates for the self-hosted Worker's conditional PUT (Phase D stage 3, txtshell-central
// docs/phase-d-plan.md §11, G-D5 / G-D6) and the compatibility matrix: whichever side updates
// first, nothing breaks — INCLUDING the CORS preflight, which the plan's matrix had missed.
//
//   node test/gates.mjs                (CHROME=/path/to/chrome, TXTSHELL=/path/to/txtshell checkout)
//
// Real browsers, real cross-origin requests: the app is served from http://localhost:8080 (an
// origin this Worker allow-lists), the Workers run under `wrangler dev --local-protocol https`
// on other ports, so every PUT/GET is cross-origin and preflighted exactly as on txtshell.com.
//   new Worker  = src/worker.ts (this checkout)        on https://localhost:8789
//   old Worker  = src/worker.ts at 19e3a98 (shipped)   on https://localhost:8790
//   new app     = ../txtshell (this checkout)          old app = txtshell at dd76bf7 (shipped)
// The local Workers run under wrangler's self-signed certificate, so certificate verification is
// off ONLY for a local run. Remote mode (REMOTE_URL) talks to a real HTTPS endpoint and verifies.
if (!process.env.REMOTE_URL) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TXTSHELL = process.env.TXTSHELL || path.resolve(ROOT, "../txtshell");
const OLD_WORKER_REV = "19e3a98";
const OLD_APP_REV = "dd76bf7";
const APP_PORT = 8080;
const NEW_PORT = 8789;
const OLD_PORT = 8790;
const CDP_PORT = 9351;
const APP = `http://localhost:${APP_PORT}`;
const NEW = `https://localhost:${NEW_PORT}`;
const OLD = `https://localhost:${OLD_PORT}`;
const TOKEN = "stub-token";
const PASS = "correct horse battery";

function defaultChrome() {
  if (process.platform === "darwin") return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const found = ["/usr/bin/chromium", "/usr/bin/google-chrome-stable", "/usr/bin/chromium-browser"].find((p) => existsSync(p));
  if (found) return found;
  throw new Error("No Chrome binary found; set CHROME=/path/to/chrome");
}
const CHROME = process.env.CHROME || defaultChrome();

let failures = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failures++; return !!c; };
// Harness rule: a skipped part is printed every run with its reason and counted in the last line.
const skips = [];
const skipped = (part, reason) => { skips.push(part); console.log(`SKIP  ${part} — ${reason}`); };
const summary = () => `${failures === 0 ? "ALL PASSED" : failures + " FAILURE(S)"}${skips.length ? ` · ${skips.length} part(s) SKIPPED: ${skips.join("; ")}` : " · nothing skipped"}`;
// REMOTE_URL + REMOTE_TOKEN: run the API-level checks (part 4) against a real deployment and
// nothing else (G-D5's "repeated against the real deployment once"). The browser matrix, the old
// Worker and the empty-store race need local Workers and are skipped, said so below.
const REMOTE = process.env.REMOTE_URL ? { url: process.env.REMOTE_URL.replace(/\/+$/, ""), token: process.env.REMOTE_TOKEN || "" } : null;
if (REMOTE && !REMOTE.token) { console.error("REMOTE_TOKEN is required with REMOTE_URL"); process.exit(2); }
const procs = [];
process.on("exit", () => procs.forEach((p) => { try { p.kill(); } catch {} }));
async function waitFor(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(100); } return false; }

if (REMOTE) {
  skipped("(1) old app × new Worker, (2) new app × old Worker, (3) new app × new Worker in a real browser", `REMOTE_URL set: only the API-level checks run, against ${REMOTE.url}`);
  skipped("(5) first-upload race on an empty store", "needs a Worker on an empty store; local R2 honours etagDoesNotMatch \"*\" (recorded locally)");
}
// ---------- materialise the shipped versions ----------
const scratch = mkdtempSync(path.join(tmpdir(), "txtshell-sync-gates-"));
let NEW_BASE = REMOTE ? REMOTE.url : NEW; let TOKEN_USED = REMOTE ? REMOTE.token : TOKEN;
let ws = null;
function startWorker(name, configDir, port, persist) {
  // Always run wrangler from this checkout (its node_modules); point it at the config to use.
  const args = ["wrangler", "dev", "--config", path.join(configDir, "wrangler.toml"), "--local", "--local-protocol", "https", "--port", String(port), "--inspector-port", String(port + 1000), "--var", `AUTH_SECRET:${TOKEN}`, "--persist-to", persist];
  const p = spawn("npx", args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(p);
  const log = []; p.stdout.on("data", (d) => log.push(String(d))); p.stderr.on("data", (d) => log.push(String(d)));
  return { name, log };
}
if (!REMOTE) {
const oldWorkerDir = path.join(scratch, "old-worker"); mkdirSync(path.join(oldWorkerDir, "src"), { recursive: true });
writeFileSync(path.join(oldWorkerDir, "src/worker.ts"), execFileSync("git", ["show", `${OLD_WORKER_REV}:src/worker.ts`], { cwd: ROOT, encoding: "utf8" }));
writeFileSync(path.join(oldWorkerDir, "wrangler.toml"), `name = "txtshell-sync-old"\nmain = "src/worker.ts"\ncompatibility_date = "2026-01-01"\n[[r2_buckets]]\nbinding = "STORAGE"\nbucket_name = "txtshell-sync-storage"\n`);
const oldAppDir = path.join(scratch, "old-app"); mkdirSync(oldAppDir);
execFileSync("sh", ["-c", `git -C "${TXTSHELL}" archive ${OLD_APP_REV} | tar -x -C "${oldAppDir}"`]);
check(existsSync(path.join(oldAppDir, "app.js")) && !existsSync(path.join(oldAppDir, "central.js")), `old app materialised from txtshell@${OLD_APP_REV} (no central.js)`);

// ---------- the two Workers ----------
async function portFree(port) { return !(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) && !(await fetch(`https://127.0.0.1:${port}/`).then(() => true, () => false)); }
for (const port of [NEW_PORT, OLD_PORT, CDP_PORT]) if (!(await waitFor(() => portFree(port), 30000))) { console.error(`port ${port} still in use`); process.exit(2); }
const newWorker = startWorker("new", ROOT, NEW_PORT, path.join(scratch, "state-new"));
const oldWorker = startWorker("old", oldWorkerDir, OLD_PORT, path.join(scratch, "state-old"));
for (const [base, w] of [[NEW, newWorker], [OLD, oldWorker]]) {
  const up = await waitFor(async () => (await fetch(`${base}/v1/blocks`)).status === 401, 90000);
  check(up, `${w.name} Worker up at ${base} (401 without a token)`);
  if (!up) { console.log(w.log.join("").slice(-2000)); process.exit(1); }
}

// ---------- static app server (root swappable: old app first, then the checkout) ----------
let appRoot = oldAppDir;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };
const server = createServer((req, res) => {
  const url = new URL(req.url, APP);
  const file = path.join(appRoot, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
  if (!file.startsWith(appRoot) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(APP_PORT, r));

// ---------- CDP ----------
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(scratch, "profile")}`, "--no-first-run", "--ignore-certificate-errors", "--disable-gpu", "about:blank"], { stdio: "ignore" });
procs.push(chrome);
let wsUrl; for (let i = 0; i < 60 && !wsUrl; i++) { try { wsUrl = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()).webSocketDebuggerUrl; } catch {} if (!wsUrl) await sleep(250); }
ws = new WebSocket(wsUrl); await new Promise((r) => (ws.onopen = r));
let nextId = 1; const pending = new Map(); const listeners = [];
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } else if (m.method) for (const fn of listeners) fn(m); };
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId })); });

async function device(name) {
  const { browserContextId } = await send("Target.createBrowserContext", {});
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId); await send("Page.enable", {}, sessionId); await send("Network.enable", {}, sessionId);
  const trace = []; const failed = [];
  listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === "Network.requestWillBeSent") trace.push({ id: m.params.requestId, method: m.params.request.method, url: m.params.request.url, headers: m.params.request.headers, type: m.params.type, status: null, resHeaders: null });
    if (m.method === "Network.responseReceived") { const t = trace.find((r) => r.id === m.params.requestId); if (t) { t.status = m.params.response.status; t.resHeaders = m.params.response.headers; } }
    if (m.method === "Network.loadingFailed") { const t = trace.find((r) => r.id === m.params.requestId); failed.push({ url: t?.url, method: t?.method, error: m.params.errorText, cors: m.params.corsErrorStatus?.corsError, blocked: m.params.blockedReason }); }
  });
  const d = { name, sessionId, trace, failed };
  d.eval = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails)); return r.result.value; };
  await send("Page.navigate", { url: `${APP}/` }, sessionId);
  await waitFor(() => d.eval(`document.readyState === "complete" && typeof state === "object" && state.db !== null`));
  await sleep(200);
  d.cmd = (text) => d.eval(`(setEditorValue(${JSON.stringify(text)}), submitComposer(), true)`);
  d.fill = (field, value) => d.eval(`(() => { const i = vaultOverlay.querySelector('[data-field="${field}"]'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("input")); return true; })()`);
  d.click = (action) => d.eval(`(vaultOverlay.querySelector('[data-action="${action}"]').click(), true)`);
  d.view = () => d.eval(`state.vaultView`);
  d.unlocked = () => d.eval(`state.encryption.enabled && state.encryption.unlocked`);
  d.hint = () => d.eval(`composerHint.textContent`);
  d.toast = () => d.eval(`statusToast ? statusToast.textContent : ""`);
  d.entries = () => d.eval(`state.entries.map((e) => e.text)`);
  d.meta = (key) => d.eval(`getMeta(${JSON.stringify(key)})`);
  d.add = (text) => d.eval(`createEntryFromText(${JSON.stringify(text)}).id`);
  d.push = () => d.eval(`flushCloudSync()`);
  d.pull = () => d.eval(`beginPull().then(() => true)`);
  d.settle = () => waitFor(() => d.eval(`pullHoldDepth === 0 && cloudSyncTimer === null && !cloudSyncInFlight`), 20000);
  d.encryptSetup = async () => {
    await d.cmd("/encrypt"); await waitFor(() => d.view().then((v) => v === "setup"));
    await d.fill("pass", PASS); await d.fill("confirm", PASS); await d.click("submit");
    await waitFor(() => d.view().then((v) => v === "recovery-display")); await d.click("confirm");
    return waitFor(() => d.unlocked());
  };
  d.syncSetup = async (workerUrl) => {
    await d.cmd("/sync setup"); await waitFor(() => d.view().then((v) => v === "sync-setup"));
    await d.fill("url", workerUrl); await d.fill("token", TOKEN); await d.click("submit");
    await waitFor(() => d.view().then((v) => v === null));
    await waitFor(() => d.hint().then((h) => /^(Synced|Uploaded|Sync failed|Sync auth failed|Your Worker already has notes|Checking the copy)/.test(h)), 15000);
    await d.settle();
    return d.hint();
  };
  d.rawKey = () => d.eval(`(async () => {
    const wk = await deriveWrappingKey(${JSON.stringify(PASS)}, base64ToBytes(await getMeta(ENC_SALT_PASS_KEY)), await readIterations(ENC_ITERATIONS_PASS_KEY));
    const m = await unwrapMasterKey(await getMeta(ENC_WRAPPED_PASS_KEY), wk, true);
    return bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("raw", m)));
  })()`);
  d.port = async (workerUrl, rawKey) => {
    await d.cmd("/port"); await waitFor(() => d.view().then((v) => v === "port-paste"));
    await d.fill("pairing", JSON.stringify({ workerUrl, authToken: TOKEN, masterKey: rawKey })); await d.click("submit");
    await waitFor(() => d.view().then((v) => v === "port-passphrase"));
    await d.fill("pass", PASS); await d.fill("confirm", PASS); await d.click("submit");
    await waitFor(() => d.unlocked());
    await waitFor(() => d.hint().then((h) => /^Paired/.test(h)), 15000);
    await d.settle();
  };
  d.blocksTrace = () => trace.filter((r) => r.url.endsWith("/v1/blocks") && r.method !== "OPTIONS").map((r) => `${r.method} ${r.status}${r.headers["If-Match"] ? ` If-Match=${r.headers["If-Match"]}` : ""}${r.headers["If-None-Match"] ? ` If-None-Match=${r.headers["If-None-Match"]}` : ""}${r.resHeaders?.etag || r.resHeaders?.ETag ? ` ETag=${r.resHeaders.etag || r.resHeaders.ETag}` : ""}`);
  d.preflights = () => trace.filter((r) => r.url.endsWith("/v1/blocks") && r.type === "Preflight").map((r) => `OPTIONS ${r.status} ${r.headers["Access-Control-Request-Headers"] || ""}`);
  // Only requests to a sync Worker count. The app also asks its own origin for GET /v1/health (the
  // account door, txtshell f64cfe3); on the static app server here that is aborted, and it isn't sync.
  d.corsFailures = () => failed.filter((f) => { try { return [NEW, OLD].includes(new URL(f.url).origin); } catch { return false; } });
  return d;
}

// ============================================================================
console.log(`\n--- (1) OLD app (${OLD_APP_REV}) × NEW Worker: the unconditional path, through a real preflight`);
{
  appRoot = oldAppDir;
  const A = await device("old-app-A");
  check(await A.eval(`typeof isCentral === "undefined" && typeof window.txCentral === "undefined"`), "old app has no central code");
  await A.encryptSetup(); await A.add("a1");
  const hint = await A.syncSetup(NEW);
  check(/^Synced — 1 block/.test(hint), `old app /sync setup against the new Worker: "${hint}"`);
  await A.add("a2"); await A.settle();
  const t = A.blocksTrace();
  const putsA = t.filter((x) => x.startsWith("PUT"));
  check(putsA.length >= 2 && putsA.every((x) => /^PUT 200/.test(x) && !/If-Match/.test(x)), `old app pushes carry no If-Match and get 200 (lenient): ${t.join(" | ")}`);
  // A cross-origin PUT with Authorization is always preflighted; a refused preflight surfaces as
  // Network.loadingFailed with a corsError and a null status. Success + no failure = preflight passed.
  check(A.corsFailures().length === 0 && putsA.every((x) => !/PUT null/.test(x)), `no request to the new Worker failed CORS (${JSON.stringify(A.corsFailures())})`);
  const B = await device("old-app-B");
  await B.port(NEW, await A.rawKey());
  check((await B.entries()).includes("a1") && (await B.entries()).includes("a2"), "old app device B pairs and pulls from the new Worker");
  await B.add("b1"); await B.settle();
  await A.pull();
  check(await waitFor(() => A.view().then((v) => v === "pull-conflict")), "old app A: /pull → cloud-ahead card (B's block)");
  await A.click("replace"); await waitFor(() => A.view().then((v) => v === null));
  check((await A.entries()).includes("b1") && A.corsFailures().length === 0 && B.corsFailures().length === 0, "old app round trip complete; zero CORS failures on either device");
}

// ============================================================================
console.log(`\n--- (2) NEW app × OLD Worker (${OLD_WORKER_REV}): byte-identical requests, no new header, one hint`);
{
  appRoot = TXTSHELL;
  const C = await device("new-app-C");
  check(await C.eval(`typeof isCentral === "function" && isCentral() === false`), "new app, passphrase mode");
  await C.encryptSetup(); await C.add("c1");
  const hint = await C.syncSetup(OLD);
  check(/^Synced — 1 note/.test(hint), `new app /sync setup against the OLD Worker: "${hint}"`);
  check(await waitFor(() => C.toast().then((t) => /Update your sync Worker/.test(t)), 8000), `legacy hint shown once: "${await C.toast()}"`);
  await C.add("c2"); await C.settle();
  await C.pull(); await C.settle();
  const t = C.blocksTrace();
  check(t.filter((x) => x.startsWith("PUT")).length >= 2 && t.every((x) => !/If-Match|If-None-Match/.test(x)), `no conditional header ever sent to the old Worker: ${t.join(" | ")}`);
  check((await C.meta("sync-last-synced-generation")) === "", "no generation stored (the old Worker sends no ETag)");
  check(C.corsFailures().length === 0 && !t.some((x) => /412|428|null/.test(x)), "no CORS failure, no 412/428 against the old Worker");
  check(/Already up to date/.test(await C.hint()), `pull against the old Worker: "${await C.hint()}"`);
  const shown = await C.eval(`JSON.parse(localStorage.getItem("txtshell-hints-v1") || "[]")`);
  check(shown.includes("sync-legacy-worker"), "hint recorded as shown (never repeats)");
}

// ============================================================================
console.log("\n--- (3) NEW app × NEW Worker: generations, 304, 412 → pull → card → Keep → 204 (G-D4 on the self-hosted path)");
{
  appRoot = TXTSHELL;
  // The new Worker's store still holds part (1)'s notes, under the old-app browser's key, and the new
  // app no longer overwrites another browser's notes on a first push (M2; part 6). Give it what the
  // README smoke test leaves behind instead: a 0-byte blob, which holds nobody's notes.
  { const r = await fetch(`${NEW}/v1/blocks`, { method: "PUT", headers: { Authorization: `Bearer ${TOKEN}` }, body: "" }); check(r.status === 200, `store reset to a 0-byte blob at ${r.headers.get("etag")}, as the README smoke test leaves it`); }
  const D = await device("new-app-D");
  await D.encryptSetup(); await D.add("d1");
  const hint = await D.syncSetup(NEW);
  check(/^Synced — 1 note/.test(hint), `new app /sync setup against the new Worker: "${hint}" (the read-back is a 304 against the pushed generation)`);
  // The single-user Worker's store carries over from part (1): generations are relative to what
  // the first push returned, not absolute.
  const gen = async (d) => Number(await d.meta("sync-last-synced-generation"));
  const g1 = await gen(D);
  const t0 = D.blocksTrace();
  const g0 = Number((t0[0].match(/^GET 200 ETag="g(\d+)"$/) || [])[1]);
  check(g0 >= 1 && new RegExp(`^PUT 204 If-Match="g${g0}" ETag="g${g0 + 1}"$`).test(t0[1]) && (await D.view()) === null, `first push looks first: GET (the 0-byte blob) → PUT If-Match on its generation → 204, no card (${t0.slice(0, 3).join(" | ")}); generation now ${g1}`);
  await D.add("d2"); await D.settle();
  check(await waitFor(async () => (await gen(D)) === g1 + 1, 5000) && new RegExp(`PUT 204 If-Match="g${g1}" ETag="g${g1 + 1}"`).test(D.blocksTrace().at(-1)), `second push → If-Match "g${g1}" → 204 ETag "g${g1 + 1}": ${D.blocksTrace().at(-1)}`);
  await D.pull(); await D.settle();
  let t = D.blocksTrace();
  check(new RegExp(`GET 304 If-None-Match="g${g1 + 1}"`).test(t.at(-1)) && /Already up to date/.test(await D.hint()), `pull unchanged → If-None-Match → 304: ${t.at(-1)}`);
  check(D.corsFailures().filter((f) => f.cors || f.blocked).length === 0, `conditional headers passed the new Worker's preflight (no CORS failure; ${t.length} /v1/blocks requests; failed: ${JSON.stringify(D.corsFailures())})`);
  const E = await device("new-app-E");
  await E.port(NEW, await D.rawKey()); // pairing pulls, merges, and its saves push the same set straight back
  check((await E.entries()).length === 2 && (await gen(E)) >= g1 + 1, `device E pairs, loads 2 blocks, records the generation it pulled (${await gen(E)}) and its first push was conditional: ${E.blocksTrace().filter((x) => x.startsWith("PUT")).join(" | ")}`);
  await D.pull(); await D.settle(); // D catches up to E's re-push (identical content → generation recorded)
  const gE = await gen(E);
  check((await gen(D)) === gE, `D and E agree on the generation (${gE})`);
  await D.add("d3"); await D.settle();
  check((await gen(D)) === gE + 1, `D pushes → g${gE + 1} while E still believes g${gE}`);
  await E.add("e1"); // → push If-Match g<gE> → 412 → quiet pull → the merge (txtshell Part B) → push
  await E.settle();
  check((await E.view()) === null, "E's stale push → 412 → pull → merged, no card");
  const tr = E.blocksTrace();
  const i412 = tr.findIndex((x) => new RegExp(`PUT 412 If-Match="g${gE}"`).test(x));
  check(i412 >= 0 && /GET 200/.test(tr[i412 + 1] || "") && new RegExp(`PUT 204 If-Match="g${gE + 1}" ETag="g${gE + 2}"`).test(tr.at(-1)) && (await gen(E)) === gE + 2, `trace: ${tr.slice(Math.max(0, i412)).join(" → ")}`);
  check((await E.entries()).includes("d3") && (await E.entries()).includes("e1"), "E kept its e1 and took D's d3");
  await D.pull(); await D.settle();
  // The merge applies E's set and records its generation; the identical set is not pushed back
  // (that only moved the generation under every other device).
  const putsD = D.blocksTrace().filter((x) => x.startsWith("PUT"));
  check((await D.view()) === null && (await D.entries()).includes("e1") && (await gen(D)) === gE + 2 && !putsD.some((x) => x.includes(`If-Match="g${gE + 2}"`)), `D pulls E's merge: no card, at g${gE + 2}, no re-push (last PUT: ${putsD.at(-1)})`);
}

// ============================================================================
console.log("\n--- (6) M2: a first push never replaces another browser's notes (public repos audit, 2026-12-18)");
{
  appRoot = TXTSHELL;
  const freshWorker = async (name, port) => {
    const w = startWorker(name, ROOT, port, path.join(scratch, `state-${name}`));
    const base = `https://localhost:${port}`;
    const up = await waitFor(async () => (await fetch(`${base}/v1/blocks`)).status === 401, 90000);
    check(up, `${name} Worker on an empty store up at ${base}`);
    if (!up) { console.log(w.log.join("").slice(-2000)); process.exit(1); }
    return base;
  };
  const cloud = async (base) => { const r = await fetch(`${base}/v1/blocks`, { headers: { Authorization: `Bearer ${TOKEN}` } }); const b = Buffer.from(await r.arrayBuffer()); return `${r.status} ${r.headers.get("etag")} ${b.length}B ${b.toString("base64").slice(0, 16)}`; };
  const cloudGen = async (base) => { const r = await fetch(`${base}/v1/blocks`, { headers: { Authorization: `Bearer ${TOKEN}` } }); await r.arrayBuffer(); return Number((r.headers.get("etag") || "").replace(/\D/g, "")); };
  const lastPut = (d) => d.blocksTrace().filter((x) => x.startsWith("PUT")).at(-1) || "(none)";
  const setupOnly = async (d, base) => {
    await d.cmd("/sync setup"); await waitFor(() => d.view().then((v) => v === "sync-setup"));
    await d.fill("url", base); await d.fill("token", TOKEN); await d.click("submit");
    await waitFor(() => d.hint().then((h) => /^(Synced|Uploaded|Sync failed|Sync auth failed|Your Worker already has notes|Checking the copy)/.test(h)), 15000);
    await sleep(500);
    return d.hint();
  };
  const W6 = await freshWorker("m2", NEW_PORT + 4);

  // (a) the first browser on an empty Worker
  const F = await device("m2-F"); await F.encryptSetup(); await F.add("f1");
  check(/^Synced — 1 note/.test(await setupOnly(F, W6)) && (await F.view()) === null, `F, first browser: "${await F.hint()}"`);
  check(/^GET 404/.test(F.blocksTrace()[0]) && /^PUT 204 If-Match="g0" ETag="g1"/.test(F.blocksTrace()[1]), `empty Worker: GET 404 → PUT If-Match "g0" → 204 (${F.blocksTrace().slice(0, 3).join(" | ")})`);

  // (b) a browser with its own notes: the card, nothing uploaded
  const G = await device("m2-G"); await G.encryptSetup(); await G.add("g-own");
  const before = await cloud(W6);
  const hintG = await setupOnly(G, W6);
  check((await G.view()) === "sync-cloud-taken" && hintG === "Your Worker already has notes — see the card.", `G (own notes) /sync setup → the card; hint "${hintG}"`);
  check(!G.blocksTrace().some((x) => x.startsWith("PUT")) && (await cloud(W6)) === before, `nothing uploaded: G sent no PUT (${G.blocksTrace().join(" | ")}); the Worker is unchanged (${before})`);
  check((await G.eval(`lastFailureReason`)) === "push-cloud-taken" && /Sync: Worker has other notes/.test(await G.eval(`syncIndicator.textContent`)), `footer: "${(await G.eval(`syncIndicator.textContent`)).trim()}"`);
  const card = await G.eval(`vaultOverlay.textContent.replace(/\\s+/g, " ").trim()`);
  check(card.includes("Your Worker already has notes") && card.includes("/mirror there, /port here") && (await G.eval(`vaultOverlay.querySelector('a').href`)) === "https://github.com/gitkvn/txtshell-sync#connect-txtshell", "the card's words and its guide link");
  await G.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`); await sleep(200);
  check((await G.view()) === "sync-cloud-taken", "Esc doesn't dismiss it");
  await G.add("g-held"); await sleep(2500);
  check(!G.blocksTrace().some((x) => x.startsWith("PUT")), "a save while the card shows uploads nothing (held)");

  // a Replace the Worker has moved past: 412, the card's message, nothing written; then the real Replace
  const seen = await G.eval(`state.vaultPending.cloudGeneration`);
  await F.add("f2"); await F.settle(); await sleep(1200); await F.settle();
  const moved = await cloud(W6), m = await cloudGen(W6);
  await G.click("replace"); await waitFor(() => G.eval(`!vaultOverlay.querySelector(".vault-error").hidden`), 10000);
  const err = await G.eval(`vaultOverlay.querySelector(".vault-error").textContent`);
  check(m > seen && (await G.view()) === "sync-cloud-taken" && err === "The notes on your Worker just changed. Try again." && lastPut(G) === `PUT 412 If-Match="g${seen}" ETag="g${m}"` && (await cloud(W6)) === moved, `stale Replace (card saw g${seen}, Worker at g${m}) → ${lastPut(G)}, "${err}", the Worker keeps F's newer copy`);
  await F.settle(); const m2 = await cloudGen(W6);
  check((await G.eval(`state.vaultPending.cloudGeneration`)) === m2, `after the 412 the card re-read the Worker's generation (g${m2})`);
  await G.click("replace"); await waitFor(() => G.view().then((v) => v === null), 10000); await G.settle();
  const afterReplace = G.blocksTrace().slice(G.blocksTrace().lastIndexOf(G.blocksTrace().filter((x) => /^PUT 412/.test(x)).at(-1)) + 1).filter((x) => x.startsWith("PUT"));
  check(/^Replaced the Worker's notes with this browser's\.$|^Synced/.test(await G.hint()) && afterReplace[0] === `PUT 204 If-Match="g${m2}" ETag="g${m2 + 1}"` && (afterReplace[1] || "").startsWith(`PUT 204 If-Match="g${m2 + 1}"`), `Replace again → ${afterReplace.join(" → ")} (then the save held behind the card goes up, conditional)`);
  await G.add("g-after"); await G.settle(); await sleep(1200); await G.settle();
  const gAfter = Number((lastPut(G).match(/^PUT 204 If-Match="g(\d+)"/) || [])[1]);
  check(gAfter >= m2 + 2, `G syncs normally afterwards (${lastPut(G)})`);

  // F has synced before: the Worker it knew was replaced → today's Key mismatch card, whose Replace now works
  const k = await cloudGen(W6);
  await F.pull();
  check(await waitFor(() => F.view().then((v) => v === "key-mismatch")), "F (synced before) → Key mismatch, as before");
  await F.click("replace"); await waitFor(() => F.view().then((v) => v === null), 10000); await F.settle();
  check(lastPut(F) === `PUT 204 If-Match="g${k}" ETag="g${k + 1}"` && (await F.hint()) === "Replaced cloud with this device's data.", `Key mismatch's Replace is conditional on the copy it saw (g${k}): ${lastPut(F)}, "${await F.hint()}"`);

  // (c) Stop syncing
  const H = await device("m2-H"); await H.encryptSetup(); await H.add("h-own");
  await setupOnly(H, W6);
  check((await H.view()) === "sync-cloud-taken", "H (own notes) → the card");
  const atStop = await cloud(W6);
  await H.click("stop"); await waitFor(() => H.view().then((v) => v === null), 10000);
  check((await H.hint()) === "Sync is off on this browser. Your notes here are unchanged." && !(await H.meta("sync-worker-url")) && !(await H.meta("sync-auth-token")) && (await H.entries()).includes("h-own"), `Stop syncing: "${await H.hint()}"; URL and token gone; notes kept`);
  const toW6 = () => H.trace.filter((r) => r.url.startsWith(W6)).length; const nH = toW6(); await H.add("h-later"); await sleep(2500);
  check(toW6() === nH && (await H.eval(`syncIndicator.hidden`)) && (await cloud(W6)) === atStop, "afterwards: no request to the Worker, no footer status, the Worker untouched");

  // (d) two fresh browsers with different keys set up at the same moment: one syncs, the other gets the card
  const W7 = await freshWorker("m2race", NEW_PORT + 6);
  const [J, K] = [await device("m2-J"), await device("m2-K")];
  await J.encryptSetup(); await J.add("j1"); await K.encryptSetup(); await K.add("k1");
  await Promise.all([setupOnly(J, W7), setupOnly(K, W7)]); await sleep(2500);
  const views = [await J.view(), await K.view()].sort().join(",");
  const winner = (await J.view()) === null ? J : K;
  check(views === ",sync-cloud-taken" && /^Synced/.test(await winner.hint()), `race: one browser synced ("${await winner.hint()}"), the other got the card [${views}] · J ${J.blocksTrace().join(" | ")} · K ${K.blocksTrace().join(" | ")}`);

  // (e) a browser from before generations (none recorded) whose own notes are on the Worker: merged, no card
  const W8 = await freshWorker("m2legacy", NEW_PORT + 8);
  const L = await device("m2-L"); await L.encryptSetup(); await L.add("l1");
  await setupOnly(L, W8);
  await L.eval(`(selfHostedProbedUrl = null, Promise.all([deleteMeta("sync-last-synced-generation"), deleteMeta("sync-last-synced-hash")]))`);
  const nL = L.blocksTrace().length;
  await L.add("l2"); await sleep(1500); await L.settle(); await sleep(1500); await L.settle();
  const tl = L.blocksTrace().slice(nL);
  check((await L.view()) === null && /^GET 200/.test(tl[0]) && tl.some((x) => /^PUT 204 If-Match="g\d+"/.test(x)) && Boolean(await L.meta("sync-last-synced-generation")), `no generation recorded, own notes on the Worker → GET, merge, conditional push, no card (${tl.join(" | ")})`);
}

} // end of the local-only parts (1)–(3) and (6)

// ============================================================================
console.log(`\n--- (4) G-D5 at the API (${REMOTE ? REMOTE.url : "new Worker, local"}): lenient, 304, concurrent CAS, stale replay, metadata, preflight`);
{
  const put = (body, ifMatch, extra = {}) => fetch(`${NEW_BASE}/v1/blocks`, { method: "PUT", headers: { Authorization: `Bearer ${TOKEN_USED}`, "Content-Type": "application/octet-stream", ...(ifMatch !== undefined ? { "If-Match": ifMatch } : {}), ...extra }, body });
  const get = (ifNoneMatch) => fetch(`${NEW_BASE}/v1/blocks`, { headers: { Authorization: `Bearer ${TOKEN_USED}`, ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}) } });
  if (REMOTE) {
    check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0", "remote mode verifies the deployment's TLS certificate (no NODE_TLS_REJECT_UNAUTHORIZED=0)");
    // Save and restore the deployment's blob: the checks below overwrite it.
    const saved = await get();
    REMOTE.saved = saved.status === 200 ? Buffer.from(await saved.arrayBuffer()) : null;
    console.log(`      deployment blob before: ${saved.status === 200 ? `${REMOTE.saved.length} bytes at ${saved.headers.get("etag") || "(no ETag — an OLD Worker is deployed there)"}` : saved.status}`);
  }
  const gen = (r) => (r.headers.get("etag") || "").replace(/\D/g, "");
  let r = await put("unconditional-1");
  const g = Number(gen(r));
  check(r.status === 200 && (await r.json()).ok === true && g >= 1, `PUT without If-Match → 200 {ok} + ETag g${g} (lenient, never 428)`);
  r = await put("unconditional-2");
  check(r.status === 200 && Number(gen(r)) === g + 1, `another unconditional PUT → 200, generation increments (g${g + 1})`);
  r = await get(`"g${g + 1}"`);
  check(r.status === 304, `GET If-None-Match "g${g + 1}" → 304`);
  r = await get(`"g${g}"`);
  check(r.status === 200 && Number(gen(r)) === g + 1 && (await r.text()) === "unconditional-2", `GET If-None-Match "g${g}" → 200 body + ETag g${g + 1}`);
  r = await put("stale", `"g${g}"`);
  check(r.status === 412 && (await r.json()).current === g + 1, `stale If-Match "g${g}" → 412 {current: ${g + 1}}`);
  r = await put("conditional-ok", `"g${g + 1}"`);
  check(r.status === 204 && Number(gen(r)) === g + 2, `If-Match "g${g + 1}" → 204 ETag g${g + 2}`);
  r = await put("replay", `"g${g + 1}"`);
  check(r.status === 412, "replay of the same base → 412");
  const both = await Promise.all([put("race-a", `"g${g + 2}"`), put("race-b", `"g${g + 2}"`)]);
  const statuses = both.map((x) => x.status).sort();
  check(statuses.join(",") === "204,412", `two concurrent PUTs on the same base → one 204, one 412 (${statuses.join(",")})`);
  r = await put("bad", "g7");
  check(r.status === 204 || r.status === 412, `unquoted If-Match g7 tolerated as a generation (${r.status})`);
  r = await put("bad", "W/\"abc\"");
  check(r.status === 400 && (await r.json()).error === "bad-if-match", `malformed If-Match → 400 bad-if-match`);
  r = await get();
  check(r.status === 200 && r.headers.get("x-blob-generation") === gen(r), `GET carries X-Blob-Generation = ETag generation (${gen(r)})`);
  // First-upload race on an EMPTY store (etagDoesNotMatch: "*"): recorded, whatever local R2 does.
  const fresh = `https://localhost:${NEW_PORT}`; // same Worker; empty the key through an unconditional 0-byte PUT is not deletion — so record the behaviour via a fresh persist dir instead
  void fresh;
  const pre = await fetch(`${NEW_BASE}/v1/blocks`, { method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type,if-match" } });
  const allow = pre.headers.get("access-control-allow-headers") || "";
  check(pre.status === 204 && /If-Match/i.test(allow) && /If-None-Match/i.test(allow), `preflight allow-headers: ${allow}`);
  const exposed = (await fetch(`${NEW_BASE}/v1/blocks`, { headers: { Authorization: `Bearer ${TOKEN_USED}`, Origin: REMOTE ? "https://txtshell.com" : APP } })).headers.get("access-control-expose-headers") || "";
  check(/ETag/i.test(exposed) && /X-Blob-Generation/i.test(exposed), `exposed to browsers (Origin ${APP}): ${exposed}`);
  if (!REMOTE) {
    const preOld = await fetch(`${OLD}/v1/blocks`, { method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type,if-match" } });
    check(!/If-Match/i.test(preOld.headers.get("access-control-allow-headers") || ""), `the OLD Worker's preflight does not allow If-Match (${preOld.headers.get("access-control-allow-headers")}) — why the client gates the header`);
  } else if (REMOTE.saved) {
    const back = await put(REMOTE.saved);
    check(back.ok, `deployment blob restored (${REMOTE.saved.length} bytes, now at ${back.headers.get("etag")})`);
  }
}

// ============================================================================
if (!REMOTE) console.log("\n--- (5) first-upload race on an empty store (etagDoesNotMatch \"*\"), recorded");
if (!REMOTE) {
  const w = startWorker("empty", ROOT, NEW_PORT + 2, path.join(scratch, "state-empty"));
  const base = `https://localhost:${NEW_PORT + 2}`;
  check(await waitFor(async () => (await fetch(`${base}/v1/blocks`)).status === 401, 90000), "third Worker on an empty store up");
  const put = (body) => fetch(`${base}/v1/blocks`, { method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/octet-stream", "If-Match": '"g0"' }, body });
  const both = await Promise.all([put("first-a"), put("first-b")]);
  const statuses = both.map((x) => x.status).sort().join(",");
  const after = await fetch(`${base}/v1/blocks`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  console.log(`      two concurrent first uploads with If-Match "g0": ${statuses}; store now at ${after.headers.get("etag")} body "${await after.text()}"`);
  check(statuses === "204,412" || statuses === "204,204", `first-upload race: ${statuses === "204,412" ? "local R2 honours etagDoesNotMatch \"*\" — exactly one wins" : "local R2 let both through (documented: the g0 race on a single-user Worker is accepted)"}`);
  void w;
}


console.log(`\n${summary()}`);
if (!REMOTE) ws.close();
process.exit(failures ? 1 : 0);
