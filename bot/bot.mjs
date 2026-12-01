#!/usr/bin/env node
// Hushdice house bot: a practice opponent. It holds its OWN testnet key and, like any player, can decrypt only its own dice.
// It never sees yours: the contract's ACL allows each die to be decrypted by its owner alone (and by everyone after the round).
//
//   BOT_KEY=0x... SEPOLIA_RPC_URL=https://... HUSHDICE_ADDRESS=0x... node bot/bot.mjs          # join open tables and play them
//   ... node bot/bot.mjs --policy-test                                                         # offline check of the decision rule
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
  "function getGame(uint256 id) view returns (address[2] players, uint8[2] diceLeft, uint8 phase, uint8 turn, uint8 bidQty, uint8 bidFace, uint32 round, uint64 deadline, uint8 winner)",
  "function getDice(uint256 id, uint32 round, uint8 seat) view returns (bytes32[5])",
  "function getVerdict(uint256 id) view returns (bytes32)",
];

const value = (q, f) => (f === 1 ? q * 14 + 7 : q * 7 + f);
export function decide(myDice, oppCount, bidQty, bidFace) {
  const have = (f) => myDice.filter((d) => d === f || (f !== 1 && d === 1)).length;
  const expect = (f) => have(f) + oppCount * (f === 1 ? 1 / 6 : 1 / 3);
  if (bidFace && bidQty > expect(bidFace) + 1) return { call: true };
  // raise: own strongest face, lowest quantity that is a legal raise
  const faces = [2, 3, 4, 5, 6, 1].sort((a, b) => expect(b) - expect(a));
  for (const f of faces) {
    for (let q = 1; q <= myDice.length + oppCount; q++) {
      if (!bidFace || value(q, f) > value(bidQty, bidFace)) {
        if (q <= Math.max(1, Math.round(expect(f)))) return { bid: [q, f] };
        break;
      }
    }
  }
  return bidFace ? { call: true } : { bid: [1, faces[0]] };
}

if (process.argv.includes("--policy-test")) {
  const cases = [
    [[6, 6, 6, 1, 2], 5, 0, 0], // opening: bids on its strong face
    [[2, 3, 4, 5, 2], 5, 6, 6], // a bid of six 6s with none in hand: call
    [[6, 6, 1, 3, 4], 5, 3, 6], // three 6s while holding three (wild 1): raise
  ];
  for (const c of cases) console.log(JSON.stringify(c), "->", JSON.stringify(decide(...c)));
  process.exit(0);
}

const { BOT_KEY, SEPOLIA_RPC_URL, HUSHDICE_ADDRESS } = process.env;
if (!BOT_KEY || !SEPOLIA_RPC_URL || !HUSHDICE_ADDRESS) { console.error("set BOT_KEY, SEPOLIA_RPC_URL, HUSHDICE_ADDRESS"); process.exit(2); }
const { createInstance, SepoliaConfig } = await import("@zama-fhe/relayer-sdk/node");
const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
const wallet = new ethers.Wallet(BOT_KEY, provider);
const c = new ethers.Contract(HUSHDICE_ADDRESS, ABI, wallet);
const fhe = await createInstance({ ...SepoliaConfig, network: SEPOLIA_RPC_URL });
const me = wallet.address;
const log = (m) => console.log(new Date().toISOString(), m);

async function myDice(id, round, seat, n) {
  const handles = (await c.getDice(id, round, seat)).slice(0, n);
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = fhe.createEIP712(kp.publicKey, [HUSHDICE_ADDRESS], start, 1);
  const sig = await wallet.signTypedData(eip.domain, { UserDecryptRequestVerification: eip.types.UserDecryptRequestVerification }, eip.message);
  const res = await fhe.userDecrypt(handles.map((h) => ({ handle: h, contractAddress: HUSHDICE_ADDRESS })), kp.privateKey, kp.publicKey,
    sig.replace("0x", ""), [HUSHDICE_ADDRESS], me, start, 1);
  return handles.map((h) => Number(res[h]));
}

const cache = new Map(); // id:round -> dice
async function step() {
  const n = Number(await c.gameCount());
  for (let id = Math.max(1, n - 20); id <= n; id++) {
    const g = await c.getGame(id);
    const players = g.players.map((a) => a.toLowerCase());
    const phase = Number(g.phase);
    if (phase === 0 && players[0] !== me.toLowerCase() && players[1] === ethers.ZeroAddress) { log(`join ${id}`); await (await c.join(id)).wait(); continue; }
    const seat = players.indexOf(me.toLowerCase());
    if (seat < 0) continue;
    if (phase === 2) { // anyone may settle; the bot does it so a judge never waits
      const h = await c.getVerdict(id);
      const r = await fhe.publicDecrypt([h]);
      log(`settle ${id}`); await (await c.settle(id, r.abiEncodedClearValues, r.decryptionProof)).wait(); continue;
    }
    if (phase !== 1) continue;
    if (Number(g.turn) !== seat) {
      if (Date.now() / 1000 > Number(g.deadline) + 5) { log(`timeout ${id}`); await (await c.claimTimeout(id)).wait(); }
      continue;
    }
    const key = `${id}:${g.round}`;
    if (!cache.has(key)) cache.set(key, await myDice(id, Number(g.round), seat, Number(g.diceLeft[seat])));
    const d = decide(cache.get(key), Number(g.diceLeft[1 - seat]), Number(g.bidQty), Number(g.bidFace));
    if (d.call) { log(`liar ${id}`); await (await c.callLiar(id)).wait(); }
    else { log(`bid ${id} ${d.bid}`); await (await c.bid(id, d.bid[0], d.bid[1])).wait(); }
  }
}
log(`house bot ${me} on ${HUSHDICE_ADDRESS}`);
for (;;) { try { await step(); } catch (e) { log(`error: ${e.shortMessage || e.message}`); } await new Promise((r) => setTimeout(r, 8000)); }
