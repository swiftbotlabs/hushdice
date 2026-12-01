import { BrowserProvider, Contract, JsonRpcProvider, JsonRpcSigner, getAddress } from "ethers";
import { initSDK, createInstance, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { HUSHDICE_ADDRESS, HUSHDICE_ABI, DEPLOY_BLOCK } from "./contract";

// CC0 sound effects by Kenney (kenney.nl): web/public/sfx, licence files included.
const sfx = (n: string) => { try { const a = new Audio(`./sfx/${n}.ogg`); a.volume = 0.5; void a.play(); } catch { /* sound is optional */ } };
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (m: string) => { const el = $("log"); el.textContent = `${new Date().toISOString().slice(11, 19)}  ${m}\n` + el.textContent; };

let signer: JsonRpcSigner | null = null;
let me = "";
let c: Contract;
let fhe: FhevmInstance | null = null;
let gameId = 0n;
let seat = -1;
let myDice: number[] | null = null;
let state: any = null;

async function connect() {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("No browser wallet found. Install one (for example MetaMask) and switch it to Sepolia.");
  const p = new BrowserProvider(eth);
  await p.send("eth_requestAccounts", []);
  if ((await p.getNetwork()).chainId !== 11155111n) await p.send("wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]);
  signer = await new BrowserProvider(eth).getSigner();
  me = getAddress(await signer.getAddress());
  c = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI, signer);
  $("who").textContent = `Connected: ${me.slice(0, 6)}…${me.slice(-4)}`;
  for (const id of ["create", "join", "watch"]) $<HTMLButtonElement>(id).disabled = false;
  log("Loading the FHE toolkit (WASM)…");
  await initSDK();
  fhe = await createInstance({ ...SepoliaConfig, network: eth });
  log("Ready.");
}

// Read-only: anyone (a judge with no wallet) can watch a table and re-check a finished round's verdict from public data alone.
const PUBLIC_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
async function readOnly() {
  const p = new JsonRpcProvider(PUBLIC_RPC);
  c = new Contract(HUSHDICE_ADDRESS, HUSHDICE_ABI, p);
  me = ""; signer = null;
  $("who").textContent = "Watching (no wallet): you can view any table and re-check finished rounds";
  $<HTMLButtonElement>("watch").disabled = false;
  log("Loading the FHE toolkit (WASM)…");
  await initSDK();
  fhe = await createInstance({ ...SepoliaConfig, network: PUBLIC_RPC });
  log("Ready (read-only).");
}

async function send(label: string, p: Promise<any>) {
  log(`${label}: confirm in your wallet…`);
  const tx = await p;
  log(`${label}: sent ${tx.hash}`);
  const r = await tx.wait();
  log(`${label}: confirmed in block ${r.blockNumber}`);
  return r;
}

async function refresh() {
  if (!gameId) return;
  const g = await c.getGame(gameId);
  state = { players: g[0].map((a: string) => getAddress(a)), diceLeft: g[1].map(Number), phase: Number(g[2]), turn: Number(g[3]),
    bidQty: Number(g[4]), bidFace: Number(g[5]), round: Number(g[6]), deadline: Number(g[7]), winner: Number(g[8]) };
  seat = state.players.indexOf(me);
  $("game").hidden = false;
  $("round").textContent = String(state.round);
  const phaseText = ["waiting for a second player", "", "a call is waiting to be settled", "game over"][state.phase];
  $("turnText").textContent = state.phase === 1 ? (seat < 0 ? `player ${state.turn + 1} to play (you are watching)` : state.turn === seat ? "your turn" : "their turn") : phaseText;
  if (state.phase === 3) $("turnText").textContent = state.winner === seat ? "game over: you won" : seat >= 0 ? "game over: you lost" : "game over";
  $("bidText").textContent = state.bidFace ? `At least ${state.bidQty} × ${state.bidFace}` : "No bid yet";
  const total = state.diceLeft[0] + state.diceLeft[1];
  const q = $<HTMLSelectElement>("qty"); const keep = q.value; q.innerHTML = "";
  for (let i = 1; i <= total; i++) q.add(new Option(String(i)));
  if (keep && Number(keep) <= total) q.value = keep;
  if (seat >= 0) {
    $("countText").textContent = `(${state.diceLeft[seat]} left)`;
    const other = 1 - seat;
    $("theirs").innerHTML = Array.from({ length: state.diceLeft[other] }, () => '<div class="die hidden">?</div>').join("");
  } else {
    $("countText").textContent = "(you are not at this table)";
    $("theirs").innerHTML = state.diceLeft.map((n: number, i: number) => `<span class="mut">player ${i + 1}: ${n} dice</span>`).join(" · ");
  }
  drawMine();
  const myTurn = state.phase === 1 && state.turn === seat;
  $<HTMLButtonElement>("bid").disabled = !myTurn;
  $<HTMLButtonElement>("liar").disabled = !(myTurn && state.bidFace);
  $<HTMLButtonElement>("reveal").disabled = !(seat >= 0 && state.phase === 1);
  $<HTMLButtonElement>("settle").disabled = state.phase !== 2;
  $<HTMLButtonElement>("audit").disabled = !(state.round > 1 || state.phase === 3);
  $<HTMLButtonElement>("timeout").disabled = !(state.phase === 1 && Date.now() / 1000 > state.deadline);
}

const PIPS: Record<number, [number, number][]> = {
  1: [[50, 50]], 2: [[28, 28], [72, 72]], 3: [[26, 26], [50, 50], [74, 74]], 4: [[28, 28], [72, 28], [28, 72], [72, 72]],
  5: [[26, 26], [74, 26], [50, 50], [26, 74], [74, 74]], 6: [[28, 24], [72, 24], [28, 50], [72, 50], [28, 76], [72, 76]],
};
const face = (n: number) => `<div class="die rolled" aria-label="${n}">${(PIPS[n] || []).map(([x, y]) => `<i class="pip" style="left:calc(${x}% - 5.5px);top:calc(${y}% - 5.5px)"></i>`).join("")}</div>`;

function drawMine() {
  const n = seat >= 0 && state ? state.diceLeft[seat] : 0;
  $("mine").innerHTML = Array.from({ length: n }, (_, i) =>
    myDice ? face(myDice[i]) : '<div class="die hidden">?</div>').join("");
}

async function revealMine() {
  if (!fhe || !signer || seat < 0) return;
  const handles: string[] = (await c.getDice(gameId, state.round, seat)).slice(0, state.diceLeft[seat]);
  const kp = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = fhe.createEIP712(kp.publicKey, [HUSHDICE_ADDRESS], start, 1);
  const sig = await signer.signTypedData(eip.domain, { UserDecryptRequestVerification: [...eip.types.UserDecryptRequestVerification] }, eip.message);
  const res = await fhe.userDecrypt(handles.map((h) => ({ handle: h, contractAddress: HUSHDICE_ADDRESS })), kp.privateKey, kp.publicKey,
    sig.replace("0x", ""), [HUSHDICE_ADDRESS], me, start, 1);
  myDice = handles.map((h) => Number((res as Record<string, unknown>)[h]));
  sfx("pop");
  log(`Your dice, decrypted only in this browser: ${myDice.join(" ")}`);
  drawMine();
}

async function settle() {
  if (!fhe) return;
  const h: string = await c.getVerdict(gameId);
  log("Asking the decryption network for the verdict bit (public decryption)…");
  const r = await fhe.publicDecrypt([h]);
  const right = Boolean((r.clearValues as Record<string, unknown>)[h]);
  sfx(right ? "hurt" : "win");
  $("verdict").innerHTML = right ? '<span class="ok">The bid was right: the caller loses a die.</span>' : '<span class="no">The bid was wrong: the bidder loses a die.</span>';
  await send("Settle", c.settle(gameId, r.abiEncodedClearValues, r.decryptionProof));
}

/** After a round is settled its dice are publicly decryptable: anyone can recompute the count the contract made under encryption. */
/** Events of one kind for this table, read in block windows from the deploy block (public RPCs cap a log query at ~50k blocks). */
async function events(filter: any): Promise<any[]> {
  const head = await c.runner!.provider!.getBlockNumber();
  const out: any[] = [];
  for (let from = DEPLOY_BLOCK; from <= head; from += 45000) out.push(...(await c.queryFilter(filter, from, Math.min(head, from + 44999))));
  return out;
}

async function audit() {
  if (!fhe) return;
  const round = Number($<HTMLInputElement>("auditRound").value || state.round - 1);
  const ev = (await events(c.filters.Settled(gameId))).find((e: any) => Number(e.args.round) === round) as any;
  const bids = (await events(c.filters.Bid(gameId))).filter((e: any) => Number(e.args.round) === round) as any[];
  if (!ev || !bids.length) throw new Error(`round ${round} has no settled call to check`);
  const last = bids[bids.length - 1].args;
  const rolled = (await events(c.filters.Rolled(gameId))).find((e: any) => Number(e.args.round) === round) as any;
  const n = [Number(rolled.args.dice0), Number(rolled.args.dice1)];
  const hands: number[][] = [];
  for (const s of [0, 1]) {
    const hs: string[] = (await c.getDice(gameId, round, s)).slice(0, n[s]);
    const r = await fhe.publicDecrypt(hs);
    hands.push(hs.map((h) => Number((r.clearValues as Record<string, unknown>)[h])));
  }
  const f = Number(last.face), q = Number(last.qty);
  const count = hands.flat().filter((d) => d === f || (f !== 1 && d === 1)).length;
  const right = count >= q;
  $("auditOut").innerHTML = `Round ${round}: hands ${hands.map((h) => h.join(" ")).join(" | ")}. Bid: at least ${q} × ${f}; the table had ${count}. ` +
    `The bid was ${right ? "right" : "wrong"}; the contract said ${ev.args.bidWasRight ? "right" : "wrong"}: ${right === ev.args.bidWasRight ? '<span class="ok">match</span>' : '<span class="no">MISMATCH</span>'}.`;
}

function on(id: string, fn: () => Promise<void>) {
  $(id).addEventListener("click", () => fn().then(refresh).catch((e) => log(`Error: ${e?.shortMessage || e?.reason || e?.message || e}`)));
}
on("connect", connect);
on("readonly", readOnly);
on("create", async () => {
  const r = await send("Open a table", c.create());
  const ev = r.logs.map((l: any) => { try { return c.interface.parseLog(l); } catch { return null; } }).find((x: any) => x?.name === "GameCreated");
  gameId = ev.args.id; $<HTMLInputElement>("gid").value = String(gameId); myDice = null;
  log(`Table ${gameId} is open. Share its number with your opponent.`);
});
on("join", async () => { gameId = BigInt($<HTMLInputElement>("gid").value); myDice = null; await send("Join", c.join(gameId)); });
on("watch", async () => { gameId = BigInt($<HTMLInputElement>("gid").value); myDice = null; });
on("reveal", revealMine);
on("audit", audit);
on("bid", async () => { sfx("click"); await send("Bid", c.bid(gameId, Number($<HTMLSelectElement>("qty").value), Number($<HTMLSelectElement>("face").value))); });
on("liar", async () => { sfx("star"); await send("Liar!", c.callLiar(gameId)); });
on("settle", async () => { await settle(); myDice = null; });
on("timeout", async () => { await send("Claim timeout", c.claimTimeout(gameId)); myDice = null; });

setInterval(() => {
  if (!state) return;
  const left = state.deadline - Math.floor(Date.now() / 1000);
  $("clock").textContent = state.phase === 1 ? (left > 0 ? `${left} s left this turn` : "turn time is over") : "";
}, 1000);
setInterval(() => { if (gameId && signer) refresh().catch(() => {}); }, 6000);
