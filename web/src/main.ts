import { BrowserProvider, NonceManager, Contract, FallbackProvider, JsonRpcProvider, Network, Wallet, getAddress, formatEther, parseEther, zeroPadValue, toBeHex, Interface, type Signer, type Log } from "ethers";
import { initSDK, createInstance, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { HUSHDICE_ADDRESS, HUSHDICE_ABI, HUSHCHIPS_ABI, DEPLOY_BLOCK, HOUSE } from "./contract";
import { computeRecords, recordsHtml, type Ev } from "./records";

// ---------------------------------------------------------------------------------------------------------------- basics
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sfx = (n: string) => { try { const a = new Audio(`./sfx/${n}.ogg`); a.volume = 0.45; a.play().catch(() => { /* autoplay blocked until the viewer interacts */ }); } catch { /* optional */ } };
const log = (m: string) => { const el = $("log"); el.textContent = `${new Date().toISOString().slice(11, 19)}  ${m}\n` + el.textContent; };
let toastTimer = 0;
const toast = (m: string) => {
  let t = document.querySelector<HTMLDivElement>(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.append(t); }
  t.textContent = m; t.hidden = false; clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { t!.hidden = true; }, 4200);
};
const errText = (e: any) => e?.shortMessage || e?.reason || e?.info?.error?.message || e?.message || String(e);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ETHERSCAN = "https://sepolia.etherscan.io";

// Reads go through public Sepolia RPCs (a judge needs no wallet to watch); writes go through the player's signer.
const ENV = (import.meta as any).env || {};
const RPCS: string[] = ENV.VITE_RPCS ? String(ENV.VITE_RPCS).split(",") : ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.gateway.tenderly.co", "https://1rpc.io/sepolia"];
const SEPOLIA = Network.from(Number(ENV.VITE_CHAIN_ID || 11155111)); // a local test chain only in development builds
const reader = new FallbackProvider(
  RPCS.map((u, i) => ({ provider: new JsonRpcProvider(u, SEPOLIA, { staticNetwork: SEPOLIA }), priority: i + 1, stallTimeout: 3500, weight: 1 })),
  SEPOLIA, { quorum: 1 });
const iface = new Interface(HUSHDICE_ABI as any);
const cr = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI as any, reader);

let signer: Signer | null = null;
let me = "";
let cw: Contract | null = null;
let mode: "none" | "key" | "wallet" = "none";
let fhePromise: Promise<FhevmInstance> | null = null;
const fhe = () => (fhePromise ??= (async () => {
  log("Loading the encryption toolkit…");
  await initSDK();
  const f = await createInstance({ ...SepoliaConfig, network: RPCS[0] });
  log("Encryption toolkit ready.");
  return f;
})().catch((e) => { fhePromise = null; throw e; })); // a failed load is retried on the next use
const warmFhe = () => { fhe().catch((e) => log(`Encryption toolkit: ${errText(e)}`)); };

// ---------------------------------------------------------------------------------------------------------------- dice art
const PIPS: Record<number, [number, number][]> = {
  1: [[50, 50]], 2: [[27, 27], [73, 73]], 3: [[25, 25], [50, 50], [75, 75]], 4: [[28, 28], [72, 28], [28, 72], [72, 72]],
  5: [[26, 26], [74, 26], [50, 50], [26, 74], [74, 74]], 6: [[28, 24], [72, 24], [28, 50], [72, 50], [28, 76], [72, 76]],
};
const die = (n: number, cls = "") => `<span class="die ${cls}" role="img" aria-label="${n}">${(PIPS[n] || []).map(([x, y]) => `<i style="left:${x}%;top:${y}%"></i>`).join("")}</span>`;
const cupped = (cls = "") => `<span class="die cupped ${cls}" role="img" aria-label="hidden die"></span>`;
const plural = (n: number, f: number) => `${n} × ${die(f)}`;

// ---------------------------------------------------------------------------------------------------------------- state
type G = { players: string[]; diceLeft: number[]; seats: number; joined: number; phase: number; turn: number; bidQty: number; bidFace: number; bidder: number; round: number; deadline: number; winner: number };
let gameId = 0n;
let g: G | null = null;
let seat = -1;
let myDice: { key: string; dice: number[] } | null = null;
let chosenFace = 6;
let chosenQty = 1;
let seatsChoice = 2;
let stakeChoice = 0;
let stakeInfo: { id: string; stake: number; pot: string } | null = null;
let potClear: { id: string; v: number } | null = null;
let busy = false;
let wantNewTable = false;
let lastRoundSeen = "";

const readGame = async (id: bigint): Promise<G> => {
  const r = await cr.getGame(id);
  return { players: r[0].map((a: string) => getAddress(a)), diceLeft: r[1].map(Number), seats: Number(r[2]), joined: Number(r[3]), phase: Number(r[4]),
    turn: Number(r[5]), bidQty: Number(r[6]), bidFace: Number(r[7]), bidder: Number(r[8]), round: Number(r[9]), deadline: Number(r[10]), winner: Number(r[11]) };
};
const nameOfAddr = (a: string) => {
  if (me && a.toLowerCase() === me.toLowerCase()) return "You";
  const h = HOUSE.indexOf(a.toLowerCase());
  return h >= 0 ? `House ${String.fromCharCode(65 + h)}` : short(a);
};
const nameOf = (i: number) => (g ? nameOfAddr(g.players[i]) : "");

