# Mallchain 项目技术参考文档（AI 交接版）

> 生成时间：2026-12-13（链高约 284,085，`mallchain-1` 主网出块中）
> 生成方式：由本地代码库实地勘查得出，非二手转述。所有路径 / 标识符均在仓库中实际存在。
> 用途：交给其他 AI 作为本项目的上下文底座。
> **安全声明**：本文档**不包含**任何助记词、私钥、API key、密码或 `.env` 取值。凡涉及机密之处只给出**变量名或文件路径**。若你在别处看到带真实取值的同类文档，那是一份需要轮换的泄露件。

---

## 1. 项目是什么

Mallchain 是一个**自建 Layer-1 区块链 + 电商市场 + 代币经济**的一体化系统。它不是在 Cosmos Hub 上建应用，而是**自己 fork 了一条 Cosmos SDK 链**（二进制名 `marketplaced`，链 ID `mallchain-1`），把电商结算逻辑直接写进链的模块里。

三条价值流：

| 资产 | 符号 | 性质 | 说明 |
|---|---|---|---|
| 共识代币 | `stake` | 链上 bank denom | 验证人质押 / 手续费 / 治理押金。SDK 默认 bond denom |
| 平台币 | MLCNS | **模块账本整数，非 bank denom** | 有动态价格预言机、发行上限、燃烧机制 |
| 积分 | MLPTS | **模块账本整数，非 bank denom** | 由社交行为/挖矿赚取，按月度窗口兑换为 MLCNS；锚定法币价 |

用户的钱从 M-Pesa / 银行通道进来（off-chain），后端把指令翻译成链上消息广播，**账本变动最终由链上 handler 决定**。

---

## 2. 顶层架构与端口

```
浏览器 / Android / iOS / 桌面壳
        │  (hash 路由 SPA，cookie 认证)
        ▼
Vite dev :5173  ──proxy /api,/socket.io──►  Node 后端 :4000  (Express 5 + Socket.IO)
                                              │        │
                                     Mongo rs :27020   Redis :6379
                                              │        │
                                              ▼        ▼
                                    链 REST :1317   BullMQ workers
                                    链 RPC  :26657
                                              │
                                              ▼
                                   marketplaced 节点（单验证人）
                                   P2P :26656   gRPC :9090（必须保持关闭）

独立服务：
  explorer 索引器 :4100  ──► PostgreSQL :5432 (mallscan)
  wallet-service :4001   (独立进程，见 backend/src/services/wallet-service.js)
  cloudflared ──► api.mallchain.network 隧道
```

| 端口 | 服务 | 备注 |
|---|---|---|
| 26656 | P2P | 0.0.0.0，但本机在 CGNAT 后，外部节点无法回连 |
| 26657 | CometBFT RPC | 索引器的数据源；`tx_search` 可用而 REST tx 列表不可用 |
| 1317 | Chain REST (API) | **开启 gRPC :9090 会让 1317 失效** —— 见 `scripts/build-node-release.sh:124` |
| 9090 | gRPC | 启动参数强制 `--grpc.enable=false` |
| 4000 | 后端 | 唯一 `PORT`；含 `/api/health`、`/metrics` |
| 4001 | wallet-service | 独立进程 |
| 4100 | explorer API | 由 `EXPLORER_API_PORT` 覆盖默认的 5000 |
| 5173 / 4173 | 前端 dev / preview | `/api` 与 `/socket.io` 代理到 4000 |
| 27020 | MongoDB 副本集 `mallchain` | **不是**默认的 27017 |
| 6379 | Redis | |
| 5432 | PostgreSQL | 仅 explorer 用 |

---

## 3. ⚠️ 仓库 ≠ 线上运行树（最容易踩的坑）

仓库 `START_ALL.sh` 第 8-13 行明确写着：

> 「链和 genesis 在本仓库，而**维护中的 backend 与 frontend 位于同级的 active tree**；只有该同级检出缺失时才回退本仓库。」

2026-12-13 实地核验（`readlink /proc/<pid>/cwd`）：

| 服务 | 进程 | 实际运行目录 |
|---|---|---|
| marketplaced（:1317/:26657） | 1563 | `~/Documents/MarketplaceBlockchain-Mallchain` ← **本仓库** |
| explorer（:4100） | 3945 | 本仓库 `explorer/backend` |
| **后端（:4000）** | 97426 | `~/Documents/mallchain-main-56caea3e.archived-20261202/backend` ← **不是本仓库** |
| **前端（:5173）** | 97908 | 同上目录的 `mallchain-os-v14` |

**结论**：本仓库的 `backend/` 与 `mallchain-os-v14/` 与**正在提供服务的代码不是同一份**。任何 AI 在改完本仓库代码后声称"线上已生效"都是错的。重启/接管服务前**必须先 `readlink /proc/PID/cwd`**，否则会启动一棵陈旧的树并覆盖掉线上行为。

> ### 🔴 已验证的脚本缺陷（2026-12-13）
> `START_ALL.sh:11` 的判定是 `if [[ -d "${REPO_DIR}/../mallchain-main-56caea3e/backend" ]]`，但磁盘上真实的目录名带后缀：**`mallchain-main-56caea3e.archived-20261202`**。该 `-d` 测试因此恒为 **false**，`SERVICES_ROOT` 静默回退到**本仓库**。
> 也就是说：**直接跑 `START_ALL.sh` 会去启动仓库里那棵非线上的树**，与当前 :4000/:5173 上真正跑着的代码不一致 —— 而且它不会报错，只会"成功启动"。
> 需要复现线上行为时，必须显式传入：`SERVICES_ROOT=/home/elle_bryson/Documents/mallchain-main-56caea3e.archived-20261202 bash START_ALL.sh`。

---

## 4. 区块链层

### 4.1 构建与依赖

- `go.mod` module path：`marketplace`；`go 1.25.8`；另有 `go.work`
- `cosmos-sdk v0.53.4`、`cometbft v0.38.21`、`ibc-go/v10 v10.4.0`、`cosmossdk.io/store v1.1.2`、`tetratelabs/wazero v1.11.0`
- 关键 `replace`：**protobuf 锁死 `v1.36.6`**（v1.36.11 破坏 `Coin.amount` 编解码，所有交易 panic）、sonic `v1.14.0`、gin `v1.9.1`
- 二进制：`cmd/marketplaced/main.go` → `./marketplaced`（仓库根）与 `build/marketplaced`，另有带日期的历史版本（`.burn-20261209`、`.pre-wasmfix-20261210`、`.pre-govfix-20261211`）
- 构建命令（`rebuild_blockchain.sh`）：
  ```
  timeout 1800 go build -v -o ./marketplaced \
    -ldflags="-X github.com/cosmos/cosmos-sdk/version.Name=marketplace" \
    ./cmd/marketplaced
  ```
