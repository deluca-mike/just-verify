# Architecture & Maintainer Notes

This document explains how `just-verify` works under the hood and captures subtle Solidity, EVM, Foundry, and RPC behaviors discovered while verifying real production contracts.

## Module Overview

- `src/bin.ts` — Executable npm binary entrypoint (`#!/usr/bin/env node`) delegating to `runCli()`.
- `src/cli.ts` — CLI parser (`commander`), positional `<address>`/`<contract>` order-independent resolution, exit code handling.
- `src/verifier.ts` — End-to-end verification orchestrator (RPC fetch → CBOR inference → compile → transitive library auto-link & verification → creation/runtime comparison → verdict & coverage assembly).
- `src/rpc.ts` — `viem` RPC wrapper and deployment transaction discovery (recent-first `4×` galloping `eth_getCode` search, EOA `CREATE1`, and verified public factory `CREATE2`).
- `src/factories.ts` — Pluggable `CreateFactoryAdapter` registry for public deployment factories (singleton address lookup + mandatory on-chain factory runtime bytecode-hash verification).
- `src/cbor.ts` — Pure-TS RFC 8949 CBOR decoder, trailing auxdata splitter, mid-buffer auxdata parser (for `tx.input`), and linear scanner for embedded child/nested contract CBOR auxdata blocks.
- `src/bytecode.ts` — Creation and runtime bytecode comparators, `immutableReferences` masking, Solidity library `PUSH20` self-address substitution, aligned embedded-CBOR comparison, `linkReferences` address extraction, and hex-window mismatch diagnostics.
- `src/config.ts` — `foundry.toml` / `remappings.txt` / `lib/` auto-detection and provenance-tracked compiler setting resolution (`flag` > `on-chain CBOR` > `foundry.toml` > `pragma` > `default`).
- `src/contract.ts` — Bare contract name search (`./src`, `./contracts`, `foundry.toml` `src`), pragma extraction, comment-stripping import parser, and transitive Solidity source collector.
- `src/solc.ts` — Native `solc` binary resolution (`~/.cache/just-verify/solc`, Foundry `svm` caches, `PATH`, or SHA-256-verified download from `binaries.soliditylang.org`) and `--standard-json` execution.
- `src/decode.ts` — ABI constructor argument decoding (`--constructor-args` assertion) and AST + ABI immutable value extraction.
- `src/git.ts` — Local git commit, branch, and working-tree cleanliness inspection for PR audit provenance.
- `src/formatter.ts` — Terminal (`node:util` `styleText`), GitHub PR Markdown (`--markdown`), and JSON (`--json`) renderers. `VerificationResult` intentionally never stores `rpcUrl`, making RPC API key leakage impossible across all formatters.

---

## Key Solidity, EVM, and Foundry Subtleties

### 1. Infer CBOR Metadata Settings _Before_ Compiling

In Solidity creation bytecode, `initcode` embeds a `PUSH2 <runtimeLength>` operand for `CODECOPY`, where `<runtimeLength>` includes the trailing CBOR auxdata. If local compilation emits a 53-byte `ipfs` CBOR block while on-chain bytecode had `cbor_metadata = false` (0 bytes), the `CODECOPY` size inside `initcode` shifts and causes a false creation mismatch.