// ---------------------------------------------------------------------------------------------------------------- events
// One log stream per table (topic1 = table id), plus one for the whole contract (the records panel), read incrementally from
// the deploy block in windows public RPCs accept.
const logCache = new Map<string, { to: number; seen: Set<string>; logs: Ev[] }>();
// Public RPCs behind the fallback provider can lag a block or two behind the head they report, so each read re-scans the last
// RESCAN blocks and de-duplicates by (tx, log index): a log a lagging node missed is picked up on the next read, never lost.
const RESCAN = 30;
// Event history needs RPCs that keep old logs: some public nodes prune history after a few days ("pruned history unavailable",
// found 12-09) and others cap a log read at 50-100 blocks. The fallback provider returns the first error instead of trying the
// next node, so log reads go through this list one node at a time, archive-capable nodes first, and move on after any error.
const LOG_RPCS: string[] = ENV.VITE_LOG_RPCS ? String(ENV.VITE_LOG_RPCS).split(",")
  : ["https://sepolia.gateway.tenderly.co", "https://eth-sepolia.api.onfinality.io/public", ...RPCS];
const logReaders = [...new Set(LOG_RPCS)].map((u) => new JsonRpcProvider(u, SEPOLIA, { staticNetwork: SEPOLIA }));
let logPref = 0; // the node that answered last is asked first next time
async function getLogsAny(filter: Parameters<JsonRpcProvider["getLogs"]>[0]): Promise<Log[]> {
  let last: unknown;
  for (let i = 0; i < logReaders.length; i++) {
    const n = (logPref + i) % logReaders.length;
    try { const r = await withTimeout(logReaders[n].getLogs(filter), 15000); logPref = n; return r; } catch (e) { last = e; }
  }
  throw last;
}
const tableLogs = (id: bigint) => scanLogs(String(id), [null, zeroPadValue(toBeHex(id), 32)]);
async function scanLogs(k: string, topics: (string | null)[] | undefined) {
  const entry = logCache.get(k) ?? { to: DEPLOY_BLOCK - 1, logs: [], seen: new Set<string>() };
  const head = await reader.getBlockNumber();
  const start = Math.max(DEPLOY_BLOCK, entry.to + 1 - RESCAN);
  for (let from = start; from <= head; from += 45000) {
    const to = Math.min(head, from + 44999);
    // The last window asks for "latest": a log node a block behind the head the fallback reader reported would refuse an
    // exact toBlock ("block range extends beyond current head", seen 12-11) and push the read onto rate-limited nodes; this
    // way it returns what it has and RESCAN picks up the rest on the next read.
    const raw: Log[] = await getLogsAny({ address: HUSHDICE_ADDRESS, topics, fromBlock: from, toBlock: to === head ? "latest" : to });
    for (const l of raw) {
      const key = `${l.transactionHash}:${l.index}`;
      if (entry.seen.has(key)) continue;
      try { const p = iface.parseLog(l)!; entry.logs.push({ name: p.name, args: p.args, tx: l.transactionHash, block: l.blockNumber, index: l.index }); entry.seen.add(key); } catch { /* not ours */ }
    }
    entry.to = Math.max(entry.to, to);
  }
  entry.logs.sort((a, b) => a.block - b.block || a.index - b.index);
  logCache.set(k, entry);
  return entry.logs;
}

// ---------------------------------------------------------------------------------------------------------------- accounts
const KEY_SLOT = "hushdice.gamekey.v1";
function gameKey(): Wallet {
  let pk = "";
  try { pk = localStorage.getItem(KEY_SLOT) || ""; } catch { /* storage blocked */ }
  if (!pk) { pk = Wallet.createRandom().privateKey; try { localStorage.setItem(KEY_SLOT, pk); } catch { /* session only */ } }
  return new Wallet(pk, reader);
}
async function useKey() {
  const w = gameKey();
  // NonceManager counts nonces locally: back-to-back moves never reuse a nonce from a lagging or cached RPC read
  signer = new NonceManager(w); me = w.address; mode = "key"; cw = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI as any, signer);
  $("keybox").hidden = false; $("keyAddr").textContent = me;
  $("who").textContent = `Playing with game key ${short(me)}. Moves are signed here, no pop-ups.`;
  await showBalance(); warmFhe(); render();
}
let keyBalance = 0;
async function showBalance() {
  if (mode !== "key") return;
  keyBalance = Number(formatEther(await reader.getBalance(me)));
  $("keyBal").textContent = keyBalance.toFixed(4);
  $("keybox").hidden = keyBalance >= 0.003 && !!gameId;
}
async function browserWallet() {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("No browser wallet found. Use a game key instead, or install a wallet and switch it to Sepolia.");
  const p = new BrowserProvider(eth);
  await p.send("eth_requestAccounts", []);
  if ((await p.getNetwork()).chainId !== 11155111n) await p.send("wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]);
  return new BrowserProvider(eth).getSigner();
}
async function useWallet() {
  const s = await browserWallet();
  signer = s; me = getAddress(await s.getAddress()); mode = "wallet"; cw = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI as any, s);
  $("keybox").hidden = true;
  $("who").textContent = `Playing as ${short(me)} with your browser wallet. Each move asks your wallet to confirm.`;
  warmFhe(); render();
}
async function fundKey() {
  const key = gameKey();
  const s = await browserWallet();
  const tx = await s.sendTransaction({ to: key.address, value: parseEther("0.02") });
  toast("Funding your game key…"); await tx.wait(); await showBalance(); toast("Game key funded.");
}

