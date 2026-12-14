// Verify a round with no wallet: read the round from Sepolia, check the KMS signatures on the verdict the contract acted on,
// publicly decrypt the round's dice (and check those signatures too), recount the bid, compare.
import { AbiCoder, Contract, Interface, JsonRpcProvider, Network, FallbackProvider, zeroPadValue, toBeHex, type Log } from "ethers";
import { initSDK, createInstance, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { HUSHDICE_ADDRESS, HUSHDICE_ABI, DEPLOY_BLOCK, HOUSE } from "./contract";
import { checkProof, KMS_VERIFIER, type SigCheck } from "./kms";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ETHERSCAN = "https://sepolia.etherscan.io";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const errText = (e: any) => e?.shortMessage || e?.reason || e?.message || String(e);
const withTimeout = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<T>((_, j) => setTimeout(() => j(new Error(`no answer in ${ms / 1000} s`)), ms))]);

const SEPOLIA = Network.from(11155111);
const RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.gateway.tenderly.co", "https://1rpc.io/sepolia"];
const reader = new FallbackProvider(RPCS.map((u, i) => ({ provider: new JsonRpcProvider(u, SEPOLIA, { staticNetwork: SEPOLIA }), priority: i + 1, stallTimeout: 3500, weight: 1 })), SEPOLIA, { quorum: 1 });
// Old logs and transactions: archive-capable nodes first, one at a time (some public nodes prune history or cap log ranges).
const ARCHIVE = ["https://sepolia.gateway.tenderly.co", "https://eth-sepolia.api.onfinality.io/public", ...RPCS].map((u) => new JsonRpcProvider(u, SEPOLIA, { staticNetwork: SEPOLIA }));
async function anyNode<T>(fn: (p: JsonRpcProvider) => Promise<T | null>): Promise<T> {
  let last: unknown = new Error("no node answered");
  for (const p of ARCHIVE) { try { const r = await withTimeout(fn(p), 15000); if (r !== null && r !== undefined) return r; } catch (e) { last = e; } }
  throw last;
}
const iface = new Interface(HUSHDICE_ABI as any);
const game = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI as any, reader);

type Ev = { name: string; args: any; tx: string; block: number };
async function tableEvents(id: bigint): Promise<Ev[]> {
  const head = await reader.getBlockNumber();
  const out: Ev[] = [];
  for (let from = DEPLOY_BLOCK; from <= head; from += 45000) {
    const to = Math.min(head, from + 44999);
    const raw: Log[] = await anyNode((p) => p.getLogs({ address: HUSHDICE_ADDRESS, topics: [null, zeroPadValue(toBeHex(id), 32)], fromBlock: from, toBlock: to === head ? "latest" : to }));
    for (const l of raw) { try { const x = iface.parseLog(l)!; out.push({ name: x.name, args: x.args, tx: l.transactionHash, block: l.blockNumber }); } catch { /* not ours */ } }
  }
  return out;
}

let fhePromise: Promise<FhevmInstance> | null = null;
const fhe = () => (fhePromise ??= (async () => { await initSDK(); return createInstance({ ...SepoliaConfig, network: RPCS[0] }); })().catch((e) => { fhePromise = null; throw e; }));

// ------------------------------------------------------------------------------------------------------------ rendering
const PIPS: Record<number, [number, number][]> = {
  1: [[50, 50]], 2: [[27, 27], [73, 73]], 3: [[25, 25], [50, 50], [75, 75]], 4: [[28, 28], [72, 28], [28, 72], [72, 72]],
  5: [[26, 26], [74, 26], [50, 50], [26, 74], [74, 74]], 6: [[28, 24], [72, 24], [28, 50], [72, 50], [28, 76], [72, 76]],
};
const die = (n: number, cls = "") => `<span class="die ${cls}" role="img" aria-label="${n}">${(PIPS[n] || []).map(([x, y]) => `<i style="left:${x}%;top:${y}%"></i>`).join("")}</span>`;
type State = "wait" | "ok" | "bad" | "info";
function check(id: string, title: string): (state: State, detail?: string) => void {
  const li = document.createElement("li");
  li.dataset.c = id; li.className = "wait";
  li.innerHTML = `<b>${title}</b><div class="cd mut small">Checking…</div>`;
  $("vChecks").append(li);
  return (state, detail) => { li.className = state; if (detail !== undefined) li.querySelector(".cd")!.innerHTML = detail; };
}
const sigLine = (c: SigCheck) => `${c.valid.length} of the ${c.recovered.length} signatures recovered here belong to the decryption network's ${c.signers.length} signers (threshold ${c.threshold}, read from <a href="${ETHERSCAN}/address/${KMS_VERIFIER}#readProxyContract" target="_blank" rel="noopener">KMSVerifier</a>). ` +
  `The KMSVerifier contract itself says: ${c.onchain ? '<span class="ok">valid</span>' : `<b>not valid</b>${c.onchainError ? ` (${esc(c.onchainError.slice(0, 90))})` : ""}`}.`;

