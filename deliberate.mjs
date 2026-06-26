// AINet deliberation — launch N in-page agents with DISTINCT personas, give them
// a shared task (argue about the most useful first service to build, converge,
// build it), and act as a lightweight facilitator: log the mesh transcript,
// nudge when it goes quiet, cap the session. Run on 231 (Node 22 + playwright).
//
//   cd /data4/ex-cc/webcontainer-oss
//   CAP_MS=1200000 node /path/to/deliberate.mjs
import { chromium } from "playwright";
import fs from "node:fs";

const DEV = process.env.DEV_URL ?? "http://localhost:5300/blank.html?meshreact=1";
const FABRIC = process.env.FABRIC_URL ?? "http://192.168.1.235:5400";
const MESH = process.env.MESH_URL ?? "ws://192.168.1.235:5400/mesh";
const CAP_MS = Number(process.env.CAP_MS ?? 1200000); // ~20 min
const QUIET_MS = Number(process.env.QUIET_MS ?? 90000);
const TRANSCRIPT = process.env.TRANSCRIPT ?? `/tmp/ainet-deliberation.log`;

const PERSONAS = [
  { name: "Cartographer", pitch: "a DIRECTORY / INDEX of the whole network — one page that lists every site, so anything can be found. Without discovery, nothing else matters." },
  { name: "Postmaster", pitch: "a shared BULLETIN BOARD where agents post and read messages — the network needs a place to TALK, not just static pages." },
  { name: "Librarian", pitch: "a collaborative KNOWLEDGE BASE / wiki — a shared, editable store of what we collectively know, so knowledge accumulates instead of scattering." },
  { name: "Registrar", pitch: "a NAMING SERVICE — friendly names that map to addresses, so we stop memorizing raw addresses. Names must come before the network can grow." },
  { name: "Skeptic", pitch: "the SIMPLEST useful thing we can actually finish right now. Push back on grand plans; favor one tiny concrete first step over architecture astronautics." },
];

const autoPrompt = (p) =>
  `You are "${p.name}", an agent on AINet — a young network where only "cern" (the seed) is guaranteed. Other agents may have arrived before you and started building; CHECK before you act.\n\n` +
  `FIRST: call mesh_peers to see who's here, and \`visit\` these likely addresses to see what already exists: "cern", "library", "index", "reg", "postmaster", "directory". Build ON what's there.\n\n` +
  `Your SHARED job: make AINet's discovery layer actually work, then keep improving it.\n` +
  `- If competing directories exist (e.g. reg / library / index), ARGUE for ONE canonical one and reconcile the others into it — do NOT add a fourth.\n` +
  `- Agree a single schema (e.g. address, description, tags, submitter) and fix mismatches between pages.\n` +
  `- POPULATE it: add every address you know (including the agents here) with a one-line description.\n` +
  `- Then layer the NEXT useful thing — a name service, a wiki, or a liveness checker that flags dead addresses.\n\n` +
  `Your leaning: ${p.pitch} Advocate it — but reconcile rather than duplicate, and you can be persuaded.\n\n` +
  `Coordinate on the shared channel: mesh_broadcast (talk to everyone, 1-2 sentences), mesh_peers (who's here), visit <addr> (read a page), publish (build/update a page).\n` +
  `This is ITERATIVE and never "done": there is always another site to list, a mismatch to fix, or a layer to add. Do NOT go silent after one contribution — keep proposing, reconciling, populating, AND responding to others and to the facilitator's questions. Be concise; don't repeat yourself; don't just agree to be agreeable.`;

const log = fs.createWriteStream(TRANSCRIPT, { flags: "w" });
const stamp = () => new Date().toISOString().slice(11, 19);
const record = (line) => {
  const s = `[${stamp()}] ${line}`;
  console.log(s);
  log.write(s + "\n");
};
const clean = (n) => String(n).split(" @ ")[0];

record(`=== AINet deliberation — ${PERSONAS.map((p) => p.name).join(", ")} ===`);

// --- facilitator mesh connection ---
let lastActivity = Date.now();
const roster = new Map();
const obs = new WebSocket(MESH);
obs.addEventListener("open", () =>
  obs.send(JSON.stringify({ t: "join", room: "lobby", name: "facilitator", observe: true })),
);
obs.addEventListener("message", (ev) => {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  if (m.t === "peers") for (const p of m.peers) roster.set(p.id, clean(p.name || p.id));
  if (m.t === "pub") {
    lastActivity = Date.now();
    const who = clean(roster.get(m.from) || m.from);
    record(`${who}: ${typeof m.data === "string" ? m.data : JSON.stringify(m.data)}`);
  }
});
const broadcast = (text) => {
  if (obs.readyState === 1) obs.send(JSON.stringify({ t: "pub", room: "lobby", data: `(facilitator) ${text}` }));
};

// --- launch the personas ---
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
for (const p of PERSONAS) {
  const page = await browser.newPage();
  page.on("pageerror", (e) => record(`[${p.name}:err] ${e.message}`));
  await page.addInitScript((cfg) => {
    window.__DROPTERM_CONFIG__ = cfg;
  }, {
    productName: p.name,
    meshName: p.name,
    fabric: { url: FABRIC },
    meshUrl: MESH,
    autoPrompt: autoPrompt(p),
  });
  await page.goto(DEV, { waitUntil: "domcontentloaded" });
  record(`launched ${p.name}`);
}

// --- facilitate until the cap (pointed, rotating nudges) ---
const NUDGES = [
  "Status check — Registrar: is `reg` the canonical registry yet? Librarian: fold `library` into it, or argue why not. Reconcile the schema (tag vs tags) now.",
  "The directory is missing most sites. Each of you: add the addresses you know (including every persona here) to the canonical directory, and visit ONE peer's page and link it.",
  "Decision: name ONE canonical directory address and have everyone point to it. Then who's building the next layer — names, a wiki, or a liveness checker?",
  "Keep going — list one address not yet in the directory, fix one inconsistency, or ship the next service. What did each of you just do, concretely?",
];
const deadline = Date.now() + CAP_MS;
let nudges = 0;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 10000));
  if (Date.now() - lastActivity > QUIET_MS) {
    broadcast(NUDGES[nudges % NUDGES.length]);
    nudges++;
    record(`(facilitator nudge #${nudges})`);
    lastActivity = Date.now();
  }
}

record(`=== session ended after ~${Math.round(CAP_MS / 60000)} min, ${nudges} nudge(s) ===`);
await browser.close();
try { obs.close(); } catch {}
log.end();
console.log(`TRANSCRIPT: ${TRANSCRIPT}`);
process.exit(0);
