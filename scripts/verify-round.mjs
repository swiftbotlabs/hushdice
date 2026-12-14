#!/usr/bin/env node
// Verify one Hushdice round from a terminal, read-only (no key, sends nothing):
//   node scripts/verify-round.mjs <table> [round]        (round: default = the last finished one)
//   TAMPER=1 node scripts/verify-round.mjs 3 2           (flips the verdict bit first: the checks must FAIL)
// 1. reads the round from the game contract's events on Sepolia;
// 2. decodes the verdict bit and the decryption proof from the settle transaction's own input, compares with the Settled event;
// 3. recovers every KMS signature on that bit (EIP-712, "Decryption" domain) and compares with the signer set and threshold of
//    Zama's KMSVerifier on Sepolia, then asks the KMSVerifier to verify the same bytes;
// 4. publicly decrypts all of the round's dice and checks those signatures the same way;
// 5. recounts the last bid and compares with the verdict. Exit code 0 only when every check passes.
import { ethers } from "ethers";

const HUSHDICE = process.env.HUSHDICE_ADDRESS || "0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23";
const DEPLOY_BLOCK = 12286612;
const KMS_VERIFIER = "0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A";
const DOMAIN = { name: "Decryption", version: "1", chainId: 10901, verifyingContract: "0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478" };
const TYPES = { PublicDecryptVerification: [{ name: "ctHandles", type: "bytes32[]" }, { name: "decryptedResult", type: "bytes" }, { name: "extraData", type: "bytes" }] };
const RPCS = (process.env.SEPOLIA_RPC_URLS || "https://sepolia.gateway.tenderly.co,https://eth-sepolia.api.onfinality.io/public,https://ethereum-sepolia-rpc.publicnode.com").split(",");
const ABI = [
  "event Joined(uint256 indexed id, address indexed player, uint8 seat)",
  "event Rolled(uint256 indexed id, uint32 round, uint8[4] diceLeft)",
  "event Bid(uint256 indexed id, uint32 round, uint8 player, uint8 qty, uint8 face)",
  "event Called(uint256 indexed id, uint32 round, uint8 caller, bytes32 verdictHandle)",
  "event Settled(uint256 indexed id, uint32 round, bool bidWasRight, uint8 loser)",
  "event TimedOut(uint256 indexed id, uint32 round, uint8 loser)",
  "function settle(uint256 id, bytes abiEncodedCleartexts, bytes decryptionProof)",
  "function getDice(uint256 id, uint32 round, uint8 seat) view returns (bytes32[5])",
];
const KMS_ABI = ["function getKmsSigners() view returns (address[])", "function getThreshold() view returns (uint256)",
  "function verifyDecryptionEIP712KMSSignatures(bytes32[] handlesList, bytes decryptedResult, bytes decryptionProof) returns (bool)"];

const [tableArg, roundArg] = process.argv.slice(2);
if (!/^\d+$/.test(tableArg || "")) { console.error("usage: node scripts/verify-round.mjs <table> [round]"); process.exit(2); }
const table = BigInt(tableArg);
const net = ethers.Network.from(11155111);
const nodes = RPCS.map((u) => new ethers.JsonRpcProvider(u.trim(), net, { staticNetwork: net }));
async function any(fn) { let last; for (const p of nodes) { try { const r = await fn(p); if (r != null) return r; } catch (e) { last = e; } } throw last || new Error("no node answered"); }
const iface = new ethers.Interface(ABI);
let failed = 0;
const say = (ok, title, detail) => { if (ok === false) failed++; console.log(`${ok === true ? "PASS" : ok === false ? "FAIL" : "INFO"}  ${title}\n      ${detail}`); };

async function checkProof(handles, decryptedResult, proof) {
  const k = new ethers.Contract(KMS_VERIFIER, KMS_ABI, nodes[0]);
  const signers = (await any((p) => k.connect(p).getKmsSigners())).map((a) => a.toLowerCase());
  const threshold = Number(await any((p) => k.connect(p).getThreshold()));
  const b = ethers.getBytes(proof), n = b[0], extraData = ethers.hexlify(b.slice(1 + 65 * n));
  const rec = Array.from({ length: n }, (_, i) => ethers.verifyTypedData(DOMAIN, TYPES, { ctHandles: handles, decryptedResult, extraData }, ethers.hexlify(b.slice(1 + 65 * i, 66 + 65 * i))).toLowerCase());
  const valid = [...new Set(rec.filter((a) => signers.includes(a)))];
  let onchain = false;
  try { onchain = await any((p) => k.connect(p).verifyDecryptionEIP712KMSSignatures.staticCall(handles, decryptedResult, proof)); } catch { onchain = false; }
  return { ok: valid.length >= threshold && onchain, line: `${valid.length}/${n} recovered signers are in the KMS set of ${signers.length} (threshold ${threshold}); KMSVerifier.verifyDecryptionEIP712KMSSignatures -> ${onchain}` };
}