- **`go` 不在 shell PATH 上**：权威路径是 `/usr/local/go/bin/go`（`START_ALL.sh:19` 的 `GO_BIN`）。注意仓库内文档互相矛盾：`docs/ENVIRONMENT_SETUP.md` 说 `$HOME/go/bin`，`docs/COMPLETE_ENVIRONMENT_SETUP.md` 说 `~/.local/go/bin` —— 以 `/usr/local/go/bin/go` 为准。
- 链家目录：`blockchain_working/`（`config/genesis.json`、`app.toml`、`config.toml`、`data/`）。密钥文件名（**内容绝不外传**）：`config/priv_validator_key.json`、`config/node_key.json`、`data/priv_validator_state.json`。

### 4.2 启动命令

```
marketplaced start --home=<repo>/blockchain_working \
  --minimum-gas-prices="0.01stake" \
  --rpc.laddr=tcp://0.0.0.0:26657 \
  --api.enable --api.address=tcp://0.0.0.0:1317 \
  --grpc.enable=false
```
运行时 gas price 是 `0.01stake`。文档里出现的 `0.01umal` 是**过期的**。

### 4.3 自定义模块（`x/`，导入路径 `marketplace/x/...`）

| 模块 | 职责 | Msg RPCs |
|---|---|---|
| `mlcoin` | **真正的 MLCNS 账本**：MGP20 类代币、动态价格、质押、国库、发行 | `MsgBuyMallcoin` `MsgSellMallcoin` `MsgMintMallcoin` `MsgBurnMallcoin` `MsgTransferMallcoin` `MsgStake` `MsgUnstake` `MsgApprove` `MsgTransferFrom` `MsgSetCurrencyRate` `MsgUpdateParams` |
| `mallcoin` | 近乎空置的历史模块，只有 `burn_wallet` 参数 | `MsgUpdateParams` |
| `mallpoints` | MLPTS 积分与月度兑换窗口 | `MsgAwardPoints` `MsgConvertToMallcoin` `MsgUpdateParams` |
| `marketplace` | 链上挂牌身份 + 支付托管（escrow） | `MsgCreateEscrow` `MsgMarkFulfilled` `MsgReleaseFunds` `MsgCollectAfterWindow` `MsgRefundBuyer` `MsgClaimRefund` `MsgOpenDispute` `MsgRegisterListing` `MsgUpdateListing` `MsgRetireListing` |
| `dex` | 恒定乘积 AMM | `MsgCreatePool` `MsgAddLiquidity` `MsgRemoveLiquidity` `MsgSwap` `MsgUpdateParams` |
| `governance` | 自建提案系统（与 SDK `x/gov` 并存） | `MsgSubmitProposal` `MsgVote` `MsgVoteWeighted` `MsgDeposit` `MsgSlashValidator` |
| `crosschain` | IBC 桥 + 超时退款 | `MsgInitiateBridgeTransfer` `MsgCompleteBridgeTransfer` `MsgSetChainRoute` `MsgPruneTransfers` |
| `vault` | 2FA 保险库：Argon2id + AES-GCM + TOTP（`x/vault/crypto/crypto.go`） | `MsgSetupVault` `MsgConfirmVault` `MsgDisableVault` |
| `wasm` | **自研 wasm 运行时，跑在 wazero 上**（不是 CosmWasm/wasmvm） | `MsgStoreCode` `MsgInstantiateContract` `MsgExecuteContract` |
| `wasmbridge` | 把 MGP20 能力暴露给 wasm 合约 | `MsgExecuteAction`（ActionTransfer / Approve / TransferFrom） |
| `badge` | 成就徽章 | `MsgIssueBadge` `MsgUpdateParams` |
| `edu` | 文档存证 / 哈希锚定 | `MsgRegisterDocument` `MsgUpdateParams` |

装配方式是**混合的**：badge/edu/mallcoin/mallpoints/mlcoin 走 depinject（`app/app_config.go`）；dex、crosschain、governance、marketplace、wasm、wasmbridge、vault 在 `app/custom_modules.go` 手工 `RegisterStores` + `RegisterModules`。

> **给 AI 的纠错提示**：`docs/BLOCKCHAIN_MODULE_AUDIT.md`（2026-09-28）里的 Msg 名字是**错的**（`MsgCreateBadge`、`MsgCreatePair`、`MsgHandleCrossChainPacket` 均不存在）。要消息清单请直接读 `proto/marketplace/<mod>/v1/tx.proto`。

### 4.4 经济机制

- 质押 denom：`stake`（`app/config.go:8` 的 `sdk.DefaultBondDenom`）；治理最低押金 `10000000stake`
- Bech32 前缀 `mall`（地址 `mall1...`、验证人 `mallvaloper1...`、共识 `mallvalcons1...`），coin type `118`
- 创世里只有两个 bank denom：`stake` 与 `mlcoin`。**MLCNS / MLPTS 余额是模块账本里的整数**（`WalletBalance`），不是 bank coin —— 用 `bank balances` 查不到用户的钱，这是最常见的误诊
- 通胀：标准 SDK `x/mint`（当前约 13.44%，区间 7%–20%，goal_bonded 67%，blocks_per_year 6311520）
- MLCNS 供给由 `EmissionState` 治理（`total_supply 670_000_000_000_000`、`circulating`、`burned_supply`、`daily_limit`、`burn_rate_bps`），强制点在 `x/mlcoin/keeper/mint.go`（`ErrSupplyExhausted`、`ErrDailyLimitExceeded`、重入锁 `internalMinting`）
- **燃烧**：`MsgBurnMallcoin` 从模块账本扣减并累加 `BurnedTotal`，**不调用** bank 的 `BurnCoins`（源码注释明确说明调 bank 会烧错东西）—— `x/mlcoin/keeper/msg_server_burn.go`
- **手续费**：`x/mlcoin` 在 EndBlocker `DistributeFees`（`end_blocker.go:495`）里把累计的 `TransactionFees/TradingFees/ConversionFees` **铸造** `mlcoin` 后分给质押者与国库；SDK 层 community_tax 2%、proposer reward 0
- 模块账户权限见 `app/app_config.go` 的 `moduleAccPerms`：mlcoin 有 Minter+Burner，governance 有 Burner，crosschain 有 Minter+Burner，dex/marketplace 为普通账户
- 其他运行时特性：**单验证人**（voting power 1010）、optimistic execution、自建 ante 限速 **每块每发送者 10 笔**、重放窗口 200 块、`EnableUnorderedTransactions: true`