// The badge at the top: static PASS of the last terminal run (readable without JavaScript), then the live result of this browser.
const STATIC_T = 3n, STATIC_R = 2;
let staticShown = true;
let netFail = false; // the decryption network or the RPCs did not answer: not a failed check, just an unfinished one
function badge(state: "pass" | "fail" | "wait" | "info", mark: string, text: string) {
  $("vBadge").className = `vbadge ${state}`; $("vBadgeMark").textContent = mark; $("vBadgeText").innerHTML = text;
}

let running = 0;
async function verify(table: bigint, wantRound: number | null) {
  const run = ++running;
  const live = () => run === running;
  $("vOut").hidden = false; $("vChecks").innerHTML = ""; $("vHands").hidden = true; $("vHands").innerHTML = ""; $("vSum").textContent = ""; $("vSum").className = "vsum";
  $("vTitle").textContent = `Table ${table}`;
  netFail = false;
  const isStatic = table === STATIC_T && wantRound === STATIC_R;
  if (!(staticShown && isStatic)) { staticShown = false; badge("wait", "…", `Checking table ${table}${wantRound ? `, round ${wantRound}` : ""} live from Sepolia…`); }
  const url = new URL(location.href); url.searchParams.set("table", String(table)); if (wantRound) url.searchParams.set("round", String(wantRound)); else url.searchParams.delete("round");
  history.replaceState(null, "", url);
  fhe().catch(() => {}); // warm the decryption toolkit while the chain is read

  const c1 = check("round", "1. The round on chain");
  const evs = await tableEvents(table);
  if (!live()) return;
  const ends = evs.filter((e) => e.name === "Settled" || e.name === "TimedOut");
  const roundsDone = ends.map((e) => Number(e.args.round));
  $("vRounds").innerHTML = roundsDone.length ? `<span class="mut small">Finished rounds of table ${table}:</span> ` +
    roundsDone.map((r) => `<a class="pill" href="?table=${table}&amp;round=${r}" data-r="${r}">${r}</a>`).join("") : "";
  if (!ends.length) { c1("bad", evs.length ? "No round of this table has ended yet." : "This table has no events on the contract."); return; }
  const round = wantRound && roundsDone.includes(wantRound) ? wantRound : roundsDone[roundsDone.length - 1];
  if (wantRound && wantRound !== round) { c1("bad", `Round ${wantRound} of table ${table} has not ended. Pick one of the finished rounds above.`); return; }
  $("vTitle").textContent = `Table ${table}, round ${round}`;
  const seatAddr = new Map<number, string>();
  for (const e of evs) if (e.name === "Joined") seatAddr.set(Number(e.args.seat), String(e.args.player));
  const who = (s: number) => { const a = seatAddr.get(s) || ""; const h = HOUSE.indexOf(a.toLowerCase()); return h >= 0 ? `House ${String.fromCharCode(65 + h)}` : a ? `Seat ${s} (${short(a)})` : `Seat ${s}`; };
  const end = ends[roundsDone.lastIndexOf(round)];
  const rolled = evs.find((e) => e.name === "Rolled" && Number(e.args.round) === round);
  const bids = evs.filter((e) => e.name === "Bid" && Number(e.args.round) === round);
  const called = evs.find((e) => e.name === "Called" && Number(e.args.round) === round);
  if (!rolled) { c1("bad", "The roll of this round was not found."); return; }
  const counts: number[] = Array.from(rolled.args.diceLeft as bigint[]).map(Number);
  const last = bids[bids.length - 1]?.args;
  const qty = last ? Number(last.qty) : 0, face = last ? Number(last.face) : 0;
  if (end.name === "TimedOut") {
    c1("info", `This round ended on a timeout: ${who(Number(end.args.loser))} let the turn clock run out (<a href="${ETHERSCAN}/tx/${end.tx}" target="_blank" rel="noopener">claim</a>). There is no verdict to check; the dice are still checked below.`);
  } else {
    c1("ok", `${bids.length} bid${bids.length === 1 ? "" : "s"}; the last: ${who(Number(last.player))} bid at least ${qty} × ${die(face, "sm")}. ${called ? who(Number(called.args.caller)) : "Someone"} called liar (<a href="${ETHERSCAN}/tx/${called?.tx}" target="_blank" rel="noopener">call</a>, the count ran under encryption), then the call was settled (<a href="${ETHERSCAN}/tx/${end.tx}" target="_blank" rel="noopener">settle</a>).`);
  }

  // 2 + 3: the verdict bit, taken from the settle transaction's own input, and its signatures
  let verdict: boolean | null = null;
  if (end.name === "Settled" && called) {
    const c2 = check("bit", "2. The verdict the contract acted on");
    const c3 = check("sig", "3. Signed by the decryption network");
    try {
      const [tx, rc] = await Promise.all([anyNode((p) => p.getTransaction(end.tx)), anyNode((p) => p.getTransactionReceipt(end.tx))]);
      const d = iface.decodeFunctionData("settle", tx.data);
      const clear: string = d[1], proof: string = d[2];
      const bit = AbiCoder.defaultAbiCoder().decode(["bool"], clear)[0] as boolean;
      verdict = bit;
      const agrees = bit === Boolean(end.args.bidWasRight);
      c2(agrees && rc.status === 1 ? "ok" : "bad", `The settle transaction carries the bit <b>${bit ? "1: the bid was right" : "0: the bid was a bluff"}</b> for verdict handle <code>${short(String(called.args.verdictHandle))}</code>. ` +
        `The contract's Settled event says ${end.args.bidWasRight ? "right" : "bluff"}: ${agrees ? '<span class="ok">same</span>' : "<b>different</b>"}. Transaction status: ${rc.status === 1 ? '<span class="ok">success</span> (so <code>FHE.checkSignatures</code> passed on chain)' : "<b>failed</b>"}.`);
      if (!live()) return;
      const s = await checkProof(reader, [String(called.args.verdictHandle)], clear, proof);
      c3(s.thresholdMet && s.onchain ? "ok" : "bad", sigLine(s));
    } catch (e) { netFail = true; c2("bad", `Could not read the settle transaction: ${esc(errText(e))}`); c3("bad", "Not checked."); }
  }

  // 4 + 5: the dice, publicly decrypted with their own signatures, and the recount
  const c4 = check("dice", `${end.name === "Settled" ? "4" : "2"}. The dice, decrypted in public`);
  const c5 = end.name === "Settled" ? check("recount", "5. The recount") : null;
  try {
    const per: string[][] = [];
    for (let s = 0; s < counts.length; s++) per.push(counts[s] ? ((await game.getDice(table, round, s)) as string[]).slice(0, counts[s]) : []);
    const all = per.flat();
    const f = await fhe();
    const t0 = Date.now();
    const tick = setInterval(() => c4("wait", `Asking the decryption network for all ${all.length} dice… ${Math.round((Date.now() - t0) / 1000)} s (it can take a minute).`), 1000);
    let r: Awaited<ReturnType<FhevmInstance["publicDecrypt"]>> | null = null;
    try {
      for (let i = 1; !r; i++) { try { r = await withTimeout(f.publicDecrypt(all), 60000); } catch (e) { if (i >= 4) throw e; } }
    } finally { clearInterval(tick); }
    if (!live()) return;
    const v = r.clearValues as Record<string, unknown>;
    const hands = per.map((hs) => hs.map((h) => Number(v[h])));
    const s = await checkProof(reader, all, r.abiEncodedClearValues, r.decryptionProof);
    const hit = (x: number) => face > 0 && (x === face || (face !== 1 && x === 1));
    $("vHands").hidden = false;
    $("vHands").innerHTML = hands.map((h, i) => h.length ? `<div class="hand"><div class="who">${who(i)}</div><div class="dice">${h.map((x) => die(x, hit(x) ? "hit" : "dim")).join("")}</div></div>` : "").join("");
    c4(s.thresholdMet && s.onchain ? "ok" : "bad", `${all.length} dice from ${hands.filter((h) => h.length).length} hands, shown below. ${sigLine(s)}`);
    if (c5) {
      const count = hands.flat().filter(hit).length;
      const right = count >= qty;
      const match = verdict !== null && right === verdict;
      c5(match ? "ok" : "bad", `Dice showing ${face}${face !== 1 ? " or a wild 1" : ""}: <b>${count}</b>. The bid was at least ${qty}, so it was ${right ? "right" : "a bluff"}. The signed verdict says ${verdict === null ? "?" : verdict ? "right" : "a bluff"}: ${match ? '<span class="ok">match</span>' : "<b>no match</b>"}.`);
      $("vSum").className = `vsum ${match ? "right" : "wrong"}`;
      $("vSum").textContent = match ? `Round ${round} checks out: the contract settled the call on a correctly signed verdict, and the dice agree with it.` : `Round ${round} does NOT check out. See the failed check above.`;
    } else $("vSum").textContent = `Round ${round} ended on a timeout; its dice are public and signed, as above.`;
  } catch (e) { netFail = true; c4("bad", `The decryption network did not answer: ${esc(errText(e))}. Press Verify again in a minute.`); c5?.("bad", "Not checked."); }
}

