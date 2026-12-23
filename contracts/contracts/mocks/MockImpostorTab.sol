// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Not a VeilTab: it only answers the two questions the registry asks.
contract MockImpostorTab {
    address public agent;
    address public token;

    constructor(address agent_, address token_) {
        agent = agent_;
        token = token_;
    }
}