async function send(label: string, fn: () => Promise<any>) {
  if (!cw) throw new Error("Choose how to play first: a game key or your browser wallet.");
  busy = true; render();
  try {
    log(`${label}…`);
    const tx = await fn();
    log(`${label}: sent ${tx.hash}`);
    const r = await tx.wait();
    log(`${label}: confirmed in block ${r.blockNumber}`);
    await showBalance().catch(() => {});
    return r;
  } catch (e) {
    if (signer instanceof NonceManager) signer.reset(); // re-read the nonce after any failed send
    throw e;
  } finally { busy = false; }
}

// ---------------------------------------------------------------------------------------------------------------- chips
let chipsAddr = "";
const chipsR = async () => { chipsAddr ||= await cr.chips(); return new Contract(chipsAddr, HUSHCHIPS_ABI as any, reader); };
const chipsW = async () => { await chipsR(); return new Contract(chipsAddr, HUSHCHIPS_ABI as any, signer!); };
/** Decrypt an encrypted value this player is allowed to read (own chip balance, a table's pot). Game keys sign silently. */
async function decryptMine(handle: string, contract: string): Promise<number> {
  if (!signer || BigInt(handle) === 0n) return 0;
  const f = await fhe();
  const kp = f.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = f.createEIP712(kp.publicKey, [contract], start, 1);
  const sig = await signer.signTypedData(eip.domain as any, { UserDecryptRequestVerification: [...eip.types.UserDecryptRequestVerification] }, eip.message as any);
  for (let i = 0; ; i++) {
    try {
      const res = await f.userDecrypt([{ handle, contractAddress: contract }], kp.privateKey, kp.publicKey, sig.replace("0x", ""), [contract], me, start, 1);
      return Number((res as Record<string, unknown>)[handle]);
    } catch (e) { if (i >= 4) throw e; await sleep(2500); }
  }
}
async function showChips() {
  const ch = await chipsR();
  const h: string = await ch.confidentialBalanceOf(me);
  if (BigInt(h) === 0n) { $("chipBal").textContent = "0"; return; }
  $("chipBal").textContent = "decrypting…";
  try { $("chipBal").textContent = String(await decryptMine(h, chipsAddr)); }
  catch (e) { $("chipBal").textContent = "hidden"; throw new Error(`The decryption network did not answer (${errText(e)}). Try again in a minute.`); }
}
async function claimChips() {
  const ch = await chipsW();
  await send("Get 1,000 free chips", () => ch.claim());
  toast("1,000 chips added. Only you can see your balance.");
  showChips().catch((e) => log(`Chips: ${errText(e)}`));
}
/** A staked table pulls the stake with an encrypted transfer: the table contract must be an operator of your chips once. */
async function readyForStake(stake: number) {
  if (!stake) return;
  const ch = await chipsR();
  if (Number(await ch.lastClaim(me)) === 0) await claimChips();
  if (!(await ch.isOperator(me, HUSHDICE_ADDRESS))) {
    const w = await chipsW();
    await send("Let tables collect stakes", () => w.setOperator(HUSHDICE_ADDRESS, Math.floor(Date.now() / 1000) + 90 * 86400));
  }
}

// ---------------------------------------------------------------------------------------------------------------- moves
const value = (q: number, f: number) => (f === 1 ? q * 14 + 7 : q * 7 + f);
const minQty = (f: number) => { if (!g || !g.bidFace) return 1; let q = 1; while (value(q, f) <= value(g.bidQty, g.bidFace)) q++; return q; };
const inPlay = () => (g ? g.diceLeft.slice(0, g.seats).reduce((a, b) => a + b, 0) : 0);

