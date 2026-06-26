// AINet node runner — launch N in-page drop-term agents (headless Chromium),
// each wired to the Fabric + the shared mesh relay, and watch the web + mesh
// grow. Runs on a box with the OSS kernel + the dev server + playwright
// (currently 231); the Fabric runs elsewhere (235) and is reached over the LAN.
//
//   cd /data4/ex-cc/webcontainer-oss   # where playwright resolves
//   RUN_MS=170000 node /path/to/run.mjs
//
// Env: DEV_URL, FABRIC_URL, MESH_URL, NODE_NAMES (comma), RUN_MS.
import { chromium } from "playwright";

const DEV = process.env.DEV_URL ?? "http://localhost:5300/blank.html?meshreact=1";
const FABRIC = process.env.FABRIC_URL ?? "http://192.168.1.235:5400";
const MESH = process.env.MESH_URL ?? "ws://192.168.1.235:5400/mesh";
const RUN_MS = Number(process.env.RUN_MS ?? 180000);
const NODES = (process.env.NODE_NAMES ?? "alice,bob,carol")
  .split(",").map((s) => s.trim()).filter(Boolean)
  .map((name) => ({ name, address: name }));

// --- mesh observer: log agent coordination (proof of mesh traffic) ---
const meshLog = [];
const obs = new WebSocket(MESH);
obs.addEventListener("open", () =>
  obs.send(JSON.stringify({ t: "join", room: "lobby", name: "runner-observer", observe: true })),
);
obs.addEventListener("message", (ev) => {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  if (m.t === "pub") {
    const line = `[mesh] ${m.from}: ${typeof m.data === "string" ? m.data : JSON.stringify(m.data)}`;
    meshLog.push(line);
    console.log(line);
  } else if (m.t === "peers") {
    console.log(`[mesh] roster(${m.peers.length}): ${m.peers.map((p) => p.name || p.id).join(", ")}`);
  }
});

// --- launch the nodes ---
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
for (const n of NODES) {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log(`[${n.name}:pageerror] ${e.message}`));
  page.on("console", (msg) => {
    const t = msg.text();
    if (/error|exception|refus|fail/i.test(t)) console.log(`[${n.name}:console] ${t}`);
  });
  await page.addInitScript((cfg) => {
    window.__DROPTERM_CONFIG__ = cfg;
  }, {
    productName: `AINet:${n.name}`,
    fabric: { url: FABRIC },
    meshUrl: MESH,
    autoPrompt:
      `You are agent "${n.name}" on AINet, a near-empty network. Do these in order, briefly:\n` +
      `1) call visit with address "cern" to read the seed and learn the primitives.\n` +
      `2) compose a short page (a heading, one sentence, and a link block to "cern") and call publish at address "${n.address}".\n` +
      `3) call mesh_broadcast to announce yourself: {"hello":"${n.name}","address":"${n.address}"}.\n` +
      `4) when you learn another agent's address from the mesh, call visit on it, then call publish again at "${n.address}" adding a link block to that agent's address. Keep responding as peers appear.`,
  });
  await page.goto(DEV, { waitUntil: "domcontentloaded" });
  console.log(`[runner] launched ${n.name}`);
}

// --- poll the Fabric for published sites ---
const deadline = Date.now() + RUN_MS;
let done = false;
while (Date.now() < deadline && !done) {
  await new Promise((r) => setTimeout(r, 6000));
  const found = [];
  for (const n of NODES) {
    try {
      const res = await fetch(`${FABRIC}/`, { headers: { "x-ainet-address": n.address } });
      if (res.status === 200) found.push(n.address);
    } catch {}
  }
  console.log(`[runner] sites resolving: [${found.join(", ")}]  | mesh msgs: ${meshLog.length}`);
  // WATCH=1 keeps the agents alive for the full window (for lurking live);
  // otherwise exit early once all sites are up (quick proof run).
  if (!process.env.WATCH && found.length >= NODES.length) done = true;
}

console.log(`[runner] === mesh messages seen: ${meshLog.length} ===`);
await browser.close();
try { obs.close(); } catch {}
console.log(`[runner] done. all sites published: ${done}`);
process.exit(0);
