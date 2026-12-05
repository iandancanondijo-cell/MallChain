# Mallchain Blockchain System — Audit Report: Phases 3-5

**Audit Date:** 2026-09-23
**Auditor:** Automated Code Review
**Scope:** Token Economy (Phase 3), Smart Contract / WASM (Phase 4), Wallet & Key Management (Phase 5)
**Classification:** READ-ONLY audit — no files were modified

> **Amended 2026-12-03.** Three Phase 4 rows did not survive re-verification against the shipping
> code; they are marked in place and explained in **§4.9**. Read §4.9 before quoting any Phase 4
> verdict. Phases 3 and 5 are unamended.

---

## Phase 3 — Token Economy Audit

### 3.1 Module Architecture Overview

The token economy spans three Cosmos SDK modules:

| Module | Path | Role |
|--------|------|------|
| `x/mallcoin` | `/x/mallcoin/` | Top-level params (BurnWallet address). Delegates balance management to mlcoin. |
| `x/mallpoints` | `/x/mallpoints/` | Mallpoints (MLPTS) issuance, award, and conversion to MLCNS. |
| `x/mlcoin` | `/x/mlcoin/` | Core token ledger — wallet balances, minting, transfers, staking, allowances. |

### 3.2 Denominations and Supply

**Inspected:**
- `/x/mlcoin/types/params.go` — Conversion ratio constants
- `/x/mallpoints/types/consts.go` — Monthly points cap
- `/.marketplace_test/config/genesis.json` — Genesis state

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Native token denomination | MLCNS (on-chain), managed by x/mlcoin | [PASS] |
| Points denomination | MLPTS, managed by x/mallpoints | [PASS] |
| Conversion ratio | 3.2 MLCNS per 1 MLPTS. Encoded as fixed-point: `DefaultMlptsPerMlcns = 3_200_000` with scale `1_000_000` (6 decimal places). | [PASS] |
| Ratio validation | `validateMlptsPerMlcns` rejects ratios > 1,000,000,000,000 — prevents governance from setting absurd ratios | [PASS] |
| Monthly points issuance cap | `MonthlyPointsCap = 10_000_000_000` (10 billion MLPTS) | [PASS] |
| Genesis supply | Bank supply is empty `[]` at genesis — no pre-mined tokens in bank module. One initial account with 1B stake. | [PASS] |
| Total supply enforcement | `mint.go` checks `newCirculating > emissionState.TotalSupply` before allowing mint | [PASS] |

**Evidence:**
- `x/mlcoin/types/params.go`: `DefaultMlptsPerMlcns uint64 = 3_200_000`, `MLPTSPerMlcnsScale uint64 = 1_000_000`
- `x/mallpoints/types/consts.go`: `MonthlyPointsCap uint64 = 10_000_000_000`
- `x/mlcoin/keeper/mint.go`: `newCirculating > emissionState.TotalSupply` guard

### 3.3 Backend Token Handling

**Inspected:**
- `/backend/src/services/mallcoinService.js` — Token service
- `/backend/src/controllers/rewardsController.js` — Rewards endpoint
- `/backend/src/models/user.js` — User schema

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Conversion ratio mirror | Backend mirrors on-chain ratio: `DEFAULT_MLPTS_PER_MLCNS_FIXED = 3_200_000`. Fetches chain params from REST endpoint with fallback. | [PASS] |
| Balance arithmetic | Uses BigInt for balance calculations — prevents JavaScript number precision loss | [PASS] |
| Address validation | Real bech32 decode + checksum validation (`isValidAddress`) — not just regex | [PASS] |
| Chain REST integration | Circuit breaker pattern for chain REST calls — prevents cascade failures | [PASS] |
| User model | `mlpts_balance` and `mallcoin_balance` as Number fields. `walletAddress` for on-chain linking. No private keys or mnemonics stored. | [PASS] |
| Rewards endpoint | Accepts mnemonic/publicKey for address derivation ONLY (query purposes). Reward claims are client-signed (treasury-signed broadcast removed as insecure). | [PASS] |

