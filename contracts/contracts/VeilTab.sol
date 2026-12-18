// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title VeilTab: confidential prepaid tabs for AI agents
/// @notice Clients prepay an AI agent in a confidential ERC-7984 token (cUSDC on BSC testnet). The agent meters
/// each call against the client's tab with an encrypted price. Tab balances, per-call prices, client spend and agent
/// revenue stay encrypted; observers only see that a call was charged.
/// @dev Who can decrypt what:
/// - client: own credit, own total spend, outcome of the last charge
/// - agent: each client's total spend, outcome of each charge, own revenue
/// - auditor (optional, set by the agent): agent revenue, for selective disclosure
contract VeilTab is ZamaMultiChainConfig, ReentrancyGuardTransient {
    IERC7984 public immutable token;
    address public immutable agent;
    address public auditor;

    mapping(address client => euint64) private _credit;
    mapping(address client => euint64) private _spent;
    mapping(address client => ebool) private _lastChargeOk;
    mapping(address client => uint256) public chargeCount;
    mapping(bytes32 requestId => address client) public chargedRequest;

    euint64 private _revenue;
    euint64 private _lifetimeRevenue;

    event TabFunded(address indexed client, euint64 credited);
    event Charged(address indexed client, bytes32 indexed requestId, ebool ok);
    event RevenueWithdrawn(address indexed to, euint64 amount);
    event TabClosed(address indexed client, euint64 refunded);
    event AuditorSet(address indexed auditor);

    error NotAgent();
    error RequestAlreadyCharged(bytes32 requestId);
    error ZeroAddress();

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(IERC7984 token_, address agent_) {
        if (address(token_) == address(0) || agent_ == address(0)) revert ZeroAddress();
        token = token_;
        agent = agent_;
        _revenue = FHE.asEuint64(0);
        _lifetimeRevenue = FHE.asEuint64(0);
        FHE.allowThis(_revenue);
        FHE.allowThis(_lifetimeRevenue);
        FHE.allow(_revenue, agent_);
        FHE.allow(_lifetimeRevenue, agent_);
    }

    /// @notice Move an encrypted amount of the token into your tab. The tab must be an operator of the caller on the token.
    function deposit(externalEuint64 encAmount, bytes calldata inputProof) external nonReentrant returns (euint64) {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        euint64 received = token.confidentialTransferFrom(msg.sender, address(this), amount);

        euint64 credit = FHE.add(_creditOf(msg.sender), received);
        _credit[msg.sender] = credit;
        _shareClientState(msg.sender, credit);
        FHE.allowThis(received);
        FHE.allow(received, msg.sender);

        emit TabFunded(msg.sender, received);
        return received;
    }

    /// @notice Charge one call against a client's tab. The price is encrypted by the agent, so it can differ per client.
    /// @dev If the tab cannot cover the price nothing is deducted and the encrypted outcome is false. The agent decrypts
    /// the outcome before serving the call.
    function charge(
        address client,
        externalEuint64 encPrice,
        bytes calldata inputProof,
        bytes32 requestId
    ) external onlyAgent returns (ebool) {
        if (chargedRequest[requestId] != address(0)) revert RequestAlreadyCharged(requestId);
        chargedRequest[requestId] = client;

        euint64 price = FHE.fromExternal(encPrice, inputProof);
        euint64 credit = _creditOf(client);
        ebool ok = FHE.le(price, credit);
        euint64 debit = FHE.select(ok, price, FHE.asEuint64(0));

        credit = FHE.sub(credit, debit);
        _credit[client] = credit;

        euint64 spent = FHE.add(_spentOf(client), debit);
        _spent[client] = spent;
        FHE.allowThis(spent);
        FHE.allow(spent, client);
        FHE.allow(spent, agent);

        _revenue = FHE.add(_revenue, debit);
        _lifetimeRevenue = FHE.add(_lifetimeRevenue, debit);
        _shareRevenue();

        _lastChargeOk[client] = ok;
        FHE.allowThis(ok);
        FHE.allow(ok, client);
        FHE.allow(ok, agent);

        _shareClientState(client, credit);
        chargeCount[client] += 1;
        emit Charged(client, requestId, ok);
        return ok;
    }

    /// @notice Pay out the agent's accumulated revenue in the confidential token.
    function withdrawRevenue(address to) external onlyAgent nonReentrant returns (euint64) {
        if (to == address(0)) revert ZeroAddress();
        FHE.allowTransient(_revenue, address(token));
        euint64 sent = token.confidentialTransfer(to, _revenue);
        _revenue = FHE.sub(_revenue, sent);
        _shareRevenue();
        FHE.allowThis(sent);
        FHE.allow(sent, agent);
        emit RevenueWithdrawn(to, sent);
        return sent;
    }

    /// @notice Refund whatever is left on your tab.
    function closeTab() external nonReentrant returns (euint64) {
        euint64 credit = _creditOf(msg.sender);
        FHE.allowTransient(credit, address(token));
        euint64 refunded = token.confidentialTransfer(msg.sender, credit);
        credit = FHE.sub(credit, refunded);
        _credit[msg.sender] = credit;
        _shareClientState(msg.sender, credit);
        FHE.allowThis(refunded);
        FHE.allow(refunded, msg.sender);
        emit TabClosed(msg.sender, refunded);
        return refunded;
    }

    /// @notice Give an auditor (accountant, tax authority) read access to the agent's revenue. Nothing else is shared.
    function setAuditor(address auditor_) external onlyAgent {
        auditor = auditor_;
        _shareRevenue();
        emit AuditorSet(auditor_);
    }

    function creditOf(address client) external view returns (euint64) {
        return _credit[client];
    }

    function spentOf(address client) external view returns (euint64) {
        return _spent[client];
    }

    function lastChargeOk(address client) external view returns (ebool) {
        return _lastChargeOk[client];
    }

    function revenue() external view returns (euint64) {
        return _revenue;
    }

    function lifetimeRevenue() external view returns (euint64) {
        return _lifetimeRevenue;
    }

    function _creditOf(address client) private returns (euint64) {
        euint64 credit = _credit[client];
        return FHE.isInitialized(credit) ? credit : FHE.asEuint64(0);
    }

    function _spentOf(address client) private returns (euint64) {
        euint64 spent = _spent[client];
        return FHE.isInitialized(spent) ? spent : FHE.asEuint64(0);
    }

    function _shareClientState(address client, euint64 credit) private {
        FHE.allowThis(credit);
        FHE.allow(credit, client);
    }

    function _shareRevenue() private {
        FHE.allowThis(_revenue);
        FHE.allowThis(_lifetimeRevenue);
        FHE.allow(_revenue, agent);
        FHE.allow(_lifetimeRevenue, agent);
        if (auditor != address(0)) {
            FHE.allow(_revenue, auditor);
            FHE.allow(_lifetimeRevenue, auditor);
        }
    }
}