### 4.5 链上 vs 链下的分界线（做设计决策时必须知道）

**权威状态在链上**：
- MLCNS 余额 / 授权 / 供给 → `x/mlcoin/keeper/{mgp20,mint,staking,end_blocker}.go`
- 挂牌身份（编码 `MLCL-…` / `MLCP-…` / `MLCS-…`）与资金托管 → `x/marketplace/keeper/escrow.go`；`fulfilled_at == 0` 会阻塞卖家收款，`confirm_deadline` / `refund_after` 由链强制
- AMM 成交与储备 → `x/dex/keeper/msg_server.go`
- 提案计票 / 执行 / 押金燃烧 → `x/governance/keeper/`
- 桥接托管与超时退款 → `x/crosschain/keeper/`

**在 Node 后端（`backend/src/`）**：商品目录副本、价格展示、M-Pesa/银行通道、以及**交易的构造与签名**。相关服务：`mlcoinProto.js`、`burnTxBuilder.js`、`dexTxBuilder.js`、`mallcoinTxBuilder.js`、`badgeTxBuilder.js`、`eduTxBuilder.js`、`marketplaceListingChain.js`；索引：`blockchainListener.js`；政策计算与对账：`sellBurnService.js`、`burnCalculator.js`、`poolReserveService.js`、`reconciliationService.js`。

因为钱包是非托管的、助记词从不离开浏览器，所以 `MsgRegisterDocument` / `MsgIssueBadge` 里的 `creator` 字段是**后端操作员密钥**，`uploader` / `recipient` 仅是信息性字段 —— 即**身份归属在链下，锚定在链上**。

> **一处已知的过时闸门**：`backend/src/services/chainCapability.js` 硬封了 10 个广播 URL（`MsgCreatePool`、`MsgAddLiquidity`、`MsgRemoveLiquidity`、`MsgSwap`、`MsgCreateEscrow`、`MsgReleaseFunds`、`MsgRefundBuyer`、`MsgOpenDispute`、`MsgInitiateBridgeTransfer`、`MsgCompleteBridgeTransfer`），理由是"这些模块账户未注册"。但 `app/app_config.go` **现在已经注册了** dex / marketplace / crosschain。该闸门已陈旧，源码注释说：只有在**真实块上观察到该笔 swap 之后**才可以逐条移除。

---

## 5. Node 后端

### 5.1 启动顺序（`backend/src/index.js`，约 1615 行，CommonJS，无独立路由注册文件）

全局中间件顺序：`helmet`（生产环境完整 CSP + 1 年 HSTS，`reportUri: '/csp-report'`）→ `disable('x-powered-by')` → `correlationId` → `apiVersionMiddleware` → `sloMiddleware` → `metricsMiddleware` → `attachVersionId` → `cacheControlMiddleware` → `paginationMiddleware` → `cors`（`getAllowedOrigins()`、`credentials:true`、暴露 `RateLimit*` / `Retry-After`）→ `express.json({limit:'1mb'})` → `cookieParser` → `sanitizeSensitive` → `morgan` → `/api` 全局限流 → `express-session`（**`SESSION_SECRET` 缺失则直接退出**）→ `passport.initialize/session` → `GET /api/csrf-token` → `validateRuntimeSecrets()`。

`start()`：`mongoose.connect`（生产失败即退出，开发降级）→ `installMongoProfiler()` → `initializeDefaultBurnPolicies/DynamicThresholds` → `global.redisClient = require('./mallwallet/queue/redis')()` → `initCacheService` → `server.listen`。

**`'Background workers started'` 标记在 index.js:959**（函数 `startBackgroundWorkers()`，行 933），前置条件是 `checkRedisAvailable()`（重试 2s/4s/6s）。它只启动三个 BullMQ worker：`mallwallet/workers/transactionWorker`、`paymentCallbackWorker`、`withdrawalLiquidityWorker`（`convertLiquidityWorker` 已退役，代号 "C2"）。监听后还会启动 `startBlockchainListener()`、`startBlockBroadcaster(io)`、`startPriceFeed(io)`、`startMarketFeed(io)`，以及 11 个 `startJob(name)`（各自 try/catch）：`badgeSnapshot`、`participationSnapshots`、`operatorStakeWatcher`、`treasuryRewardsSweeper`、`liquidityReconciliation`、`auditChainAnchor`、`pendingTaskNotifier`、`chainParityMonitor`、`withdrawalRefundSweeper`、`reviewerTerm`、`reviewCapacityPoll`、`kycRetentionCleanup`。全部 cron 尊重 `DISABLE_CRON=1`。

> **排障要点**：后端进程活着但日志里没有 `Background workers started`，通常是 Redis 可用性判定失败，再启一次即可；这与认证逻辑无关。另外**一个坏掉的 cron 会让整次启动中途失败**。

### 5.2 路由分组（`backend/src/routes/` 约 78 个文件）

| 域 | 前缀 |
|---|---|
| 认证/身份 | `/api/auth` `/api/sessions` `/api/webauthn` `/api/login-activity` `/api/identity` `/api/gdpr` `/api/email-management` `/api/notification-preferences` `/api/api-keys` `/api/security` `/api/flags` |
| 钱包/交易 | `/api/tx` `/api/transactions` `/api/send` `/api/receive` `/api/wallets` `/api/wallet` `/api/walletConnection` `/api/wallet/pin` `/api/vault` `/api/key-vault` `/api/address` `/api/history` |
| 市场 | `/api/marketplace`（内部再挂 `/catalog`、`/orders`）`/api/upload` `/api/contacts` `/api/messaging` `/api/community` `/api/search` |
| 质押/挖矿/奖励 | `/api/staking` `/api/mines`（114 KB，最大路由）`/api/rewards` `/api/validators` `/api/task-assignment` `/api/referrals` `/api/badge` `/api/creator-space` `/api/economy` `/api/edu` |
| 代币/DEX | `/api/mallpoints` `/api/mallpoints/purchase` `/api/buy` `/api/withdraw` `/api/payment` `/api/dex` `/api/liquidity` `/api/market` `/api/fx` |
| 链桥接 | `/api/blockchain` `/api/blockchain/tx` `/api/network` `/api/onchain` `/api/faucet` `/api/mallwallet` `/api/mallwallet/treasury` `/api/explorer` |
| 合规/KYC | `/api/kyc` `/api/compliance` `/api/withdrawals/aml` |
| 管理/运维 | `/api/admin`（`adminPanel.js` 161 KB + `adminConfig.js`）`/api/admin/console` `/api/maintenance` `/api/observability` `/api/governance` `/api/devhub` `/api/contracts` `/api/careers` `/api/whatsapp` `/api/events`(SSE) `/downloads`（在 `/api` 之外），另有内联 `/api/health` `/api/health/deep` `/api/ready` `/api/live` `/metrics` |

