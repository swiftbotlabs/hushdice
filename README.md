# Hushdice

_by Swift Bot Labs · live at https://hushdice.swiftbotlab.workers.dev/ · contract `0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23`_

**Liar's Dice for 2 to 4 players where nobody sees the dice, not even us.** Built on the Zama Protocol (FHEVM), live on Sepolia.

- Play: **https://hushdice.swiftbotlab.workers.dev/** → press **Play a round now**: one click, no wallet, no faucet. A game key is
  made in your browser, the house covers its Sepolia gas, a house player sits down within seconds and your encrypted dice are decrypted
  in your browser only. (Or watch any table with no wallet, or play with your own browser wallet.)
- Demo video (1:50, real game footage, human voice-over): **https://youtu.be/NLr2nvt4BDY**
- X post: https://x.com/swiftbotlab/status/2132331814379557110
- Verify any round with no wallet: **https://hushdice.swiftbotlab.workers.dev/verify.html?table=3&round=2**, or in one command:
  `npm ci && node scripts/verify-round.mjs 3 2` (see [Check any round yourself](#check-any-round-yourself); last terminal run:
  [VERIFY-table3-round2.txt](VERIFY-table3-round2.txt), ALL CHECKS PASS)
- Contracts (Sepolia): HushDice [`0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23`](https://sepolia.etherscan.io/address/0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23), HushChips [`0x7e18602d7c979586795d3a80b1D3A602c8B38C6b`](https://sepolia.etherscan.io/address/0x7e18602d7c979586795d3a80b1D3A602c8B38C6b) (sources on [Sourcify](https://repo.sourcify.dev/11155111/0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23))
- Watch the four-player game (replay, no wallet): **https://hushdice.swiftbotlab.workers.dev/?table=3**
- Proof: a full staked four-player game on Sepolia, 115 transactions, every call recounted in public: [EVIDENCE-table3.md](EVIDENCE-table3.md)
- A fresh run on 11 Dec 2026 (2 seats, 100-chip stakes, played through the hosted page): [EVIDENCE-table4.md](EVIDENCE-table4.md), every settled call matches the public recount.
- Tests: 53 on the FHEVM mock (`npx hardhat test`)

> This project is not audited, endorsed or operated by Zama. Use at your own risk.

Everyone at the table has five dice under a cup. Take turns bidding "there are at least N dice showing F on the whole table", or call
**Liar!** on the last bid. 1s are wild unless the bid is on 1s; a bid on 1s counts double. Whoever is wrong loses a die. Lose all your dice
and you are out. The last player with dice wins.

## Why this game could not exist on a public chain before

Liar's Dice is a game about hidden information. On a public chain it breaks in two ways:

1. **The dice are visible.** Anything a contract stores, every node can read. A hand that sits on chain in clear is a hand everyone sees.
2. **Commit-reveal lets the loser stall.** The usual fix is to commit to a hidden hand and reveal it later. But when somebody calls liar,
   the player who is about to lose a die can simply never reveal. The game stops, and a timeout punishes the wrong person or no one.

Hushdice removes both problems with fully homomorphic encryption:

- **The dice are rolled on chain with encrypted randomness** (`FHE.randEuint16`, reduced to 1..6). The contract never holds a die in
  clear. Each die's access list names only its owner, who decrypts it in their own browser (EIP-712 user decryption).
- **The contract settles every call itself.** On "Liar!" it compares every die on the table with the bid face and adds the matches up
  *while they stay encrypted* (`FHE.eq`, `FHE.or` for wild 1s, `FHE.select`, `FHE.add`), then tests the total against the bid (`FHE.ge`).
  Only that one bit is made publicly decryptable.
- **Anyone can finish the call.** They fetch the bit's public decryption with the decryption network's signatures and send it to
  `settle()`, which checks the signatures on chain (`FHE.checkSignatures`). Nobody has to reveal a hand, so nobody can stall. A player
  who lets their turn run out (120 s) loses the round, and anyone can claim that.
- **Stakes stay private too.** Tables can be played for HushChips, an ERC-7984 confidential token with a free daily faucet. Balances
  and transfers are encrypted, so nobody at the table knows how deep anyone's pockets are. When a staked game starts the contract pulls
  each seat's stake with an encrypted transfer. A confidential transfer that the balance can't cover moves 0 instead of reverting, so
  whether a seat really paid is itself encrypted. At the end the winner takes the encrypted pot if they paid in full; if they didn't,
  every seat gets back exactly what it put in. A short seat can never profit, and nobody learns who was short.
- **Every verdict can be checked afterwards.** When a round ends, its dice become publicly decryptable. The page decrypts every hand,
  recounts the bid and shows whether the contract's verdict matches. During the round, the dice stay private.

```mermaid
sequenceDiagram
    participant P as Players (2-4)
    participant C as HushDice contract
    participant K as Zama decryption network
    C->>C: roll 5 encrypted dice per player (randEuint16 mod 6 + 1)
    C-->>P: each die allowed only to its owner (ACL)
    P->>K: user decryption of my own dice (EIP-712)
    K-->>P: my dice, decrypted in my browser only
    P->>C: bid(qty, face) ... raise ... callLiar()
    C->>C: count = sum(select(die == face or die == 1)) over every hand, verdict = count >= qty (all encrypted)
    C-->>K: makePubliclyDecryptable(verdict) - one bit
    P->>K: publicDecrypt(verdict) - anyone, no permission needed
    K-->>P: cleartext bit + KMS signatures
    P->>C: settle(bit, proof)
    C->>C: checkSignatures, loser loses a die, round dice made public for audit, next round rolled
```

### What is public, what is private

| Data | Who can read it | When |
| --- | --- | --- |
| Your dice | you only (ACL: `FHE.allow(die, you)`) | during the round |
| Everyone's dice | anyone (`makePubliclyDecryptable`) | after the round ends, for audit |
| The call's result (bid right or wrong) | anyone | once the call is made |
| The running count of a call | nobody, ever | computed and compared under encryption |
| Your chip balance | you only (ERC-7984) | always |
| The pot of a staked table | the seated players | from the start of the game |
| Whether a seat covered its stake | nobody (encrypted bit, used only inside the payout) | never |
| Stake per seat, bids, turns, dice left per player, timeouts, winners | anyone | always (public by design) |

The house seats are ordinary players. Each one is a separate process with its own key and reads only its own dice through the same
user decryption as you, so the house can't see your hand either.

## Check any round yourself

Nothing about a verdict has to be taken on trust, from us or from the page. For any finished round, the verifier
([web page](https://hushdice.swiftbotlab.workers.dev/verify.html?table=3&round=2) or `node scripts/verify-round.mjs <table> [round]`,
both read-only, no wallet or key) checks:

1. **The round on chain**: bids, the call and the settle transaction, from the contract's events.
2. **The verdict the contract acted on**: the bit and the decryption proof are decoded from the settle transaction's own input
   and compared with the `Settled` event; a successful settle means `FHE.checkSignatures` passed on chain.
3. **Who signed it**: every KMS signature in the proof is recovered locally (EIP-712 `PublicDecryptVerification` in the
   `Decryption` domain) and compared with the signer set and threshold read from Zama's KMSVerifier on Sepolia
   (`0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A`: 13 signers, threshold 7), then the KMSVerifier is asked to verify the same bytes.
4. **The dice**: all of the round's dice are publicly decrypted and that proof is checked the same way.
5. **The recount**: the matching dice (1s wild unless the bid is on 1s) against the bid, compared with the signed verdict.

```
$ node scripts/verify-round.mjs 3 2
Hushdice 0x65B2F1acb428176B6aA1DF4627fD0B9573c93D23 on Sepolia, table 3, round 2

PASS  round on chain
      4 bids, last: seat 3 bids at least 5 x 6; end: Settled tx 0xbab149cb2b109e2ac56e10ca9a6431ac0384636a497b22d55251ab308ca4237e
PASS  verdict in the settle tx
      bit 1 (bid right), Settled event says true, tx status 1
PASS  KMS signatures on the verdict
      7/7 recovered signers are in the KMS set of 13 (threshold 7); KMSVerifier.verifyDecryptionEIP712KMSSignatures -> true
PASS  public decryption of the dice
      seat 0: 2 6 2 1 | seat 1: 3 1 5 3 6 | seat 2: 5 3 2 5 2 | seat 3: 6 6 3 1 2
      7/7 recovered signers are in the KMS set of 13 (threshold 7); KMSVerifier.verifyDecryptionEIP712KMSSignatures -> true
PASS  recount
      7 dice show 6 or a wild 1; bid 5 -> right; signed verdict right

ALL CHECKS PASS
```

A control: `TAMPER=1 node scripts/verify-round.mjs 3 2` flips the verdict bit before checking, and the signature and recount checks
FAIL (the KMSVerifier reverts), so the checks can fail at all.

## One click to play, and who pays the gas

"Play a round now" makes a game key in the browser (it never leaves it), asks the site's gas sponsor
([`sponsor/worker.js`](sponsor/worker.js), a Cloudflare Worker) to send that key a small amount of Sepolia test ETH, opens a free
table and lets a house player sit down within seconds. Every move is still the player's own transaction, signed in the browser: the
sponsor never sees the key and never signs for the player. It only funds new keys (balance under 0.0004 ETH), at most 2 requests a
minute per IP, and stops when its own small testnet balance runs low; the page then falls back to "fund your key or use your
wallet". Staked tables keep their seats for friends for 30 seconds before the house sits down.

The sponsor asks the node how much gas its transfer needs instead of assuming 21,000: on Sepolia a transfer that creates a new
account (every fresh game key) now costs about 207,000 gas. The page reads the transfer's receipt while it waits, so a transfer
that failed on chain is shown at once with its link. `node sponsor/test-drip.mjs` runs the sponsor against a local chain and
checks the live Sepolia estimate (read-only).

While the decryption network catches up with a fresh roll (it can refuse a user decryption for a few seconds after the access was
granted), the page shows the cups shaking and waits; the retries stay in the Activity log.

## Proof: a full staked game on Sepolia

Table 3 is a real four-player game for 100 chips a seat, played to the end on Sepolia on 7 Dec through the hosted page
(`scripts/play-web.cjs` drives the page in headless Chrome with a game key; three house seats play the other hands). 115 transactions:
74 bids, 18 calls settled by KMS-signed public decryption, 1 timeout, 19 encrypted deals and one encrypted payout. After the game every
round's dice were publicly decrypted and each call recounted: **18 of 18 verdicts match**. Full list with every hash:
[EVIDENCE-table3.md](EVIDENCE-table3.md), regenerated by `TABLE=3 node scripts/evidence.mjs` (read-only, no key).

| Step | What happened on chain | Tx |
| --- | --- | --- |
| Open | 4 seats, stake 100 chips | [0x47dcb723…](https://sepolia.etherscan.io/tx/0x47dcb723cd1f59b5a5031a9c45eb6c594d943f21395382faf1f3b464b9bdbd88) |
| Last seat joins | 4 encrypted stake transfers pulled, 20 encrypted dice dealt (`FHE.randEuint16`) in one transaction | [0x7c0fee70…](https://sepolia.etherscan.io/tx/0x7c0fee7019d2f312b2be09d4c7c7db2537cdd6ac0c90fac33dda48445a32d982) |
| Bid | seat 0: at least 1 × 5 | [0x0b516b58…](https://sepolia.etherscan.io/tx/0x0b516b584acb33a1e2ad70b890ae2b99466f23406ee039347611745be288c7dd) |
| Timeout | round 1: seat 0 let the clock run out, anyone claimed it | [0x98c43010…](https://sepolia.etherscan.io/tx/0x98c43010a501d9b52f40b7464cda81c85eb216cd707043ed339c8ffa28a182a3) |
| Liar! | round 2: the bid face counted over all 19 dice under encryption | [0xe3e6dde8…](https://sepolia.etherscan.io/tx/0xe3e6dde89286dd0527e87aef32605eaf7204c67542e337492acf956f7ccf5b9a) |
| Verdict | KMS signatures checked by `settle()`: bid right (7 held vs 5 bid), caller loses a die, next round dealt | [0xbab149cb…](https://sepolia.etherscan.io/tx/0xbab149cb2b109e2ac56e10ca9a6431ac0384636a497b22d55251ab308ca4237e) |
| Game over + payout | winner seat 3; the encrypted pot paid as confidential ERC-7984 transfers | [0xe5eedae2…](https://sepolia.etherscan.io/tx/0xe5eedae230cdeb3a615061e316952306de4345f8f3cd4aec49b791fbdbb469ef) |

## Play

- **Watch** any table without a wallet: the lobby lists recent tables; finished rounds show every hand and the recount.
- **Play with a game key**: the page makes a Sepolia test key in your browser and signs every move with it, so there are no wallet
  pop-ups during play. Send it about 0.02 SepoliaETH from a faucet or with "Send 0.02 from my wallet".
- **Or use your browser wallet** on Sepolia; each move asks it to confirm.
- **Open a table** for 2, 3 or 4 players and share the invite link. Empty seats are taken by the house after about 30 seconds. The host
  can also start early with the players already seated.

## Contracts

- `contracts/HushDice.sol`: tables for 2 to 4 players, encrypted rolls, bids with the standard raise rule (wild 1s, bids on 1s count
  double), calls counted under encryption, settlement by KMS-signed public decryption, turn timeouts, post-round audit, optional stakes
  with an encrypted pot, and a public wins count.
- `contracts/HushChips.sol`: the chips, an ERC-7984 token (OpenZeppelin Confidential Contracts) with a free claim of 1,000 a day.

Gas on the FHEVM mock (`npx hardhat test`):

| Action | 2 players | 4 players |
| --- | --- | --- |
| open a table | 92k | 75k |
| last seat joins (rolls every die) | 1.24M (10 dice) | 2.34M (20 dice) |
| bid | 37k | 38k |
| Liar! (encrypted count over every die) | 0.76M | 1.37M |
| settle (signature check, next roll) | 1.46M | 2.90M |
| staked start (4 encrypted stake transfers + 20 dice) | | 3.78M |
| final settle of a staked game (pays the encrypted pot) | | 1.38M |

HCU budget at four players stays inside the protocol's per-transaction limits (20M total, 5M depth): a roll costs about 0.7M HCU per die,
independent per die; a call about 0.28M per die, with only the running sum in sequence (depth about 1.9M at 20 dice). The FHEVM mock
enforces the same limits (checked with a probe that fits at 30 encrypted `rem` ops and reverts at 40), and the test suite runs a
staked four-player start, the heaviest transaction in the game, under it.

Version history: v1 (two players, 1 Dec) at [`0x2f1a9c96…4030`](https://sepolia.etherscan.io/address/0x2f1a9c96dfBc850145f2886A463da99682e24030)
played six full games against the house on Sepolia, every call settled by public decryption. v2 (this code) adds 3 and 4 player tables,
the game key, confidential chip stakes, the showdown recount and the wins count.

## Run it

```
npm ci
npx hardhat test                                   # 53 tests on the FHEVM mock + gas table
TABLE=3 node scripts/evidence.mjs                  # read-only: every tx of a Sepolia table + public recount of each call
npx hardhat deploy --network sepolia --tags HushDice
cd web && npm ci && VITE_HUSHDICE_ADDRESS=0x... VITE_HUSHDICE_DEPLOY_BLOCK=<block> npm run build
node scripts/serve-dist.mjs web/dist 8896          # serves with the cross-origin isolation headers the toolkit needs
```

Tests cover: seat limits and early start; each player can decrypt only their own dice (opponents and outsiders refused); a 4-player call
counted over every hand; an exact bid with wild 1s; turn rotation and the dice-in-play cap; post-round public decryption recomputing the
verdict; a forged verdict proof refused; illegal raises, out-of-turn moves and outsiders refused; timeouts claimed by anyone; and a
three-player game played to the end with knocked-out seats skipped and the winner counted; the chip faucet with private balances; a
staked three-player game where the winner's balance grows by exactly the other stakes; a seat that cannot pay (nothing reverts, and
it can never profit); and a staked four-player start inside the HCU limits.

`test/HushDiceEdge.ts` adds 39 edge cases, each outcome steered with timeouts so nothing is left to the dice:
- **Verdict proofs:** a valid round-1 proof replayed on round 2, a proof for another table's verdict, empty and truncated proofs, a
  second settle of the same call, settle with no call pending: all refused; an outsider can deliver a valid verdict.
- **Privacy:** an open round's dice are not publicly decryptable, not even while a call is pending; fresh handles each round; no other
  seat (or outsider) can read a hand in any round.
- **Timeouts:** a claim at the exact deadline is too early and one second later works; every bid restarts the clock; a pending call can't
  be timed out; a staller is knocked out after five rounds and play continues; nothing can be claimed on a finished game.
- **Bids and wild 1s:** Perudo raises (n ones beat up to 2n of a face; back from ones needs 2n+1; into ones rounds up); faces 1..6 and
  the dice-in-play cap, which shrinks as dice are lost; a call needs a bid, the caller's turn and a seat; a bid of exactly face + ones is
  right and one more is wrong; a bid on 1s counts only real 1s.
- **Stakes:** a free table moves no chips; a staked table can't start until every seat made the game an operator; a chosen winner takes
  the full 400 pot; with one short seat the pot holds only real stakes (300); a short winner refunds every paid stake; a seat holding
  less than the stake pays nothing (no partial stake); the pot is readable by every seated player and nobody else.
- **Lifecycle and chips:** no joining a started or unknown table; events; independent tables; knocked-out seats skipped; the wins count;
  dice always 1..6 with every face seen over 105 dice; 0-decimal chips and the exact 24 h faucet boundary.

House seats: `bot/bot.mjs` (one process per seat, `BOT_INDEX`, its own `BOT_KEY`), `bot/hushdice-bot@.service` for systemd.
`node bot/bot.mjs --policy-test` shows the decision rule; `--dry` reads the live tables and sends nothing.
`scripts/play-web.cjs` plays through the real page in headless Chrome with a game key and records the screen.

## Credits

Scaffolded from [zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear, see LICENSE).
Uses `@fhevm/solidity`, `@fhevm/hardhat-plugin`, `@zama-fhe/relayer-sdk` (Zama), `@openzeppelin/confidential-contracts` (MIT) and ethers (MIT). Fonts: Young Serif and Atkinson
Hyperlegible (SIL OFL, Google Fonts). Sound effects: Kenney (kenney.nl), CC0, licence files in `web/public/sfx/`.

This project is not audited, endorsed or operated by Zama. Use at your own risk.