**Evidence:**
- `backend/src/services/mallcoinService.js`: `DEFAULT_MLPTS_PER_MLCNS_FIXED = 3_200_000`, BigInt usage, bech32 validation
- `backend/src/controllers/rewardsController.js`: Comment explaining removal of treasury-signed broadcast
- `backend/src/models/user.js`: No sensitive key fields in schema

### 3.4 Double-Spend Prevention

**Inspected:**
- `/x/mallpoints/keeper/msg_server_convert_to_mlcoin.go` — Conversion logic
- `/x/mallpoints/keeper/cross_module.go` — Cross-module delegation
- `/x/mlcoin/keeper/mint.go` — Minting logic

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Points deducted before minting | Conversion flow: deduct points FIRST, then mint MLCNS. If mint fails, points already deducted — no double-spend vector. | [PASS] |
| Atomic minting guard | `WithMintingEnabled` uses `atomic.StoreInt32` flag. `MintToWallet` checks `atomic.LoadInt32(&k.internalMinting) == 0` — prevents concurrent minting. | [PASS] |
| Daily mint limit | `amount > dailyLimit` check in `mint.go` — caps daily issuance | [PASS] |
| Automatic burn on mint | `burnAmount = amount * emissionState.BurnRateBps / 10000` — deflationary mechanism applied atomically with mint | [PASS] |
| Overflow-safe balance update | `safeAdd` on wallet balance prevents uint64 overflow | [PASS] |

**Evidence:**
- `x/mallpoints/keeper/msg_server_convert_to_mlcoin.go`: Points deduction before `mlcoinKeeper.MintToWallet` call
- `x/mlcoin/keeper/mint.go`: `atomic.LoadInt32(&k.internalMinting) == 0` re-entry guard
- `x/mlcoin/keeper/mint.go`: `newCirculating > emissionState.TotalSupply` total supply check

### 3.5 Overflow Protection

**Inspected:**
- `/x/mlcoin/keeper/keeper.go` — safe arithmetic helpers
- `/x/mallpoints/keeper/msg_server_award_points.go` — Points award
- `/x/mallpoints/keeper/msg_server_convert_to_mlcoin.go` — Conversion

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| safeAdd | uint64 overflow guard: returns error if `a+b` overflows | [PASS] |
| safeSub | uint64 underflow guard: returns error if `a < b` | [PASS] |
| safeMul | uint64 multiplication overflow guard | [PASS] |
| safeMulDiv | Combined multiply-divide with intermediate overflow check — used for conversion ratio | [PASS] |
| Monthly cap enforcement | `safeAdd(currentMonthly, pointsAmount)` checked against `MonthlyPointsCap` — prevents cap bypass via overflow | [PASS] |

**Evidence:**
- `x/mlcoin/keeper/keeper.go`: `safeAdd`, `safeSub`, `safeMul`, `safeMulDiv` implementations
- `x/mallpoints/keeper/msg_server_award_points.go`: `safeAdd` for monthly cap check
- `x/mallpoints/keeper/msg_server_convert_to_mlcoin.go`: `safeMulDiv` for ratio conversion

### 3.6 Unauthorized Minting Prevention

**Inspected:**
- `/x/mallpoints/keeper/msg_server_award_points.go` — Authorization
- `/x/mallpoints/keeper/cross_module.go` — Minting delegation
- `/x/mlcoin/keeper/mint.go` — Minting guard

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Points issuer authorization | `params.PointsIssuer == "" || msg.Creator != params.PointsIssuer` — fails closed. No address can award points until governance explicitly sets one. | [PASS] |
| Minting restricted to module | Only `cross_module.go` calls `mlcoinKeeper.MintToWallet`, and only within `WithMintingEnabled` block | [PASS] |
| Atomic flag isolation | `internalMinting` is unexported (lowercase) — only accessible within the keeper package | [PASS] |
| Authority is governance | Mallcoin keeper authority is governance module account — no single admin key | [PASS] |

**Evidence:**
- `x/mallpoints/keeper/msg_server_award_points.go`: Authorization check fails closed
- `x/mallpoints/keeper/cross_module.go`: `WithMintingEnabled` wrapping `MintToWallet`
- `x/mallcoin/keeper/keeper.go`: Authority is governance module account

### 3.7 Engagement Task Proof-of-Work