### 5.3 数据模型（`backend/src/models/` 约 75 个）

- `user.js` → `User`：`email/phone/walletAddress` **字段级加密** + 对应 `*_blind` 盲索引；`role: user|admin|superadmin`；`adminCategory`；`banned`；`wallet.{pinHash,cipherHash,activeMethod,protectionVersion}`（`select:false`）；`mlpts_balance`、`mallcoin_balance`、`kycLevel`、`referralCode`、`tosVersion`、`ageVerifiedAt`
- `kyc.js` → `KYC`：身份/地址/`idType`/`idNumber`/`idFrontUrl`/`idBackUrl`、`riskLevel`、`amlChecks`、`status`、保留期
- `session.js` → `Session`：`jti`（唯一）、`deviceKey`、设备/浏览器/IP/国家
- `transaction.js` → `Transaction`：`from/to/amount/denom:'mln'/txHash/blockHeight/status(queued|broadcasting…)`
- `MarketplaceListing.js` / `MarketplaceOrder.js`（`escrowId`、`createTxHash`/`releaseTxHash`/`disputeTxHash`、`escrowVerified`、`amountBaseUnits`）
- `WithdrawalRequest.js`（`withdrawalId`、`amountMlcns`/`amountKes`、`settlementMode`、`slaDeadlineAt`、`refundState`）
- `LiquidityPoolActivity.js`（按 `flow` 记账，带 `creditTxHash`/`liquidityTxHash`/`sellTxHash`/`burnTxHash`）
- `AuditChain.js`（`seq`/`prevHash`/`entryHash`/`payloadHash` —— **哈希链式防篡改账本**）、`ChainBalanceParity.js`、`MallPointAccount.js`、`MinesReviewer.js`、`MallcoinSale.js`、`WalletTransaction.js`

> **⚠️ User 模型不会自动哈希密码**：pre-save 钩子只加密 PII。用脚本建账号时必须自己 `bcrypt.hash(password, 10)`。
> **⚠️ `decryptField()` 的版本前缀陷阱**：前缀不匹配时它**原样返回**输入。所以漏掉 `decryptField()` 的地方会把**原始密文**（或旧版明文）直接吐给客户端。

### 5.4 服务层与链的通信

链侧读取走 REST：`config.chain.rest` ← `CHAIN_REST` / `CHAIN_REST_URL`，默认 `http://127.0.0.1:1317`，经 `utils/chainClient.js`（带重试的 keep-alive axios）；RPC 走 `CHAIN_RPC`（`:26657`）。交易构建/签名在 `utils/cosmosClient.js`（`SigningStargateClient`、`DirectSecp256k1HdWallet`、`broadcastRawTxBase64`）。

`src/mallwallet/` 是**队列层**（BullMQ + `queue/redis.js`、workers、routes、security、monitoring），不是另一套钱包库。

### 5.5 认证与安全

- `middleware/requireAuth.js` 是**唯一的 JWT 工厂**：`auth.js` = `requireAuth()`，`adminAuth.js` = `requireAdmin`/`requireSuperAdmin` = `requireAuth('admin'|'superadmin')`
- Token 来源：`Authorization: Bearer` **或** `auth_token` httpOnly cookie；密钥 `JWT_SECRET`；`jti` 记录在 `Session`
- 交叉校验：`tokenDenylist.js`（Redis）、`authCache.js`、`sessionCooldown.js`（`LOGIN_COOLDOWN_MINUTES`，默认 **15**）、`csrfProtection`（cookie 认证的请求必须带 CSRF）、`sessionRegistry.touch()`
- 角色：`role` + `adminCategory`，由 `middleware/categoryAccess.js`（`requireCategory`）执行；superadmin 绕过
- **KYC 闸门**：`middleware/requireKyc.js` 导出 `requireVerifiedKyc({transactions:true})` 与 `requireVerifiedWalletOwner`。判定依据是「最新的非 draft `KYC` 记录 **且** `User.kycLevel >= 2`」—— 注意是 `>= 2` 而不是 `>= 1`
- 其他中间件：`apiKeyAuth.js`（作用域；`ADMIN_API_KEY`，`/metrics` 用独立的 `MONITORING_API_KEY`）、`devhubKey.js`、`maintenanceMode.js`（`maintenanceGuard(feature)`）、`rateLimiter.js`、`inputValidation.js`、`idempotency.js`、`requestSigning.js`、`verifyWebhookToken.js`、`receiveIntent.js`、`deviceIdentity.js`、`mongoProfiler.js`、`sloTracker.js`
- 限流档位：`strict 10/15min`、`standard 100`、`lenient 1200`、`auth 5`、`financial 600`，另有 `createUserLimiter` / `createGlobalLimiters`
  > **陷阱**：`/api` 全局限流按 IP 计数（约 300 req / 900s），**包含 `/api/health`**。写 curl 端到端脚本时会撞 429，看起来像鉴权 bug。请读 `RateLimit-Reset` 头并等待。
- 加密：`utils/fieldEncryption.js` —— AES-256-GCM，12 字节 IV，版本化格式 `v1:iv:tag:cipher`，确定性 HMAC-SHA256 盲索引；密钥 `FIELD_ENCRYPTION_KEY` 与 `FIELD_BLIND_INDEX_KEY`（两者均为 64 位十六进制且**必须不同**，校验点在 `config/index.js:328`）
- 生产必需的环境变量（**只列名字**）：`MONGO_URI` `JWT_SECRET` `SESSION_SECRET` `ADMIN_API_KEY` `MONITORING_API_KEY` `FIELD_ENCRYPTION_KEY` `FIELD_BLIND_INDEX_KEY` `TRUST_PROXY` `OPERATOR_MNEMONIC` `PAYMENT_WEBHOOK_SECRET` `VAULT_ADDR` `VAULT_TOKEN`；`TEST_MODE` 必须为 false

### 5.6 技术栈（`backend/package.json`：`marketplace-backend` v0.1.0）