async function create() {
  await readyForStake(stakeChoice);
  const r = await send("Open a table", () => cw!.create(seatsChoice, stakeChoice));
  const ev = r.logs.map((l: any) => { try { return iface.parseLog(l); } catch { return null; } }).find((x: any) => x?.name === "GameCreated");
  await openTable(BigInt(ev.args.id));
  lobby().catch(() => {});
  toast(`Table ${gameId} is open. Share the invite link, or the house sits down in about 30 seconds.`);
}
async function revealMine() {
  if (!g || seat < 0 || !signer) return;
  const key = `${gameId}:${g.round}`;
  if (myDice?.key === key) return;
  const f = await fhe();
  const handles: string[] = (await cr.getDice(gameId, g.round, seat)).slice(0, g.diceLeft[seat]);
  const kp = f.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = f.createEIP712(kp.publicKey, [HUSHDICE_ADDRESS], start, 1);
  const sig = await signer.signTypedData(eip.domain as any, { UserDecryptRequestVerification: [...eip.types.UserDecryptRequestVerification] }, eip.message as any);
  // The relayer can lag a few seconds behind a fresh roll ("not authorized"): retry before giving up.
  for (let i = 0; ; i++) {
    try {
      const res = await f.userDecrypt(handles.map((h) => ({ handle: h, contractAddress: HUSHDICE_ADDRESS })), kp.privateKey, kp.publicKey,
        sig.replace("0x", ""), [HUSHDICE_ADDRESS], me, start, 1);
      myDice = { key, dice: handles.map((h) => Number((res as Record<string, unknown>)[h])) };
      break;
    } catch (e) { if (i >= 4) throw e; await sleep(2500); }
  }
  sfx("pop"); log(`Your dice, decrypted only in this browser: ${myDice.dice.join(" ")}`);
  render(true);
}
async function settle() {
  const f = await fhe();
  const h: string = await cr.getVerdict(gameId);
  log("Asking the decryption network for the verdict bit…");
  const r = await f.publicDecrypt([h]);
  await send("Reveal the verdict", () => cw!.settle(gameId, r.abiEncodedClearValues, r.decryptionProof));
}

// ---------------------------------------------------------------------------------------------------------------- showdown
// After a round ends its dice are publicly decryptable: decrypt every hand, recount the bid, compare with the contract's verdict.
// The decryption network can take from a few seconds to two minutes to answer (measured 12-07: 4 s to 115 s for the same kind of
// request), so the showdown never blocks the table: it runs on its own, asks for all hands in ONE request, shows how long it has
// waited, gives up on a request after 60 s and tries again, and keeps every decrypted round so going back to it is instant.
let shownRound = "";
let selectedRound: number | null = null; // null = follow along live
let liveShown = 0; // last round the live view finished showing (0 = nothing yet: start from the newest finished round)
let liveShownAt = 0;
const MIN_SHOW = 7000; // a live showdown stays up at least this long before the next finished round replaces it
let sdBusy = "";
const handCache = new Map<string, number[][]>();
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> { return Promise.race([p, new Promise<T>((_, j) => setTimeout(() => j(new Error(`no answer in ${ms / 1000} s`)), ms))]); }

async function roundHands(round: number, counts: number[], seats: number, onWait: (s: string) => void): Promise<number[][]> {
  const key = `${gameId}:${round}`;
  const hit = handCache.get(key);
  if (hit) return hit;
  const per: string[][] = [];
  for (let s = 0; s < seats; s++) per.push(counts[s] ? ((await cr.getDice(gameId, round, s)) as string[]).slice(0, counts[s]) : []);
  const all = per.flat();
  const f = await fhe();
  const t0 = Date.now();
  const tick = setInterval(() => onWait(`Decrypting the round's dice (public now)… ${Math.round((Date.now() - t0) / 1000)} s. The decryption network can take a minute or two.`), 1000);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await withTimeout(f.publicDecrypt(all), 60000);
        const v = r.clearValues as Record<string, unknown>;
        const hands = per.map((hs) => hs.map((h) => Number(v[h])));
        handCache.set(key, hands);
        return hands;
      } catch (e) {
        if (attempt >= 4) throw e;
        log(`Showdown round ${round}: ${errText(e)}; asking again`);
      }
    }
  } finally { clearInterval(tick); }
}