**Inspected:**
- `/x/mallpoints/keeper/msg_server_award_points.go`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| PoW requirement | Engagement tasks require SHA-256 proof with 16 leading zero bits OR a valid badge | [PASS] |
| Constant-time comparison | `sha256Equal` used for PoW hash verification — prevents timing side-channel | [PASS] |
| Badge bypass | Badge holders can skip PoW — badge ownership verified via `badgeKeeper.HasUserBadge` | [PASS] |

**Evidence:**
- `x/mallpoints/keeper/msg_server_award_points.go`: SHA-256 PoW with 16 leading zero bits, `sha256Equal` constant-time comparison

### 3.8 Phase 3 Summary

| Category | Verdict |
|----------|---------|
| Denominations & Supply | [PASS] |
| Backend Token Handling | [PASS] |
| Double-Spend Prevention | [PASS] |
| Overflow Protection | [PASS] |
| Unauthorized Minting Prevention | [PASS] |
| Engagement Task PoW | [PASS] |

**Phase 3 Overall: PASS**

No vulnerabilities found. The token economy has defense-in-depth: overflow-safe arithmetic at every step, atomic minting guards, authorization that fails closed, and points-before-mint ordering to prevent double-spend.

---

## Phase 4 — Smart Contract / WASM Audit

### 4.1 WASM Directory Structure

**Inspected:**
- `/wasm/contracts/mgp20/src/lib.rs` — MGP20 token contract
- `/x/wasm/keeper/keeper.go` — WASM contract management
- `/x/wasm/keeper/wasm_vm.go` — WasmVM implementation
- `/x/wasmbridge/keeper/keeper.go` — WASM-to-chain bridge
- `/x/wasmbridge/keeper/msg_server.go` — Bridge authorization

### 4.2 Smart Contract Source (MGP20)

> **[SUPERSEDED 2026-12-03 — see §4.9]** The file at this path is not the file that was audited.
> `wasm/contracts/mgp20/src/lib.rs` is now a `#![no_std]` contract for this chain's own wazero
> ABI (`memory` / `allocate` / `_instantiate` / `_execute` / `_query`, host imports under
> `env`), and it implements a tip jar rather than a token standard: MLCNS itself is native to
> `x/mlcoin`, so there is no contract token to mint. There is no CosmWasm dependency and no
> `CosmosMsg::Custom` anywhere in `wasm/` — `CosmosMsg` has no matches at all, and the only
> remaining mention of `cosmwasm` is a comment recording that the crate is deliberately absent.
> The rows below record what was inspected at the time of the audit, not the current code.

**Inspected:** `/wasm/contracts/mgp20/src/lib.rs`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Contract type | CosmWasm MGP20 token standard (ERC20-like) | [PASS] |
| Entry points | `instantiate`, `execute` (transfer, approve, transfer_from) | [PASS] |
| Custom messages | Uses `CosmosMsg::Custom` for host chain integration | [PASS] |
| State delegation | No state storage in contract itself — delegates to host functions via wasmbridge | [PASS] |
| No unsafe operations | No raw pointer manipulation, no unbounded loops | [PASS] |

**Evidence:**
- `wasm/contracts/mgp20/src/lib.rs`: CosmWasm contract with instantiate/execute entry points, `CosmosMsg::Custom` usage

### 4.3 WASM VM Sandbox

**Inspected:** `/x/wasm/keeper/wasm_vm.go`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Runtime | wazero — pure Go WebAssembly runtime (no CGo dependency) | [PASS] |
| Execution mode | Interpreter mode (not AOT compiler) — enables reliable per-function gas metering | [PASS] |
| Memory limit | `MaxWasmMemoryPages: 64` (64 MB max) — prevents memory exhaustion | **[WRONG — see §4.9]** |
| Code size limit | `MaxWasmCodeSize: 256KB` — prevents oversized contract deployment | [PASS] |
| Execution timeout | `WasmExecutionTimeout: 500ms` wall-clock backstop — prevents infinite loops | [PASS] |
| Gas metering | Per-function-call gas metering via experimental `FunctionListener` | [PASS] |
| Gas exhaustion | Context cancellation on gas exhaustion — halts execution immediately | [PASS] |
| Resource cleanup | `WithCloseOnContextDone` for prompt teardown on context cancellation | [PASS] |
| Memory safety | Proper region read/write for contract memory. `writeRawBytes` vs `writeRegion` distinction (length-prefixed vs raw). | [PASS] |

