// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

interface IToken {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external;
    function deposit() external payable;
}

interface IRouterV2 {
    function getAmountsOut(uint256, address[] calldata) external view returns (uint256[] memory);
    function swapExactETHForTokens(uint256, address[] calldata, address, uint256) external payable returns (uint256[] memory);
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256, uint256, address[] calldata, address, uint256) external;
}

interface IRouterV3 {
    struct Single {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(Single calldata) external payable returns (uint256);
}

interface IQuoterV3 {
    struct Quote {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(Quote calldata) external returns (uint256, uint160, uint32, uint256);
}

/// @notice Buys a token with a small amount and sells it back, inside eth_call. Never deployed: the agent places this
/// code at an unused address with a state override, so nothing is signed, sent or spent.
/// `stage` says how far it got: 0 no quote currency, 1 no quote, 2 buy failed, 3 approve failed, 4 sell failed, 5 done,
/// 6 selling everything failed but a tenth of it went through.
contract TradeProbe {
    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    IRouterV2 private constant V2 = IRouterV2(0x10ED43C718714eb63d5aA57B78B54704E256024E);
    IRouterV3 private constant V3 = IRouterV3(0x1b81D678ffb9C0263b24A97847620C99d213eB14);
    IQuoterV3 private constant QUOTER = IQuoterV3(0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997);

    struct Result {
        uint8 stage;
        uint256 spent;
        uint256 expectedTokens;
        uint256 receivedTokens;
        uint256 expectedBack;
        uint256 receivedBack;
        bytes reason;
    }

    receive() external payable {}

    /// @param fee 0 for a PancakeSwap V2 pair, otherwise the fee tier of a V3 pool.
    function run(address quote, address token, uint24 fee, uint256 value) external returns (Result memory r) {
        try this.acquire(quote, value) {} catch (bytes memory e) {
            r.reason = e;
            return r;
        }
        r.stage = 1;
        r.spent = IToken(quote).balanceOf(address(this));
        try this.price(quote, token, fee, r.spent) returns (uint256 out) {
            r.expectedTokens = out;
        } catch (bytes memory e) {
            r.reason = e;
            return r;
        }
        r.stage = 2;
        uint256 before = IToken(token).balanceOf(address(this));
        try this.swap(quote, token, fee, r.spent) {} catch (bytes memory e) {
            r.reason = e;
            return r;
        }
        r.receivedTokens = IToken(token).balanceOf(address(this)) - before;
        if (r.receivedTokens == 0) return r;
        r.stage = 3;
        try this.allow(token, fee) {} catch (bytes memory e) {
            r.reason = e;
            return r;
        }
        r.stage = 4;
        if (_sell(quote, token, fee, r.receivedTokens, r)) r.stage = 5;
        else if (_sell(quote, token, fee, r.receivedTokens / 10, r)) r.stage = 6;
    }

    function _sell(address quote, address token, uint24 fee, uint256 amount, Result memory r) private returns (bool) {
        try this.price(token, quote, fee, amount) returns (uint256 out) {
            r.expectedBack = out;
        } catch {}
        uint256 held = IToken(quote).balanceOf(address(this));
        try this.swap(token, quote, fee, amount) {} catch (bytes memory e) {
            r.reason = e;
            return false;
        }
        r.receivedBack = IToken(quote).balanceOf(address(this)) - held;
        return true;
    }

    function acquire(address quote, uint256 value) external {
        if (quote == WBNB) {
            IToken(WBNB).deposit{value: value}();
        } else {
            V2.swapExactETHForTokens{value: value}(0, _path(WBNB, quote), address(this), block.timestamp);
        }
        IToken(quote).approve(address(V2), type(uint256).max);
        IToken(quote).approve(address(V3), type(uint256).max);
    }

    function allow(address token, uint24 fee) external {
        IToken(token).approve(fee == 0 ? address(V2) : address(V3), type(uint256).max);
    }

    function price(address from, address to, uint24 fee, uint256 amount) external returns (uint256 out) {
        if (fee == 0) return V2.getAmountsOut(amount, _path(from, to))[1];
        (out, , , ) = QUOTER.quoteExactInputSingle(IQuoterV3.Quote(from, to, amount, fee, 0));
    }

    function swap(address from, address to, uint24 fee, uint256 amount) external {
        if (fee == 0) {
            V2.swapExactTokensForTokensSupportingFeeOnTransferTokens(amount, 0, _path(from, to), address(this), block.timestamp);
        } else {
            V3.exactInputSingle(IRouterV3.Single(from, to, fee, address(this), block.timestamp, amount, 0, 0));
        }
    }

    function _path(address from, address to) private pure returns (address[] memory path) {
        path = new address[](2);
        path[0] = from;
        path[1] = to;
    }
}