**没有 `engines` 字段**，Node 版本约束来自 `backend/Dockerfile` 的 `FROM node:20-alpine`。核心依赖：`express@5.2`、`mongoose@9.1`、`jsonwebtoken`、`express-session`、`passport` + `passport-google-oauth20`、`bcryptjs`、`helmet`、`cors`、`cookie-parser`、`morgan`、`pino`、`express-rate-limit`、`ioredis@6`、`bullmq`、`node-cron`、`socket.io`、`joi`、`multer`、`sanitize-html`、`axios`、`@cosmjs/{stargate,proto-signing,amino,crypto,encoding}`、`@noble/{curves,hashes}`、`@scure/bip32`、`bip39`、`bech32`、`elliptic`、`ethers`、`@simplewebauthn/server`、`@dr.pogodin/csurf`、`prom-client`、`pg`、`nodemailer`、`ws`、`@opentelemetry/*`（`src/tracing.js` 通过 `-r` 预加载）。开发依赖含 `jest`、`babel-jest`、`supertest`、`mongodb-memory-server`、`nodemon`、`eslint`。

---

## 6. 前端 `mallchain-os-v14/`

### 6.1 栈与结构

React `^19.3.0` + TypeScript `^7.0.2` + Vite `^8.3.0`。**没有 Tailwind、没有 PostCSS、没有 CSS-in-JS**，全部是每功能一个 `.css` 文件。

- **路由：没有路由库**。`src/router.tsx`（约 100 条 `RouteDef`）手写 hash 路由：`useHashRoute()` 读 `window.location.hash`、监听 `hashchange`、`navigate()` 写 `#/…`。所以是 `#/auth`、`#/wallet/send`；**直接访问 `/login` 返回 404 是正常行为**，不是 bug
- `base: './'`，可部署到任意静态托管
- **状态：不是 Redux/Zustand**。自建发布订阅 store 在 `src/store/store.ts`（**不是 `src/store.ts`**），持久化到 localStorage 键 `OS_KEY = 'mallchain_os_v1_v14'`；`src/store/hooks.ts` 通过 `useSyncExternalStore` 暴露 `useStoreSlice()` / `useStoreVersion()`；唯一变更入口 `applyTx`
- **数据获取：没有 react-query**。`src/services/api.ts` 包装 `fetch`，带 `credentials:'include'`（JWT 走 **httpOnly cookie**，不是 bearer header）、CSRF 头 `X-CSRF-Token`、401 拦截（按 `SESSION_401_CODES`）、请求去重、网络错误与 HTTP 错误分流。`src/services/` 下约 150 个模块
- 布局：`src/App.tsx`（约 42 KB 外壳）、`src/pages/`（8 个路由级页面）、`src/features/<domain>/`（25 个域）、`src/components/`（约 50 个）、`src/hooks/`（18）、`src/styles/`（23 个 CSS）

### 6.2 客户端钱包 / "Cipher" 体系

非托管：助记词只在浏览器里，从不发给后端。

- `src/services/security.ts`：bcryptjs 处理 PIN/cipher 哈希；PBKDF2-SHA256 ×250,000 → AES-256-GCM 加解密助记词
- `src/services/wallet.ts`：BIP39 + `DirectSecp256k1HdWallet`，`ADDRESS_PREFIX='mall'`、`COIN_TYPE=118`
- `src/services/vaultCrypto.ts`：Argon2id（`hash-wasm`）+ AES-GCM + TOTP + ed25519，与链上 `x/vault/crypto/crypto.go` **字节级兼容**
- **数字 PIN 已被「Crypt Cipher Wall」取代**：`src/components/CipherWall.tsx` 导出 `<CipherWall/>` 与 `<CipherSetup/>`，密钥是一段**有序符号序列**（`CIPHER_MIN=4`、`CIPHER_MAX=12`，符号池 `HIERO`/`SYMBOLS`/`NUMBERS`/`LETTERS`）
- `src/components/CipherChallenge.tsx` 导出 `CipherChallengeHost`，在 `App.tsx:787` 单点挂载，响应来自 `src/services/mnemonicAccess.ts` 的 `requestMnemonic()`（一个请求总线，取代了所有对 `st.wallet.mnemonic` 的直接读取）
- `src/components/WalletUnlockGate.tsx` 包裹 `requiresWalletUnlock(path)` 为真的路由（`router.tsx:238`；`/wallet/connect` 例外），状态由 `src/services/walletUnlock.ts` 持有，**仅存在于标签页内存、永不持久化**
- 冷钱包：`src/features/wallet/coldWalletDrive.ts` + `ColdWalletPanel.tsx` + `src/services/coldSession.ts`（File System Access API + 自签 manifest）
- 后端点：`POST /api/wallet/pin/verify-pin` `/set-pin` `/rotate` `/pin-status`、`/api/wallet/generate-mnemonic` `/create` `/import` `/send`、`/api/wallet/{address}`、`/api/wallets/{address}/balances`。服务端镜像一份 bcrypt 哈希并用 `PinAttempt` 强制锁定

### 6.3 多端外壳

`src/services/platform.ts` 定义 `PlatformKind = web | capacitor-ios | capacitor-android | tauri-macos | tauri-windows | tauri-linux`。

**关键设计**：所有原生壳**加载远端 `https://mallchain.network`，不打包本地副本**（`capacitor.config.json` 的 `server.url`、`src-tauri/tauri.conf.json` 的 `app.windows[0].url`），以此保持 cookie / CSRF / WebAuthn 同源。

- **Capacitor**：`appId network.mallchain.app`，`webDir dist`，`android/` Gradle 工程 `versionName 14.0.1` / `versionCode 140001`。命令 `native:sync` / `native:android` / `native:ios`
- **Tauri**：`src-tauri/`，identifier `network.mallchain.desktop`，`beforeBuildCommand npm run build`，`frontendDist ../dist`，`devUrl http://localhost:5173`。命令 `desktop:dev` / `desktop:build`
- **PWA**：`public/manifest.webmanifest`（`start_url "./#/"`，快捷入口 Wallet/Marketplace/Mines）+ `public/sw.js`（缓存名 `mallchain-shell-v3`，**只缓存外壳**，`/api` 与 `/socket.io` 永远走网络，凭据永不缓存），由 `src/services/pwa.ts` 管理
- **APK 流水线**：`npm run apk` → `scripts/build-apk.sh`（build:web → `cap sync android` → `gradlew assembleRelease` → `release/android/mallchain-android.apk`）；`scripts/stage-app-downloads.mjs` 把 APK 及其 `.sha256` 复制到 `dist/downloads/app/` 并写 `latest.json`；`dist-manifest.json` 是每次构建的资产/版本指纹，供 `src/services/appUpdate.ts` 比对
- **构建防护**：`vite.config.ts` 导出 `guard-production-api-url` 插件，若 `VITE_API_BASE_URL` 未设置或指向回环地址则**让构建失败**（可用 `VITE_ALLOW_LOCAL_API=1` 覆盖）

### 6.4 视觉体系

