// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @notice Local stand-in for the ERC-8004 identity registry: an NFT per agent, with an optional separate wallet.
contract MockAgentIdentity is ERC721 {
    mapping(uint256 agentId => address) private _wallet;

    constructor() ERC721("AgentIdentity", "AGENT") {}

    function register(uint256 agentId, address wallet) external {
        _mint(msg.sender, agentId);
        _wallet[agentId] = wallet;
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _wallet[agentId];
    }

    function _update(address to, uint256 agentId, address auth) internal override returns (address) {
        delete _wallet[agentId];
        return super._update(to, agentId, auth);
    }
}
