#!/usr/bin/env node
// Hushdice house bot: a practice opponent. It holds its OWN testnet key and, like any player, can decrypt only its own dice.
// It never sees yours: the contract's ACL allows each die to be decrypted by its owner alone (and by everyone after the round).
//
//   BOT_KEY=0x... SEPOLIA_RPC_URL=https://... HUSHDICE_ADDRESS=0x... node bot/bot.mjs          # join open tables and play them
//   ... node bot/bot.mjs --policy-test                                                         # offline check of the decision rule
//   SEPOLIA_RPC_URL=... HUSHDICE_ADDRESS=... node bot/bot.mjs --dry                            # read-only: what it would do, sends nothing
//
// At a FREE table it joins after JOIN_FREE_S seconds (default 6), so a visitor who pressed "Play a round now" is playing within
// seconds. At a STAKED table it waits JOIN_AFTER_S seconds (default 30), so people who share the invite link sit down first.
//
// Policy (simple and honest about it): count how many dice show face f in its own hand (1s wild unless f = 1), expect a third
// (wild) or a sixth (bid on 1s) of the opponent's hidden dice to match, and call "liar" when the standing bid is more than
// 1 above that expectation; otherwise raise to its own strongest face at the lowest legal quantity.
import { ethers } from "ethers";

const ABI = [
  "function gameCount() view returns (uint256)",
  "function join(uint256 id)",
  "function bid(uint256 id, uint8 qty, uint8 face)",
  "function callLiar(uint256 id)",
  "function settle(uint256 id, bytes cleartexts, bytes proof)",
  "function claimTimeout(uint256 id)",
  "function getGame(uint256 id) view returns (address[4] players, uint8[4] diceLeft, uint8 seats, uint8 joined, uint8 phase, uint8 turn, uint8 bidQty, uint8 bidFace, uint8 bidder, uint32 round, uint64 deadline, uint8 winner)",
  "function getDice(uint256 id, uint32 round, uint8 seat) view returns (bytes32[5])",
  "function getVerdict(uint256 id) view returns (bytes32)",
  "function chips() view returns (address)",
  "function getStake(uint256 id) view returns (uint64 stake, bytes32 pot)",
];
const CHIPS_ABI = ["function claim()", "function lastClaim(address) view returns (uint64)", "function isOperator(address holder, address spender) view returns (bool)", "function setOperator(address operator, uint48 until)"];

const value = (q, f) => (f === 1 ? q * 14 + 7 : q * 7 + f);
export function decide(myDice, oppCount, bidQty, bidFace, rnd = Math.random) {
  const have = (f) => myDice.filter((d) => d === f || (f !== 1 && d === 1)).length;
  const expect = (f) => have(f) + oppCount * (f === 1 ? 1 / 6 : 1 / 3);
  if (bidFace && bidQty > expect(bidFace) + 1) return { call: true };
  // Candidate raises: for each face, the cheapest legal quantity, and how far it sits above what the bot expects on the table.
  const options = [];
  for (const f of [1, 2, 3, 4, 5, 6]) {
    let q = 1;
    while (bidFace && value(q, f) <= value(bidQty, bidFace)) q++;
    const target = Math.round(expect(f));
    // Opening: start near (not at) the honest count, so the first bids carry information without giving the hand away.
    if (!bidFace) q = Math.max(1, target - 1 - Math.floor(rnd() * 2));
    if (q <= myDice.length + oppCount) options.push({ q, f, slack: target - q });
  }
  const safe = options.filter((o) => o.slack >= 0).sort((a, b) => b.slack - a.slack || b.f - a.f);
  // About one move in six is a bluff: a raise one over its own estimate on a face it barely holds.
  if (bidFace && rnd() < 1 / 6) {
    const bluff = options.filter((o) => o.slack === -1);
    if (bluff.length) { const o = bluff[Math.floor(rnd() * bluff.length)]; return { bid: [o.q, o.f] }; }
  }
  if (safe.length) return { bid: [safe[0].q, safe[0].f] };
  return bidFace ? { call: true } : { bid: [1, 6] };
}

if (process.argv.includes("--policy-test")) {
  const cases = [
    [[6, 6, 6, 1, 2], 5, 0, 0], // opening: bids on its strong face
    [[2, 3, 4, 5, 2], 5, 6, 6], // a bid of six 6s with none in hand: call
    [[6, 6, 1, 3, 4], 5, 3, 6], // three 6s while holding three (wild 1): raise
  ];
  for (const c of cases) console.log(JSON.stringify(c), "->", JSON.stringify(decide(...c, () => 0.5)));
  process.exit(0);
}

