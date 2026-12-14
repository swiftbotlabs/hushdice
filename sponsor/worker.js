// Hushdice gas sponsor: the Cloudflare Worker in front of the static page. POST /api/gas {address} sends a fresh game key a little
// Sepolia test ETH, so a visitor can play on chain with one click and no wallet or faucet. Everything else is the static page.
//
// It is a testnet faucet with narrow rules, not a relayer: it never signs anything for the player and never sees the player's key
// (the key is made in the player's browser; only its address comes here). Moves are still the player's own transactions.
// Limits: the address must hold less than MIN_KEEP; at most 2 requests a minute per IP (rate-limit binding, if bound); the drip
// covers ~30M gas at the current fee, between DRIP_MIN and DRIP_MAX; the sponsor keeps RESERVE for itself and stops when below it.
// Secrets: SPONSOR_KEY (wrangler secret, a Sepolia-only key funded with a small amount). Nothing secret is ever returned or logged.
// Gas: the drip's own gas limit comes from eth_estimateGas (+20%), never a fixed 21000: a transfer that creates an account costs
// ~207k gas on Sepolia now (see drip.js). The tx hash goes back to the page at once; the page reads its receipt and shows a
// reverted drip straight away.
import { JsonRpcProvider, Network, Wallet, getAddress, isAddress, formatEther, parseEther } from "ethers";
import { dripGasLimit } from "./drip.js";

const RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.gateway.tenderly.co", "https://1rpc.io/sepolia"];
const MIN_KEEP = parseEther("0.0004");
const DRIP_MIN = parseEther("0.0015");
const DRIP_MAX = parseEther("0.006");
const RESERVE = parseEther("0.003");
// A full game for one seat is well under this. Measured on live Sepolia 2026-12-14 (eth_simulateV1, new pricing): create 254,771;
// join + encrypted roll 4,248,522; bid ~38k; callLiar 1,302,762; a settle rolls the next round (~4-7M). At today's ~0.002 gwei the
// DRIP_MIN floor (0.0015 ETH) buys ~750M gas, so DRIP_MIN, not this budget, sets the drip until fees pass ~50 gwei.
const GAS_BUDGET = 30_000_000n;
const ORIGINS = ["https://hushdice.swiftbotlab.workers.dev"];

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: {
  "content-type": "application/json", "cache-control": "no-store", "cross-origin-resource-policy": "same-origin", "x-content-type-options": "nosniff" } });

async function withNode(fn, env) {
  const net = Network.from(11155111);
  let last;
  for (const u of env.RPC_URLS ? env.RPC_URLS.split(",") : RPCS) {
    try { return await fn(new JsonRpcProvider(u, net, { staticNetwork: net })); } catch (e) { last = e; }
  }
  throw last;
}

async function gas(req, env) {
  if (req.method !== "POST") return json(405, { ok: false, message: "POST only." });
  const origin = req.headers.get("origin") || "";
  const local = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin) && env.ALLOW_LOCAL === "1";
  if (!ORIGINS.includes(origin) && !local) return json(403, { ok: false, message: "Use the Hushdice page." });
  if (!env.SPONSOR_KEY) return json(503, { ok: false, message: "The house gas tank is not set up right now." });
  const ip = req.headers.get("cf-connecting-ip") || "local";
  if (env.GAS_IP) {
    const { success } = await env.GAS_IP.limit({ key: ip });
    if (!success) return json(429, { ok: false, message: "Too many requests from your network. Try again in a minute." });
  }
  if (Number(req.headers.get("content-length") || 0) > 200) return json(400, { ok: false, message: "Bad request." });
  const text = await req.text();
  if (text.length > 200) return json(400, { ok: false, message: "Bad request." });
  let address = "";
  try { address = JSON.parse(text).address; } catch { /* bad json */ }
  if (typeof address !== "string" || !isAddress(address)) return json(400, { ok: false, message: "Bad address." });
  address = getAddress(address);
  try {
    return await withNode(async (p) => {
      const have = await p.getBalance(address);
      if (have >= MIN_KEEP) return json(200, { ok: true, funded: false, amount: formatEther(have), message: "This game key already has gas." });
      const w = new Wallet(env.SPONSOR_KEY, p);
      const [left, fee, nonce] = await Promise.all([p.getBalance(w.address), p.getFeeData(), p.getTransactionCount(w.address, "pending")]);
      const per = fee.maxFeePerGas ?? fee.gasPrice ?? parseEther("0.000000001");
      let amount = per * GAS_BUDGET;
      if (amount < DRIP_MIN) amount = DRIP_MIN;
      if (amount > (env.DRIP_MAX_ETH ? parseEther(env.DRIP_MAX_ETH) : DRIP_MAX)) return json(503, { ok: false, message: "Sepolia gas is unusually expensive right now, so the house can't cover it. Try again later or fund your key." });
      const gasLimit = await dripGasLimit(p, w.address, address, amount);
      if (left < amount + gasLimit * per + RESERVE) return json(503, { ok: false, message: "The house gas tank is empty right now." });
      const tx = await w.sendTransaction({ to: address, value: amount, nonce, gasLimit,
        maxFeePerGas: fee.maxFeePerGas ?? undefined, maxPriorityFeePerGas: fee.maxPriorityFeePerGas ?? undefined, gasPrice: fee.maxFeePerGas ? undefined : fee.gasPrice });
      return json(200, { ok: true, funded: true, tx: tx.hash, amount: formatEther(amount), gasLimit: String(gasLimit) });
    }, env);
  } catch {
    return json(503, { ok: false, message: "The house could not cover your gas just now." });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/gas") return gas(req, env);
    return env.ASSETS.fetch(req);
  },
};
