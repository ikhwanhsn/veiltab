// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {MockConfidentialUSDC} from "./MockConfidentialUSDC.sol";

/// @notice Moves half of every transfer, to test that a tab is credited with what arrived and not with what was asked.
contract MockHalfTransferUSDC is MockConfidentialUSDC {
    constructor(IERC20 underlying_) MockConfidentialUSDC(underlying_) {}

    function _update(address from, address to, euint64 amount) internal override returns (euint64) {
        if (from == address(0) || to == address(0)) return super._update(from, to, amount);
        return super._update(from, to, FHE.div(amount, 2));
    }
}