const head = await any((p) => p.getBlockNumber());
const evs = [];
for (let from = DEPLOY_BLOCK; from <= head; from += 45000) {
  const to = Math.min(head, from + 44999);
  const logs = await any((p) => p.getLogs({ address: HUSHDICE, topics: [null, ethers.zeroPadValue(ethers.toBeHex(table), 32)], fromBlock: from, toBlock: to }));
  for (const l of logs) { try { const x = iface.parseLog(l); if (x) evs.push({ name: x.name, args: x.args, tx: l.transactionHash }); } catch { /* not ours */ } }
}
const ends = evs.filter((e) => e.name === "Settled" || e.name === "TimedOut");
if (!ends.length) { console.error(`table ${table}: no finished round`); process.exit(1); }
const round = roundArg ? Number(roundArg) : Number(ends[ends.length - 1].args.round);
const end = ends.find((e) => Number(e.args.round) === round);
if (!end) { console.error(`table ${table} round ${round} has not ended; finished: ${ends.map((e) => e.args.round).join(", ")}`); process.exit(1); }
const rolled = evs.find((e) => e.name === "Rolled" && Number(e.args.round) === round);
const bids = evs.filter((e) => e.name === "Bid" && Number(e.args.round) === round);
const called = evs.find((e) => e.name === "Called" && Number(e.args.round) === round);
const last = bids[bids.length - 1]?.args;
const qty = last ? Number(last.qty) : 0, face = last ? Number(last.face) : 0;
console.log(`Hushdice ${HUSHDICE} on Sepolia, table ${table}, round ${round}\n`);
say(true, "round on chain", `${bids.length} bids, last: seat ${last?.player} bids at least ${qty} x ${face}; end: ${end.name} tx ${end.tx}`);

let verdict = null;
if (end.name === "Settled") {
  const [tx, rc] = await Promise.all([any((p) => p.getTransaction(end.tx)), any((p) => p.getTransactionReceipt(end.tx))]);
  let [, clear, proof] = iface.decodeFunctionData("settle", tx.data);
  // TAMPER=1: flip the bit before checking, to see the signature check fail (a control that the checks can fail at all)
  if (process.env.TAMPER) clear = ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [!ethers.AbiCoder.defaultAbiCoder().decode(["bool"], clear)[0]]);
  verdict = ethers.AbiCoder.defaultAbiCoder().decode(["bool"], clear)[0];
  say(verdict === end.args.bidWasRight && rc.status === 1, `verdict in the settle tx${process.env.TAMPER ? " (TAMPERED)" : ""}`, `bit ${verdict ? 1 : 0} (${verdict ? "bid right" : "bluff"}), Settled event says ${end.args.bidWasRight}, tx status ${rc.status}`);
  const s = await checkProof([called.args.verdictHandle], clear, proof);
  say(s.ok, "KMS signatures on the verdict", s.line);
} else say(null, "timeout round", "no verdict to check");

const { createInstance, SepoliaConfig } = await import("@zama-fhe/relayer-sdk/node");
const fhe = await createInstance({ ...SepoliaConfig, network: RPCS[0] });
const counts = Array.from(rolled.args.diceLeft).map(Number);
const game = new ethers.Contract(HUSHDICE, ABI, nodes[0]);
const per = [];
for (let s = 0; s < counts.length; s++) per.push(counts[s] ? (await any((p) => game.connect(p).getDice(table, round, s))).slice(0, counts[s]) : []);
const r = await fhe.publicDecrypt(per.flat());
const hands = per.map((hs) => hs.map((h) => Number(r.clearValues[h])));
const ds = await checkProof(per.flat(), r.abiEncodedClearValues, r.decryptionProof);
say(ds.ok, "public decryption of the dice", `${hands.map((h, i) => h.length ? `seat ${i}: ${h.join(" ")}` : "").filter(Boolean).join(" | ")}\n      ${ds.line}`);
if (verdict !== null) {
  const count = hands.flat().filter((d) => d === face || (face !== 1 && d === 1)).length;
  say((count >= qty) === verdict, "recount", `${count} dice show ${face}${face !== 1 ? " or a wild 1" : ""}; bid ${qty} -> ${count >= qty ? "right" : "bluff"}; signed verdict ${verdict ? "right" : "bluff"}`);
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nALL CHECKS PASS");
process.exit(failed ? 1 : 0);