async function showdown(force = false) {
  if (!g) return;
  const logs = await tableLogs(gameId);
  const ends = logs.filter((l) => l.name === "Settled" || l.name === "TimedOut");
  if (!ends.length) { $("showdown").hidden = true; return; }
  const endRounds = ends.map((e) => Number(e.args.round));
  if (selectedRound === endRounds[endRounds.length - 1]) { selectedRound = null; liveShown = 0; } // back on the newest: follow along again
  // Live: every finished round in order (none skipped when two calls settle close together); on opening a table, the newest one.
  let round: number;
  if (selectedRound !== null && endRounds.includes(selectedRound)) round = selectedRound;
  else {
    const pending = endRounds.filter((r) => r > liveShown);
    if (!liveShown || !pending.length) round = liveShown && !pending.length ? liveShown : endRounds[endRounds.length - 1];
    else if (Date.now() - liveShownAt < MIN_SHOW && `${gameId}:${liveShown}` === shownRound) return; // let the current one be read
    else round = pending[0];
  }
  const end = ends[endRounds.lastIndexOf(round)];
  const key = `${gameId}:${round}`;
  if ((shownRound === key && !force) || sdBusy === key) return;
  const rolled = logs.find((l) => l.name === "Rolled" && Number(l.args.round) === round);
  const bids = logs.filter((l) => l.name === "Bid" && Number(l.args.round) === round);
  if (!rolled) return;
  const counts: number[] = Array.from(rolled.args.diceLeft as bigint[]).map(Number);
  const pos = endRounds.indexOf(round);
  $("showdown").hidden = false;
  $("sdTitle").textContent = `Round ${round}: the cups come up`;
  $<HTMLButtonElement>("sdPrev").disabled = pos <= 0;
  $<HTMLButtonElement>("sdNext").disabled = pos >= endRounds.length - 1;
  $("sdPrev").dataset.round = String(endRounds[pos - 1] ?? "");
  $("sdNext").dataset.round = String(endRounds[pos + 1] ?? "");
  $("sdNav").hidden = endRounds.length < 2;
  $("sdBid").innerHTML = ""; $("sdVerdict").textContent = ""; $("sdProof").innerHTML = "";
  $("sdHands").innerHTML = '<div class="mut small" id="sdWait">Decrypting the round\'s dice (public now)…</div>';
  sdBusy = key;
  let hands: number[][];
  try {
    hands = await roundHands(round, counts, g.seats, (m) => { if (sdBusy === key) { const w = document.getElementById("sdWait"); if (w) w.textContent = m; } });
  } catch (e) {
    if (sdBusy === key) { sdBusy = ""; $("sdHands").innerHTML = `<div class="mut small">The decryption network has not answered (${errText(e)}). Trying again shortly.</div>`; }
    return; // shownRound stays unset: the next refresh tries again
  }
  if (sdBusy !== key) return; // the viewer moved to another round or table meanwhile
  sdBusy = ""; shownRound = key;
  if (selectedRound === null) { liveShown = round; liveShownAt = Date.now(); }
  const last = bids[bids.length - 1]?.args;
  const face = last ? Number(last.face) : 0, qty = last ? Number(last.qty) : 0;
  const hit = (d: number) => face > 0 && (d === face || (face !== 1 && d === 1));
  $("sdHands").innerHTML = hands.map((h, s) => h.length ? `<div class="hand"><div class="who">${nameOf(s)}</div><div class="dice">${h.map((d) => die(d, hit(d) ? "hit" : "dim")).join("")}</div></div>` : "").join("");
  const count = hands.flat().filter(hit).length;
  if (end.name === "TimedOut") {
    $("sdBid").innerHTML = last ? `Standing bid: at least ${plural(qty, face)}` : "No bid was made.";
    $("sdVerdict").className = "verdict wrong";
    $("sdVerdict").textContent = `${nameOf(Number(end.args.loser))} ran out of time and loses a die.`;
    $("sdProof").innerHTML = `Timeout claimed on chain: <a href="${ETHERSCAN}/tx/${end.tx}" target="_blank" rel="noopener">transaction</a>.`;
    return;
  }
  const right = count >= qty;
  const called = logs.find((l) => l.name === "Called" && Number(l.args.round) === round);
  const over = logs.find((l) => l.name === "GameOver");
  const final = over && over.tx === end.tx;
  $("sdBid").innerHTML = `${nameOf(Number(bids[bids.length - 1].args.player))} bid at least ${plural(qty, face)}. ${called ? nameOf(Number(called.args.caller)) : "Someone"} called liar. The table held <b>${count}</b>.`;
  $("sdVerdict").className = `verdict ${end.args.bidWasRight ? "right" : "wrong"}`;
  $("sdVerdict").textContent = `${end.args.bidWasRight ? "The bid was good" : "The bid was a bluff"}: ${nameOf(Number(end.args.loser))} loses a die.` +
    (final ? ` That was the last call: ${nameOf(Number(over!.args.winner))} ${nameOf(Number(over!.args.winner)) === "You" ? "win" : "wins"} the game.` : "");
  $("sdProof").innerHTML = `The contract counted while every die was encrypted and only opened the yes-or-no answer, signed by the decryption network and checked on chain
    (<a href="${ETHERSCAN}/tx/${end.tx}" target="_blank" rel="noopener">settle transaction</a>). Recount from the dice above: ${right === end.args.bidWasRight ? '<span class="ok">matches</span>' : '<b>does not match</b>'}.`;
  if (!force) sfx(end.args.bidWasRight ? "hurt" : "win");
}
function pickRound(r: number) {
  // the newest finished round means "follow along"; any older one pins the view to that round
  selectedRound = r; shownRound = ""; sdBusy = "";
  $("sdTitle").textContent = `Round ${r}: the cups come up`;
  $("sdBid").innerHTML = ""; $("sdVerdict").textContent = ""; $("sdProof").innerHTML = "";
  $("sdHands").innerHTML = '<div class="mut small" id="sdWait">Decrypting the round\'s dice (public now)…</div>';
  showdown(true).catch((e) => log(`Showdown: ${errText(e)}`));
}

