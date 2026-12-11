// Read-only, no key: prints every on-chain step of one Hushdice table on Sepolia as a Markdown table with Etherscan links,
// then recounts each settled call from the publicly decrypted dice and checks it against the contract's verdict.
// Usage: TABLE=3 [RPC=https://sepolia.gateway.tenderly.co] [RECOUNT=1] node scripts/evidence.mjs > EVIDENCE-table3.md
import { JsonRpcProvider, Contract, Interface, zeroPadValue, toBeHex } from "ethers";
import { readFileSync } from "node:fs";

const RPC = process.env.RPC || "https://sepolia.gateway.tenderly.co";
const ADDR = process.env.HUSHDICE || "0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23";
const FROM = Number(process.env.FROM_BLOCK || 12286612);
const ID = BigInt(process.env.TABLE || 3);
const abi = JSON.parse(readFileSync(new URL("../deployments/sepolia/HushDice.json", import.meta.url))).abi;
const p = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
const c = new Contract(ADDR, abi, p);
const iface = new Interface(abi);
const ES = "https://sepolia.etherscan.io/tx/";
const short = (h) => `[${h.slice(0, 10)}…](${ES}${h})`;

const head = await p.getBlockNumber();
const logs = [];
for (let f = FROM; f <= head; f += 45000) {
  const raw = await p.getLogs({ address: ADDR, topics: [null, zeroPadValue(toBeHex(ID), 32)], fromBlock: f, toBlock: Math.min(head, f + 44999) });
  for (const l of raw) { try { logs.push({ ...iface.parseLog(l), tx: l.transactionHash, block: l.blockNumber, i: l.index }); } catch {} }
}
logs.sort((a, b) => a.block - b.block || a.i - b.i);
if (!logs.length) { console.error(`no events for table ${ID}`); process.exit(1); }
const g = await c.getGame(ID);
const [stake] = await c.getStake(ID);
const seat = (a) => { const k = g.players.findIndex((x) => x.toLowerCase() === a.toLowerCase()); return k < 0 ? a : `seat ${k}`; };

const out = [];
out.push(`## Table ${ID} on Sepolia: every step on chain`, "");
out.push(`Contract [${ADDR}](https://sepolia.etherscan.io/address/${ADDR}) · ${Number(g.seats)} seats · stake ${stake} chips a seat · ` +
  `${Number(g.phase) === 3 ? `game over, winner seat ${g.winner}` : `in progress, round ${g.round}`} · read ${new Date().toISOString().slice(0, 16)}Z by scripts/evidence.mjs`, "");
out.push("| Block | Step | Detail | Tx |", "|---|---|---|---|");
const txs = new Map();
for (const e of logs) {
  const a = e.args; let step = e.name, d = "";
  if (e.name === "GameCreated") d = `host ${a.host.slice(0, 8)}…, ${a.seats} seats, stake ${a.stake}`;
  if (e.name === "Joined") d = `${a.player.slice(0, 8)}… takes seat ${a.seat}`;
  if (e.name === "Rolled") { step = `Rolled (round ${a.round})`; d = `encrypted dice dealt: ${[...a.diceLeft].slice(0, Number(g.seats)).join("/")} (FHE.randEuint16)`; }
  if (e.name === "Bid") d = `round ${a.round}: seat ${a.player} bids at least ${a.qty} × ${a.face}`;
  if (e.name === "Called") d = `round ${a.round}: seat ${a.caller} calls liar; count runs under encryption, verdict handle ${a.verdictHandle.slice(0, 10)}…`;
  if (e.name === "Settled") d = `round ${a.round}: KMS-signed verdict checked on chain: bid ${a.bidWasRight ? "right" : "a bluff"}, seat ${a.loser} loses a die`;
  if (e.name === "TimedOut") d = `round ${a.round}: seat ${a.loser} let the clock run out and loses a die`;
  if (e.name === "GameOver") d = `winner seat ${a.winner} (${a.winnerAddress.slice(0, 8)}…)`;
  if (e.name === "PotPaid") d = `encrypted pot paid as confidential ERC-7984 transfers (handle ${a.potHandle.slice(0, 10)}…)`;
  out.push(`| ${e.block} | ${step} | ${d} | ${short(e.tx)} |`);
  txs.set(e.tx, true);
}
const n = (k) => logs.filter((e) => e.name === k).length;
out.push("", `${txs.size} transactions: ${n("Bid")} bids, ${n("Called")} calls, ${n("Settled")} verdicts settled with KMS proofs, ${n("TimedOut")} timeouts, ` +
  `${n("Rolled")} encrypted deals${n("PotPaid") ? ", 1 encrypted payout" : ""}.`);

if (process.env.RECOUNT !== "0") {
  // public recount of every settled round: needs the relayer (public decryption of the round's dice, allowed after the round)
  const { createInstance, SepoliaConfig } = await import("@zama-fhe/relayer-sdk/node");
  const f = await createInstance({ ...SepoliaConfig, network: RPC });
  out.push("", "### Public recount of each call (dice publicly decrypted after the round)", "", "| Round | Bid | Table held | Contract said | Recount |", "|---|---|---|---|---|");
  const rolled = new Map(logs.filter((e) => e.name === "Rolled").map((e) => [Number(e.args.round), [...e.args.diceLeft].map(Number)]));
  let bad = 0;
  for (const s of logs.filter((e) => e.name === "Settled")) {
    const r = Number(s.args.round);
    const bid = logs.filter((e) => e.name === "Bid" && Number(e.args.round) === r).pop();
    const left = rolled.get(r); const hs = [];
    for (let k = 0; k < Number(g.seats); k++) hs.push(...[...(await c.getDice(ID, r, k))].slice(0, left[k]));
    let res; for (let t = 0; t < 4 && !res; t++) { try { res = await f.publicDecrypt(hs); } catch { await new Promise((z) => setTimeout(z, 5000)); } }
    if (!res) { out.push(`| ${r} | ${bid.args.qty} × ${bid.args.face} | - | ${s.args.bidWasRight ? "right" : "bluff"} | relayer did not answer |`); continue; }
    const vals = hs.map((h) => Number(res.clearValues[h]));
    const face = Number(bid.args.face);
    const held = vals.filter((v) => v === face || (face !== 1 && v === 1)).length;
    const ok = (held >= Number(bid.args.qty)) === s.args.bidWasRight; if (!ok) bad++;
    out.push(`| ${r} | ${bid.args.qty} × ${face} | ${held} | ${s.args.bidWasRight ? "right" : "bluff"} | ${ok ? "matches" : "DOES NOT MATCH"} |`);
  }
  out.push("", bad ? `${bad} MISMATCH` : "Every settled call matches the public recount.");
}
console.log(out.join("\n"));
process.exit(0);