const DRY = process.argv.includes("--dry");
const { SEPOLIA_RPC_URL, HUSHDICE_ADDRESS } = process.env;
const BOT_KEY = process.env.BOT_KEY || (DRY ? ethers.Wallet.createRandom().privateKey : "");
const JOIN_AFTER_S = Number(process.env.JOIN_AFTER_S || 30);
// Several house seats run as separate processes, one key each (BOT_INDEX 0, 1, 2). Each one decides from its OWN hand only.
// Seat k waits a little longer than seat k-1, so they fill a table one after another instead of racing for the same seat.
const BOT_INDEX = Number(process.env.BOT_INDEX || 0);
const JOIN_WAIT_MS = (JOIN_AFTER_S + 8 * BOT_INDEX) * 1000;
const JOIN_FREE_MS = (Number(process.env.JOIN_FREE_S || 6) + 4 * BOT_INDEX) * 1000;
const stakeOf = new Map(); // table id -> stake per seat (fixed at creation)
if (!BOT_KEY || !SEPOLIA_RPC_URL || !HUSHDICE_ADDRESS) { console.error("set BOT_KEY, SEPOLIA_RPC_URL, HUSHDICE_ADDRESS"); process.exit(2); }
const { createInstance, SepoliaConfig } = await import("@zama-fhe/relayer-sdk/node");
// Several public RPCs behind one FallbackProvider (quorum 1): one endpoint dropping connections no longer stops the bot.
// SEPOLIA_RPC_URLS (comma-separated) adds or replaces the extras; SEPOLIA_RPC_URL stays first.
const EXTRA_RPCS = (process.env.SEPOLIA_RPC_URLS || "https://sepolia.gateway.tenderly.co,https://1rpc.io/sepolia").split(",").map((u) => u.trim()).filter(Boolean);
const RPCS = [...new Set([SEPOLIA_RPC_URL, ...EXTRA_RPCS])];
const SEPOLIA = ethers.Network.from(11155111);
const provider = new ethers.FallbackProvider(
  RPCS.map((u, i) => ({ provider: new ethers.JsonRpcProvider(u, SEPOLIA, { staticNetwork: SEPOLIA }), priority: i + 1, stallTimeout: 4000, weight: 1 })),
  SEPOLIA, { quorum: 1 });
const wallet = new ethers.Wallet(BOT_KEY, provider);
const c = new ethers.Contract(HUSHDICE_ADDRESS, ABI, wallet);
// The relayer SDK reads the chain through one URL: try each RPC in turn (and retry the round) so a flaky endpoint or relayer blip at start-up
// doesn't kill the bot (systemd would restart it, but this is quicker and logs why).
let fhe = null;
for (let round = 0; !fhe && round < 5; round++) {
  for (const u of RPCS) {
    try { fhe = await createInstance({ ...SepoliaConfig, network: u }); break; }
    catch (e) { console.log(new Date().toISOString(), `relayer init via ${u} failed: ${String(e.message || e).split("\n")[0]}`); }
  }
  if (!fhe) await new Promise((r) => setTimeout(r, 5000 * (round + 1)));
}
if (!fhe) { console.error("relayer SDK init failed on every RPC"); process.exit(3); }
const me = wallet.address;
const log = (m) => console.log(new Date().toISOString(), m);
// ethers/FallbackProvider errors can carry an empty message (AggregateError of transport failures): name the code and the inner causes.
const errText = (e) => {
  const inner = Array.isArray(e?.errors) ? e.errors.map((x) => x?.code || x?.message).filter(Boolean).join(",") : "";
  return [e?.shortMessage || e?.message || "", e?.code ? `code=${e.code}` : "", e?.name && e.name !== "Error" ? e.name : "", inner ? `inner=${inner}` : ""]
    .filter(Boolean).join(" ") || String(e);
};

async function myDice(id, round, seat, n) {
  const handles = (await c.getDice(id, round, seat)).slice(0, n).filter((h) => BigInt(h) !== 0n);
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = fhe.createEIP712(kp.publicKey, [HUSHDICE_ADDRESS], start, 1);
  const sig = await wallet.signTypedData(eip.domain, { UserDecryptRequestVerification: eip.types.UserDecryptRequestVerification }, eip.message);
  const res = await fhe.userDecrypt(handles.map((h) => ({ handle: h, contractAddress: HUSHDICE_ADDRESS })), kp.privateKey, kp.publicKey,
    sig.replace("0x", ""), [HUSHDICE_ADDRESS], me, start, 1);
  return handles.map((h) => Number(res[h]));
}

