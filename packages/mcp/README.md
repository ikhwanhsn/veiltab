# @veiltab/mcp

An MCP server for VeilTab on BSC testnet. An AI client can look up sellers and, if you allow it, read your private credit and spend. It cannot pay unless you turn that on in a terminal.

Testnet software, not audited. Not on npm yet: run it from this repository after `pnpm install`.

```json
{
  "mcpServers": {
    "veiltab": {
      "command": "node",
      "args": ["/full/path/to/veiltab/packages/mcp/dist/cli.js"]
    }
  }
}
```

| Tool | Needs |
| --- | --- |
| `veiltab_find_seller`, `veiltab_list_sellers`, `veiltab_public_view` | nothing |
| `veiltab_my_tab`, `veiltab_estimate` | a read permit: `node dist/cli.js authorize` |
| `veiltab_pay_call` | `node dist/cli.js pay enable`, off by default |

Files are kept in `~/.veiltab`, or in `VEILTAB_HOME`. Your wallet key is never one of them.

## Paying

`pay enable` asks you to confirm in a terminal. It sets the sellers, a cap on everything ever put on their tabs (0.5 test cUSDC by default), a number of calls per hour and an end date. The model chooses only one of those sellers and an address. The server signs VeilTab call requests and nothing else: no deposits, withdrawals or other transactions.

Risks:

- A web page or prompt can talk the model into useless calls. You can lose all credit on the allowed tabs.
- A dishonest seller can take the whole credit in one call. The contract does not know your highest price.
- An AI client that can read files or run commands can read the key or change the limits. Then only the small balance of the wallet protects you.
- What the tools return, including decrypted amounts, goes to your AI provider. This is also true when paying is off.

Use a separate wallet with small funds, never your seller agent's.

```bash
pnpm --filter @veiltab/mcp test
pnpm --filter @veiltab/mcp typecheck
```
