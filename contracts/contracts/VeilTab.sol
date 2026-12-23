// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title VeilTab: confidential prepaid tabs for AI agents
/// @notice Clients prepay an AI agent in a confidential ERC-7984 token (cUSDC on BSC testnet). The agent meters
/// each call against the client's tab with an encrypted price. Tab balances, per-call prices, client spend and agent
/// revenue stay encrypted; observers only see that a call was charged.
/// @dev Who can decrypt what:
/// - client: own credit, own total spend, outcome of the last charge
/// - agent: each client's total spend, outcome of each charge, own revenue, every period report
/// - auditor (optional, set by the agent): the revenue total of each reporting period closed while it is the auditor
///
/// A running total is as revealing as its steps: whoever reads it before and after a charge knows the price. So the
/// auditor never gets `revenue` or `lifetimeRevenue`, only one total per closed period, and only if at least
/// MIN_PAYING_CLIENTS different clients paid in it. That count is encrypted because whether a charge was covered is
/// private; refused charges and zero prices do not count. A period that falls short reports an encrypted zero and its
/// revenue moves into the next period, whose own clients must reach the minimum again. Periods never overlap.
///
/// What an auditor can still work out:
/// - The average price. Charges are public events, so total / number of charges is a close estimate, and it is the exact
///   price if every client pays the same.
/// - Individual prices, over many reports. Each report is one equation over public call counts. If the same clients keep
///   the same prices, about as many reports as there are clients can be enough to solve for all of them. The minimum
///   period length slows this down and does not prevent it.
/// - More than others, if it knows some of the terms: an auditor that is also a client, controls clients or colludes with
///   them can subtract what they paid. Addresses are free, so the minimum cannot stop an auditor that pays through
///   several of its own.
/// - That at least MIN_PAYING_CLIENTS clients were covered, when a report is released, or that fewer were, when not.
/// Access to a ciphertext cannot be revoked: a former auditor keeps the reports it was given and gets no later ones. The
/// agent knows every price and could always disclose them off-chain; these rules guard against accidental disclosure.
contract VeilTab is ZamaMultiChainConfig, ReentrancyGuardTransient {
    IERC7984 public immutable token;
    address public immutable agent;
    address public auditor;

    /// @notice Different clients that must have paid in a period before its total is released to the auditor.
    uint32 public constant MIN_PAYING_CLIENTS = 3;
    /// @notice Shortest time, in seconds, between the start of a period and its close.
    uint64 public immutable minPeriod;

    struct Report {
        euint64 total;
        ebool released;
        address auditor;
        uint64 openedAt;
        uint64 closedAt;
    }

    mapping(address client => euint64) private _credit;
    mapping(address client => euint64) private _spent;
    mapping(address client => ebool) private _lastChargeOk;
    mapping(address client => uint256) public chargeCount;
    mapping(bytes32 requestId => address client) public chargedRequest;

    euint64 private _revenue;
    euint64 private _lifetimeRevenue;

    Report[] private _reports;
    uint64 public periodOpenedAt;
    euint64 private _periodRevenue;
    euint32 private _periodPayers;
    mapping(uint256 period => mapping(address client => ebool)) private _paidInPeriod;

    event TabFunded(address indexed client, euint64 credited);
    event Charged(address indexed client, bytes32 indexed requestId, ebool ok);
    event RevenueWithdrawn(address indexed to, euint64 amount);
    event TabClosed(address indexed client, euint64 refunded);
    event AuditorSet(address indexed auditor);
    event PeriodClosed(uint256 indexed period, address indexed auditor, euint64 total, ebool released);

    error NotAgent();
    error RequestAlreadyCharged(bytes32 requestId);
    error ZeroAddress();
    error NoAuditor();
    error PeriodTooShort(uint256 closableAt);
    error PayoutToAuditor();

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(IERC7984 token_, address agent_, uint64 minPeriod_) {
        if (address(token_) == address(0) || agent_ == address(0)) revert ZeroAddress();
        token = token_;
        agent = agent_;
        minPeriod = minPeriod_;
        _revenue = FHE.asEuint64(0);
        _lifetimeRevenue = FHE.asEuint64(0);
        FHE.allowThis(_revenue);
        FHE.allowThis(_lifetimeRevenue);
        FHE.allow(_revenue, agent_);
        FHE.allow(_lifetimeRevenue, agent_);
        _openPeriod(FHE.asEuint64(0));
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
        _recordInPeriod(client, debit);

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
    /// @dev The token lets the receiver decrypt the amount, so paying the auditor would hand it a total outside a report.
    /// Payouts do not change period totals.
    function withdrawRevenue(address to) external onlyAgent nonReentrant returns (euint64) {
        if (to == address(0)) revert ZeroAddress();
        if (to == auditor) revert PayoutToAuditor();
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

    /// @notice Name the auditor (accountant, tax authority) who receives the reports of periods closed from now on.
    /// @dev Grants nothing by itself. The zero address removes the auditor.
    function setAuditor(address auditor_) external onlyAgent {
        auditor = auditor_;
        emit AuditorSet(auditor_);
    }

    /// @notice Close the reporting period, give its revenue total to the auditor and open the next one.
    /// @dev If fewer than MIN_PAYING_CLIENTS clients paid, the reported total is an encrypted zero, `released` is an
    /// encrypted false and the revenue is carried into the next period.
    function closePeriod() external onlyAgent returns (uint256 period) {
        if (auditor == address(0)) revert NoAuditor();
        uint256 closableAt = uint256(periodOpenedAt) + minPeriod;
        if (block.timestamp < closableAt) revert PeriodTooShort(closableAt);

        ebool released = FHE.ge(_periodPayers, MIN_PAYING_CLIENTS);
        euint64 total = FHE.select(released, _periodRevenue, FHE.asEuint64(0));
        FHE.allowThis(total);
        FHE.allow(total, agent);
        FHE.allow(total, auditor);
        FHE.allowThis(released);
        FHE.allow(released, agent);
        FHE.allow(released, auditor);

        period = _reports.length;
        _reports.push(Report(total, released, auditor, periodOpenedAt, uint64(block.timestamp)));
        _openPeriod(FHE.sub(_periodRevenue, total));
        emit PeriodClosed(period, auditor, total, released);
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

    /// @notice Number of closed periods, which is also the index of the open one.
    function reportCount() external view returns (uint256) {
        return _reports.length;
    }

    function reportOf(uint256 period) external view returns (Report memory) {
        return _reports[period];
    }

    /// @notice Handle of the number of clients that paid in the open period. Only the agent can decrypt it.
    function periodPayers() external view returns (euint32) {
        return _periodPayers;
    }

    function _openPeriod(euint64 carried) private {
        periodOpenedAt = uint64(block.timestamp);
        _periodRevenue = carried;
        _periodPayers = FHE.asEuint32(0);
        FHE.allowThis(_periodRevenue);
        FHE.allowThis(_periodPayers);
        FHE.allow(_periodPayers, agent);
    }

    function _recordInPeriod(address client, euint64 debit) private {
        _periodRevenue = FHE.add(_periodRevenue, debit);
        FHE.allowThis(_periodRevenue);

        ebool before = _paidInPeriod[_reports.length][client];
        ebool paid = FHE.ne(debit, 0);
        ebool firstPayment = paid;
        if (FHE.isInitialized(before)) {
            paid = FHE.or(before, paid);
            firstPayment = FHE.xor(before, paid);
        }
        _paidInPeriod[_reports.length][client] = paid;
        FHE.allowThis(paid);

        _periodPayers = FHE.add(_periodPayers, FHE.asEuint32(firstPayment));
        FHE.allowThis(_periodPayers);
        FHE.allow(_periodPayers, agent);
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
    }
}
