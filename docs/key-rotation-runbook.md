# Key rotation runbook — EXECUTED 2026-12-12

Status: **COMPLETE**. Executed 2026-12-12 under the owner's delegation
("vault unseal, rotation fund movement, U9 submission timing, MsgStoreCode go, and
the #55 call"). This file is now the rotation log: addresses and tx hashes are
public on-chain facts; no mnemonic or key material appears here.

## Key inventory — corrected by evidence, not assumption

The original draft assumed the validator-owner hex key was leaked. A
`git log --all -S <value>` search of every commit's full diff settled it:

| Key | Wallet | Leak evidence | Action taken |
|---|---|---|---|
| Validator consensus key | node home `priv_validator_key.json` | never left the node | untouched; chain kept signing |
| Validator-owner key (`FAUCET_PRIVATE_KEY_HEX`, commented `backend/.env:62`) | `mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu` — 1B delegated (100% voting power) + 1B liquid | **ZERO hits in all git history** — not leaked | untouched; still the U9/gov signer |
| `FAUCET_MNEMONIC` (backend faucet-service wallet) | `mall1msa4wcpvw20x4x60faywnfqws0v95plq6nsyp0` — 424,945,991 stake | commits `8ab83c87`, `d15c9fdd`, `9652fe79`, `ded29bbc` (last one is the redaction/removal) | **drained + replaced** |
| `OPERATOR_MNEMONIC` (backend issuance/ops wallet) | `mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2` — 4,994,029 stake | commits `a5167f87`, `9652fe79`, `ded29bbc` | **drained + replaced** |

Note the draft's conflation: `FAUCET_MNEMONIC` is NOT the validator-owner wallet —
it derives to the separate faucet hot wallet. The undelegation plan (draft Phase 3
step 2) was therefore **not needed and was explicitly avoided**: the 1B delegation
from `mall130ec9…` is the validator's only bonded stake; undelegating it would have
halted the chain.

## Replacement wallets (mnemonics in Vault `secret/data/marketplace/treasury` v2)

- **New faucet wallet** (`FAUCET_MNEMONIC` now): `mall1drxy4jmdl72xetcp8ngk4g0eq43cf6txd2s2c5`
  — holds 424,845,991 stake.
- **New operator wallet** (`OPERATOR_MNEMONIC` now): `mall1wgygxu8lgalnvg76q8rjkzpy652s7salsxku7e`
  — holds 4,964,029 stake; account number 53.
- Vault secret v2 fields: `faucet_mnemonic`, `operator_mnemonic` (new values),
  `treasury_mnemonic` (unchanged), `validator_owner_hex_key` (custody backup of the
  private, never-leaked gov signer). Vault was unsealed 2026-12-12 with 3 of 5 local
  custody shares; it boots SEALED again on next restart — `scripts/vault-unseal.sh`
  now lives in this repo's `scripts/`.

## What was done (chronological)

1. **Vault unsealed** (3/5 shares), AppRole read+write verified earlier; root token
   used for the write from `~/.local/mallchain-vault/init.json`.
2. **Wallets generated** via `backend/scripts/rotation-generate-wallet.js`
   (@cosmjs, 24-word, prefix `mall`); mnemonics written to 0600 files in
   `~/.local/mallchain-rotation-20261212/` (0700), files deleted after Vault + `.env`
   verification.
3. **Fund movement** (both via `backend/scripts/fund-stake.js`, independent
   balance re-verification built in):
   - `mall1msa4… → mall1drxy…` 424,845,991 stake — tx `623B27BC36AA07CE434691BAF4F092D51F497C7C66E3C4E588A6FC1882B621A4`, height 267512
   - `mall13ajr… → mall1wgyg…` 4,964,029 stake — tx `F495EBC3B92F9DE44E1BA7DFC2B63B4411265403F58AEB3284B7D0A23DF900A1`, height 267514
   - Residues intentionally left on the exposed wallets: ~100,000 / ~30,000 stake
     (gas dust; the wallets are abandoned, no further sends will be made to them).
4. **Key flip**: `backend/.env` — `FAUCET_MNEMONIC`, `OPERATOR_MNEMONIC` replaced
   (derivation re-verified from the file itself), plus `CASHOUT_RECEIVER_ADDRESS`
   (line 145) moved off the old operator address to `mall1wgyg…` — it was the only
   runtime reference to a drained wallet.
5. **Backend restarted** between guard passes: old PID 37664 → new PID 64057,
   health 200, "Background workers started", blockBroadcaster subscribed, no key
   errors. Vault write + `.env` flip verified before the interim mnemonic files
   were deleted.
6. **U9 submitted** from the validator-owner hex key (see
   docs/governance-proposal-issuers.md): proposal **id 0**, tx
   `06B3EE56421369F10014331FFDB59F0ABFD8966146381984CA728D526D32F34A`, YES vote tx
   `A32D6BBCA9979333E351085B77D977ED42E56E296765B17B11181A9DF30C895C`; on-chain
   record verified via abci_query (`p_proposals` + id 0 holds both MsgUpdateParams
   naming `mall1wgyg…`). Params take effect ~**2026-12-19T15:58Z** (7-day voting
   period). Backend route `GET /api/governance/proposal/0` returns not-found — it
   only queries the cosmos gov module, not the custom `x/governance` store
   (pre-existing gap, separately fixable).
7. **MsgStoreCode end-to-end** (task #96): simulated then broadcast
   `x/wasm/keeper/testdata/echo.wasm` (183 bytes) from the new operator wallet —
   tx `38E57D34762CC94E3E133A089862F1A6446328C0B328ADB6CD0B4F87E62E89AE`,
   committed height 267578. On-chain proof: `wasm` store key `code/` + BE uint64(1)
   holds the module (wasm magic + `env.db_write`/`env.db_read` host imports), and
   `codeHash/<sha256(echo.wasm)>` → code id 1. **Code id 1 is permanently on-chain;
   a store is irreversible.**

8. **mlcoin sweep — executed later on 2026-12-12, closing the gap the stake sweep left.**
   The fund movement above moved **stake only**; both leaked wallets still held their
   x/mlcoin ledger balances (the new faucet therefore had ZERO mlcoin and every
   `POST /api/buy/credit` 503'd `faucet_unfunded` — a real KES 62 purchase, receipt
   `ULC1K5NDRM`, was stranded in `status:'processing'` until it was repaired by hand).
   Both balances were swept to the new faucet (`mall1drxy…`), which is the payout
   wallet buy credits draw from:
   - `mall1msa4… → mall1drxy…` 81,320.338790 MLCNS — tx `B51879002418B425C559F509CE2B1A38C8154F0494396F5FD684C037B47036E8`, height 268073
   - `mall13ajr… → mall1drxy…` 422.995895 MLCNS — tx `9E683F44E79F651250A85C27C901E355CACA87A2E348A0A623126B65195341C2`, height 268074
   Each leaked wallet retains exactly **1 base unit (0.000001 MLCNS)** of dust:
   `MsgTransferMallcoin` charges a fee of `amount*97/10^7` ON TOP of the amount, so a
   full-balance transfer always over-deducts; the sweep sends `balance − fee` and the
   remainder below the fee floor is unmovable. Faucet float after the sweep:
   **81,743.334685 MLCNS**. The stranded purchase was then re-credited through the
   normal `/api/buy/credit` flow — tx
   `B1B08EE10E15923BB372492D4E1F745E596ABA9CD2A5C4EB5D44BE0BEF20E35C`, height 268086.
   The wedge itself (no rollback after the atomic `confirmed→processing` claim) was
   fixed in `handleReservedCredit` with regression tests
   (`backend/src/__tests__/buyCreditRollback.test.js`).

## Residual risk (accepted, logged)

- The two leaked mnemonics remain in public git history forever; their wallets now
  hold only dust. Any future activity sending funds to `mall1msa4…` or
  `mall13ajr…` re-arms the leak — watch for accidental references (genesis
  allocations are historical and inert).
- The validator-owner key is private but lives as a commented `.env` line and now a
  Vault field. Never commit `.env`; never print the key; the U9 doc's signing
  pattern (inline grep extraction into env) is the only sanctioned usage.
- Vault unseal remains human-only (3 of 5 shares). Treasury jobs fail closed while
  sealed — that is by design.
- `tests/integration-test.js` still references the old faucet address as a query
  target; harmless (read-only) but should be updated whenever that file is next
  touched.