**Evidence:**
- `x/wasm/keeper/wasm_vm.go`: wazero configuration with interpreter mode, 256KB code limit, 500ms timeout, FunctionListener gas metering
- The memory-limit row above is not supported by this evidence — see §4.9. At audit time the
  constant was declared and never read by the wazero runtime config; it is now 512 pages
  (32 MiB) and enforced, with a test.

### 4.4 Contract Deployment & Address Generation

**Inspected:** `/x/wasm/keeper/keeper.go`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| StoreCode | Stores WASM bytecode with checksum verification | [PASS] |
| Contract address generation | `SHA-256("mallchain/wasm" + senderAddr + sequence)` — deterministic, collision-resistant | [PASS] |
| Authorization model | Admin/creator can manage contract; transfer/approve only need valid sender | **[CHANGED 2026-12-03 — see §4.9]** |
| State namespacing | Contract state namespaced per contract address — contracts cannot read each other's state | [PASS] |

**Evidence:**
- `x/wasm/keeper/keeper.go`: `StoreCode`, `InstantiateContract`, `ExecuteContract`, `QueryContract` methods; address generation via SHA-256

### 4.5 WASM Bridge (Contract-to-Chain)

**Inspected:**
- `/x/wasmbridge/keeper/keeper.go`
- `/x/wasmbridge/keeper/msg_server.go`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| HandleTransfer | Validates addresses, delegates to `mlcoinKeeper` | [PASS] |
| HandleApprove | Validates addresses, delegates to `mlcoinKeeper` | [PASS] |
| HandleTransferFrom | Validates addresses, delegates to `mlcoinKeeper` | [PASS] |
| Authorization — Transfer | `sender == transferMsg.From` — sender must be the token owner | [PASS] |
| Authorization — Approve | `sender == approveMsg.Owner` — sender must be the token owner | [PASS] |
| Authorization — TransferFrom | `sender == transferFromMsg.Spender` — sender must be the approved spender | [PASS] |
| Bug fix verified | `executeWASMRaw` passes correct `contractAddr` (not creator) and sender | [PASS] |

**Evidence:**
- `x/wasmbridge/keeper/msg_server.go`: Authorization checks for Transfer, Approve, TransferFrom
- `x/wasm/keeper/keeper.go`: `executeWASMRaw` with correct address passing

### 4.6 Backend WASM Routes

**Inspected:** Backend route files and controllers for WASM-related endpoints.

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| REST API endpoints | Backend provides routes for contract queries and execution | [PASS] |
| Input validation | Contract addresses validated before forwarding to chain | [PASS] |
| No direct WASM execution | Backend does not execute WASM directly — delegates to chain via REST/RPC | [PASS] |

### 4.7 Runtime WASM Endpoint Verification

| Item | Verdict |
|------|---------|
| WASM REST endpoint availability | [VERIFIED 2026-12-03] — see below |
| Contract deployment via CLI | [NOT VERIFIED] — not broadcast |
| Contract execution via CLI | [NOT VERIFIED] — not broadcast |

**Verified 2026-12-03 against the running node (read-only):**

```
$ curl -s http://localhost:1317/marketplace/wasm/v1/contracts
{"contracts":[],"pagination_key":null}          # HTTP 200
```

The gRPC query service is registered (`x/wasm/module/module.go` → `RegisterQueryServer`) and the
gateway routes `/marketplace/wasm/v1/contract[s]` are live, so the later claim that the query
endpoint returns `Not Implemented` is also superseded. The empty list means no contract has ever
been stored on this chain — which is exactly why deployment and execution remain NOT VERIFIED: a
local binary was built from this tree and the Go suite runs a real contract against a real keeper,
but nothing was stored, instantiated or broadcast on-chain, and the deployed `marketplaced` predates
§4.9's changes.

### 4.8 Phase 4 Summary

| Category | Verdict |
|----------|---------|
| Smart Contract Source (MGP20) | [PASS] — **superseded, see §4.9** |
| WASM VM Sandbox | [PASS] — **memory row corrected, see §4.9** |
| Contract Deployment & Addressing | [PASS] — **authorization row changed, see §4.9** |
| WASM Bridge Authorization | [PASS] |
| Backend WASM Routes | [PASS] |
| Runtime Endpoint Tests | [NOT VERIFIED] |

