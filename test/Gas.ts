/* eslint-disable @typescript-eslint/no-explicit-any */
import { ethers, fhevm } from "hardhat";
describe("HushDice gas (mock)", function () {
  it("prints gas per action at 2 and 4 seats", async function () {
    if (!fhevm.isMock) this.skip();
    const s = await ethers.getSigners();
    const chips: any = await (await ethers.getContractFactory("HushChips")).deploy();
    const c: any = await (await ethers.getContractFactory("HushDice")).deploy(await chips.getAddress());
    const g = async (p: any) => Number((await (await p).wait()).gasUsed);
    const out: Record<string, number> = {};
    for (const n of [2, 4]) {
      out[`create (${n} seats)`] = await g(c.connect(s[0]).create(n, 0));
      const id = await c.gameCount();
      for (let i = 1; i < n; i++) out[i === n - 1 ? `last join (rolls ${n * 5} encrypted dice)` : `join seat ${i}`] = await g(c.connect(s[i]).join(id));
      out[`bid (${n})`] = await g(c.connect(s[0]).bid(id, 2, 6));
      out[`callLiar (encrypted count over ${n * 5} dice)`] = await g(c.connect(s[1]).callLiar(id));
      const h = await c.getVerdict(id); const r = await fhevm.publicDecrypt([h]);
      out[`settle (KMS proof check, next roll of ${n * 5 - 1} dice)`] = await g(c.settle(id, r.abiEncodedClearValues, r.decryptionProof));
    }
    // staked 4-player table: stakes pulled at the start, pot paid at the end
    const chipsAddr = await chips.getAddress(); const until = Math.floor(Date.now() / 1000) + 10 ** 6;
    for (let i = 0; i < 4; i++) { await (await chips.connect(s[i]).claim()).wait(); await (await chips.connect(s[i]).setOperator(await c.getAddress(), until)).wait(); }
    void chipsAddr;
    out["create (4 seats, 100 chips)"] = await g(c.connect(s[0]).create(4, 100));
    const id = await c.gameCount();
    for (let i = 1; i < 4; i++) out[i === 3 ? "last join (pulls 4 encrypted stakes, rolls 20 dice)" : `staked join seat ${i}`] = await g(c.connect(s[i]).join(id));
    let last = 0;
    for (let k = 0; k < 40; k++) {
      const st = await c.getGame(id); if (Number(st.phase) === 3) break;
      await (await c.connect(s[Number(st.turn)]).bid(id, 1, 6)).wait();
      const st2 = await c.getGame(id); await (await c.connect(s[Number(st2.turn)]).callLiar(id)).wait();
      const h = await c.getVerdict(id); const r = await fhevm.publicDecrypt([h]);
      last = await g(c.settle(id, r.abiEncodedClearValues, r.decryptionProof));
    }
    out["final settle (pays the encrypted pot, 4 transfers)"] = last;
    console.log(JSON.stringify(out, null, 1));
  });
});
