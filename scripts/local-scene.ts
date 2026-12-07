// Development only: set up tables on a local hardhat node (FHEVM mock) so the web page can be checked without Sepolia.
import { ethers, fhevm, deployments } from "hardhat";
async function main() {
  await fhevm.initializeCLIApi();
  const d = await deployments.get("HushDice");
  const s = await ethers.getSigners();
  const c: any = await ethers.getContractAt("HushDice", d.address);
  // table A: 3 players in play, two bids made
  await (await c.connect(s[0]).create(3, 0)).wait();
  let id = await c.gameCount();
  await (await c.connect(s[1]).join(id)).wait(); await (await c.connect(s[2]).join(id)).wait();
  // one round settled so there is a showdown to show
  await (await c.connect(s[0]).bid(id, 2, 5)).wait();
  await (await c.connect(s[1]).callLiar(id)).wait();
  const h = await c.getVerdict(id); const r = await fhevm.publicDecrypt([h]);
  await (await c.settle(id, r.abiEncodedClearValues, r.decryptionProof)).wait();
  const g = await c.getGame(id); const t = Number(g.turn);
  await (await c.connect(s[t]).bid(id, 3, 4)).wait();
  // table B: 4 seats, 2 seated, open
  await (await c.connect(s[3]).create(4, 0)).wait(); id = await c.gameCount();
  await (await c.connect(s[4]).join(id)).wait();
  console.log(JSON.stringify({ address: d.address, tables: Number(id) }));
}
main().catch((e) => { console.error(e); process.exit(1); });