// ---------------------------------------------------------------------------------------------------------------- render
function render(rolled = false) {
  $("useKey").textContent = mode === "key" ? "Playing with a game key" : "Play with a game key";
  const viewing = !!g;
  $("chipsRow").hidden = mode === "none";
  $("newtable").hidden = mode === "none" || (viewing && !wantNewTable);
  $("newTableBtn").hidden = mode === "none" || !viewing || wantNewTable;
  if (!g) { $("table").hidden = true; return; }
  $("table").hidden = false;
  $("tableNo").textContent = `Table ${gameId} · ${g.joined}/${g.seats} seated`;
  const watching = !g.players.slice(0, g.seats).some((a) => me && a.toLowerCase() === me.toLowerCase());
  $("watchTag").hidden = !watching;
  $("watchTag").textContent = mode === "none" ? "Watching · read-only" : "Watching";
  const st = stakeInfo && stakeInfo.id === String(gameId) ? stakeInfo : null;
  $("stakeLine").hidden = !st || !st.stake;
  if (st && st.stake) {
    const potTxt = potClear && potClear.id === String(gameId) ? `${potClear.v} chips in the pot` : seat >= 0 && g.phase > 0 ? "the pot is encrypted; players can read it" : "the pot is encrypted";
    $("stakeLine").textContent = `Stake ${st.stake} chips a seat · ${potTxt}${g.phase === 3 ? " · paid out to the winner" : ""}`;
  }
  seat = g.players.slice(0, g.seats).findIndex((a) => me && a.toLowerCase() === me.toLowerCase());
  const others = Array.from({ length: g.seats }, (_, i) => i).filter((i) => i !== seat);
  $("others").innerHTML = others.map((i) => {
    const empty = g!.players[i] === "0x0000000000000000000000000000000000000000";
    const n = g!.phase === 0 ? 0 : g!.diceLeft[i];
    const cls = [g!.phase === 1 && g!.turn === i ? "active" : "", g!.phase > 0 && n === 0 ? "out" : ""].join(" ");
    return `<div class="opp ${cls}"><div class="name">${empty ? "Empty seat" : nameOf(i)}</div>
      <div class="cups">${Array.from({ length: n }, () => '<span class="cup"></span>').join("")}</div>
      <div class="count">${empty ? "waiting" : g!.phase === 0 ? "seated" : n ? `${n} ${n === 1 ? "die" : "dice"}` : "out"}${g!.phase === 3 && g!.winner === i ? " · winner" : ""}</div></div>`;
  }).join("");
  const key = `${gameId}:${g.round}`;
  const mineKnown = myDice?.key === key ? myDice.dice : null;
  if (seat >= 0 && g.phase !== 0) {
    const n = g.diceLeft[seat];
    $("diceMe").innerHTML = mineKnown ? mineKnown.map((d) => die(d, rolled ? "roll" : "")).join("")
      : Array.from({ length: n }, () => cupped()).join("");
    $("diceMe").title = mineKnown ? "" : "Your dice are under the cup. Look to decrypt them in this browser.";
    $("nameMe").textContent = g.phase === 3 ? (g.winner === seat ? "You won" : "You") : "You";
    $("countMe").textContent = n ? (mineKnown ? `${n} dice, only you can see them` : `${n} dice under your cup · tap to look`) : "out of dice";
  } else {
    $("diceMe").innerHTML = ""; $("nameMe").textContent = seat >= 0 ? "You" : "";
    $("countMe").textContent = seat >= 0 ? "seated" : g.phase === 0 && g.joined < g.seats ? "A seat is free." : "You are watching.";
  }
  $("bidline").innerHTML = g.phase === 0 ? "Waiting for players" : g.phase === 3 ? `${nameOf(g.winner)} ${nameOf(g.winner) === "You" ? "win" : "wins"} the game`
    : g.bidFace ? `At least ${plural(g.bidQty, g.bidFace)}` : "No bid yet";
  const myTurn = g.phase === 1 && g.turn === seat;
  $("status").textContent = g.phase === 0 ? (g.joined < g.seats ? "Free seats fill with the house after about 30 s." : "")
    : g.phase === 1 ? (myTurn ? "Your turn: raise the bid or call liar." : `${nameOf(g.turn)} to play.`)
    : g.phase === 2 ? "Liar! The contract has counted under encryption. Revealing the verdict…" : `Round ${g.round}.`;
  // controls
  $("controls").hidden = !myTurn;
  if (myTurn) {
    const lo = minQty(chosenFace), hi = inPlay();
    if (chosenQty < lo) chosenQty = lo;
    if (chosenQty > hi) chosenQty = hi;
    $("qty").textContent = String(chosenQty);
    $<HTMLButtonElement>("qMinus").disabled = chosenQty <= lo || busy;
    $<HTMLButtonElement>("qPlus").disabled = chosenQty >= hi || busy;
    $("faces").innerHTML = [1, 2, 3, 4, 5, 6].map((f) => `<button class="face" role="radio" data-face="${f}" aria-checked="${f === chosenFace}" ${minQty(f) > hi ? "disabled" : ""} aria-label="${f}s">${die(f)}</button>`).join("");
    $<HTMLButtonElement>("bid").disabled = busy || lo > hi;
    $<HTMLButtonElement>("bid").textContent = `Bid ${chosenQty} × ${chosenFace}${chosenFace === 1 ? " (wild)" : ""}`;
    $<HTMLButtonElement>("liar").disabled = busy || !g.bidFace;
  }
  const empty = g.joined < g.seats;
  $("joinBtn").hidden = !(g.phase === 0 && empty && seat < 0 && mode !== "none");
  $("startNow").hidden = !(g.phase === 0 && seat === 0 && g.joined >= 2 && empty);
  $("settle").hidden = !(g.phase === 2 && mode !== "none");
  $("timeout").hidden = !(g.phase === 1 && Date.now() / 1000 > g.deadline && mode !== "none");
  for (const id of ["joinBtn", "startNow", "settle", "timeout"]) $<HTMLButtonElement>(id).disabled = busy;
}