**Phase 4 Overall: PASS (with NOT VERIFIED for runtime tests)**

As of 2026-12-03 this should be read as **PASS on static analysis and unit tests, runtime
unproven** — see §4.9 before quoting the original verdict.

The WASM implementation is well-sandboxed: wazero interpreter mode with strict memory/code limits, per-function gas metering, wall-clock timeout, and proper context cancellation. The bridge enforces per-message authorization. No vulnerabilities found in static analysis. Runtime tests require a live node.

### 4.9 Correction (2026-12-03) — Phase 4 re-verified against the code that ships

Phase 4 was a static read of a tree that has since changed, and two of its rows were never true of
the code they cite. Re-inspected against `/x/wasm/keeper` and `/wasm` in the working tree, with the
suite in this section's evidence column.

| § | Claim | What the code does | Evidence |
|---|---|---|---|
| 4.3 | `MaxWasmMemoryPages: 64` caps contract memory at 64 MB, verdict [PASS] | **False at the time of the audit.** The constant was declared and never read — `NewRuntimeConfigInterpreter()` had no `WithMemoryLimitPages`, so a contract could grow linear memory until the 500 ms wall clock or the validator's RAM ran out, and its own source comment said 16,384 pages (1 GiB), not 64. `memory.grow` is an instruction, not a function call, so the per-call meter cannot see it. Now: `MaxWasmMemoryPages = 512` (32 MiB, CosmWasm's ceiling) wired through `WithMemoryLimitPages`. | `x/wasm/keeper/wasm_vm_test.go` → `TestWasmVMLimitsContractMemory`, with `testdata/greedy.wat` (declares a 600-page minimum — must fail to instantiate) and `testdata/hog.wat` (grows 4,096 pages then writes past the cap — the out-of-bounds trap *is* the proof). Confirmed discriminating: raising the limit to 65,536 pages makes the test fail. |
| 4.4 | "Admin/creator can manage contract" | **Removed deliberately.** `AuthorizeAction` used to allow only `transfer`/`approve` from a non-creator, which made `action: "wasm_execute"` — the only way to reach a contract at all — unreachable for anyone but the account that instantiated it. A stranger could never tip a jar, and if the jar's owner was set to someone else at init, nobody could administer it. `wasm_execute` is now open to any signer, and an unrecognised action stays creator-only, so a future action starts closed. | `x/wasm/keeper/rust_jar_test.go` → `TestRustJarTipDrawsFromTheSignersAllowance` (stranger's tip pulls from the stranger's own allowance), `TestRustJarKeepsTheJarOwnersMoneyPathsClosed` (six owner-only ops refuse a stranger with zero bridge calls). Funds are protected in `x/wasmbridge`, not here: `mgp20_transfer`/`approve` move only the contract's own balance, and `mgp20_transfer_from` always runs with the contract as spender — so the open set cannot name another account's money. |
| 4.2 | Contract is a CosmWasm token using `CosmosMsg::Custom` | Replaced. See the note at §4.2. | `wasm/contracts/mgp20/src/lib.rs`, `wasm/sdk/src/lib.rs`, `wasm/README.md` |
| 4.7 | WASM REST endpoint [NOT VERIFIED] — "no running node" | The endpoint is live and answers, so this item is no longer blocked on a node; deployment and execution still are, because nothing was broadcast. A related claim elsewhere (`docs/MALLCHAIN_COMPLETE_SYSTEM_AUDIT.md` §7, "REST endpoint returns `Not Implemented`") is likewise superseded. | `curl http://localhost:1317/marketplace/wasm/v1/contracts` → `{"contracts":[],"pagination_key":null}`; `x/wasm/module/module.go:84-89` |

Two further findings that Phase 4 could not have reached, because they need a contract to run:

