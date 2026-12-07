// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint8, euint64, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title HushDice: Liar's Dice for 2 to 4 players where the dice stay encrypted and the contract settles every call itself
/// @notice Every player has 5 dice, rolled on chain with FHE randomness; each player can decrypt only their own.
///         A bid is "at least `qty` dice on the whole table show `face`" (1s are wild unless the bid is on 1s). The player whose
///         turn it is either raises or calls "liar" on the standing bid. On a call the contract counts the face across EVERY
///         encrypted hand and publishes only the one-bit verdict for public decryption. Anyone can then settle with the KMS-signed
///         cleartext: nobody has to reveal a hand, so a losing player can't stall. A player who lets the turn time run out loses
///         the round (anyone can claim it). After a round ends its dice become publicly decryptable, so anyone can recompute
///         the verdict. Last player with dice wins.
///         Optional stakes in HushChips (ERC-7984): when a staked game starts, each seat's stake is pulled as an encrypted
///         transfer. A confidential transfer that the balance can't cover moves 0 instead of reverting, so whether a seat really paid
///         is itself encrypted (`paid`). At the end the winner takes the encrypted pot if they paid; if they did not, every seat gets
///         back exactly what it put in. Nobody learns anyone's balance, or who was short.
/// @dev    Not audited. HCU budget at 4 players (20 dice): a roll is ~0.7M HCU per die (randEuint16 + rem + add), a call ~0.28M
///         per die, all independent per die except the running count (depth ~1.9M), inside the 20M / 5M per-transaction limits.
contract HushDice is ZamaEthereumConfig {
    uint8 public constant DICE = 5;
    uint8 public constant MAX_SEATS = 4;
    uint64 public constant TURN_SECONDS = 120;

    enum Phase { Waiting, Bidding, Calling, Over }

    struct Game {
        address[MAX_SEATS] players;
        uint8[MAX_SEATS] diceLeft;
        uint8 seats; // table size chosen by the host (2..4)
        uint8 joined; // seats taken
        Phase phase;
        uint8 turn; // seat to act
        uint8 bidQty;
        uint8 bidFace; // 0 = no bid yet this round
        uint8 bidder; // seat that made the standing bid
        uint8 caller; // seat that called "liar"
        uint32 round;
        uint64 deadline;
        ebool verdict; // true = the bid was right (the caller loses a die)
        uint8 winner;
        uint64 stake; // chips per seat, 0 = a free table
        euint64 pot; // encrypted sum of what the seats really paid
    }

    uint256 public gameCount;
    mapping(uint256 => Game) private games;
    // dice[gameId][round][seat][i]
    mapping(uint256 => mapping(uint32 => mapping(uint8 => euint8[DICE]))) private dice;
    /// @notice Games won per address (public leaderboard).
    mapping(address => uint32) public wins;
    /// @notice The chips used for stakes (ERC-7984).
    IERC7984 public immutable chips;
    // what each seat really paid in (encrypted; 0 if its balance could not cover the stake)
    mapping(uint256 => euint64[MAX_SEATS]) private paidIn;

    constructor(IERC7984 chips_) {
        chips = chips_;
    }

    event GameCreated(uint256 indexed id, address indexed host, uint8 seats, uint64 stake);
    event PotPaid(uint256 indexed id, bytes32 potHandle);
    event Joined(uint256 indexed id, address indexed player, uint8 seat);
    event Rolled(uint256 indexed id, uint32 round, uint8[MAX_SEATS] diceLeft);
    event Bid(uint256 indexed id, uint32 round, uint8 player, uint8 qty, uint8 face);
    event Called(uint256 indexed id, uint32 round, uint8 caller, bytes32 verdictHandle);
    event Settled(uint256 indexed id, uint32 round, bool bidWasRight, uint8 loser);
    event TimedOut(uint256 indexed id, uint32 round, uint8 loser);
    event GameOver(uint256 indexed id, uint8 winner, address winnerAddress);

    error BadState();
    error NotYourTurn();
    error BadBid();
    error NotPlayer();
    error TooEarly();
    error BadSeats();

    /// @notice Open a table for `seats` players (2..4) and a stake in chips per seat (0 = free). The host takes seat 0.
    ///         For a staked table every player first makes this contract an operator of their chips (`chips.setOperator`).
    function create(uint8 seats, uint64 stake) external returns (uint256 id) {
        if (seats < 2 || seats > MAX_SEATS) revert BadSeats();
        id = ++gameCount;
        Game storage g = games[id];
        g.seats = seats;
        g.stake = stake;
        g.players[0] = msg.sender;
        g.joined = 1;
        emit GameCreated(id, msg.sender, seats, stake);
        emit Joined(id, msg.sender, 0);
    }

    /// @notice Take the next free seat. The game starts by itself when the table is full.
    function join(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Waiting || g.joined == 0 || g.joined >= g.seats) revert BadState();
        for (uint8 i = 0; i < g.joined; i++) if (g.players[i] == msg.sender) revert BadState();
        uint8 seat = g.joined;
        g.players[seat] = msg.sender;
        g.joined = seat + 1;
        emit Joined(id, msg.sender, seat);
        if (g.joined == g.seats) _start(id);
    }

    /// @notice The host may start early with the players already seated (at least 2).
    function start(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Waiting || msg.sender != g.players[0] || g.joined < 2) revert BadState();
        g.seats = g.joined;
        _start(id);
    }

    /// @notice Raise the bid: more dice, or the same number of a higher face. Bids on 1s (wild) follow the usual halving rule.
    function bid(uint256 id, uint8 qty, uint8 face) external {
        Game storage g = games[id];
        if (g.phase != Phase.Bidding) revert BadState();
        uint8 me = _seat(g);
        if (me != g.turn) revert NotYourTurn();
        if (face < 1 || face > 6 || qty < 1 || qty > _diceInPlay(g)) revert BadBid();
        if (g.bidFace != 0 && !_isRaise(g.bidQty, g.bidFace, qty, face)) revert BadBid();
        g.bidQty = qty;
        g.bidFace = face;
        g.bidder = me;
        g.turn = _next(g, me);
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit Bid(id, g.round, me, qty, face);
    }

    /// @notice Call "liar" on the standing bid. The contract counts the bid face over every encrypted hand and makes only the
    ///         one-bit result (count >= bid) publicly decryptable.
    function callLiar(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Bidding || g.bidFace == 0) revert BadState();
        uint8 me = _seat(g);
        if (me != g.turn) revert NotYourTurn();
        bool wild = g.bidFace != 1;
        euint8 count = FHE.asEuint8(0);
        euint8 one = FHE.asEuint8(1);
        euint8 zero = FHE.asEuint8(0);
        for (uint8 p = 0; p < g.seats; p++) {
            for (uint8 i = 0; i < g.diceLeft[p]; i++) {
                euint8 d = dice[id][g.round][p][i];
                ebool hit = FHE.eq(d, g.bidFace);
                if (wild) hit = FHE.or(hit, FHE.eq(d, uint8(1)));
                count = FHE.add(count, FHE.select(hit, one, zero));
            }
        }
        ebool v = FHE.ge(count, g.bidQty);
        FHE.allowThis(v);
        FHE.makePubliclyDecryptable(v);
        g.verdict = v;
        g.caller = me;
        g.phase = Phase.Calling;
        emit Called(id, g.round, me, FHE.toBytes32(v));
    }

    /// @notice Anyone may settle a call with the public decryption of the verdict (KMS-signed; checked here).
    function settle(uint256 id, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external {
        Game storage g = games[id];
        if (g.phase != Phase.Calling) revert BadState();
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.verdict);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);
        bool bidWasRight = abi.decode(abiEncodedCleartexts, (bool));
        uint8 loser = bidWasRight ? g.caller : g.bidder;
        emit Settled(id, g.round, bidWasRight, loser);
        _endRound(id, loser);
    }

    /// @notice If the player to act lets the turn time run out, anyone can make them lose the round. No stalling.
    function claimTimeout(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Bidding) revert BadState();
        if (block.timestamp <= g.deadline) revert TooEarly();
        emit TimedOut(id, g.round, g.turn);
        _endRound(id, g.turn);
    }

    // ------------------------------------------------------------------ views
    function getGame(uint256 id)
        external
        view
        returns (address[MAX_SEATS] memory players, uint8[MAX_SEATS] memory diceLeft, uint8 seats, uint8 joined, Phase phase,
            uint8 turn, uint8 bidQty, uint8 bidFace, uint8 bidder, uint32 round, uint64 deadline, uint8 winner)
    {
        Game storage g = games[id];
        return (g.players, g.diceLeft, g.seats, g.joined, g.phase, g.turn, g.bidQty, g.bidFace, g.bidder, g.round, g.deadline,
            g.winner);
    }

    /// @notice Stake per seat and the encrypted pot (each seated player may decrypt the pot).
    function getStake(uint256 id) external view returns (uint64 stake, euint64 pot) {
        return (games[id].stake, games[id].pot);
    }

    /// @notice Encrypted handles of a player's dice in a round. Only that player may decrypt them while the round is open;
    ///         after the round ends they are publicly decryptable for audit.
    function getDice(uint256 id, uint32 round, uint8 seat) external view returns (euint8[DICE] memory) {
        return dice[id][round][seat];
    }

    function getVerdict(uint256 id) external view returns (ebool) {
        return games[id].verdict;
    }

    // ------------------------------------------------------------------ internal
    function _seat(Game storage g) private view returns (uint8) {
        for (uint8 i = 0; i < g.seats; i++) if (msg.sender == g.players[i] && g.diceLeft[i] > 0) return i;
        revert NotPlayer();
    }

    function _diceInPlay(Game storage g) private view returns (uint8 n) {
        for (uint8 i = 0; i < g.seats; i++) n += g.diceLeft[i];
    }

    /// Next seat after `from` that still has dice.
    function _next(Game storage g, uint8 from) private view returns (uint8) {
        for (uint8 k = 1; k <= g.seats; k++) {
            uint8 s = (from + k) % g.seats;
            if (g.diceLeft[s] > 0) return s;
        }
        return from;
    }

    /// Standard Liar's Dice raise with wild 1s: a bid on 1s counts double, so n ones beats any bid of up to 2n-1 of another face.
    function _isRaise(uint8 q0, uint8 f0, uint8 q1, uint8 f1) internal pure returns (bool) {
        uint16 v0 = f0 == 1 ? uint16(q0) * 2 * 7 + 7 : uint16(q0) * 7 + f0;
        uint16 v1 = f1 == 1 ? uint16(q1) * 2 * 7 + 7 : uint16(q1) * 7 + f1;
        return v1 > v0;
    }

    function _start(uint256 id) private {
        Game storage g = games[id];
        for (uint8 i = 0; i < g.seats; i++) g.diceLeft[i] = DICE;
        if (g.stake > 0) _collect(id);
        _newRound(id, 0);
    }

    /// Pull every seat's stake. A confidential transfer moves 0 when the balance is short, so what was paid stays encrypted.
    function _collect(uint256 id) private {
        Game storage g = games[id];
        euint64 pot = FHE.asEuint64(0);
        for (uint8 i = 0; i < g.seats; i++) {
            euint64 amount = FHE.asEuint64(g.stake);
            FHE.allowTransient(amount, address(chips));
            euint64 got = chips.confidentialTransferFrom(g.players[i], address(this), amount);
            FHE.allowThis(got);
            paidIn[id][i] = got;
            pot = FHE.add(pot, got);
        }
        FHE.allowThis(pot);
        for (uint8 i = 0; i < g.seats; i++) FHE.allow(pot, g.players[i]);
        g.pot = pot;
    }

    /// The winner takes the pot if they paid their stake in full; otherwise every seat gets back exactly what it paid.
    function _payout(uint256 id, uint8 w) private {
        Game storage g = games[id];
        ebool winnerPaid = FHE.eq(paidIn[id][w], g.stake);
        euint64 zero = FHE.asEuint64(0);
        for (uint8 i = 0; i < g.seats; i++) {
            euint64 amount = FHE.select(winnerPaid, i == w ? g.pot : zero, paidIn[id][i]);
            FHE.allowTransient(amount, address(chips));
            chips.confidentialTransfer(g.players[i], amount);
        }
        emit PotPaid(id, FHE.toBytes32(g.pot));
    }

    function _newRound(uint256 id, uint8 starter) private {
        Game storage g = games[id];
        g.round += 1;
        g.bidQty = 0;
        g.bidFace = 0;
        g.phase = Phase.Bidding;
        g.turn = starter;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        for (uint8 p = 0; p < g.seats; p++) {
            for (uint8 i = 0; i < g.diceLeft[p]; i++) {
                // 1..6 from 16 random bits: bias 4/65536 per face (Zama docs: an upper bound must be a power of two)
                euint8 d = FHE.add(FHE.asEuint8(FHE.rem(FHE.randEuint16(), 6)), uint8(1));
                FHE.allowThis(d);
                FHE.allow(d, g.players[p]);
                dice[id][g.round][p][i] = d;
            }
        }
        emit Rolled(id, g.round, g.diceLeft);
    }

    function _endRound(uint256 id, uint8 loser) private {
        Game storage g = games[id];
        // the round is over: its dice become publicly decryptable so anyone can recompute the verdict
        for (uint8 p = 0; p < g.seats; p++) {
            for (uint8 i = 0; i < g.diceLeft[p]; i++) {
                FHE.makePubliclyDecryptable(dice[id][g.round][p][i]);
            }
        }
        g.diceLeft[loser] -= 1;
        uint8 alive;
        uint8 last;
        for (uint8 i = 0; i < g.seats; i++) if (g.diceLeft[i] > 0) { alive++; last = i; }
        if (alive == 1) {
            g.phase = Phase.Over;
            g.winner = last;
            wins[g.players[last]] += 1;
            emit GameOver(id, last, g.players[last]);
            if (g.stake > 0) _payout(id, last);
            return;
        }
        // the loser starts the next round; if they are out, the next player with dice does
        _newRound(id, g.diceLeft[loser] > 0 ? loser : _next(g, loser));
    }
}