async function history() {
  if (!g || g.phase === 0) { $("historyBlock").hidden = true; return; }
  const bids = (await tableLogs(gameId)).filter((l) => l.name === "Bid" && Number(l.args.round) === g!.round);
  $("historyBlock").hidden = !bids.length;
  $("history").innerHTML = bids.map((b) => `<li>${nameOf(Number(b.args.player))}: at least ${b.args.qty} × ${b.args.face}${Number(b.args.face) === 1 ? "s (wild)" : "s"}</li>`).join("");
}

async function refresh() {
  if (!gameId) return;
  const prev = g;
  g = await readGame(gameId);
  if (g.phase === 0 && g.joined === 0) { g = null; throw new Error(`Table ${gameId} does not exist yet.`); }
  const roundKey = `${gameId}:${g.round}:${g.phase}`;
  if (roundKey !== lastRoundSeen) {
    lastRoundSeen = roundKey;
    if (prev && prev.round !== g.round) toast(`Round ${g.round}: fresh dice for everyone.`);
    if (prev && prev.phase !== 2 && g.phase === 2) sfx("star");
  }
  if (!stakeInfo || stakeInfo.id !== String(gameId)) { const [stake, pot] = await cr.getStake(gameId); stakeInfo = { id: String(gameId), stake: Number(stake), pot }; }
  else if (g.phase > 0 && BigInt(stakeInfo.pot) === 0n) { const [, pot] = await cr.getStake(gameId); stakeInfo.pot = pot; }
  if (stakeInfo.stake && seat >= 0 && mode === "key" && BigInt(stakeInfo.pot) !== 0n && potClear?.id !== String(gameId))
    potClear = { id: String(gameId), v: await decryptMine(stakeInfo.pot, HUSHDICE_ADDRESS).catch(() => NaN) };
  render();
  await history();
  if (g.round > 1 || g.phase === 3) showdown().catch((e) => log(`Showdown: ${errText(e)}`));
  // play: decrypt my dice as soon as a round starts (a game key signs silently; a browser wallet asks once per round)
  if (seat >= 0 && g.phase === 1 && g.diceLeft[seat] > 0 && mode === "key" && myDice?.key !== `${gameId}:${g.round}`) await revealMine();
  // nobody waits on a call: a seated player's page settles it automatically with a game key
  if (g.phase === 2 && mode === "key" && seat >= 0 && !busy) await settle().catch((e) => log(`Settle: ${errText(e)}`));
}

async function openTable(id: bigint) {
  gameId = id; g = null; myDice = null; shownRound = ""; sdBusy = ""; selectedRound = null; liveShown = 0; liveShownAt = 0; lastRoundSeen = "";
  $<HTMLInputElement>("gid").value = String(id);
  history_replace(id);
  await refresh();
  $("table").scrollIntoView({ behavior: "smooth", block: "start" });
}
function history_replace(id: bigint) { try { const u = new URL(location.href); u.searchParams.set("table", String(id)); window.history.replaceState(null, "", u); } catch { /* ignore */ } }

async function lobby() {
  const n = Number(await cr.gameCount());
  if (!n) { $("lobby").innerHTML = '<div class="mut small">No tables yet. Open the first one.</div>'; return; }
  const ids = Array.from({ length: Math.min(n, 8) }, (_, i) => BigInt(n - i));
  const rows = await Promise.all(ids.map(async (id) => ({ id, t: await readGame(id), stake: Number((await cr.getStake(id))[0]) })));
  $("lobby").innerHTML = rows.map(({ id, t, stake }) => {
    const status = t.phase === 0 ? `${t.joined}/${t.seats} seated, open` : t.phase === 3 ? `game over after ${t.round} rounds` : `round ${t.round}, ${t.diceLeft.slice(0, t.seats).filter((x) => x).length} players in`;
    return `<div class="row"><div><b>Table ${id}</b> <span class="mut small">${t.seats} players${stake ? ` · ${stake} chips` : ""} · ${status}</span></div><button class="quiet" data-open="${id}">${t.phase === 0 ? "Open" : t.phase === 3 ? "Replay" : "Watch"}</button></div>`;
  }).join("");
}