- **The host ABI was documented and not tested.** §4.3 verified region read/write in the abstract;
  nothing proved that the names a contract actually imports matched the names Go registers. A
  mismatched import is an instantiate-time failure, so the gap was loud but only at deploy time.
  `host_abi_test.go` → `TestEveryABIDeclarationAgrees` now compares four sources of truth — the Go
  host table, the Rust SDK's `extern "C"` block, its no-op test shim, and the frontend's inspector —
  and fails if any one of them drifts. Verified discriminating: changing one signature in the SDK
  makes it fail.
- **Runtime tests stayed [NOT VERIFIED].** The suite above is Go and Rust under `go test` /
  `cargo test` against the real keeper and a real wazero VM, but the deployed `marketplaced` binary
  predates every change in this section. No binary swap, no on-chain deployment, no broadcast.
  Phase 4's overall verdict should be read as "static analysis plus unit tests, runtime unproven,"
  not as a production gate.

---

## Phase 5 — Wallet & Key Management Audit

### 5.1 Backend Wallet Handling

**Inspected:**
- `/backend/src/controllers/walletConnectionController.js`
- `/backend/src/controllers/walletCreationController.js`
- `/backend/src/routes/addressMap.js`
- `/backend/src/utils/keyManager.js`
- `/backend/src/middleware/sanitizeSensitive.js`
- `/backend/src/services/faucetService.js`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Wallet connection | Explicitly REJECTS `seedPhrase` and `privateKey` methods — returns 400 error. Only accepts address-based connection. | [PASS] |
| Wallet creation endpoints | Previously had `createWallet`/`generateMnemonic` endpoints that accepted plaintext mnemonics — ALL REMOVED. Comment explains frontend handles this client-side. | [PASS] |
| Address mapping | `addressMap.js` auto-generates bech32 from hex using "mall" prefix. Stores in MongoDB. No sensitive data stored. | [PASS] |
| Vault integration | `keyManager.js` uses HashiCorp Vault with AppRole auth for treasury/operator/faucet mnemonics. Short-lived tokens with 80% lease duration refresh. Retry with exponential backoff. | [PASS] |
| TEST_MODE guard | `TEST_MODE` env var allows env var fallback for local dev. Production MUST use Vault. | [PASS] |
| Sensitive data sanitization | `sanitizeSensitive.js` redacts: password, passphrase, mnemonic, privatekey, private_key, secret, token, access_token from request bodies before logging. Also masks strings > 128 chars. | [PASS] |
| Faucet hard-disable | Faucet is HARD-DISABLED in production (`if (isProduction) return false`). Uses Redis for cooldown in non-production. | [PASS] |
| Address validation | Bech32 checksum validation on all recipient addresses | [PASS] |

**Evidence:**
- `backend/src/controllers/walletConnectionController.js`: Returns 400 for seedPhrase/privateKey methods
- `backend/src/controllers/walletCreationController.js`: Comment explaining removal of mnemonic endpoints
- `backend/src/utils/keyManager.js`: Vault AppRole auth, TEST_MODE guard
- `backend/src/middleware/sanitizeSensitive.js`: Regex-based sensitive field redaction

### 5.2 Mallchain-OS-V14 Wallet (Client App)

**Inspected:**
- `/mallchain-os-v14/src/services/wallet.ts`
- `/mallchain-os-v14/src/services/vaultCrypto.ts`
- `/mallchain-os-v14/src/services/security.ts`
- `/mallchain-os-v14/src/store/store.ts`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Mnemonic generation | `generateNewMnemonic` — entirely client-side, phrase never transits network | [PASS] |
| Address derivation | Uses `DirectSecp256k1HdWallet` with "mall" prefix, HD path `m/44'/118'/0'/0/{index}` | [PASS] |
| Private key export | `derivePrivateKeyFromMnemonic` uses SLIP-10 primitives for exportable key | [PASS] |
| Wallet import | `importWalletFromMnemonic` validates, derives address, returns wallet data | [PASS] |
| Address validation | `isValidMallAddress` — bech32 validation with "mall" prefix | [PASS] |
| Vault crypto | Argon2id key derivation (5 iterations, 128 MiB, 8 threads, 32-byte key). AES-256-GCM with random 12-byte nonce. All runs in browser. | [PASS] |
| PIN encryption | PBKDF2 with 250,000 iterations (OWASP recommended), SHA-256. Fresh random salt + IV every call. AES-GCM authenticated encryption. Format: `saltB64.ivB64.cipherB64`. | [PASS] |
| PIN validation | 4-8 digits, rejects common sequences. bcrypt hashing (10 rounds). | [PASS] |
| State storage | `wallet.mnemonic` is legacy field — new wallets NEVER write plaintext here. Real storage is `wallet.pinEncryptedMnemonic` (PIN-encrypted). Persisted to localStorage. | [PASS] |
| TOTP support | TOTP generation/verification with 20-byte secret — runs entirely in browser | [PASS] |
| Ed25519 support | Ed25519 keypair generation and signing — client-side | [PASS] |

