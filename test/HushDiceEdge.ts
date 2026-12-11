import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { HushDice, HushChips } from "../types";

// Edge cases: forged and replayed decryption proofs, timeout races, bid rules with wild 1s, knocked-out seats,
// staked tables with chosen winners and short seats, randomness range, chips faucet limits.
// Rounds are steered with timeouts (the player to act who lets the clock run out loses the round), so every
// outcome below is deterministic, not left to the dice.

const TURN = 120;
// Raises follow Perudo: n ones beat up to 2n of another face; going back from ones needs 2n+1.

describe("HushDice edge cases", function () {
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
  async function fund(n: number, opts: { claim?: boolean[] } = {}) {
    const until = (await time.latest()) + 7 * 86400;
    for (let i = 0; i < n; i++) {
      if (opts.claim?.[i] !== false) await (await chips.connect(p[i]).claim()).wait();
      await (await chips.connect(p[i]).setOperator(addr, until)).wait();
    }
  }
  const proofFor = async (id: bigint) => {
    const h = await c.getVerdict(id);
    const r = await fhevm.publicDecrypt([h]);
    return { h, r };
  };
  const settleCall = async (id: bigint) => {
    const { r } = await proofFor(id);
    return c.settle(id, r.abiEncodedClearValues, r.decryptionProof);
  };
  const balance = async (who: HardhatEthersSigner) => {
    const h = await chips.confidentialBalanceOf(who.address);
    if (BigInt(h) === 0n) return 0;
    return Number(await fhevm.userDecryptEuint(FhevmType.euint64, h, await chips.getAddress(), who));
  };
  const hand = async (id: bigint, round: number, seat: number) => {
    const handles = await c.getDice(id, round, seat);
    const left = Number((await c.getGame(id)).diceLeft[seat]);
    const out: number[] = [];
    for (let i = 0; i < left; i++) out.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, handles[i], addr, p[seat])));
    return out;
  };
  const tableDice = async (id: bigint, round: number, seats: number) => {
    const all: number[] = [];
    for (let s = 0; s < seats; s++) all.push(...(await hand(id, round, s)));
    return all;
  };
  /** Smallest legal raise over the standing bid (never on 1s). */
  function raise(q: number, f: number): [number, number] {
    if (f === 0) return [1, 2];
    if (f === 1) return [q * 2, 2];
    if (f < 6) return [q, f + 1];
    return [q + 1, 2];
  }
  /** Make `seat` lose the current round: others raise until it is `seat`'s turn, then its clock runs out. */
  async function loseRound(id: bigint, seat: number) {
    for (let k = 0; k < 8; k++) {
      const g = await c.getGame(id);
      if (Number(g.turn) === seat) break;
      const [q, f] = raise(Number(g.bidQty), Number(g.bidFace));
      await (await c.connect(p[Number(g.turn)]).bid(id, q, f)).wait();
    }
    expect(Number((await c.getGame(id)).turn)).to.eq(seat);
    await time.increase(TURN + 1);
    await (await c.connect(p[4]).claimTimeout(id)).wait();
  }
  /** Knock out every seat except `winner`, in seat order. */
  async function winBy(id: bigint, winner: number, seats: number) {
    for (let s = 0; s < seats; s++) {
      if (s === winner) continue;
      while (Number((await c.getGame(id)).diceLeft[s]) > 0) await loseRound(id, s);
    }
    const g = await c.getGame(id);
    expect(Number(g.phase)).to.eq(3);
    expect(Number(g.winner)).to.eq(winner);
    return g;
  }

  // ------------------------------------------------------------------ decryption proofs
  describe("verdict proofs", function () {
    it("a valid proof from round 1 cannot be replayed to settle round 2", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      const { r: r1 } = await proofFor(id);
      await (await c.settle(id, r1.abiEncodedClearValues, r1.decryptionProof)).wait();
      const g = await c.getGame(id);
      await (await c.connect(p[Number(g.turn)]).bid(id, 1, 3)).wait();
      const g2 = await c.getGame(id);
      await (await c.connect(p[Number(g2.turn)]).callLiar(id)).wait();
      await expect(c.settle(id, r1.abiEncodedClearValues, r1.decryptionProof)).to.be.reverted;
    });

    it("a valid proof for another table's verdict is refused", async function () {
      const a = await table(2);
      await (await c.connect(p[2]).create(2, 0)).wait();
      const b = await c.gameCount();
      await (await c.connect(p[3]).join(b)).wait();
      await (await c.connect(p[0]).bid(a, 1, 2)).wait();
      await (await c.connect(p[1]).callLiar(a)).wait();
      await (await c.connect(p[2]).bid(b, 1, 2)).wait();
      await (await c.connect(p[3]).callLiar(b)).wait();
      const { r: ra } = await proofFor(a);
      await expect(c.settle(b, ra.abiEncodedClearValues, ra.decryptionProof)).to.be.reverted;
      await expect(c.settle(a, ra.abiEncodedClearValues, ra.decryptionProof)).to.emit(c, "Settled");
    });

    it("an empty or truncated proof is refused", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 4)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      const { r } = await proofFor(id);
      await expect(c.settle(id, r.abiEncodedClearValues, "0x")).to.be.reverted;
      const cut = ethers.dataSlice(r.decryptionProof, 0, Math.max(1, ethers.dataLength(r.decryptionProof) - 10));
      await expect(c.settle(id, r.abiEncodedClearValues, cut)).to.be.reverted;
    });

    it("a call settles exactly once; a second settle with the same proof is refused", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 5)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      const { r } = await proofFor(id);
      await (await c.settle(id, r.abiEncodedClearValues, r.decryptionProof)).wait();
      await expect(c.settle(id, r.abiEncodedClearValues, r.decryptionProof)).to.be.revertedWithCustomError(c, "BadState");
      expect((await c.getGame(id)).diceLeft.map(Number).slice(0, 2).reduce((x, y) => x + y)).to.eq(9); // one die lost, once
    });

    it("settle is refused while nobody has called", async function () {
      const id = await table(2);
      await expect(c.settle(id, "0x", "0x")).to.be.revertedWithCustomError(c, "BadState");
      await (await c.connect(p[0]).bid(id, 1, 5)).wait();
      await expect(c.settle(id, "0x", "0x")).to.be.revertedWithCustomError(c, "BadState");
    });

    it("anyone, even an outsider, can deliver the verdict (no player can block it)", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      const { r } = await proofFor(id);
      await expect(c.connect(p[4]).settle(id, r.abiEncodedClearValues, r.decryptionProof)).to.emit(c, "Settled");
    });

    it("the verdict handle in the Called event is the one the contract checks", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      const rc = await (await c.connect(p[1]).callLiar(id)).wait();
      const ev = rc!.logs.map((l) => c.interface.parseLog(l)).find((e) => e?.name === "Called")!;
      expect(ev.args.verdictHandle).to.eq(await c.getVerdict(id));
    });
  });

  // ------------------------------------------------------------------ privacy while a round is open
  describe("privacy", function () {
    it("an open round's dice are not publicly decryptable; they become so only when the round ends", async function () {
      const id = await table(2);
      const h = (await c.getDice(id, 1, 0))[0];
      await expect(fhevm.publicDecrypt([h])).to.be.rejected;
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      await expect(fhevm.publicDecrypt([h])).to.be.rejected; // still hidden while the call is pending
      await (await settleCall(id)).wait();
      const r = await fhevm.publicDecrypt([h]);
      expect(Number(r.clearValues[h as string])).to.be.within(1, 6);
    });

    it("each new round deals fresh encrypted dice; the loser gets one fewer", async function () {
      const id = await table(2);
      const r1 = (await c.getDice(id, 1, 0)).map(String);
      await loseRound(id, 0);
      const r2 = (await c.getDice(id, 2, 0)).map(String);
      expect(r2.slice(0, 4).some((h, i) => h !== r1[i])).to.eq(true);
      expect((await hand(id, 2, 0)).length).to.eq(4);
      expect((await hand(id, 2, 1)).length).to.eq(5);
    });

    it("a player cannot read another seat's dice in any round, nor can the chips contract owner", async function () {
      const id = await table(3);
      await loseRound(id, 0);
      const h = (await c.getDice(id, 2, 2))[0];
      for (const who of [p[0], p[1], p[4]]) await expect(fhevm.userDecryptEuint(FhevmType.euint8, h, addr, who)).to.be.rejected;
    });
  });

  // ------------------------------------------------------------------ timeouts
  describe("timeouts", function () {
    it("a timeout claim exactly at the deadline is too early; one second later it works", async function () {
      const id = await table(2);
      const g = await c.getGame(id);
      await time.setNextBlockTimestamp(Number(g.deadline));
      await expect(c.connect(p[4]).claimTimeout(id)).to.be.revertedWithCustomError(c, "TooEarly");
      await time.setNextBlockTimestamp(Number(g.deadline) + 1);
      await expect(c.connect(p[4]).claimTimeout(id)).to.emit(c, "TimedOut").withArgs(id, 1, 0);
    });

    it("every bid restarts the clock for the next player", async function () {
      const id = await table(2);
      await time.increase(TURN - 10);
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      await time.increase(TURN - 10);
      await expect(c.claimTimeout(id)).to.be.revertedWithCustomError(c, "TooEarly");
      await time.increase(20);
      await expect(c.claimTimeout(id)).to.emit(c, "TimedOut").withArgs(id, 1, 1);
    });

    it("a pending call cannot be timed out (the verdict decides the round, not the clock)", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 1, 2)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      await time.increase(TURN * 5);
      await expect(c.claimTimeout(id)).to.be.revertedWithCustomError(c, "BadState");
      await expect(settleCall(id)).to.emit(c, "Settled");
    });

    it("the starting player who never bids loses the round", async function () {
      const id = await table(3);
      await time.increase(TURN + 1);
      await expect(c.claimTimeout(id)).to.emit(c, "TimedOut").withArgs(id, 1, 0);
      expect((await c.getGame(id)).diceLeft.map(Number)).to.deep.eq([4, 5, 5, 0]);
    });

    it("a staller who keeps timing out is knocked out after five rounds and the game goes on without them", async function () {
      const id = await table(3);
      for (let k = 0; k < 5; k++) await loseRound(id, 0);
      const g = await c.getGame(id);
      expect(g.diceLeft.map(Number)).to.deep.eq([0, 5, 5, 0]);
      expect(Number(g.phase)).to.eq(1);
      expect(Number(g.turn)).to.eq(1); // the next seat with dice starts
      await expect(c.connect(p[0]).bid(id, 1, 2)).to.be.revertedWithCustomError(c, "NotPlayer");
      await expect(c.connect(p[0]).callLiar(id)).to.be.revertedWithCustomError(c, "BadState");
    });

    it("timeouts and calls are refused on a finished game", async function () {
      const id = await table(2);
      await winBy(id, 1, 2);
      await time.increase(TURN * 2);
      await expect(c.claimTimeout(id)).to.be.revertedWithCustomError(c, "BadState");
      await expect(c.connect(p[1]).bid(id, 1, 2)).to.be.revertedWithCustomError(c, "BadState");
      await expect(c.connect(p[1]).callLiar(id)).to.be.revertedWithCustomError(c, "BadState");
    });
  });

  // ------------------------------------------------------------------ bidding rules and wild 1s
  describe("bids and wild 1s", function () {
    it("a raise is more dice, or the same count of a higher face", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 2, 4)).wait();
      await expect(c.connect(p[1]).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "BadBid");
      await (await c.connect(p[1]).bid(id, 2, 5)).wait();
      await (await c.connect(p[0]).bid(id, 3, 2)).wait(); // more dice, any face
      await expect(c.connect(p[1]).bid(id, 2, 6)).to.be.revertedWithCustomError(c, "BadBid");
    });

    it("out of 1s: n ones must be followed by at least 2n+1 of another face", async function () {
      const id = await table(2);
      await (await c.connect(p[0]).bid(id, 2, 1)).wait();
      await expect(c.connect(p[1]).bid(id, 4, 6)).to.be.revertedWithCustomError(c, "BadBid"); // 2n, even of sixes
      await (await c.connect(p[1]).bid(id, 5, 2)).wait(); // 2n+1
    });

    it("into 1s: halving rounds up (4 sixes -> 2 ones ok; 5 twos -> 2 ones refused, 3 ones ok)", async function () {
      const a = await table(2);
      await (await c.connect(p[0]).bid(a, 4, 6)).wait();
      await (await c.connect(p[1]).bid(a, 2, 1)).wait();
      await (await c.connect(p[2]).create(2, 0)).wait();
      const b = await c.gameCount();
      await (await c.connect(p[3]).join(b)).wait();
      await (await c.connect(p[2]).bid(b, 5, 2)).wait();
      await expect(c.connect(p[3]).bid(b, 2, 1)).to.be.revertedWithCustomError(c, "BadBid");
      await (await c.connect(p[3]).bid(b, 3, 1)).wait();
    });

    it("faces must be 1..6 and the count 1..dice in play", async function () {
      const id = await table(2);
      await expect(c.connect(p[0]).bid(id, 1, 0)).to.be.revertedWithCustomError(c, "BadBid");
      await expect(c.connect(p[0]).bid(id, 1, 7)).to.be.revertedWithCustomError(c, "BadBid");
      await expect(c.connect(p[0]).bid(id, 0, 3)).to.be.revertedWithCustomError(c, "BadBid");
      await expect(c.connect(p[0]).bid(id, 11, 3)).to.be.revertedWithCustomError(c, "BadBid");
      await (await c.connect(p[0]).bid(id, 10, 3)).wait(); // every die on the table
    });

    it("the cap on a bid shrinks as dice are lost", async function () {
      const id = await table(2);
      await loseRound(id, 0); // 9 dice in play, seat 0 starts
      await expect(c.connect(p[0]).bid(id, 10, 3)).to.be.revertedWithCustomError(c, "BadBid");
      await (await c.connect(p[0]).bid(id, 9, 3)).wait();
    });

    it("a call needs a standing bid, the caller's turn, and a seat at the table", async function () {
      const id = await table(3);
      await expect(c.connect(p[0]).callLiar(id)).to.be.revertedWithCustomError(c, "BadState"); // no bid yet
      await (await c.connect(p[0]).bid(id, 1, 3)).wait();
      await expect(c.connect(p[2]).callLiar(id)).to.be.revertedWithCustomError(c, "NotYourTurn");
      await expect(c.connect(p[4]).callLiar(id)).to.be.revertedWithCustomError(c, "NotPlayer");
      await (await c.connect(p[1]).callLiar(id)).wait();
      await expect(c.connect(p[2]).bid(id, 2, 3)).to.be.revertedWithCustomError(c, "BadState"); // no bids during a call
    });

    it("wild 1s: a bid of exactly (face + ones) is right, one more is wrong", async function () {
      const id = await table(3);
      const all = await tableDice(id, 1, 3);
      const face = 4;
      const n = all.filter((d) => d === face || d === 1).length;
      if (n === 0) this.skip();
      await (await c.connect(p[0]).bid(id, n, face)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, true, 1);
      // next round: one over the true count
      const all2 = await tableDice(id, 2, 3);
      const n2 = all2.filter((d) => d === face || d === 1).length;
      const g = await c.getGame(id);
      const t = Number(g.turn);
      await (await c.connect(p[t]).bid(id, n2 + 1, face)).wait();
      const nx = Number((await c.getGame(id)).turn);
      await (await c.connect(p[nx]).callLiar(id)).wait();
      await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 2, false, t);
    });

    it("a bid on 1s counts only real 1s (they are not wild for themselves)", async function () {
      const id = await table(4);
      const all = await tableDice(id, 1, 4);
      const ones = all.filter((d) => d === 1).length;
      const q = ones + 1; // wrong if only 1s count
      if (q > 20) this.skip();
      await (await c.connect(p[0]).bid(id, q, 1)).wait();
      await (await c.connect(p[1]).callLiar(id)).wait();
      await expect(settleCall(id)).to.emit(c, "Settled").withArgs(id, 1, false, 0);
    });
  });

  // ------------------------------------------------------------------ seats and lifecycle
  describe("seats and lifecycle", function () {
    it("no joining a started game, an unknown table, or starting twice", async function () {
      const id = await table(2);
      await expect(c.connect(p[2]).join(id)).to.be.revertedWithCustomError(c, "BadState");
      await expect(c.connect(p[2]).join(999)).to.be.revertedWithCustomError(c, "BadState");
      await expect(c.connect(p[0]).start(id)).to.be.revertedWithCustomError(c, "BadState");
    });

    it("events: GameCreated and Joined name the seats; Rolled carries the dice counts", async function () {
      await expect(c.connect(p[0]).create(3, 0)).to.emit(c, "GameCreated").withArgs(1, p[0].address, 3, 0)
        .and.to.emit(c, "Joined").withArgs(1, p[0].address, 0);
      await expect(c.connect(p[1]).join(1)).to.emit(c, "Joined").withArgs(1, p[1].address, 1);
      await expect(c.connect(p[2]).join(1)).to.emit(c, "Rolled").withArgs(1, 1, [5, 5, 5, 0]);
    });

    it("tables are independent: moves on one never touch another", async function () {
      const a = await table(2);
      await (await c.connect(p[2]).create(2, 0)).wait();
      const b = await c.gameCount();
      await (await c.connect(p[3]).join(b)).wait();
      await loseRound(a, 0);
      const gb = await c.getGame(b);
      expect(gb.diceLeft.map(Number)).to.deep.eq([5, 5, 0, 0]);
      expect(Number(gb.round)).to.eq(1);
      await expect(c.connect(p[0]).bid(b, 1, 2)).to.be.revertedWithCustomError(c, "NotPlayer");
    });

    it("a knocked-out seat is skipped in the turn order", async function () {
      const id = await table(3);
      for (let k = 0; k < 5; k++) await loseRound(id, 1);
      expect(Number((await c.getGame(id)).diceLeft[1])).to.eq(0);
      const t0 = Number((await c.getGame(id)).turn);
      await (await c.connect(p[t0]).bid(id, 1, 2)).wait();
      const t1 = Number((await c.getGame(id)).turn);
      expect(t1).to.not.eq(1);
      expect(t1).to.not.eq(t0);
    });

    it("the leaderboard counts every win", async function () {
      for (let k = 0; k < 2; k++) {
        const id = await table(2);
        await winBy(id, 1, 2);
      }
      expect(Number(await c.wins(p[1].address))).to.eq(2);
      expect(Number(await c.wins(p[0].address))).to.eq(0);
    });

    it("dice are always 1..6 and every face shows up over 105 dice (6 rounds, 4 players)", async function () {
      const seen = new Map<number, number>();
      const id = await table(4);
      for (let round = 1; round <= 6; round++) {
        for (const d of await tableDice(id, round, 4)) seen.set(d, (seen.get(d) || 0) + 1);
        if (round < 6) await loseRound(id, (round - 1) % 4);
      }
      const total = [...seen.values()].reduce((x, y) => x + y, 0);
      expect(total).to.eq(20 + 19 + 18 + 17 + 16 + 15);
      for (const f of seen.keys()) expect(f).to.be.within(1, 6);
      for (let f = 1; f <= 6; f++) expect(seen.get(f) || 0, `face ${f}`).to.be.greaterThan(0);
    });
  });

  // ------------------------------------------------------------------ stakes
  describe("stakes", function () {
    it("a free table moves no chips and pays no pot", async function () {
      await fund(2);
      const id = await table(2, 0);
      const rc = await winBy(id, 0, 2);
      expect(Number(rc.winner)).to.eq(0);
      expect(await balance(p[0])).to.eq(1000);
      expect(await balance(p[1])).to.eq(1000);
      expect((await c.queryFilter(c.filters.PotPaid(id))).length).to.eq(0);
    });

    it("a staked table cannot start until every seat has made the game an operator", async function () {
      await (await chips.connect(p[0]).claim()).wait();
      await (await chips.connect(p[1]).claim()).wait();
      await (await chips.connect(p[0]).setOperator(addr, (await time.latest()) + 86400)).wait(); // p[1] did not
      await (await c.connect(p[0]).create(2, 100)).wait();
      await expect(c.connect(p[1]).join(1)).to.be.reverted;
      expect(Number((await c.getGame(1)).phase)).to.eq(0); // still waiting, nobody's chips moved
      expect(await balance(p[0])).to.eq(1000);
    });

    it("4 players, chosen winner seat 2: it takes the 400 pot, the others lose their stake", async function () {
      await fund(4);
      const id = await table(4, 100);
      await winBy(id, 2, 4);
      expect(await balance(p[2])).to.eq(1300);
      for (const i of [0, 1, 3]) expect(await balance(p[i])).to.eq(900);
      expect((await c.queryFilter(c.filters.PotPaid(id))).length).to.eq(1);
    });

    it("4 players, one seat short, a paying seat wins: the pot holds only real stakes (300)", async function () {
      await fund(4, { claim: [true, true, true, false] }); // seat 3 has 0 chips
      const id = await table(4, 100);
      const [, pot] = await c.getStake(id);
      expect(Number(await fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[0]))).to.eq(300);
      await winBy(id, 0, 4);
      expect(await balance(p[0])).to.eq(1200);
      expect(await balance(p[1])).to.eq(900);
      expect(await balance(p[2])).to.eq(900);
      expect(await balance(p[3])).to.eq(0);
    });

    it("3 players, the short seat wins: every paid stake goes back, the short seat gains nothing", async function () {
      await fund(3, { claim: [true, true, false] });
      const id = await table(3, 100);
      await winBy(id, 2, 3);
      expect(await balance(p[0])).to.eq(1000);
      expect(await balance(p[1])).to.eq(1000);
      expect(await balance(p[2])).to.eq(0);
    });

    it("a seat with less than the stake pays nothing (no partial stake) and is treated as short", async function () {
      await fund(2);
      // p[1] moves 950 away, keeping 50 < stake 100
      await (await chips.connect(p[1])["confidentialTransfer(address,bytes32,bytes)"](p[3].address, ...(await enc(p[1], 950)))).wait();
      expect(await balance(p[1])).to.eq(50);
      const id = await table(2, 100);
      const [, pot] = await c.getStake(id);
      expect(Number(await fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[0]))).to.eq(100);
      expect(await balance(p[1])).to.eq(50);
      await winBy(id, 1, 2); // the short seat wins -> refunds
      expect(await balance(p[0])).to.eq(1000);
      expect(await balance(p[1])).to.eq(50);
    });

    it("the pot is readable by every seated player and nobody else", async function () {
      await fund(3);
      const id = await table(3, 10);
      const [, pot] = await c.getStake(id);
      for (let i = 0; i < 3; i++) expect(Number(await fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[i]))).to.eq(30);
      await expect(fhevm.userDecryptEuint(FhevmType.euint64, pot, addr, p[4])).to.be.rejected;
    });
  });

  // ------------------------------------------------------------------ chips
  describe("chips", function () {
    it("whole chips (0 decimals), named Hushdice Chips / HCHIP", async function () {
      expect(Number(await chips.decimals())).to.eq(0);
      expect(await chips.name()).to.eq("Hushdice Chips");
      expect(await chips.symbol()).to.eq("HCHIP");
    });

    it("the daily claim opens exactly 24 h after the last one", async function () {
      await (await chips.connect(p[0]).claim()).wait();
      const last = Number(await chips.lastClaim(p[0].address));
      await time.setNextBlockTimestamp(last + 86399);
      await expect(chips.connect(p[0]).claim()).to.be.revertedWithCustomError(chips, "TooSoon");
      await time.setNextBlockTimestamp(last + 86400);
      await (await chips.connect(p[0]).claim()).wait();
      expect(await balance(p[0])).to.eq(2000);
    });
  });

  async function enc(who: HardhatEthersSigner, amount: number): Promise<[string, string]> {
    const input = fhevm.createEncryptedInput(await chips.getAddress(), who.address);
    input.add64(amount);
    const e = await input.encrypt();
    return [ethers.hexlify(e.handles[0]), ethers.hexlify(e.inputProof)];
  }
});