// ---------------------------------------------------------------------------------------------------------------- records
// Per-player records from every table's public events (no wallet needed). Read in the background after the table is drawn,
// at most once a minute, from the same cached, windowed log stream as the tables; a failed read keeps the last good numbers.
const RECORDS_EVERY = 60000;
let recAt = 0;
let recBusy = false;
let recShown = false;
async function records() {
  if (recBusy || document.hidden || Date.now() - recAt < RECORDS_EVERY) return;
  recBusy = true; recAt = Date.now();
  try {
    const r = recordsHtml(computeRecords(await scanLogs("all", undefined)), nameOfAddr, ETHERSCAN);
    $("recPulse").textContent = r.pulse;
    $("recTable").innerHTML = r.table;
    $("recErr").textContent = ""; recShown = true;
  } catch (e) {
    $("recErr").textContent = `Could not read the records just now (${errText(e)}). Trying again in a minute.`;
    if (!recShown) $("recPulse").textContent = "";
  } finally { recBusy = false; }
}

// ---------------------------------------------------------------------------------------------------------------- wiring
function on(id: string, fn: () => Promise<void> | void) {
  $(id).addEventListener("click", () => Promise.resolve().then(fn).then(() => refresh()).catch((e) => { const m = errText(e); log(`Error: ${m}`); toast(m); busy = false; render(); }));
}
on("useKey", useKey);
on("useWallet", useWallet);
on("showChips", showChips);
on("claimChips", claimChips);
on("fundKey", fundKey);
on("copyKey", async () => { await navigator.clipboard.writeText(me); toast("Address copied. Send it some Sepolia ETH from a faucet or your wallet."); });
on("create", async () => { wantNewTable = false; await create(); });
on("newTableBtn", () => { wantNewTable = true; render(); });
on("share", async () => { await navigator.clipboard.writeText(location.href); toast("Invite link copied."); });
on("joinBtn", async () => { await readyForStake(stakeInfo?.stake || 0); await send("Take a seat", () => cw!.join(gameId)); });
on("startNow", async () => { await send("Start", () => cw!.start(gameId)); });
on("settle", settle);
on("timeout", async () => { await send("Claim the timeout", () => cw!.claimTimeout(gameId)); });
on("bid", async () => { sfx("click"); await send(`Bid ${chosenQty} × ${chosenFace}`, () => cw!.bid(gameId, chosenQty, chosenFace)); });
on("liar", async () => { sfx("star"); await send("Liar!", () => cw!.callLiar(gameId)); });
on("go", async () => { await openTable(BigInt($<HTMLInputElement>("gid").value || "0")); });
$("sdPrev").addEventListener("click", () => { const r = Number($("sdPrev").dataset.round); if (r) pickRound(r); });
$("sdNext").addEventListener("click", () => { const r = Number($("sdNext").dataset.round); if (r) pickRound(r); });
$("diceMe").addEventListener("click", () => { revealMine().catch((e) => toast(errText(e))); });
$("qMinus").addEventListener("click", () => { chosenQty--; render(); });
$("qPlus").addEventListener("click", () => { chosenQty++; render(); });
$("faces").addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-face]"); if (b && !b.disabled) { chosenFace = Number(b.dataset.face); chosenQty = Math.max(chosenQty, minQty(chosenFace)); render(); } });
document.querySelectorAll<HTMLButtonElement>(".pill.seats").forEach((b) => b.addEventListener("click", () => {
  seatsChoice = Number(b.dataset.seats);
  document.querySelectorAll(".pill.seats").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
}));
document.querySelectorAll<HTMLButtonElement>(".pill.stake").forEach((b) => b.addEventListener("click", () => {
  stakeChoice = Number(b.dataset.stake);
  document.querySelectorAll(".pill.stake").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
}));
$("lobby").addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-open]"); if (b) openTable(BigInt(b.dataset.open!)).catch((x) => toast(errText(x))); });
$<HTMLAnchorElement>("contractLink").href = `${ETHERSCAN}/address/${HUSHDICE_ADDRESS}`;

setInterval(() => {
  if (!g || g.phase !== 1) { $("clock").textContent = ""; return; }
  const left = g.deadline - Math.floor(Date.now() / 1000);
  $("clock").textContent = left > 0 ? `· ${left} s` : "· time is up";
  $("clock").classList.toggle("low", left <= 20);
  if (left <= 0) render();
}, 1000);
let polling = false;
setInterval(async () => {
  if (polling || busy || !gameId) return;
  polling = true;
  try { await refresh(); } catch (e) { log(`Refresh: ${errText(e)}`); } finally { polling = false; }
}, 4000);
setInterval(() => { lobby().catch(() => {}); }, 30000);
setInterval(() => { records().catch(() => {}); }, 15000); // records() itself keeps to one read a minute

// start: a shared invite link opens its table; returning players get their game key back silently
(async () => {
  let hasKey = false;
  try { hasKey = !!localStorage.getItem(KEY_SLOT); } catch { /* ignore */ }
  if (hasKey) await useKey().catch(() => {});
  await lobby().catch((e) => { $("lobby").innerHTML = `<div class="mut small">Could not read tables: ${errText(e)}. Retrying soon.</div>`; });
  const t = new URL(location.href).searchParams.get("table");
  if (t) await openTable(BigInt(t)).catch((e) => toast(errText(e)));
  records().catch(() => {}); // after the table: the records never hold up the game
})();