纯 CSS + 单层设计令牌。`src/styles/global.css` 是设计系统本体：

- 亮色主题叫 **「editorial ledger」**（暖纸色 `--bg-0:#f7f1e4`、`--surface-*`、`--txt-1/2/3`、品牌色 `--gold` / 深古铜 `--brand`、语义色 `--success/--warning/--error`、`--radius-*`、`--space-*`），注释明确写着亮色表面是**实心、"no frosted glass"**
- 主题由**单一属性** `html[data-theme='light'|'dark']` 决定，所有权在 `src/services/themeMode.ts`（`STORAGE_KEY='mallchain.themeMode'`，`THEME_COLOR = { light:'#f6f3ec', dark:'#0b0d12' }`）；`src/components/ThemeToggle.tsx` 用 View Transitions 做圆形揭示动画
- 层叠顺序：`global.css`（亮色令牌）→ `theme-dark.css`（把令牌重指向蓝黑 `#0b0d12` 并恢复玻璃拟态角色 `--glass-bg/--glass-border/--glass-blur`）→ `theme-light.css`（在 `App` 之后于 `main.tsx` 导入，用于中和带作用域的暗色特性 CSS）
- 分区强调色：`[data-section="wallet"|"marketplace"|"mines"|…] { --section-accent, --section-glow }`
- 真正的**玻璃拟态（dark glassmorphism）**只在 `src/styles/landing.css` + `landing-aesthetic.css` 和 `src/features/auth/auth.css`（`.auth-root`，选择器全部加前缀防泄漏）
- **社区论坛皮肤是另一套体系**：`src/features/community/Community.css`，所有选择器是 `.cmt-*`，所有颜色是声明在 `.cmt-page` 上的 `--f-*` 令牌（`--f-card/--f-ink/--f-mut/--f-line/--f-gold/--f-pur/--f-them`），`font: 13px/1.45 Verdana,Tahoma,Geneva,sans-serif` 配 Georgia 标题、3px 圆角、下划线文字链接 —— 刻意的 90 年代老论坛观感。
  > **给 AI 的硬约束**：新的社区界面要用 `.cmt-*` / `--f-*`，**不要**复用 `--glass-*`。
- 区块浏览器用 `'Courier New', monospace`（`src/styles/explorer.css`，`.page-explorer`）
- 自托管字体：Bricolage Grotesque + IBM Plex Mono（`public/fonts/`）
- **i18n**：`src/services/i18n.ts`，`Lang = 'EN' | 'FR' | 'ES' | 'SW'`，以英文源串作 key，仅覆盖 Sidebar/TopBar/Dashboard/AuthFlow 外壳；自动检测在 `src/services/locale.ts`。界面语言是英文，**不是中英混排**（全库只有两处中文，都是邮箱校验测试夹具 `user@例え.jp`）

> **CSS 泄漏陷阱**：`auth.css` 里的 `.logo`（`position:fixed`）和 `.card`（520px）在登录后依然生效并污染其他页面。特性 CSS 必须防御性地加作用域前缀。

### 6.5 前端钱包状态隔离（历史上是 HIGH 缺陷，现已修复）

2026-11-03 的走查报告曾把「共享设备上钱包状态残留前一位用户的数据」标为 HIGH 未修复，定位在 `store.ts:493` 附近。**2026-12-13 实测已修复**：`src/store/store.ts:492` 定义了 `clearWalletSecrets()`，并在 732 / 1270 / 1478 等多条路径被调用；另有 `clearWalletArtifacts()`（655）与专门的回归测试 `src/store/walletDisconnect.test.ts`；持久化前在 1003-1008 剥离 legacy 明文 `mnemonic` 字段。

> 引用旧审计报告前请先核实现状 —— 该目录下大量报告已过期。

---

## 7. 管理端：两套并存，别混淆

1. **`mallchain-os-v14/src/features/admin/`** —— **实际部署的路由式管理后台**。路径 `/admin`，懒加载 `advanced/AdminApp.tsx`，由 `router.tsx` 的 `ADMIN_ROUTES` + 角色 `admin|superadmin` 守卫，另有 `advanced/PlatformGate.tsx`。分类：`users, blockchain, validator, kyc, mining, treasury, marketplace, mlpts, reports, platform`。API 层 `src/services/adminApi.ts`。
2. **仓库根 `/admin/`** —— 一个**独立交付物**（"Mallchain Control Center (TSX)"，见 `admin/README.md` 与 `mallchain-admin-tsx.zip`），**不是 workspace、不参与构建**。`admin/admin/AdminApp.tsx` 调 `mountConsole()`（`admin/admin/console.ts`，118 KB，`// @ts-nocheck`，命令式 DOM，无 React 路由），注入 `admin.css?inline`，用轮询 `GET /api/public/status` 的 `PlatformGate.tsx`。
   - 认证流：`POST /api/admin/auth/login` → 得到 `challengeId` → `POST /api/admin/auth/verify`（TOTP）→ 得到 `token`
   - 未设置 `VITE_ADMIN_API_URL` 时运行在 **demo mode**；另读 `VITE_NODE_RPC_URL` / `VITE_NODE_REST_URL` 注入 `window.MALLCHAIN_CONFIG`，并直接查节点（`/cosmos/staking/v1beta1/validators`）
   - 角色枚举见 `console.ts:16`（Super / Blockchain / Validator / Treasury / Security / Marketplace / Mining / User / Governance / Developer / DevOps / Support / Supermarket Admin / Auditor）

产品定位上，管理端应当是**独立的控制台外壳**，而不是"用户面板 + 多一个菜单项"。

---

## 8. 区块浏览器 `explorer/`

**只有后端，没有自己的前端**（`explorer/backend`，workspace 名 `mallchain-explorer`，v1.0.0，Node + Express 5 + Socket.IO 4 + `pg`）。文档里提到的 React UI 在此代码库中**并不存在**；链上可视化实际由前端 `src/pages/BlockchainExplorer.tsx` + 后端 `/api/explorer` 代理完成（链的 `:1317` 没有 CORS，不能直连）。

- `server.js` 监听 `process.env.EXPLORER_API_PORT || 5000`；本部署的 `.env` 设为 **4100**，`DB_NAME=mallscan`，`DB_PORT=5432`
- 路由挂在 `/api/explorer`：`/blocks`、`/blocks/:height`、`/blocks/:height/transactions`、`/transactions`、`/tx/:hash`、`/validators`、`/validators/:address`、`/validators/:address/metrics`、`/stats`、`/search/:query`、`/treasury/snapshots`、`/staking/events`；健康检查 `/health`
  > `:4100` 上 `/health` 返回 200 而 `/api/stats` 返回 404 是**正常**的（路径前缀是 `/api/explorer`）。
