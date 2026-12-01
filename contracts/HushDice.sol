// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint8, euint16, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title HushDice: Liar's Dice where the dice stay encrypted and the contract settles every call itself
/// @notice Two players, 5 dice each. Dice are rolled on chain with FHE randomness; each player can decrypt only their own.
///         A bid is "at least `qty` dice show `face`" (1s are wild unless the bid is on 1s). When a player calls "liar", the
///         contract counts the face across BOTH encrypted hands and publishes only the one-bit verdict for public decryption.
///         Anyone can then settle with the KMS-signed cleartext: nobody has to reveal a hand, so the loser can't stall.
///         A player who doesn't act within the turn time loses the round (anyone can claim the timeout).
///         After a round is settled its dice become publicly decryptable, so anyone can recompute the verdict.
contract HushDice is ZamaEthereumConfig {
    uint8 public constant DICE = 5;
    uint64 public constant TURN_SECONDS = 120;

    enum Phase { Waiting, Bidding, Calling, Over }

    struct Game {
        address[2] players;
        uint8[2] diceLeft;
        Phase phase;
        uint8 turn; // index of the player to act
        uint8 bidQty;
        uint8 bidFace; // 0 = no bid yet this round
        uint8 bidder; // who made the standing bid
        uint8 caller; // who called "liar"
        uint32 round;
        uint64 deadline;
        ebool verdict; // true = the bid was right (the caller loses)
        uint8 winner;
    }

    uint256 public gameCount;
    mapping(uint256 => Game) private games;
    // dice[gameId][round][player][i]
    mapping(uint256 => mapping(uint32 => mapping(uint8 => euint8[DICE]))) private dice;

    event GameCreated(uint256 indexed id, address indexed host);
    event Joined(uint256 indexed id, address indexed player);
    event Rolled(uint256 indexed id, uint32 round, uint8 dice0, uint8 dice1);
    event Bid(uint256 indexed id, uint32 round, uint8 player, uint8 qty, uint8 face);
    event Called(uint256 indexed id, uint32 round, uint8 caller, bytes32 verdictHandle);
    event Settled(uint256 indexed id, uint32 round, bool bidWasRight, uint8 loser);
    event TimedOut(uint256 indexed id, uint32 round, uint8 loser);
    event GameOver(uint256 indexed id, uint8 winner);

    error BadState();
    error NotYourTurn();
    error BadBid();
    error NotPlayer();
    error TooEarly();

    function create() external returns (uint256 id) {
        id = ++gameCount;
        Game storage g = games[id];
        g.players[0] = msg.sender;
        emit GameCreated(id, msg.sender);
    }

    function join(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Waiting || g.players[0] == address(0) || g.players[1] != address(0)) revert BadState();
        if (msg.sender == g.players[0]) revert BadState();
        g.players[1] = msg.sender;
        g.diceLeft = [DICE, DICE];
        emit Joined(id, msg.sender);
        _newRound(id, 0);
    }

    /// @notice Raise the bid: more dice, or the same number of a higher face. Bids on 1s (wild) follow the usual halving rule.
    function bid(uint256 id, uint8 qty, uint8 face) external {
        Game storage g = games[id];
        if (g.phase != Phase.Bidding) revert BadState();
        uint8 me = _seat(g);
        if (me != g.turn) revert NotYourTurn();
        if (face < 1 || face > 6 || qty < 1 || qty > g.diceLeft[0] + g.diceLeft[1]) revert BadBid();
        if (g.bidFace != 0 && !_isRaise(g.bidQty, g.bidFace, qty, face)) revert BadBid();
        g.bidQty = qty;
        g.bidFace = face;
        g.bidder = me;
        g.turn = 1 - me;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        emit Bid(id, g.round, me, qty, face);
    }

    /// @notice Call "liar" on the standing bid. The contract counts on the encrypted dice; only the verdict bit is made public.
    function callLiar(uint256 id) external {
        Game storage g = games[id];
        if (g.phase != Phase.Bidding || g.bidFace == 0) revert BadState();
        uint8 me = _seat(g);
        if (me != g.turn) revert NotYourTurn();
        bool wild = g.bidFace != 1;
        euint8 count = FHE.asEuint8(0);
        euint8 one = FHE.asEuint8(1);
        euint8 zero = FHE.asEuint8(0);
        for (uint8 p = 0; p < 2; p++) {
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
        returns (address[2] memory players, uint8[2] memory diceLeft, Phase phase, uint8 turn, uint8 bidQty, uint8 bidFace,
            uint32 round, uint64 deadline, uint8 winner)
    {
        Game storage g = games[id];
        return (g.players, g.diceLeft, g.phase, g.turn, g.bidQty, g.bidFace, g.round, g.deadline, g.winner);
    }

    /// @notice Encrypted handles of a player's dice in a round. Only that player may decrypt them while the round is open;
    ///         after the round is settled they are publicly decryptable for audit.
    function getDice(uint256 id, uint32 round, uint8 seat) external view returns (euint8[DICE] memory) {
        return dice[id][round][seat];
    }

    function getVerdict(uint256 id) external view returns (ebool) {
        return games[id].verdict;
    }

    // ------------------------------------------------------------------ internal
    function _seat(Game storage g) private view returns (uint8) {
        if (msg.sender == g.players[0]) return 0;
        if (msg.sender == g.players[1]) return 1;
        revert NotPlayer();
    }

    /// Standard Liar's Dice raise with wild 1s: a bid on 1s counts double, so n ones beats any bid of up to 2n-1 of another face.
    function _isRaise(uint8 q0, uint8 f0, uint8 q1, uint8 f1) internal pure returns (bool) {
        uint16 v0 = f0 == 1 ? uint16(q0) * 2 * 7 + 7 : uint16(q0) * 7 + f0;
        uint16 v1 = f1 == 1 ? uint16(q1) * 2 * 7 + 7 : uint16(q1) * 7 + f1;
        return v1 > v0;
    }

    function _newRound(uint256 id, uint8 starter) private {
        Game storage g = games[id];
        g.round += 1;
        g.bidQty = 0;
        g.bidFace = 0;
        g.phase = Phase.Bidding;
        g.turn = starter;
        g.deadline = uint64(block.timestamp) + TURN_SECONDS;
        for (uint8 p = 0; p < 2; p++) {
            for (uint8 i = 0; i < g.diceLeft[p]; i++) {
                // 1..6 from 16 random bits: bias 4/65536 per face (Zama docs: an upper bound must be a power of two)
                euint8 d = FHE.add(FHE.asEuint8(FHE.rem(FHE.randEuint16(), 6)), uint8(1));
                FHE.allowThis(d);
                FHE.allow(d, g.players[p]);
                dice[id][g.round][p][i] = d;
            }
        }
        emit Rolled(id, g.round, g.diceLeft[0], g.diceLeft[1]);
    }

    function _endRound(uint256 id, uint8 loser) private {
        Game storage g = games[id];
        // the round is over: its dice become publicly decryptable so anyone can recompute the verdict
        for (uint8 p = 0; p < 2; p++) {
            for (uint8 i = 0; i < g.diceLeft[p]; i++) {
                FHE.makePubliclyDecryptable(dice[id][g.round][p][i]);
            }
        }
        g.diceLeft[loser] -= 1;
        if (g.diceLeft[loser] == 0) {
            g.phase = Phase.Over;
            g.winner = 1 - loser;
            emit GameOver(id, 1 - loser);
            return;
        }
        _newRound(id, loser); // the loser starts the next round
    }
}
