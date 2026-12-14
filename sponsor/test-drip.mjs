// Tests for the gas sponsor (no Sepolia sends). Run: node sponsor/test-drip.mjs
// 1. Worker end to end on a local anvil chain (anvil must be on PATH): a fresh key gets its drip, the drip's gasLimit is the node's
//    estimate +20% (not a fixed 21000), the tx succeeds; bad origin -> 403; a funded key is not funded again.
// 2. Live Sepolia, read-only: dripGasLimit() for a transfer to a brand-new account covers the new ~207k cost (the 12-14 failure).
// 3. Live Sepolia, read-only: the receipt of the real failed drip 0x72bc...bf491 reads status 0 (what the page checks to fail fast),
//    and the 21000 gas it had is below today's estimate (positive control for the bug).
import { spawn } from "node:child_process";
import { JsonRpcProvider, Wallet, parseEther } from "ethers";
import worker from "./worker.js";
import { dripGasLimit } from "./drip.js";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 8897;

const anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "11155111", "--silent", "--block-base-fee-per-gas", "1000000"], { stdio: "ignore" });
try {
  const p = new JsonRpcProvider(`http://127.0.0.1:${PORT}`);
  for (let i = 0; i < 50; i++) { try { await p.getBlockNumber(); break; } catch { await sleep(200); } }
  const sponsor = Wallet.createRandom(); // throwaway key, funded on the local chain only
  await p.send("anvil_setBalance", [sponsor.address, "0x8ac7230489e80000"]);
  const env = { SPONSOR_KEY: sponsor.privateKey, ALLOW_LOCAL: "1", DRIP_MAX_ETH: "0.1" /* anvil prices tips at ~1 gwei */, RPC_URLS: `http://127.0.0.1:${PORT}` };
  const call = (origin, body) => worker.fetch(new Request("http://x/api/gas", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  const fresh = Wallet.createRandom().address;
  const r1 = await call(`http://127.0.0.1:${PORT}`, { address: fresh });
  const j1 = await r1.json();
  ok(r1.status === 200 && j1.ok && j1.funded && /^0x[0-9a-f]{64}$/.test(j1.tx), `fresh key funded (${r1.status} ${JSON.stringify(j1).slice(0, 120)})`);
  if (!j1.tx) throw new Error("no drip tx");
  const tx = await p.getTransaction(j1.tx); const rc = await p.waitForTransaction(j1.tx, 1, 10000);
  const est = await p.estimateGas({ from: tx.from, to: fresh, value: tx.value, blockTag: rc.blockNumber - 1 });
  ok(rc.status === 1, `drip receipt status ${rc.status}`);
  ok(tx.gasLimit === (est * 120n) / 100n, `drip gasLimit ${tx.gasLimit} = estimate ${est} +20%`);
  ok((await p.getBalance(fresh)) === tx.value, `key holds the drip (${tx.value} wei)`);
  const r2 = await call(`http://127.0.0.1:${PORT}`, { address: fresh }); const j2 = await r2.json();
  ok(j2.ok && j2.funded === false, "a funded key is not funded twice");
  const r3 = await call("https://evil.example", { address: Wallet.createRandom().address });
  ok(r3.status === 403, `bad origin -> ${r3.status}`);
} finally { anvil.kill(); }

const sep = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const SPONSOR = "0x8BFfFdE4856aC9CFCae730D76b64352AF152898a";
const live = await dripGasLimit(sep, SPONSOR, Wallet.createRandom().address, parseEther("0.0015"));
ok(live >= 207391n && live < 1_000_000n, `live Sepolia drip gasLimit to a new account: ${live} (>= 207391, < cap)`);
const bad = await sep.getTransactionReceipt("0x72bc6ab921a54407e2338bbb65e3c4bca62d479629a588355af997be244bf491");
ok(bad && bad.status === 0 && bad.gasUsed === 21000n && 21000n < live, `the 12-14 drip (gasLimit 21000) reads status ${bad?.status}: the page's fail-fast check fires on it`);
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