To prevent this, `verifier.ts` fetches on-chain `eth_getCode` first, decodes its trailing CBOR auxdata, and infers `solcVersion`, `cborMetadata`, and `bytecodeHash` (`ipfs` / `bzzr1` / `none`) before invoking `solc`. Additionally, `solc.ts` omits `metadata.appendCBOR` when `true` (matching Foundry and `solc`'s default) so the metadata JSON matches Foundry's exact IPFS hash.

### 2. Embedded & Multi-Level Nested Factory CBOR Auxdata

Factory contracts that deploy child contracts via `new Child()` — including multi-level nested factories (`GrandFactory → MidFactory → LeafContract`) — embed every child's creation bytecode (and its CBOR auxdata) inside the parent's creation and runtime bytecode.

- `splitTrailingCborAuxdata()` strips only the outer contract's trailing CBOR block.
- `findEmbeddedCborBlocks()` scans left-to-right across `codeWithoutCbor`, advancing by each block's exact `totalSuffixBytes` (so back-to-back nested CBOR blocks are all found in one pass).
- `alignEmbeddedCborBlocks()` only masks ranges where **both** local and on-chain bytecodes contain a valid Solidity CBOR auxdata block at the exact same offset and length. Executable opcodes are never masked, and any differing embedded CBOR block downgrades the match from `FULL_MATCH` to `PARTIAL_MATCH`.

### 3. Solidity Library `PUSH20` Self-Address Guard

Every deployed Solidity `library` begins its runtime bytecode with a delegatecall-protection guard:

```
0x73 <20-byte library's own deployed address> 0x30 0x14
```

(`PUSH20 <self> ADDRESS EQ`). In `solc`'s compiled `deployedBytecode`, bytes `1..21` are zeroed (`0x00..00`) and are **not** included in `immutableReferences`. `substituteLibrarySelfAddress()` patches `expectedContractAddress` into bytes `1..21` before comparison, cryptographically asserting the guard matches the library's own address.

### 4. Transitive Auto-Detection & Security Verification of Linked Libraries

When `solc` returns non-empty `linkReferences`, `verifier.ts` extracts the deployed 20-byte library addresses from on-chain bytecode and recompiles iteratively (up to `MAX_LIBRARY_LINK_PASSES = 4`) so transitive library chains (`Contract → OuterLib → InnerLib`) are also resolved.

Crucially, auto-detecting a library address from on-chain bytecode alone does not prove the library at that address isn't backdoored. Therefore, `verifier.ts` verifies the deployed runtime bytecode of **every** linked library (both `--libraries` and auto-detected) against its compiled local artifact in parallel, failing verification if any linked library is missing or mismatched. Explicit `--libraries` flags always take precedence over auto-detection.

### 5. Remappings, Context Syntax, and Non-Deterministic IPFS Hashes

- `solc` hashes the **entire** `settings.remappings` array into every contract's metadata JSON (even unused remappings). Repos with deep recursive `lib/` submodules and no committed `remappings.txt` can produce different auto-detected remapping lists across machines, altering only CBOR IPFS hashes (`PARTIAL_MATCH`) without changing any executable opcodes. Use `--remappings-file <path>` to reproduce an exact snapshot without modifying `foundry.toml`.
- Context-scoped remappings (`context:prefix=target`, using a colon `:`) are valid Solidity syntax and must never be stripped.
- Directory remappings whose prefix ends with `/` are normalized to ensure the target also ends with `/` (matching Foundry).
- `autoDetectRemappings` only maps `lib/<dep>/` to `lib/<dep>/src/` when `src/` **directly** contains `.sol` files (`hasDirectSolFiles`). Directories like `aave-v3-origin/src/` (which only contain `core/` and `periphery/` subdirectories) map to `lib/aave-v3-origin/`. As an extra safeguard, `collectSoliditySources` downgrades any `/src/` or `/contracts/` remapping to package root if it produces a non-existent doubled segment (`.../src/src/...`) while the root-relative file exists, and syncs the adjusted remapping back to provenance.

### 6. Deployment Discovery Without Block-Header Searches

`--min-block` and `--within-days` are treated as **soft hints** rather than hard cutoffs. `findDeploymentTransaction` uses `4×` geometric backward probing (`eth_getCode`) starting from the hint (or `1 day` by default using a lightweight `chainId → approxBlockTimeSec` table defaulting to Ethereum's 12s), eliminating all `eth_getBlockByNumber` timestamp searches. If bytecode already exists at the hint, it seamlessly expands backward until empty, genesis block `0`, or a pruned-node RPC error (gracefully falling back to `RUNTIME-ONLY`).

### 7. Adding New Public Deployment Factories

To support additional public factories (`CreateX`, `Safe Singleton Factory`, `EIP-2470 Singleton Factory`, `Zoltu Deterministic Deployment Proxy`, `ERC-7955 Universal Factory`):

1. Implement a `CreateFactoryAdapter` in `src/factories.ts` with:
    - `knownAddresses`: canonical singleton address(es) (for priority ordering),
    - `canonicalRuntimeCodeHashes`: `keccak256` hash(es) of the factory's verified runtime bytecode (mandatory on-chain verification gate),
    - `matchTransaction(tx, targetAddress)`: pure-local calldata decoding and deterministic address check returning `{ method, salt?, initCode }`.
2. Append the adapter to `DEFAULT_CREATE_FACTORIES`.
3. Add positive and non-canonical-bytecode rejection tests in `test/rpc.test.ts`.

### 8. Node v26 Dual-Mode TypeScript

`tsconfig.json` enables `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `rewriteRelativeImportExtensions` so relative `.ts` imports execute directly under Node v26 (`node src/cli.ts`) while `tsc` rewrites them to `.js` in `dist/`.