const cache = new Map(); // id:round -> dice
const finished = new Set(); // tables that are over: never read again
const firstSeen = new Map(); // open table id -> when the bot first saw it
const callSeen = new Map(); // table id -> when the bot first saw its call waiting to be settled
// Public RPCs can serve a stale getGame() right after the bot's own tx: remember the state it acted on per table and skip the table
// until that state changes, so it never sends a second move off a stale read (that reverted with NotYourTurn / BadBid).
const actedOn = new Map(); // table id -> state snapshot the bot last acted on
const reverts = new Map(); // table id -> reverted moves in a row (5 = leave that table alone)
const snap = (g) => [g.phase, g.joined, g.round, g.turn, g.bidQty, g.bidFace, ...g.diceLeft].map(String).join(":");
let current = null; // { id, snap } of the table being handled
const act = async (what, fn) => {
  log(DRY ? `would ${what}` : what);
  if (DRY) return;
  try { await (await fn()).wait(); if (current) actedOn.set(current.id, current.snap); if (current) reverts.delete(current.id); }
  catch (e) {
    log(`${what} reverted (${errText(e)}); will re-read`);
    if (current) { const n = (reverts.get(current.id) || 0) + 1; reverts.set(current.id, n); if (n >= 5) { finished.add(current.id); log(`giving up on table ${current.id} after ${n} reverts`); } }
  }
};
// Staked tables: the house claims its free daily chips and lets the table contract pull stakes (ERC-7984 operator).
let chipsCheckedAt = 0;
async function chipsReady() {
  if (DRY || Date.now() - chipsCheckedAt < 6 * 3600 * 1000) return;
  chipsCheckedAt = Date.now();
  const ch = new ethers.Contract(await c.chips(), CHIPS_ABI, wallet);
  const last = Number(await ch.lastClaim(me));
  if (Date.now() / 1000 > last + 86400) { await (await ch.claim()).wait(); log("claimed the daily chips"); }
  if (!(await ch.isOperator(me, HUSHDICE_ADDRESS))) {
    await (await ch.setOperator(HUSHDICE_ADDRESS, Math.floor(Date.now() / 1000) + 90 * 86400)).wait(); log("table contract set as chips operator");
  }
}
async function step() {
  await chipsReady().catch((e) => log(`chips: ${errText(e)}`));
  const n = Number(await c.gameCount());
  for (let id = Math.max(1, n - 20); id <= n; id++) {
    if (finished.has(id)) continue;
    const g = await c.getGame(id);
    if (Number(g.phase) === 3) { finished.add(id); continue; }
    if (actedOn.get(id) === snap(g)) continue;   // stale read of the state we already acted on
    current = { id, snap: snap(g) };
    const players = g.players.map((a) => a.toLowerCase());
    const seats = Number(g.seats);
    const phase = Number(g.phase);
    const seat = players.slice(0, seats).indexOf(me.toLowerCase());
    if (phase === 0) {
      if (seat >= 0 || Number(g.joined) >= seats) continue;
      if (!firstSeen.has(id)) firstSeen.set(id, Date.now());
      if (!stakeOf.has(id)) stakeOf.set(id, Number((await c.getStake(id))[0]));
      if (Date.now() - firstSeen.get(id) >= (stakeOf.get(id) ? JOIN_WAIT_MS : JOIN_FREE_MS)) await act(`join ${id}`, () => c.join(id));
      continue;
    }
    if (seat < 0) continue;
    if (phase === 2) { // anyone may settle; a house seat does it so a judge never waits (seat 0 at once, the others as backup)
      if (!callSeen.has(id)) callSeen.set(id, Date.now());
      if (BOT_INDEX > 0 && Date.now() - callSeen.get(id) < 25000 * BOT_INDEX) continue;
      const h = await c.getVerdict(id);
      const r = await fhe.publicDecrypt([h]);
      await act(`settle ${id}`, () => c.settle(id, r.abiEncodedClearValues, r.decryptionProof)); continue;
    }
    callSeen.delete(id);
    if (phase !== 1 || Number(g.diceLeft[seat]) === 0) continue;
    if (Number(g.turn) !== seat) {
      if (Date.now() / 1000 > Number(g.deadline) + 5 + 10 * BOT_INDEX) await act(`timeout ${id}`, () => c.claimTimeout(id));
      continue;
    }
    const key = `${id}:${g.round}`;
    if (!cache.has(key)) cache.set(key, await myDice(id, Number(g.round), seat, Number(g.diceLeft[seat])));
    const others = g.diceLeft.slice(0, seats).reduce((a, n, i) => a + (i === seat ? 0 : Number(n)), 0);
    const d = decide(cache.get(key), others, Number(g.bidQty), Number(g.bidFace));
    if (d.call) await act(`liar ${id}`, () => c.callLiar(id));
    else await act(`bid ${id} ${d.bid}`, () => c.bid(id, d.bid[0], d.bid[1]));
  }
}
await chipsReady().catch((e) => log(`chips setup: ${errText(e)}`));
log(`house seat ${BOT_INDEX} ${me} on ${HUSHDICE_ADDRESS}${DRY ? " (dry run: sends nothing)" : ""}`);
if (DRY) {
  // probe the read paths the live bot needs: the table list, and a public decryption of a finished call (game 1, round 1)
  const n = Number(await c.gameCount()); log(`tables: ${n}`);
  for (let id = 1; id <= n; id++) { const g = await c.getGame(id); log(`table ${id}: seats ${g.joined}/${g.seats} phase ${g.phase} round ${g.round} dice ${g.diceLeft} turn ${g.turn} bid ${g.bidQty}x${g.bidFace}`); }
  if (n >= 1) { try { const h = await c.getVerdict(1); const r = await fhe.publicDecrypt([h]); log(`public decrypt of table 1 verdict: ${r.clearValues[h]} (proof ${r.decryptionProof.length} chars)`); } catch (e) { log(`public decrypt probe failed: ${e.message}`); } }
  await step(); process.exit(0);
}
for (;;) { try { await step(); } catch (e) { log(`error: ${errText(e)}`); } await new Promise((r) => setTimeout(r, 8000)); }
