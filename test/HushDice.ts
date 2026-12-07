import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { HushDice, HushChips } from "../types";

async function handDice(c: HushDice, addr: string, id: bigint, round: number, seat: number, who: HardhatEthersSigner) {
  const handles = await c.getDice(id, round, seat);
  const left = (await c.getGame(id)).diceLeft[seat];
  const out: number[] = [];
  for (let i = 0; i < Number(left); i++) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, handles[i], addr, who)));
  return out;
}

const trueCount = (all: number[], face: number) => all.filter((d) => d === face || (face !== 1 && d === 1)).length;

describe("HushDice (2 to 4 players)", function () {
  let p: HardhatEthersSigner[]; // p[0..3] players, p[4] outsider
  let c: HushDice;
  let chips: HushChips;
  let addr: string;

  before(async function () {
    p = (await ethers.getSigners()).slice(0, 5);
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    chips = (await (await ethers.getContractFactory("HushChips")).deploy()) as unknown as HushChips;
    c = (await (await ethers.getContractFactory("HushDice")).deploy(await chips.getAddress())) as unknown as HushDice;
    addr = await c.getAddress();
  });

  async function table(n: number, stake = 0) {
    await (await c.connect(p[0]).create(n, stake)).wait();
    const id = await c.gameCount();
    for (let i = 1; i < n; i++) await (await c.connect(p[i]).join(id)).wait();
    return id;
  }

  const settleCall = async (id: bigint) => {
    const h = await c.getVerdict(id);
    const r = await fhevm.publicDecrypt([h]);
    return c.settle(id, r.abiEncodedClearValues, r.decryptionProof);
  };

  it("seats 2..4 only; starts by itself when full; dice in 1..6 and each player can decrypt only their own", async function () {
    await expect(c.create(1, 0)).to.be.revertedWithCustomError(c, "BadSeats");
    await expect(c.create(5, 0)).to.be.revertedWithCustomError(c, "BadSeats");
    const id = await table(3);
    const g = await c.getGame(id);
    expect(Number(g.phase)).to.eq(1);
    expect(g.diceLeft.map(Number)).to.deep.eq([5, 5, 5, 0]);
    for (let s = 0; s < 3; s++) for (const d of await handDice(c, addr, id, 1, s, p[s])) expect(d).to.be.within(1, 6);
    const h1 = (await c.getDice(id, 1, 1))[0];
    for (const who of [p[0], p[2], p[4]]) await expect(fhevm.userDecryptEuint(FhevmType.euint8, h1, addr, who)).to.be.rejected;
    await expect(c.connect(p[3]).join(id)).to.be.revertedWithCustomError(c, "BadState"); // full
  });

  it("refuses a second seat for the same address; the host may start early", async function () {
    await (await c.connect(p[0]).create(4, 0)).wait();
    await expect(c.connect(p[0]).join(1)).to.be.revertedWithCustomError(c, "BadState");
    await expect(c.connect(p[0]).start(1)).to.be.revertedWithCustomError(c, "BadState"); // alone
    await (await c.connect(p[1]).join(1)).wait();
    await expect(c.connect(p[1]).start(1)).to.be.revertedWithCustomError(c, "BadState"); // not the host
    await (await c.connect(p[0]).start(1)).wait();
    const g = await c.getGame(1);
    expect(Number(g.seats)).to.eq(2);
    expect(Number(g.phase)).to.eq(1);
  });

  it("4 players: a call counts every hand under encryption (wrong bid: the bidder loses a die)", async function () {
    const id = await table(4);
    const all: number[] = [];
    for (let s = 0; s < 4; s++) all.push(...(await handDice(c, addr, id, 1, s, p[s])));
    const face = 5;
    const qty = trueCount(all, face) + 1; // one more than the table holds
    await (await c.connect(p[0]).bid(id, qty, face)).wait();
    await (await c.connect(p[1]).callLiar(id)).wait();
    await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, false, 0);
    const g = await c.getGame(id);
    expect(g.diceLeft.map(Number)).to.deep.eq([4, 5, 5, 5]);
    expect(Number(g.turn)).to.eq(0); // the loser starts
  });

  it("an exact bid is right (wild 1s counted across all hands): the caller loses", async function () {
    const id = await table(3);
    const all: number[] = [];
    for (let s = 0; s < 3; s++) all.push(...(await handDice(c, addr, id, 1, s, p[s])));
    const face = 3;
    const n = trueCount(all, face);
    if (n === 0) this.skip();
    await (await c.connect(p[0]).bid(id, n, face)).wait();
    await (await c.connect(p[1]).callLiar(id)).wait();
    await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, true, 1);
    expect((await c.getGame(id)).diceLeft.map(Number)).to.deep.eq([5, 4, 5, 0]);
  });

  it("turns rotate in seat order and a bid may not exceed the dice in play", async function () {
    const id = await table(3);
    await expect(c.connect(p[1]).bid(id, 1, 2)).to.be.revertedWithCustomError(c, "NotYourTurn");
    await expect(c.connect(p[0]).bid(id, 16, 2)).to.be.revertedWithCustomError(c, "BadBid"); // 15 dice in play
    await (await c.connect(p[0]).bid(id, 1, 2)).wait();
    expect(Number((await c.getGame(id)).turn)).to.eq(1);
    await (await c.connect(p[1]).bid(id, 1, 3)).wait();
    expect(Number((await c.getGame(id)).turn)).to.eq(2);
    await (await c.connect(p[2]).bid(id, 1, 4)).wait();
    expect(Number((await c.getGame(id)).turn)).to.eq(0);
  });

  it("after a round its dice are publicly decryptable and recompute the verdict", async function () {
    const id = await table(3);
    await (await c.connect(p[0]).bid(id, 2, 2)).wait();
    await (await c.connect(p[1]).callLiar(id)).wait();
    await (await settleCall(id)).wait();
    const handles: string[] = [];
    for (let s = 0; s < 3; s++) handles.push(...((await c.getDice(id, 1, s)) as unknown as string[]));
    const r = await fhevm.publicDecrypt(handles);
    const vals = handles.map((h) => Number(r.clearValues[h]));
    const ev = (await c.queryFilter(c.filters.Settled(id)))[0];
    expect(ev.args.bidWasRight).to.eq(trueCount(vals, 2) >= 2);
  });

  it("refuses a forged verdict, illegal raises, out-of-turn moves and outsiders", async function () {
    const id = await table(2);
    await expect(c.connect(p[1]).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "NotYourTurn");
    await expect(c.connect(p[4]).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "NotPlayer");
    await (await c.connect(p[0]).bid(id, 3, 4)).wait();
    await expect(c.connect(p[1]).bid(id, 3, 3)).to.be.revertedWithCustomError(c, "BadBid");
    await expect(c.connect(p[1]).bid(id, 3, 4)).to.be.revertedWithCustomError(c, "BadBid");
    await expect(c.connect(p[1]).bid(id, 1, 1)).to.be.revertedWithCustomError(c, "BadBid"); // 1 one < 3 fours
    await (await c.connect(p[1]).bid(id, 2, 1)).wait(); // 2 ones beat 3 fours
    await (await c.connect(p[0]).callLiar(id)).wait();
    const h = await c.getVerdict(id);
    const r = await fhevm.publicDecrypt([h]);
    const flipped = ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [!r.clearValues[h as string]]);
    await expect(c.settle(id, flipped, r.decryptionProof)).to.be.reverted;
  });

  it("no stalling: a player who lets the turn run out loses the round, claimed by anyone", async function () {
    const id = await table(2);
    await (await c.connect(p[0]).bid(id, 2, 6)).wait();
    await expect(c.connect(p[4]).claimTimeout(id)).to.be.revertedWithCustomError(c, "TooEarly");
    await time.increase(121);
    await expect(c.connect(p[4]).claimTimeout(id)).to.emit(c, "TimedOut").withArgs(id, 1, 1);
    expect(Number((await c.getGame(id)).diceLeft[1])).to.eq(4);
  });

  it("3 players to the end: knocked-out seats are skipped and the winner is on the leaderboard", async function () {
    const id = await table(3);
    for (let k = 0; k < 40; k++) {
      const g = await c.getGame(id);
      if (Number(g.phase) === 3) break;
      const t = Number(g.turn);
      await (await c.connect(p[t]).bid(id, 1, 6)).wait();
      const g2 = await c.getGame(id);
      expect(Number(g2.diceLeft[Number(g2.turn)])).to.be.greaterThan(0); // never a knocked-out seat
      await (await c.connect(p[Number(g2.turn)]).callLiar(id)).wait();
      await (await settleCall(id)).wait();
    }
    const g = await c.getGame(id);
    expect(Number(g.phase)).to.eq(3);
    const alive = g.diceLeft.map(Number).filter((n) => n > 0);
    expect(alive.length).to.eq(1);
    expect(Number(g.diceLeft[Number(g.winner)])).to.be.greaterThan(0);
    expect(Number(await c.wins(g.players[Number(g.winner)]))).to.eq(1);
  });

  const balance = async (who: HardhatEthersSigner) => {
    const h = await chips.confidentialBalanceOf(who.address);
    if (BigInt(h) === 0n) return 0;
    return Number(await fhevm.userDecryptEuint(FhevmType.euint64, h, await chips.getAddress(), who));
  };
  async function playOut(id: bigint) {
    for (let k = 0; k < 60; k++) {
      const g = await c.getGame(id);
      if (Number(g.phase) === 3) return g;
      await (await c.connect(p[Number(g.turn)]).bid(id, 1, 6)).wait();
      const g2 = await c.getGame(id);
      await (await c.connect(p[Number(g2.turn)]).callLiar(id)).wait();
      await (await settleCall(id)).wait();
    }
    throw new Error("game did not end");
  }

  it("chips: an ERC-7984 faucet with private balances, one claim a day", async function () {
    await (await chips.connect(p[0]).claim()).wait();
    expect(await balance(p[0])).to.eq(1000);
    await expect(chips.connect(p[0]).claim()).to.be.revertedWithCustomError(chips, "TooSoon");
    const h = await chips.confidentialBalanceOf(p[0].address);
    await expect(fhevm.userDecryptEuint(FhevmType.euint64, h, await chips.getAddress(), p[1])).to.be.rejected; // nobody else
    await time.increase(86401);
    await (await chips.connect(p[0]).claim()).wait();
    expect(await balance(p[0])).to.eq(2000);
  });

  it("staked 3-player table: stakes pulled encrypted at the start, the winner takes the pot (pot readable by players only)", async function () {
    const until = (await time.latest()) + 86400;
    for (let i = 0; i < 3; i++) { await (await chips.connect(p[i]).claim()).wait(); await (await chips.connect(p[i]).setOperator(addr, until)).wait(); }
    const id = await table(3, 100);
    for (let i = 0; i < 3; i++) expect(await balance(p[i])).to.eq(900);
    const [stake, pot] = await c.getStake(id);
    expect(Number(stake)).to.eq(100);
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[1]))).to.eq(300);
    await expect(fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[4])).to.be.rejected;
    const g = await playOut(id);
    const w = Number(g.winner);
    for (let i = 0; i < 3; i++) expect(await balance(p[i])).to.eq(i === w ? 1200 : 900);
  });

  it("staked table with a seat that cannot pay: nothing reverts; if that seat wins, every stake goes back", async function () {
    const until = (await time.latest()) + 86400;
    await (await chips.connect(p[0]).claim()).wait();
    for (let i = 0; i < 2; i++) await (await chips.connect(p[i]).setOperator(addr, until)).wait(); // p[1] never claimed: 0 chips
    const id = await table(2, 100);
    const [, pot] = await c.getStake(id);
    expect(Number(await fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[0]))).to.eq(100); // only p[0] really paid
    const g = await playOut(id);
    // p[0] wins: takes the pot (its own 100 back). p[1] wins: it paid nothing, so every stake is refunded. Either way:
    expect(Number(g.winner)).to.be.within(0, 1);
    expect(await balance(p[0])).to.eq(1000);
    expect(await balance(p[1])).to.eq(0); // the short seat can never profit
  });

  it("a staked 4-player start (stakes + 20 encrypted dice) fits the HCU limits", async function () {
    const until = (await time.latest()) + 86400;
    for (let i = 0; i < 4; i++) { await (await chips.connect(p[i]).claim()).wait(); await (await chips.connect(p[i]).setOperator(addr, until)).wait(); }
    const id = await table(4, 50);
    expect(Number((await c.getGame(id)).phase)).to.eq(1);
  });
});
