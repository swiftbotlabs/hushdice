// A full game on Sepolia against the house bot (bot/bot.mjs, running separately with its own key).
// Account 0 of the testnet mnemonic opens a table and plays it out; the bot joins after its wait and plays the other seat.
//   HARDHAT_VAR_MNEMONIC=... SEPOLIA_RPC_URL=... npx hardhat run scripts/vs-bot-sepolia.ts --network sepolia | tee vs-bot.log
// Optional: RESUME_ID=<table> to continue a table this account already sits at.
import { ethers, fhevm, deployments } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";

const value = (q: number, f: number) => (f === 1 ? q * 14 + 7 : q * 7 + f);
// the same simple rule as the bot (bot/bot.mjs decide), so the game is fair and short
function decide(my: number[], opp: number, bq: number, bf: number): { call?: true; bid?: [number, number] } {
  const have = (f: number) => my.filter((d) => d === f || (f !== 1 && d === 1)).length;
  const expect = (f: number) => have(f) + opp * (f === 1 ? 1 / 6 : 1 / 3);
  if (bf && bq > expect(bf) + 1) return { call: true };
  const faces = [2, 3, 4, 5, 6, 1].sort((a, b) => expect(b) - expect(a));
  for (const f of faces) for (let q = 1; q <= my.length + opp; q++) {
    if (!bf || value(q, f) > value(bq, bf)) { if (q <= Math.max(1, Math.round(expect(f)))) return { bid: [q, f] }; break; }
  }
  return bf ? { call: true } : { bid: [1, faces[0]] };
}

