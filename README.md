# Hushdice

**Liar's Dice where nobody sees the dice, not even us.** Built on Zama's FHEVM for the Zama Developer Program, Season 5 (Confidential Gaming).

Two players, five dice each. Take turns bidding "there are at least N dice showing F on the table", or call **Liar!** on the last bid.
1s are wild unless the bid is on 1s. Whoever is wrong loses a die; lose all five and you lose the game.

## Why it needs encryption

On a public chain, dice are visible to everyone. With commit-reveal, the player who is about to lose can simply refuse to reveal and stall
the game. Hushdice does neither:

- **The dice are rolled on chain with encrypted randomness** (`FHE.randEuint16`, reduced to 1..6). The contract never holds them in clear.
  Each die's access list lets only its owner decrypt it, in their own browser (EIP-712 user decryption).
- **The contract settles every call itself.** On "Liar!", it counts the bid face across *both* encrypted hands (`FHE.eq`, `FHE.or` for wild 1s,
  `FHE.select`, `FHE.add`) and compares the count with the bid (`FHE.ge`). Only that one bit is made publicly decryptable.
- **Anyone can settle**: they fetch the verdict's public decryption with its KMS signatures and send it to `settle()`, which checks the
  signatures on chain (`FHE.checkSignatures`). Nobody has to reveal a hand, so nobody can stall. A player who lets their turn run out
  (120 s) loses the round, and anyone can claim that.
- **Every verdict can be checked afterwards.** When a round ends, its dice become publicly decryptable, so anyone can recompute the count.
  During the round they stay private.

What is public by design: who bid what and when, how many dice each player has left, and each verdict bit.

## Play
- Web: `web/` (Vite). Connect a wallet on Sepolia, open a table, share its number, both press "Show my dice", bid, call.
  After a round, "Recompute its verdict" decrypts that round's dice (public now) and checks the contract's count.
- Practice alone: `bot/bot.mjs` is a house player with its own key. It can decrypt only its own dice, exactly like you, so it can't cheat
  either. It takes an open table only after 60 s (`JOIN_AFTER_S`), so a friend you shared the number with gets the seat first.
  `node bot/bot.mjs --policy-test` shows its decision rule offline; `--dry` reads the live tables and says what it would do, sending nothing.
  `scripts/vs-bot-sepolia.ts` plays a whole game against it from the command line.

## Run the tests
```
npm ci
npx hardhat test          # 8 tests on the FHEVM mock: roll + access control, verdicts against the real count (wild 1s included),
                          # a forged verdict proof refused, illegal raises, turn order, timeouts, post-round audit, a whole game
```
Gas on the mock: open a table 67k, join (rolls 10 encrypted dice) 1.26M, bid 35k, Liar! (encrypted count over 10 dice) 0.76M,
settle (proof check + next roll) 1.46M.

## Contracts
- `contracts/HushDice.sol`: tables, encrypted rolls, bids, calls, settlement, timeouts, post-round audit.
- Sepolia: [`0x2f1a9c96dfBc850145f2886A463da99682e24030`](https://sepolia.etherscan.io/address/0x2f1a9c96dfBc850145f2886A463da99682e24030)
  (deploy tx [`0x08159d4a…`](https://sepolia.etherscan.io/tx/0x08159d4a2737e83891c30e2bcc3b9aeccedb1002e0032e70b14d9cba12135a1c)).
  First live round, table 1: each player decrypted only their own dice through the relayer, a bid of three 4s was called, the
  verdict was publicly decrypted (true: 4 fours plus 3 wild ones) and `settle` checked the decryption proof on chain
  ([settle tx](https://sepolia.etherscan.io/tx/0x04d6509190c190aa187d84c5f5cb3464de9ec15ad0454782134922fea6cb2d11)).

## Credits
Scaffolded from [zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear, see LICENSE).
Uses `@fhevm/solidity`, `@fhevm/hardhat-plugin`, `@zama-fhe/relayer-sdk` (Zama) and ethers (MIT). Sound effects: Kenney (kenney.nl), CC0, licence files in `web/public/sfx/`.
