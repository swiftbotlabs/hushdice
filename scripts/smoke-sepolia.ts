// One live HushDice round on Sepolia with two testnet keys (accounts 0 and 1 of the testnet mnemonic).
import { ethers, fhevm, deployments } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";

async function main() {
  await (fhevm as any).initializeCLIApi();
  const [a, b] = await ethers.getSigners();
  const addr = process.env.HUSHDICE || (await deployments.get("HushDice")).address;
  const c: any = await ethers.getContractAt("HushDice", addr);
  const log = (k: string, v: any) => console.log(JSON.stringify({ t: new Date().toISOString(), [k]: v }));
  log("contract", addr); log("A", a.address); log("B", b.address);
  let tx: any; let id: bigint;
  if (process.env.RESUME_ID) { id = BigInt(process.env.RESUME_ID); log("resume", id.toString()); } else {
  id = await c.connect(a).create.staticCall();
  tx = await c.connect(a).create(); await tx.wait(); log("create", { id: id.toString(), tx: tx.hash });
  tx = await c.connect(b).join(id); await tx.wait(); log("join", tx.hash); }
  log("game", (await c.getGame(id)).map((x: any) => x.toString()));
  const mine = async (seat: number, who: any) => {
    const g = await c.getGame(id); const h = await c.getDice(id, Number(g[6]), seat); const out: number[] = [];
    for (let i = 0; i < Number(g.diceLeft[seat]); i++) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h[i], addr, who)));
    return out;
  };
  log("diceA_userDecrypt", await mine(0, a)); log("diceB_userDecrypt", await mine(1, b));
  let g = await c.getGame(id);
  if (!process.env.RESUME_ID) {
  const starter = g.turn === 0n ? a : b; const other = g.turn === 0n ? b : a;
  tx = await c.connect(starter).bid(id, 3, 4); await tx.wait(); log("bid", { by: starter.address, qty: 3, face: 4, tx: tx.hash });
  tx = await c.connect(other).callLiar(id); await tx.wait(); log("callLiar", { by: other.address, tx: tx.hash }); }
  const vh = await c.getVerdict(id); const r = await fhevm.publicDecrypt([vh]);
  log("verdict_publicDecrypt", String((r as any).clearValues[vh as string]));
  tx = await c.connect(a).settle(id, (r as any).abiEncodedClearValues, (r as any).decryptionProof); const rc = await tx.wait(); log("settle", tx.hash);
  const ev = rc.logs.map((l: any) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter((x: any) => x);
  log("events", ev.map((e: any) => e.name + "(" + e.args.map((x: any) => x.toString()).join(",") + ")"));
  g = await c.getGame(id); log("after", { phase: g.phase.toString(), diceLeft: g.diceLeft.map((x: any) => x.toString()) });
}
main().catch((e) => { console.error("ERROR", e?.shortMessage || e?.message || e); process.exit(1); });
