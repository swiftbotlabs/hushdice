// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title HushChips: play chips for Hushdice tables, an ERC-7984 confidential token (balances and transfers stay encrypted)
/// @notice Free on testnet: anyone can claim 1,000 chips once a day. Nobody but the holder can read a balance, so nobody at the
///         table knows how deep anyone's pockets are.
contract HushChips is ZamaEthereumConfig, ERC7984 {
    uint64 public constant CLAIM_AMOUNT = 1000;
    uint64 public constant CLAIM_EVERY = 1 days;
    mapping(address => uint64) public lastClaim;

    error TooSoon(uint64 nextClaimAt);

    constructor() ERC7984("Hushdice Chips", "HCHIP", "") {}

    /// @dev Whole chips, no fractions.
    function decimals() public pure override returns (uint8) {
        return 0;
    }

    function claim() external {
        uint64 next = lastClaim[msg.sender] + CLAIM_EVERY;
        if (lastClaim[msg.sender] != 0 && block.timestamp < next) revert TooSoon(next);
        lastClaim[msg.sender] = uint64(block.timestamp);
        _mint(msg.sender, FHE.asEuint64(CLAIM_AMOUNT));
    }
}