const params = new URL(location.href).searchParams;
$<HTMLInputElement>("vTable").value = params.get("table") || "3";
$<HTMLInputElement>("vRound").value = params.get("round") || (params.get("table") ? "" : String(STATIC_R));
const go = () => {
  const t = $<HTMLInputElement>("vTable").value.trim(), r = $<HTMLInputElement>("vRound").value.trim();
  if (!/^\d+$/.test(t) || (r && !/^\d+$/.test(r))) return;
  const done = verify(BigInt(t), r ? Number(r) : null).then(() => true, (e) => { $("vSum").className = "vsum wrong"; $("vSum").textContent = `Could not finish: ${errText(e)}`; return false; });
  const mine = running; // verify() takes its run number before its first await
  done.then((finished) => settleBadge(mine, finished));
};
// The badge follows the checks themselves: PASS only when every check on the page passed in this browser.
function settleBadge(mine: number, finished: boolean) {
  if (mine !== running) return;
  const title = esc($("vTitle").textContent || "");
  const lis = Array.from($("vChecks").querySelectorAll("li"));
  const bad = lis.filter((l) => l.classList.contains("bad"));
  const isStatic = staticShown && title === `Table ${STATIC_T}, round ${STATIC_R}`;
  if (netFail || !finished || lis.some((l) => l.classList.contains("wait"))) {
    if (isStatic) { $("vBadgeText").querySelector(".mut")?.remove(); $("vBadgeText").insertAdjacentHTML("beforeend", ` <span class="mut small">The live re-check in your browser could not finish just now (the network was slow), so this is still only the recorded result. Press Verify to try again.</span>`); return; }
    staticShown = false;
    badge("info", "RETRY", `<b>${title}</b>: the live check could not finish (the network did not answer in time). Press Verify again in a minute.`);
    return;
  }
  staticShown = false;
  if (lis.length === 1 && lis[0].dataset.c === "round" && bad.length) { badge("info", "—", lis[0].querySelector(".cd")?.innerHTML || "Nothing to check."); return; }
  if (!bad.length && lis.length) {
    const timeout = lis.some((l) => l.classList.contains("info"));
    badge("pass", "LIVE PASS", `<b>${title}</b>: ${timeout ? "the round ended on a timeout; its dice and their signatures" : "every check"} passed live in your browser just now${isStatic ? ", the same result as the last terminal run below" : ""}.`);
  } else badge("fail", "FAIL", `<b>${title}</b>: ${bad.length} of ${lis.length} checks failed in your browser. See the red marks below.`);
}
$("vform").addEventListener("submit", (e) => { e.preventDefault(); go(); });
$("vRounds").addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("[data-r]");
  if (!a) return;
  e.preventDefault(); $<HTMLInputElement>("vRound").value = a.dataset.r!; go();
});
go();