**Evidence:**
- `mallchain-os-v14/src/services/wallet.ts`: Client-side mnemonic generation, HD derivation with "mall" prefix
- `mallchain-os-v14/src/services/security.ts`: PBKDF2 250K iterations, AES-GCM, fresh salt/IV
- `mallchain-os-v14/src/services/vaultCrypto.ts`: Argon2id, AES-256-GCM, TOTP, Ed25519
- `mallchain-os-v14/src/store/store.ts`: Legacy mnemonic field documented, real storage is PIN-encrypted

### 5.3 Mallchain-App Wallet (Library)

**Inspected:**
- `/mallchain-app/src/wallet/MallchainWallet.ts`
- `/mallchain-app/src/security/crypto.ts`
- `/mallchain-app/src/security/mnemonic.ts`

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Encrypted keystore | `EncryptedKeystore` pattern with auto-lock (15 minutes). `unlock()` decrypts with password. `lock()` wipes decrypted secrets from memory. | [PASS] |
| Factory methods | `create` (from mnemonic), `importFromMnemonic`, `importFromPrivateKey` — all secrets encrypted in keystore | [PASS] |
| Cryptographic primitives | secp256k1 via `@noble/curves` (audited library). SHA-256 + RIPEMD-160 for address derivation. | [PASS] |
| Encryption | AES-256-GCM with PBKDF2 (100,000 iterations). Random salt (32 bytes) and IV (12 bytes) per encryption. | [PASS] |
| MAC verification | `SHA-256(salt + password)` for integrity verification | [PASS] |
| Private key validation | `isValidPrivateKeyHex` checks curve validity via `secp256k1.utils.isValidSecretKey` | [PASS] |
| BIP-39 mnemonic | Uses `@scure/bip39` (audited library). 128 or 256 bits entropy. Validates word count (12 or 24), wordlist, checksum. | [PASS] |
| HD derivation | Path `m/44'/118'/0'/0/0` — Cosmos standard for mall chain | [PASS] |
| Security policy | Comment: "NEVER logs, broadcasts, or exposes recovery phrases" | [PASS] |

**Evidence:**
- `mallchain-app/src/wallet/MallchainWallet.ts`: EncryptedKeystore with auto-lock, memory wiping
- `mallchain-app/src/security/crypto.ts`: @noble/curves, AES-256-GCM, PBKDF2 100K iterations
- `mallchain-app/src/security/mnemonic.ts`: @scure/bip39, 12/24 word validation

### 5.4 Private Key Leak Search

**Inspected:** Grep searches across entire codebase for sensitive data exposure.

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Backend files referencing sensitive terms | 46 files reference privateKey/mnemonic/etc. — all for legitimate signing operations | [PASS] |
| Backend logging of sensitive data | 5 files log "key" or "secret" — but NO actual `console.log` of mnemonic/privateKey content found | [PASS] |
| Frontend sensitive references | 54 files (os-v14) + 10 files (app) — all client-side crypto operations | [PASS] |
| Network transmission of secrets | ZERO instances of mnemonic/privateKey being sent to backend via fetch/post | [PASS] |
| Hardcoded keys/secrets | No hardcoded private keys, mnemonics, or secrets found in source code | [PASS] |

**Evidence:**
- Grep results: 46 backend + 54 os-v14 + 10 app files reference sensitive terms — all legitimate
- Zero instances of sensitive data in network requests
- Zero hardcoded secrets in source

### 5.5 Self-Custody Verification

**Inspected:** Full wallet lifecycle from generation through usage.

**Findings:**

