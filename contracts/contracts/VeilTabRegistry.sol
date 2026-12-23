// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {VeilTab} from "./VeilTab.sol";

interface IAgentIdentity {
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
}

/// @title VeilTabRegistry: open a VeilTab and list it for buyers
/// @notice Any address can create its own VeilTab contract here, with itself as the agent, and list it with a name and an
/// endpoint. Nobody owns this contract: there is no admin, no fee and no approval.
/// @dev What a listing proves:
/// - It was written by the address in `agent`, and the tab named that address as its agent when it was listed.
/// - If `createdHere` is true, the tab is an unmodified VeilTab on this registry's token. If false, the tab was deployed
///   elsewhere: any contract can answer `agent()` and `token()`, so read its source before depositing.
/// - If `identityHeld` is true, the agent holds that ERC-8004 identity now. It is checked on every read.
///
/// What it does not prove:
/// - Who is behind an address. Names are not unique and are not checked. Compare the agent address.
/// - That the seller controls the endpoint, or that it works. Check both ways: `GET <endpoint>` must name the same tab
///   and agent as the listing.
/// - That the seller is honest, prices fairly or delivers. No client has vouched for it.
///
/// Spam costs only gas, so readers must filter: a listing that is expired or whose endpoint does not name the tab should
/// be hidden or marked. Names and endpoints are printable ASCII, so that look-alike letters and invisible characters
/// cannot imitate another seller. A listing lapses after LISTING_TTL unless its agent renews it.
contract VeilTabRegistry {
    IERC7984 public immutable token;
    IAgentIdentity public immutable identities;

    uint64 public constant LISTING_TTL = 90 days;
    /// @notice Longest minimum reporting period accepted, so that a typo cannot stop a tab from ever reporting.
    uint64 public constant MAX_MIN_PERIOD = 366 days;
    uint256 public constant MAX_NAME_LENGTH = 48;
    uint256 public constant MAX_ENDPOINT_LENGTH = 200;
    /// @notice Pass this as `agentId` to list without an ERC-8004 identity. Zero is a real identity.
    uint256 public constant NO_IDENTITY = type(uint256).max;

    struct Listing {
        address tab;
        address agent;
        uint256 agentId;
        uint64 listedAt;
        uint64 expiresAt;
        string name;
        string endpoint;
    }

    struct ListingView {
        Listing listing;
        bool createdHere;
        bool identityHeld;
    }

    /// @notice True for tabs created by this registry, which are unmodified VeilTab contracts.
    mapping(address tab => bool) public createdHere;
    mapping(address agent => address[]) private _tabsOf;
    mapping(address tab => uint256 indexPlusOne) private _position;
    Listing[] private _listings;

    event TabCreated(address indexed agent, address indexed tab, uint64 minPeriod);
    event TabListed(address indexed tab, address indexed agent, uint256 agentId, string name, string endpoint);
    event ListingRenewed(address indexed tab, uint64 expiresAt);
    event TabUnlisted(address indexed tab, address indexed agent);

    error NotTheAgent();
    error WrongToken();
    error NotListed();
    error InvalidName();
    error InvalidEndpoint();
    error IdentityNotHeld();
    error MinPeriodTooLong();

    constructor(IERC7984 token_, IAgentIdentity identities_) {
        token = token_;
        identities = identities_;
    }

    /// @notice Deploy a VeilTab with the caller as its agent.
    /// @param minPeriod Shortest reporting period in seconds. It cannot be changed later.
    function createTab(uint64 minPeriod) external returns (address tab) {
        if (minPeriod > MAX_MIN_PERIOD) revert MinPeriodTooLong();
        tab = address(new VeilTab(token, msg.sender, minPeriod));
        createdHere[tab] = true;
        _tabsOf[msg.sender].push(tab);
        emit TabCreated(msg.sender, tab, minPeriod);
    }

    /// @notice List a tab, or replace its listing. Only the tab's agent can; the tab may have been deployed elsewhere.
    function list(address tab, string calldata name, string calldata endpoint, uint256 agentId) external {
        if (VeilTab(tab).agent() != msg.sender) revert NotTheAgent();
        if (address(VeilTab(tab).token()) != address(token)) revert WrongToken();
        if (!_isName(bytes(name))) revert InvalidName();
        if (!_isHttpsUrl(bytes(endpoint))) revert InvalidEndpoint();
        if (agentId != NO_IDENTITY && !_holdsIdentity(msg.sender, agentId)) revert IdentityNotHeld();

        uint256 position = _position[tab];
        if (position == 0) {
            _listings.push();
            position = _listings.length;
            _position[tab] = position;
        }
        uint64 listedAt = _listings[position - 1].listedAt;
        uint64 expiresAt = uint64(block.timestamp) + LISTING_TTL;
        _listings[position - 1] = Listing({
            tab: tab,
            agent: msg.sender,
            agentId: agentId,
            listedAt: listedAt == 0 ? uint64(block.timestamp) : listedAt,
            expiresAt: expiresAt,
            name: name,
            endpoint: endpoint
        });
        emit TabListed(tab, msg.sender, agentId, name, endpoint);
        emit ListingRenewed(tab, expiresAt);
    }

    /// @notice Keep a listing alive for another LISTING_TTL.
    function renew(address tab) external {
        Listing storage listing = _ownListing(tab);
        listing.expiresAt = uint64(block.timestamp) + LISTING_TTL;
        emit ListingRenewed(tab, listing.expiresAt);
    }

    /// @notice Remove a listing. The tab itself keeps working: clients can still be charged, and can still close it.
    function unlist(address tab) external {
        _ownListing(tab);
        uint256 position = _position[tab];
        uint256 last = _listings.length;
        if (position != last) {
            Listing storage moved = _listings[last - 1];
            _position[moved.tab] = position;
            _listings[position - 1] = moved;
        }
        _listings.pop();
        delete _position[tab];
        emit TabUnlisted(tab, msg.sender);
    }

    /// @notice Tabs this address created here, oldest first.
    function tabsOf(address agent) external view returns (address[] memory) {
        return _tabsOf[agent];
    }

    /// @notice Number of listings, expired ones included.
    function listingCount() external view returns (uint256) {
        return _listings.length;
    }

    function listingOf(address tab) external view returns (ListingView memory) {
        uint256 position = _position[tab];
        if (position == 0) revert NotListed();
        return _view(_listings[position - 1]);
    }

    /// @notice A page of listings. The order is not stable: removing one moves the last listing into its place.
    function listings(uint256 offset, uint256 limit) external view returns (ListingView[] memory page) {
        uint256 total = _listings.length;
        if (offset >= total) return page;
        uint256 size = total - offset < limit ? total - offset : limit;
        page = new ListingView[](size);
        for (uint256 i = 0; i < size; i++) page[i] = _view(_listings[offset + i]);
    }

    function _ownListing(address tab) private view returns (Listing storage listing) {
        uint256 position = _position[tab];
        if (position == 0) revert NotListed();
        listing = _listings[position - 1];
        if (listing.agent != msg.sender) revert NotTheAgent();
    }

    function _view(Listing storage listing) private view returns (ListingView memory) {
        bool held = listing.agentId != NO_IDENTITY && _holdsIdentity(listing.agent, listing.agentId);
        return ListingView({listing: listing, createdHere: createdHere[listing.tab], identityHeld: held});
    }

    function _holdsIdentity(address agent, uint256 agentId) private view returns (bool) {
        try identities.getAgentWallet(agentId) returns (address wallet) {
            if (wallet == agent) return true;
        } catch {}
        try identities.ownerOf(agentId) returns (address owner) {
            return owner == agent;
        } catch {
            return false;
        }
    }

    function _isName(bytes calldata s) private pure returns (bool) {
        if (s.length == 0 || s.length > MAX_NAME_LENGTH || s[0] == " " || s[s.length - 1] == " ") return false;
        for (uint256 i = 0; i < s.length; i++) if (s[i] < 0x20 || s[i] > 0x7e) return false;
        return true;
    }

    function _isHttpsUrl(bytes calldata s) private pure returns (bool) {
        if (s.length < 9 || s.length > MAX_ENDPOINT_LENGTH || bytes8(s[:8]) != bytes8("https://")) return false;
        for (uint256 i = 8; i < s.length; i++) if (s[i] < 0x21 || s[i] > 0x7e) return false;
        return true;
    }
}
