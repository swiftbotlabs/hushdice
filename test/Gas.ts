import { ethers, fhevm } from "hardhat";
describe("HushDice gas (mock)", function () {
  it("prints gas per action", async function () {
    if (!fhevm.isMock) this.skip();
    const [a, b] = await ethers.getSigners();
    const c: any = await (await ethers.getContractFactory("HushDice")).deploy();
    const g = async (p: any) => Number((await (await p).wait()).gasUsed);
    const out: Record<string, number> = {};
    out.create = await g(c.connect(a).create());
    out["join (rolls 10 encrypted dice)"] = await g(c.connect(b).join(1));
    out.bid = await g(c.connect(a).bid(1, 2, 6));
    out["callLiar (encrypted count over 10 dice)"] = await g(c.connect(b).callLiar(1));
    const h = await c.getVerdict(1); const r = await fhevm.publicDecrypt([h]);
    out["settle (KMS proof check, next round rolls 9 dice)"] = await g(c.settle(1, r.abiEncodedClearValues, r.decryptionProof));
    console.log(JSON.stringify(out, null, 1));
  });
});
