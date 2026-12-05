# Mallchain file inventory and consolidation proposal — 2026-11-30

Every path below was read from disk on 2026-11-30. Sizes come from `du -sh`;
git state from `git -C <path>`. Nothing here has been moved, merged or deleted:
the live stack depends on the current split, so the destructive steps at the end
are a proposal awaiting an explicit decision.

## 1. The two working trees (both real, both in use)

| | Tree A | Tree B |
| --- | --- | --- |
| Path | `/home/elle_bryson/Documents/mallchain-main-56caea3e` | `/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain` |
| Branch | `fix/leaked-test-wallet-fixtures` | `feature/dark-glassmorphism-dashboard-task-1` |
| HEAD | `5b9d2c2b` (2026-11-13) | `5947407c` (2026-11-10) |
| Dirty files | 415 (mostly untracked archives/builds) | 54 (the current in-progress admin/IBC work) |
| Origin | `github.com/iandancanondijo-cell/MallChain.git` | same |
| Size | 1.8 G | 19 G |
| Runs | backend (`:4000`), frontend dev server (`:5173`) | chain node `marketplaced` (`:26657`, `:1317`) |

The histories are unrelated in git's eyes; Tree B's `main` was once reconciled
into Tree A with a `-X ours` merge, which is why the two share an origin but not
a linear history. **Tree B also holds the live chain state**
(`blockchain_working/`, 5.9 G) and the running binary (`build/marketplaced`).
Tree A contains a *stale* 31 M `blockchain_working/` that no running service
points at.

What each process actually runs (from `/proc/<pid>/`):

| Service | Binary/cwd |
| --- | --- |
| backend `:4000` | `Tree A/backend` |
| Vite `:5173` | `Tree A/mallchain-os-v14` |
| chain node | `Tree B/build/marketplaced start --home Tree B/blockchain_working` |
| Redis | `Tree A` (system `redis-server`) |
| mongod | `/home/elle_bryson/mongodb-data` (outside both trees) |

So today: **app code from Tree A, chain code + chain data + binary from Tree B.**
That split is the reason Tree A's own `blockchain_working/` and `build/` are
dead weight.

### Tree B disk usage (the 19 G)

| Path | Size | Role |
| --- | --- | --- |
| `blockchain_working/` | 5.9 G | live chain data — must not be copied casually |
| `backups/` | 4.7 G | chain snapshots |
| `build/` | 3.4 G | Go build cache + `marketplaced` |
| `backend/` | 1.5 G | second copy of the backend (not the running one) |
| `node_modules/` | 544 M | |
| `mallchain-app/` | 293 M | older app copy |
| `marketplaced` | 172 M | binary copy at repo root |
| `go-src/` | 149 M | |
| `mallchain-os-v14/` | 141 M | second copy of the frontend |
| `mallchain-node-v4-clearance-*.zip` | 89 M | release archive |
| `blockchain_working.backup/` | 22 M | |
| `blockchain-stdout.log` | 24 M | |

## 2. Other mallchain artefacts on this PC

| Path | Size | What it is | Merge stance |
| --- | --- | --- | --- |
| `/home/elle_bryson/mallchain-vault-custody` | 24 K, `700` | Real Vault file storage + 5 unseal shares, each `600` | **Never merge into a repo.** Custody isolation is deliberate. |
| `/home/elle_bryson/Mallchain-Install` | 320 K | Loose installer notes/assets | Archive |
| `/home/elle_bryson/tmp-mallchain-mongo` | 207 M | Stale copied Mongo dir (Sep 10) | Archive or delete after confirming nothing points at it |
| `~/Downloads/mallchain-*.zip`, `mallchain-os-v14-full/`, `mallchain-dashboard-refined/`, `mallchain-dual-theme-code/`, `mallchain-redesign/` | — | Frontend builds and design explorations from Aug | Archive; only the newest production bundle matters |
| `~/Downloads/mallchain-wallet-*.txt` (2 × 45 words), `Mallchain_Admin_accessKeys.csv` | 335 B / 326 B / 99 B, all `600` | Mnemonic-shaped secrets | Move to the `700` custody dir or a password manager; do not leave in Downloads |
| `/tmp/mallchain-ibc-verify-20261129`, `/tmp/mallchain-upgrade-rehearsal-20261129`, `/tmp/mallchain-upgrade-old-20261129` | — | Disposable proof chains from earlier verification | Safe to delete (they are `/tmp`) |
| `/tmp/mallchain-*.log`, `*.json`, `*.cookies` | — | Run logs, one admin cookie jar | Delete after this report is filed |

## 3. Why "merge them together" is not a folder copy

- Both trees are git repos with **unrelated histories** and the same remote.
  Making one folder is a *git* operation (branch/merge or subtree), not `cp`;
  a naive copy would duplicate 5.9 G of live chain state and desynchronise the
  running node from its data directory.
- The chain's identity (genesis, priv-validator state, node key) lives in
  `Tree B/blockchain_working`. Moving it while the node runs corrupts the
  store; moving it while stopped needs a documented window and a backup.
- `backups/` (4.7 G) is not source; it should live outside any repo.

## 4. Proposed consolidation (reversible, staged)

**Stage 0 — no downtime, do now on approval**
1. Create `~/Documents/_mallchain-archive-20261130/` and `mv` into it the loose
   frontend zips/dirs from `~/Downloads`, `Mallchain-Install`, and
   `tmp-mallchain-mongo`, leaving a `MANIFEST.txt` with original paths. `mv` on
   the same filesystem is instant and reversible.
2. Move the two wallet `.txt` files and the access-keys CSV from `~/Downloads`
   into `~/mallchain-vault-custody/` (`700`), or delete them once the wallets are
   secured elsewhere.
3. Delete the `/tmp/mallchain-*` verification leftovers.

**Stage 1 — declare Tree B canonical, no downtime**
4. Treat `MarketplaceBlockchain-Mallchain` as the single source of truth (it
   already holds the chain, the binary and the live state). Add `.gitignore`
   entries for `blockchain_working/`, `backups/`, `build/`, `blockchain-stdout.log`
   so the repo stops offering to track gigabytes of runtime data.
5. Bring Tree A's uncommitted app work over as one reviewed branch into Tree B
   (per-area commits, not a bulk copy). This is the actual "merge": it happens in
   git, on branches, and is revertible.

**Stage 2 — retire Tree A (needs a short, explicitly scheduled window)**
6. Repoint `START_ALL.sh` from Tree A paths to Tree B, restart backend + Vite,
   verify health, then rename Tree A to `mallchain-main-56caea3e.retired` and
   delete it only after the stack has run from Tree B for a few days.

**Stage 3 — chain-data cleanup (needs chain downtime)**
7. Move `blockchain_working/` and `backups/` outside the repo (e.g.
   `~/mallchain-chain-data/`), update the launch `--home`, restart the node with
   a fresh backup taken first.

Stages 0 and 1 are safe to run while everything is up. Stages 2–3 touch the
running stack and are **not executed** without an explicit go-ahead and a
maintenance window. The alternative — keep two trees permanently — is also
viable if the split is documented; it costs only disk and a little confusion.