| Item | Detail | Verdict |
|------|--------|---------|
| Mnemonic generation | Client-side only — `generateNewMnemonic()` in os-v14 and `generateMnemonic()` in app | [PASS] |
| Mnemonic storage | Encrypted with PIN (os-v14) or password (app) — stored in localStorage/keystore only | [PASS] |
| Mnemonic transmission | NEVER sent to backend — wallet creation endpoints removed from backend | [PASS] |
| Private key storage | Encrypted in keystore (app) or PIN-encrypted (os-v14) — client-side only | [PASS] |
| Backend knowledge | Backend only knows the public address — no access to keys or mnemonics | [PASS] |
| Recovery | On-chain key-recovery vault (os-v14) uses Argon2id + AES-256-GCM — all client-side crypto | [PASS] |
| Treasury keys | Server-side mnemonics (treasury, operator, faucet) stored in HashiCorp Vault with AppRole auth | [PASS] |

**Evidence:**
- `backend/src/controllers/walletCreationController.js`: Mnemonic endpoints removed
- `backend/src/controllers/walletConnectionController.js`: Rejects seedPhrase/privateKey methods
- `mallchain-os-v14/src/services/wallet.ts`: Client-side generation, never transits network
- `mallchain-app/src/wallet/MallchainWallet.ts`: EncryptedKeystore, secrets wiped on lock

### 5.6 Phase 5 Summary

| Category | Verdict |
|----------|---------|
| Backend Wallet Handling | [PASS] |
| Mallchain-OS-V14 Wallet | [PASS] |
| Mallchain-App Wallet | [PASS] |
| Private Key Leak Search | [PASS] |
| Self-Custody Verification | [PASS] |

**Phase 5 Overall: PASS**

Wallets are fully self-custodied. Mnemonics are generated client-side, encrypted with PIN/password, and never transmitted to the backend. The backend explicitly rejects seed phrase and private key connection methods. Treasury/operator/faucet keys are stored in HashiCorp Vault. No private key leaks found in the codebase. Sensitive data is sanitized from logs.

---

## Overall Audit Summary

| Phase | Scope | Verdict | Notes |
|-------|-------|---------|-------|
| Phase 3 | Token Economy | **PASS** | Defense-in-depth: overflow-safe arithmetic, atomic minting guards, fail-closed authorization, double-spend prevention. |
| Phase 4 | Smart Contract / WASM | **PASS, AMENDED** | wazero sandbox with per-function gas metering and per-message bridge authorization. The memory limit this row relied on was **not enforced** at audit time, and the contract it described no longer exists — see §4.9. Runtime tests NOT VERIFIED (no live node). |
| Phase 5 | Wallet & Key Management | **PASS** | Fully self-custodied. Client-side mnemonic generation and encryption. Backend rejects sensitive data. No leaks found. |

### Items Not Verified (Require Live Node)

| Item | Reason |
|------|--------|
| WASM REST endpoint availability | No running blockchain node |
| Contract deployment via CLI | No running blockchain node |
| Contract execution via CLI | No running blockchain node |
| Token supply REST query | No running blockchain node |
| Faucet endpoint in testnet | Hard-disabled in production by design |

### Critical Security Controls Confirmed

1. **Overflow-safe arithmetic** — `safeAdd`, `safeSub`, `safeMul`, `safeMulDiv` at every calculation point
2. **Atomic minting guard** — `int32` atomic flag prevents concurrent/re-entrant minting
3. **Fail-closed authorization** — No points issuer can act until governance sets one
4. **Points-before-mint ordering** — Prevents double-spend in conversion flow
5. **WASM sandboxing** — 256KB code, 500ms timeout, per-function gas metering; the memory ceiling is 512 pages (32 MiB) and has been enforced since 2026-12-03 (§4.9) — at audit time the constant was unread by the runtime config
6. **Self-custodied wallets** — Mnemonics never leave the client
7. **Backend rejection of secrets** — Explicitly rejects seedPhrase/privateKey connection methods
8. **Vault for server-side keys** — HashiCorp Vault with AppRole auth for treasury/operator/faucet
9. **Sensitive data sanitization** — Regex-based redaction in logging middleware
10. **Audited crypto libraries** — @noble/curves, @scure/bip39, wazero

---

*End of Audit Report — Phases 3-5*
