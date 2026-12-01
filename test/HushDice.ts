import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { HushDice } from "../types";

type Signers = { alice: HardhatEthersSigner; bob: HardhatEthersSigner; eve: HardhatEthersSigner };

async function myDice(c: HushDice, addr: string, id: bigint, round: number, seat: number, who: HardhatEthersSigner) {
  const handles = await c.getDice(id, round, seat);
  const left = (await c.getGame(id)).diceLeft[seat];
  const out: number[] = [];
  for (let i = 0; i < Number(left); i++) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, handles[i], addr, who)));
  return out;
}

function trueCount(all: number[], face: number) {
  return all.filter((d) => d === face || (face !== 1 && d === 1)).length;
}

describe("HushDice", function () {
  let s: Signers;
  let c: HushDice;
  let addr: string;

  before(async function () {
    const [a, b, e] = await ethers.getSigners();
    s = { alice: a, bob: b, eve: e };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    c = (await (await ethers.getContractFactory("HushDice")).deploy()) as unknown as HushDice;
    addr = await c.getAddress();
  });

  async function start() {
    await (await c.connect(s.alice).create()).wait();
    await (await c.connect(s.bob).join(1)).wait();
    return 1n;
  }

  async function settleCall(id: bigint) {
    const h = await c.getVerdict(id);
    const r = await fhevm.publicDecrypt([h]);
    return c.settle(id, r.abiEncodedClearValues, r.decryptionProof);
  }

  it("rolls 5 dice each in 1..6; each player can decrypt only their own", async function () {
    const id = await start();
    const a = await myDice(c, addr, id, 1, 0, s.alice);
    const b = await myDice(c, addr, id, 1, 1, s.bob);
    expect(a.length).to.eq(5);
    for (const d of [...a, ...b]) expect(d).to.be.within(1, 6);
    const bobHandles = await c.getDice(id, 1, 1);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, bobHandles[0], addr, s.alice)).to.be.rejected;
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, bobHandles[0], addr, s.eve)).to.be.rejected;
  });

  it("a call is settled by the contract's own count: verdict equals the count over both hands, loser loses a die", async function () {
    const id = await start();
    const all = [...(await myDice(c, addr, id, 1, 0, s.alice)), ...(await myDice(c, addr, id, 1, 1, s.bob))];
    const face = 5;
    const qty = trueCount(all, face) + 1; // one more than there really is: the bid is wrong
    await (await c.connect(s.alice).bid(id, qty, face)).wait();
    await (await c.connect(s.bob).callLiar(id)).wait();
    await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, false, 0);
    const g = await c.getGame(id);
    expect(g.diceLeft[0]).to.eq(4);
    expect(g.diceLeft[1]).to.eq(5);
    expect(g.round).to.eq(2);
    expect(g.turn).to.eq(0); // the loser starts
  });

  it("a right bid makes the caller lose (exact count, wild 1s counted)", async function () {
    const id = await start();
    const all = [...(await myDice(c, addr, id, 1, 0, s.alice)), ...(await myDice(c, addr, id, 1, 1, s.bob))];
    const face = 3;
    const n = trueCount(all, face);
    if (n === 0) this.skip(); // can't bid 0
    await (await c.connect(s.alice).bid(id, n, face)).wait();
    await (await c.connect(s.bob).callLiar(id)).wait();
    await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, true, 1);
  });

  it("after a round, its dice are publicly decryptable and recompute the verdict", async function () {
    const id = await start();
    await (await c.connect(s.alice).bid(id, 1, 2)).wait();
    await (await c.connect(s.bob).callLiar(id)).wait();
    await (await settleCall(id)).wait();
    const handles = [...(await c.getDice(id, 1, 0)), ...(await c.getDice(id, 1, 1))];
    const r = await fhevm.publicDecrypt(handles.map((h) => h as string));
    const vals = handles.map((h) => Number(r.clearValues[h as string]));
    const ev = (await c.queryFilter(c.filters.Settled(id)))[0];
    expect(ev.args.bidWasRight).to.eq(trueCount(vals, 2) >= 1);
  });

  it("refuses a bad settle proof, illegal raises, out-of-turn moves and outsiders", async function () {
    const id = await start();
    await expect(c.connect(s.bob).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "NotYourTurn");
    await expect(c.connect(s.eve).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "NotPlayer");
    await (await c.connect(s.alice).bid(id, 3, 4)).wait();
    await expect(c.connect(s.bob).bid(id, 3, 3)).to.be.revertedWithCustomError(c, "BadBid"); // lower face, same qty
    await expect(c.connect(s.bob).bid(id, 3, 4)).to.be.revertedWithCustomError(c, "BadBid"); // equal
    await expect(c.connect(s.bob).bid(id, 1, 1)).to.be.revertedWithCustomError(c, "BadBid"); // 1 one < 3 fours
    await (await c.connect(s.bob).bid(id, 2, 1)).wait(); // 2 ones (= 4 of a face) beats 3 fours
    await (await c.connect(s.alice).callLiar(id)).wait();
    const h = await c.getVerdict(id);
    const r = await fhevm.publicDecrypt([h]);
    const flipped = ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [!r.clearValues[h as string]]);
    await expect(c.settle(id, flipped, r.decryptionProof)).to.be.reverted;
  });

  it("no stalling: a player who lets the turn time run out loses the round, claimed by anyone", async function () {
    const id = await start();
    await (await c.connect(s.alice).bid(id, 2, 6)).wait();
    await expect(c.connect(s.eve).claimTimeout(id)).to.be.revertedWithCustomError(c, "TooEarly");
    await time.increase(121);
    await expect(c.connect(s.eve).claimTimeout(id)).to.emit(c, "TimedOut").withArgs(id, 1, 1);
    expect((await c.getGame(id)).diceLeft[1]).to.eq(4);
  });

  it("plays a whole game to the end", async function () {
    const id = await start();
    for (let k = 0; k < 9; k++) {
      const g = await c.getGame(id);
      if (Number(g.phase) === 3) break;
      const starter = g.turn === 0n ? s.alice : s.bob;
      const other = g.turn === 0n ? s.bob : s.alice;
      await (await c.connect(starter).bid(id, 1, 6)).wait();
      await (await c.connect(other).callLiar(id)).wait();
      await (await settleCall(id)).wait();
    }
    const g = await c.getGame(id);
    expect(Number(g.phase)).to.eq(3);
    expect(Number(g.diceLeft[0]) === 0 || Number(g.diceLeft[1]) === 0).to.eq(true);
  });
});