async function main() {
  await (fhevm as any).initializeCLIApi();
  const [a] = await ethers.getSigners();
  const addr = process.env.HUSHDICE || (await deployments.get("HushDice")).address;
  const c: any = await ethers.getContractAt("HushDice", addr);
  const log = (k: string, v: any) => console.log(JSON.stringify({ t: new Date().toISOString(), [k]: v }));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  log("contract", addr); log("me", a.address);
  // Public Sepolia RPCs drop connections from here now and then (undici AggregateError: ETIMEDOUT / ENETUNREACH). A transport error is not
  // a game event: back off and re-read; the loop re-reads the state every turn and never acts twice on the same state, so this is safe.
  const isTransport = (e: any) => /ETIMEDOUT|ENETUNREACH|ECONNRESET|ECONNREFUSED|EAI_AGAIN|AggregateError|fetch failed|socket hang up|NETWORK_ERROR|SERVER_ERROR|TIMEOUT|UND_ERR|429|502|503|504/i
    .test([e?.name, e?.code, e?.message, e?.shortMessage, String(e?.cause?.code || ""), String(e?.error?.message || "")].join(" "));
  let netFails = 0;
  const backoff = async (e: any, where: string) => {
    netFails++; const ms = Math.min(60000, 3000 * 2 ** Math.min(netFails - 1, 5));
    log("rpc_retry", { where, attempt: netFails, wait_ms: ms, error: String(e?.shortMessage || e?.message || e).slice(0, 120) });
    if (netFails > 40) throw e; await sleep(ms);
  };
  const rpc = async <T>(where: string, fn: () => Promise<T>): Promise<T> => {
    for (;;) { try { const v = await fn(); netFails = 0; return v; } catch (e: any) { if (!isTransport(e)) throw e; await backoff(e, where); } }
  };
  let id: bigint;
  if (process.env.RESUME_ID) id = BigInt(process.env.RESUME_ID);
  else {
    id = await rpc("create.static", () => c.connect(a).create.staticCall());
    const tx = await rpc<any>("create", () => c.connect(a).create()); await rpc("create.wait", () => tx.wait()); log("create", { id: id.toString(), tx: tx.hash });
  }
  // wait for the bot (it waits JOIN_AFTER_S, default 60 s, before taking a seat)
  for (let i = 0; ; i++) {
    const g: any = await rpc<any>("getGame", () => c.getGame(id));
    if (Number(g.phase) !== 0) { log("joined", g.players[1]); break; }
    if (i > 40) throw new Error("bot did not join within ~5 min: is bot/bot.mjs running?");
    await sleep(8000);
  }
  const cache = new Map<string, number[]>();
  // Public RPCs can serve a stale getGame() right after our own tx: wait until the state we acted on has changed, and treat a revert
  // (NotYourTurn / BadBid from a stale read) as "re-read and continue", not as the end of the game.
  const snap = (g: any) => [g.phase, g.round, g.turn, g.bidQty, g.bidFace, g.diceLeft[0], g.diceLeft[1]].map(String).join(":");
  let lastActed = ""; let reverts = 0;
  const act = async (label: string, info: any, send: () => Promise<any>, before: string) => {
    try { const tx = await send(); await rpc(label + ".wait", () => tx.wait()); log(label, { ...info, tx: tx.hash }); lastActed = before; }
    catch (e: any) { if (isTransport(e)) { await backoff(e, label); return; } reverts++; log(label + "_reverted", { ...info, error: e?.shortMessage || e?.message }); if (reverts > 12) throw e; await sleep(5000); }
  };
  for (let turns = 0; turns < 400; turns++) { try {
    const g = await c.getGame(id); const phase = Number(g.phase); const round = Number(g.round);
    if (snap(g) === lastActed) { await sleep(4000); continue; }   // stale read of the state we already acted on
    if (phase === 3) { log("over", { winner: Number(g.winner), diceLeft: g.diceLeft.map(Number) }); return; }
    if (phase === 2) { // a call is open: settle it (the bot may beat us to it, which is fine)
      const vh = await c.getVerdict(id); const r: any = await fhevm.publicDecrypt([vh]);
      try { const tx = await c.connect(a).settle(id, r.abiEncodedClearValues, r.decryptionProof); const rc = await tx.wait();
        const ev = rc.logs.map((l: any) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter((x: any) => x);
        log("settle", { tx: tx.hash, verdict: String(r.clearValues[vh]), events: ev.map((e: any) => e.name + "(" + e.args.map(String).join(",") + ")") });
        lastActed = snap(g);
      } catch (e: any) { log("settle_skipped", e?.shortMessage || e?.message); await sleep(4000); }
      continue;
    }
    if (Number(g.turn) !== 0) { await sleep(6000); continue; }
    const key = `${round}`;
    if (!cache.has(key)) {
      // Decrypt from ONE consistent read: re-read getGame + getDice together, skip empty handles, and retry for ~60 s when the relayer
      // says a handle is not initialised / not authorised yet (a node behind the round change serves the previous round's state).
      let d: number[] | null = null;
      for (let tries = 0; tries < 12 && !d; tries++) {
        try {
          const g2 = await c.getGame(id);
          if (Number(g2.round) !== round || Number(g2.phase) !== 1) break;      // the round moved on: decide again from a fresh read
          const h: string[] = await c.getDice(id, round, 0);
          const live = h.slice(0, Number(g2.diceLeft[0])).filter((x) => BigInt(x) !== 0n);
          const out: number[] = [];
          for (const x of live) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, x, addr, a)));
          d = out;
        } catch (e: any) { log("decrypt_retry", { round, try: tries + 1, error: (e?.message || "").slice(0, 120) }); await sleep(5000); }
      }
      if (!d) { await sleep(3000); continue; }
      cache.set(key, d); log("my_dice", { round, dice: d });
    }
    const mv = decide(cache.get(key)!, Number(g.diceLeft[1]), Number(g.bidQty), Number(g.bidFace));
    if (mv.call) await act("callLiar", { round, against: `${g.bidQty}x${g.bidFace}` }, () => c.connect(a).callLiar(id), snap(g));
    else await act("bid", { round, qty: mv.bid![0], face: mv.bid![1] }, () => c.connect(a).bid(id, mv.bid![0], mv.bid![1]), snap(g));
  } catch (e: any) { if (!isTransport(e)) throw e; await backoff(e, "turn"); } }
  log("stopped", "turn limit");
}
main().catch((e) => { console.error("ERROR", e?.shortMessage || e?.message || e); process.exit(1); });