- 索引：`indexer.js` 轮询 RPC `/status` 取最新高度，跟踪 `SELECT MAX(height) FROM blocks`，分派给 `indexers/{blockIndexer,txIndexer,validatorIndexer,validatorMetricsTracker}.js`，写入 Postgres，再 POST 到自己的 `/internal/emit/*`，经 Socket.IO 频道（`subscribe_blocks` / `_transactions` / `_validators`）广播。回填/建表：`repair.js` + `init-db.js`
- 消费方式：前端调用**主后端 4000** 的 `/api/explorer/*`；后端要么本地服务（`routes/explorer.js` → `services/explorerService.js` 直连链），要么经熔断器代理到独立服务（`EXPLORER_ENABLED` / `EXPLORER_BACKEND_URL=http://127.0.0.1:4100` / `EXPLORER_PROXY_PREFIX=/api/explorer`），熔断时返回 `EXPLORER_DOWN` 503 + `Retry-After`。前端实时流来自后端 Socket.IO（`src/services/socket.ts`），**不是** 4100

---

## 9. 运行与运维

### 9.1 根目录 workspace

根 `package.json`（`name: mallchain`, `private`）声明 workspaces：`backend`、`mallchain-os-v14`、`packages/shared-ui`、`packages/shared-config`、`explorer/backend`、`e2e`、`scripts`。devDep 仅 `playwright ^1.63.0`。`npm run prepare` 会执行 `git config core.hooksPath .githooks`。

### 9.2 启停脚本

| 脚本 | 作用 |
|---|---|
| `START_ALL.sh` | 全栈编排：停旧进程 → 缺二进制则构建 → 清理 CometBFT 崩溃残留的 `write-file-atomic-*` 临时文件、必要时重建 `priv_validator_state.json` → **校验并自愈 genesis（不动钱包）** → 起 mongod 副本集并 `rs.initiate` → 起 Redis → 起链 → 起后端 → 起前端 |
| `start-all-services.sh` / `start_blockchain.sh` | 分服务启动 |
| `STOP_ALL.sh` | 全停 |
| `rebuild_blockchain.sh` | 重新构建链二进制 |
| `VERIFY_SETUP.sh` / `VERIFY_LOCAL_DEPLOYMENT.sh` / `quick_check.sh` | 部署校验 |
| `scripts/health-guard.sh` | **只读巡检 + 有界自愈**，见下 |
| `FUND_TREASURY.sh` | 给国库地址发 `stake`。**没有 dry-run —— 任何一次调用都会真发 5,000,000 stake** |
| `DELEGATE_TREASURY.sh` | 委托。金额永远是人工决策 |
| `CREATE_VALIDATOR.sh`、`scripts/build-node-release.sh`、`scripts/make-validator-bundle.sh`、`scripts/install-remote-node.sh` | 验证人/节点发行 |
| `scripts/backup.sh`、`backup-to-flash.sh`、`restore.sh`、`scripts/vault-init.sh`、`scripts/vault-unseal.sh` | 备份与 Vault |
| `scripts/mongo-rs-init.sh`、`postgres-bootstrap.sh`、`enable-zram.sh`、`tune_node_for_throughput.sh` | 基础设施 |

### 9.3 `scripts/health-guard.sh` 的十项检查

按顺序：`check_chain`（**先证明出块在前进**）→ `check_mongo` → `check_redis` → `check_backend`（含 `Background workers started` 标记）→ `check_explorer` → `check_explorer_indexer`（对比已索引高度与链高度，刻意排在 explorer 之后）→ `check_devserver` → `check_cloudflared` → `check_stake_watcher` → `check_trapped_treasury`。退出码 0 = 全绿，1 = 有 FAILED/STUCK/WARN。带 `flock` 互斥锁（`/tmp/health-guard.lock`）、心跳（`/tmp/health-guard.heartbeat`）、`BOOT_WAIT` 宽容期。关键路径常量：`MONGO_DBPATH=/home/elle_bryson/mongodb-data`、`EXPLORER_ROOT=$CHAIN_ROOT`。

### 9.4 三条运维铁律

1. **MongoDB 必须用 `--dbpath /home/elle_bryson/mongodb-data`**，**永远不要**用 `/tmp` —— 该路径是 tmpfs，一次断电就把库抹掉过。注意 27017 上可能还有一个跑着**同名旧库**的陈旧 mongod，别混。
2. **诊断先于重启**：先读日志（`/tmp/chain.log`、`/tmp/mongo-rs.log`、`/tmp/redis.log`、`/tmp/backend.log`、`/tmp/explorer.log`、`/tmp/vite-dev.log`）确认根因。后端重启约需 20 秒才绑定端口。
3. **重启前先 `readlink /proc/PID/cwd`**（见第 3 节）。另外 `pgrep -f mongod` / 自身探针都会产生幻影 PID，导致自杀式重启。

### 9.5 部署拓扑

前端托管在 Cloudflare（Worker 名 `mallchain`，自定义域名 apex 已 Active 并通过 Redirect Rule 把 `www` 301 到 apex；`workers.dev` 已停用），域名注册在 Namecheap。
> Namecheap 侧是 **OpenResty/LiteSpeed，`.htaccess` 被静默忽略** —— 头部与重定向要用 Cloudflare Transform Rule 或 cPanel UI。

链的节点发行契约：`/downloads/node/{amd64|arm64|full}.zip`，源目录是**线上/归档树的 `build/validator-bundle`**，不是 `backend/`。

---

## 10. 测试

| 层 | 框架 | 运行 | 要点 |
|---|---|---|---|
| 后端 | Jest 30 + babel-jest + supertest + mongodb-memory-server | `cd backend && npm test`（`test:coverage`） | 配置在 `backend/jest.config.js`；覆盖率地板 34/38/43/42；`src/index.js` 排除在覆盖率外；`transformIgnorePatterns` 处理 ESM-only 的 `htmlparser2/entities/dom*/parse5`；约 170 个 `src/__tests__/` 用例。基线约 **174 套件 / 2094 用例**，但**必须加 `--forceExit`**（`mallpointsConvert` 永不退出）。`test-setup/pact-setup.js` 依赖 `@pact-foundation/pact`，而它**不在 package.json 里** |
| 前端 | Vitest 5（配置内嵌在 `vite.config.ts`：`globals:true`、`environment:'happy-dom'`、`setupFiles:['./src/test-setup.ts']`）+ Testing Library 16 | 在 `mallchain-os-v14/`：`npm run test`（watch）、`npm run test:run`（CI）、`npm run test:ui`、`npm run typecheck`（`tsc --noEmit`） | 163 个 `*.test.ts(x)`；`build:web` 会先跑 typecheck。**text/dot reporter 在有任何失败时会自己崩溃**（`Map.groupBy`），所以查失败时改用 `--reporter=json` |
| E2E | Playwright | 根 `e2e/test-e2e.js`，另有 `run-browser-tests.mjs` / `run-firefox-tests.mjs` / `run-detailed-tests.mjs` / 根 `e2e-test.js` | 浏览器验证有 3 层弹窗关卡；`localhost:5173` 的 host cookie 会串号 |
| 负载 | k6 | `backend/load-tests/`、`run-load-tests.sh` | |

