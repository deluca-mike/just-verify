# just-verify

[![npm version](https://img.shields.io/npm/v/just-verify)](https://www.npmjs.com/package/just-verify)

Verify Ethereum smart contract bytecode locally against an archive RPC node — **zero block explorers, zero API keys, zero `forge` dependency**.

Designed for strict address-registry workflows where verification reports are pasted into GitHub PR approvals with complete compiler provenance and transparent coverage of what was (and wasn't) verified.

## Features

- **Zero block explorer / API key dependency**: Uses `eth_getCode` binary search to locate the exact deployment block, fetches `eth_getBlockByNumber(deployBlock, true)`, and matches both EOA `CREATE1` (`tx.to === null`) and direct `CREATE2` Deterministic Deployment Proxy (`0x4e59b44847b379578588920cA78FbF26c0B4956C` / `salt || initCode`) deployments.
- **Fast recent-first deployment search**: Uses exponential backward probing (`1d → 4d → 16d → ...`) before bisecting so recent deployments resolve in ~15–20 RPC calls with zero block-header queries. Optional `--min-block` and `--within-days` act as soft hints that automatically expand backward if deployed earlier (and gracefully fall back to runtime-only on pruned RPC nodes).
- **Direct native `solc --standard-json` compilation**: Reuses local `~/.svm` / `svm` caches or automatically downloads & SHA-256-verifies native `solc` binaries from `binaries.soliditylang.org`.
- **On-chain CBOR metadata auto-detection**: Decodes `solc` version, `cbor_metadata`, and `bytecode_hash` (`ipfs` / `bzzr1` / `none`) directly from on-chain runtime bytecode, relying as little as possible on local config files.
- **Full & Partial match verification**:
    - Verifies **creation bytecode** against `tx.input` and slices/decodes trailing constructor arguments via the compiled ABI.
    - Verifies **runtime bytecode** against `eth_getCode`, masking `immutableReferences` and extracting named immutable values via AST + ABI decoding (also handles Solidity library `PUSH20` self-address guards).
    - **Auto-detects & verifies linked libraries**: Extracts deployed 20-byte library addresses from on-chain bytecode via `solc`'s `linkReferences`, recompiles with those libraries linked, and verifies each linked library's own deployed bytecode on-chain in parallel (failing if any linked library is missing or mismatched).
    - Gracefully falls back to **runtime-only verification** if deployed via a custom factory or pruned node, explicitly reporting what could not be verified.
- **PR-ready audit reports**: Pretty terminal output, `--markdown` (clean GitHub PR approval comment with git commit/dirty status and compiler provenance table), and `--json`. **Never prints the RPC URL.**

## Requirements

- Node.js `>=22.0.0` (Node `24+` / `26` recommended for development; `.nvmrc` included)
- An archive RPC node URL (`--rpc-url` or `ETH_RPC_URL` / `RPC_URL`)
- Supported platforms for automatic `solc` binary download: macOS (`x64`/`arm64`), Linux (`x64`), and Windows (`x64` for standalone `.exe` releases; otherwise install `solc` on `PATH` or via `svm`)

## Installation

### Global CLI (recommended)

```bash
npm install -g just-verify
# or with pnpm:
pnpm add -g just-verify
```

### Zero-install via `npx` / `pnpm dlx`

```bash
npx just-verify <address> <contract> --rpc-url <ARCHIVE_RPC_URL>
```

### From Source (Development)

```bash
nvm use
pnpm install
pnpm run build
```

During development under Node `>=24` (or `22.18+`) you can also run directly without building:

```bash
node src/bin.ts --help
```

## Usage

```bash
# Canonical form (address and contract may be passed in either positional order)
just-verify <address> <contract> --rpc-url <ARCHIVE_RPC_URL>

# Bare contract name (searched in ./src, ./contracts, and foundry.toml src)
just-verify 0x1234...abcd MyVault --rpc-url "$ETH_RPC_URL"

# Explicit path:ContractName with --within-days and GitHub PR Markdown output
just-verify 0x1234...abcd src/MyVault.sol:MyVault \
  --rpc-url "$ETH_RPC_URL" \
  --within-days 5 \
  --optimizer --optimizer-runs 200 --evm-version cancun \
  --markdown

# Assert expected constructor arguments (JSON array or 0x ABI-encoded hex)
just-verify 0x1234...abcd MyVault \
  --rpc-url "$ETH_RPC_URL" \
  --constructor-args '["0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B", "1000000"]'

# Strict mode: require exact FULL_MATCH (creation + runtime + CBOR metadata hash)
just-verify 0x1234...abcd MyVault --rpc-url "$ETH_RPC_URL" --strict

# Linked libraries
just-verify 0x1234...abcd src/App.sol:App \
  --rpc-url "$ETH_RPC_URL" \
  --libraries src/MathLib.sol:MathLib:0x9999...9999
```

## Options

| Flag                                     | Description                                                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--rpc-url <url>`                        | Archive RPC endpoint (fallback: `ETH_RPC_URL` / `RPC_URL`)                                                                  |
| `--min-block <n>`                        | Soft lower-bound block hint (automatically expands backward if deployed earlier)                                            |
| `--within-days <n>`                      | Soft lookback hint in days (automatically expands backward if deployed earlier; alias: `--withinDays`)                      |
| `--tx-hash <0x...>`                      | Skip block search and inspect a specific deployment transaction                                                             |
| `--solc-version <ver>`                   | Override `solc` version (default priority: flag > on-chain CBOR > `foundry.toml` > `pragma`)                                |
| `--optimizer` / `--no-optimizer`         | Enable or disable optimizer                                                                                                 |
| `--optimizer-runs <n>`                   | Optimizer runs (implies `--optimizer`)                                                                                      |
| `--via-ir` / `--no-via-ir`               | Enable or disable IR compilation pipeline                                                                                   |
| `--evm-version <ver>`                    | Target EVM version (`cancun`, `shanghai`, `paris`, `london`, etc.)                                                          |
| `--bytecode-hash <mode>`                 | Metadata hash mode: `ipfs`, `bzzr1`, or `none`                                                                              |
| `--cbor-metadata` / `--no-cbor-metadata` | Toggle CBOR metadata emission                                                                                               |
| `--profile <name>`                       | Foundry profile to read fallback settings from (`foundry.toml`)                                                             |
| `--remappings <r>`                       | Repeatable Solidity remapping (overrides `remappings.txt` / `foundry.toml` / auto-detected `lib/`)                          |
| `--remappings-file <path>`               | Load exact newline-delimited remappings from a file (replaces `foundry.toml` / `remappings.txt` / auto-detected remappings) |
| `--no-auto-remappings`                   | Disable auto-detecting remappings from `lib/` and `node_modules/`                                                           |
| `--libraries <file:Name:0xAddr>`         | Repeatable linked library specification                                                                                     |
| `--constructor-args <hex\|json>`         | Assert on-chain constructor arguments match expected values                                                                 |
| `--strict`                               | Require `FULL_MATCH` (exit 1 on partial or runtime-only match)                                                              |
| `--markdown`                             | Render clean GitHub-flavored Markdown (no ANSI codes)                                                                       |
| `--json`                                 | Render machine-readable JSON                                                                                                |
| `--cwd <dir>`                            | Working directory containing Solidity sources                                                                               |

## Development

See [ARCHITECTURE.md](./ARCHITECTURE.md) for module layout, Solidity/EVM verification edge cases, and instructions for adding new public `CREATE`/`CREATE2` factory adapters.

```bash
pnpm run format:check
pnpm run typecheck
pnpm run build
pnpm test
```

## License

[MIT](./LICENSE)