> **测试陷阱（会反复浪费时间的两条）**：
> 1. 认证/登录锁定相关的用例**必须** `jest.mock('../mallwallet/queue/redis')` 提供 Redis 替身，否则会 fail-closed 并**超时** —— 表现为"认证挂了"，实际是没打桩。
> 2. `findByText` 断言静态外壳元素，单独跑是绿的、并行负载下变红 —— 属于 flaky 等待类，不是回归。
> 3. `adminApi` 的展开运算符 mock（`{...obj}`）会丢掉原型方法。

---

## 11. 已知问题与未决事项（截至 2026-12-13）

1. **KYC 未验证钱包无法发起转账**（真实缺陷，健康巡检全绿也掩盖它）：`backend/src/services/unverifiedSpendService.js:187-212` 用 `$expr` 做 upsert 触发 500，只在当月首次消费时触发。需要业主决策，**不可靠重启解决**。
   > **两棵树状态不同**：该文件在**线上树**（`mallchain-main-56caea3e.archived-20261202`）中**仍然存在**，也就是仍在影响真实用户；而**本仓库工作区已把它删除**（`git status` 显示 `D backend/src/services/unverifiedSpendService.js`，连带 `D backend/src/models/spendAllowance.js`、`D backend/src/__tests__/unverifiedSpendService.test.js`）。即：仓库里是"移除整条 unverified-spend 路径"的方向，线上跑的还是旧路径。修这个 bug 之前必须先决定收敛方向，否则改哪边都不算完。
2. **AML 筛查端点实际不可用**：Chainalysis 调用被 CF-530 挡住（没有真实供应商在跑）。KYC 提交 fail-closed 到高风险人工审核 —— **永远不要相信那个 AML 风险信号**。
3. **M-Pesa B2C 提现未打通**：OAuth 拿 200 但 Daraja B2C 返回 "Invalid Access Token"（账号无 B2C 产品权限）。目前由管理员手工给卖家付款。BuyGoods（存款方向）已打通并有真实首笔。
4. **ICS20 已接线但未跨链**：`x/transfer` 启用、escrow 账户真实存在，但 0 通道 / 0 客户端。注意 ibc-go v10 把 `denom_traces` 重命名为 `/denoms`。
5. **wasm 缺口不在运行时而在签名**：`x/wasm` 是自研且已部署验证过的；缺的是没有东西去签 `MsgStoreCode`。
6. **DEX 的真实广播端到端仍未证明**：swap 本身是链下完成（无需重启），settle 走 prove→claim→credit 并有 24h 迟付宽限；`chainCapability.js` 的闸门见 4.5。
7. **`docs/` 严重膨胀**：**356 个条目**，多为历史审计报告与状态快照，其中大量已过期（如 `BLOCKCHAIN_MODULE_AUDIT.md` 的 Msg 名单、`COMPLETE_ENVIRONMENT_SETUP.md` 的 `0.01umal`）。仓库根还有 24 份 `.md` 与多份 `.txt` 状态文件，同样混杂着已完成/已作废的项。**以代码与 proto 为准，不要以 docs/ 为准。**
8. 前端暗色玻璃拟态仪表盘的重设计在分支 `feature/dark-glassmorphism-dashboard-task-1` 上进行中；工作区有大量未提交改动。
9. 密钥已于 2026-12-12 轮换完毕（泄露钱包已抽干至 dust，新钱包 + Vault v2 上线）。任何出现在文档/git 里的旧凭据都应视为失效。

---

## 12. 给接手 AI 的行为约定

- **只在被明确要求时才 commit / push**；push 是另一个独立的明确请求。远程只走 HTTPS（SSH 在这台机器上不可靠），**永远不要** force-push、改写历史或修改 git config。
- 不要为了"看起来干净"而改动无关代码。这个仓库的 `git status` **永远不会变干净**（存在一条 `main = fix/stale-wallet @56caea3e` 的无历史关系 `-X ours` 合并，legacy 快照从不前向同步）。
- **不要在仓库上跑 `npm install`（根目录）**：`mallchain-os-v14/node_modules` 缺 33 个测试包，需要从别处复制，根 `npm install` 会破坏环境。
- 前端改动要在浏览器里实测才算完成；`dist` 用 `vite preview` 验证。注意**已部署的线上 bundle 早于 MLCNS 展示逻辑**（经 chunk 检查证实：`mallchain.network` 的包从不写 `balances.MALL`），所以顶栏余额恒为 0 —— 用户报"没收到币"时，**先查服务端资金**再怀疑前端。
- 任何破坏性 / 停机性操作（重置链状态、`rm -rf`、删库、重启生产）必须先诊断并征求确认；一条裸 "continue" 不构成授权。
- 报告精确度：绝不把"曾经观察到"说成"生产已验证"；绝不把没跑过的测试套件称为通过；前置条件失败时**停下来报证据**，不要继续往下推。

---

## 13. 快速自检清单（给 AI 的第一条命令）

```bash
# 链是否活着（两次采样，高度必须前进）
curl -s localhost:26657/status | grep latest_block_height; sleep 10
curl -s localhost:26657/status | grep latest_block_height

# 全栈巡检（约 40s，退出码 0 = 全绿）
bash scripts/health-guard.sh; echo "EXIT=$?"

# 谁在真正提供服务（本仓库 vs 线上树）
for p in $(pgrep -f 'node src/index.js' | head -3); do
  echo "$p -> $(readlink /proc/$p/cwd)"; done
```

---

### 附：仓库顶层目录

`x/ app cmd proto build/ blockchain_working/ backend/ mallchain-os-v14/ admin/ app/ mallchain-app/ explorer/ mallwallet/ packages/{shared-ui,shared-config} e2e scripts/ docs/ infra/ monitoring/ operator/ tests/ test/ testutil/ tools/ wasm/ load-tests/ deploy/ deployment-package/ backups/ go-src/ nodejs/ sdk/`
