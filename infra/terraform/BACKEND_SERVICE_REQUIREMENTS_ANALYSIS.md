# Backend Service Requirements Analysis
## Source-Level Evidence and Production Architecture

**Date**: September 19, 2026  
**Analyzed By**: Code inspection of backend source, package.json, Docker Compose, and configuration  
**Status**: ✅ COMPLETE - All requirements verified against source code

---

## EXECUTIVE SUMMARY

**Backend Service Requirements (VERIFIED FROM SOURCE CODE):**

| Service | Required | Production Required | Evidence | Notes |
|---------|----------|-------------------|----------|-------|
| **MongoDB** | ✅ YES | YES | src/index.js:791 `mongoose.connect()` | Replica set (docker-compose: 3 nodes on ports 27017/27018/27019) |
| **Redis** | ✅ YES | YES | src/index.js:832 "Redis is required in production" | BullMQ, faucet cooldowns, auth cache (ElastiCache multi-AZ recommended) |
| **Vault** | ✅ YES | YES | src/config/index.js:370 "VAULT_ADDR and VAULT_TOKEN required" | Treasury signing, operator keys, faucet mnemonics (AppRole + file backend) |
| **PostgreSQL** | ❌ NO | NO | No `require('pg')` anywhere in backend code | Only used by optional Explorer service (separate deployment) |
| **Vault (KV v2)** | ✅ YES (secrets) | YES | src/utils/keyManager.js AppRole + retry logic | `secret/data/marketplace/treasury` KV v2 mount |

---

## 1. MONGODB — REQUIRED

### Source Evidence
- **File**: `backend/src/index.js`, lines 791-806
- **Code**:
  ```javascript
  await mongoose.connect(mongo, {
    maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 20),
    minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 2),
    serverSelectionTimeoutMS: Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS || 10000),
    socketTimeoutMS: Number(process.env.MONGO_SOCKET_TIMEOUT_MS || 45000),
    autoIndex: !config.isProduction,
    ...mongoTlsOptions,
  });
  logger.info('Mongo connected', { mongo });
  ```
- **Health Check**: `/api/ready` endpoint fails if `mongoose.connection.readyState !== 1`
- **Degraded Mode**: Backend logs warning but continues if MongoDB unavailable (NOT true in production)

### Connection Configuration
- **Connection String**: `mongodb://127.0.0.1:27018/marketplace?replicaSet=rs0` (local dev)
- **Production String** (from docker-compose.prod.yml):
  ```
  mongodb://mallchain:<password>@mongo-rs-1:27017,mongo-rs-2:27018,mongo-rs-3:27019/marketplace?authSource=admin&replicaSet=mallchain-rs&readPreference=primaryPreferred
  ```
- **Replica Set**: 3 nodes (`mallchain-rs`) with authentication
- **Database**: `marketplace` (collections: users, wallets, marketplace items, etc.)

### Data Persistence Requirements
- **3-Node Replica Set**: For HA and data durability (docker-compose: mongo-rs-1/2/3)
- **Storage**: 4GB limits per node (docker-compose), typical production: 500GB+
- **Encryption**: TLS-enabled for client-server (via docker-compose)
- **Backups**: Standard MongoDB replication + snapshots recommended
- **Indexes**: Auto-created in development (`autoIndex: true`), manual in production (`autoIndex: false`)

### MongoDB Models
All Mongoose models created from backend/src/models/. Examples:
- User
- Wallet
- Marketplace items
- Transactions
- Withdrawals
- Staking records
- Governance votes
- And many more

---

## 2. REDIS — REQUIRED IN PRODUCTION

### Source Evidence
- **File**: `backend/src/index.js`, lines 809-836
- **Code**:
  ```javascript
  if (config.isProduction) {
    logger.error('Redis is required in production (shared BullMQ/faucet/auth-cache state) — refusing to start without it.');
    process.exit(1);
  }
  ```
- **Explicit Requirement**: Backend exits immediately in production if Redis is unavailable

### Redis Usage Breakdown

#### 1. **BullMQ Job Queues** (src/mallwallet/queue/ and src/queue/)
- **Transaction Queue**: `backend/src/queue/transactionQueue.js`
  - Purpose: Relay signed transactions to blockchain
  - Queue name: `'transactions'`
  - Triggered: `src/controllers/txController.js:73` when transaction posted
  
- **Payment Callback Queue**: `backend/src/mallwallet/queue/paymentCallbackQueue.js`
  - Purpose: Durably retry Safaricom payment callbacks
  - Queue name: `'payment-callbacks'`
  - Retry policy: 3x exponential backoff, then failed set visible for manual replay
  - Triggered: Payment processing failures
  
- **Liquidity Conversion Queue**: `backend/src/mallwallet/queue/convertLiquidityQueue.js`
  - Purpose: Dead-letter queue for failed liquidity conversions
  - Queue name: `'convert-liquidity-dlq'`
  - Triggered: Liquidity pool add failures (critical for marketplace economics)
  - Retry: 3x exponential, then persist to MongoDB for operator remediation
  
- **Withdrawal Liquidity Queue**: `backend/src/mallwallet/queue/withdrawalLiquidityQueue.js`
  - Purpose: Periodic scans for queued cash-out requests
  - Queue name: `'withdrawal-liquidity-scan'`
  - Repeat: Every SCAN_INTERVAL_MS (typically 5-10 minutes)
  - Triggered: Background withdrawal settlement

#### 2. **Faucet Cooldowns** (src/services/faucetService.js:174-225)
- **Key Pattern**: `faucet_cooldown:{address}`
- **Purpose**: Rate-limit faucet claims per address
- **TTL**: `FAUCET_COOLDOWN_MS` (default: 60 seconds from environment)
- **Fallback**: In-memory Map for development only (NOT production)
- **Production Behavior**: Requires Redis; in-memory fallback is development-only

#### 3. **Cache Service** (src/services/cacheService.js)
- **Keys Cached**:
  - `wallet_balance:{address}` — Blockchain balance queries (TTL: 30s short)
  - `market_price` — Price data (TTL: 30s short)
  - `emission_state` — Emission/activity metrics (TTL: 5min medium)
  - `mlcoin:params` — Governance parameters (TTL: 5min medium)
  - `validator:{address}` — Validator info (TTL: 5min medium)
  - `tx_status:{hash}` — Transaction status (TTL: 5min medium)
  - `exchange_rate:{pair}` — FX rates (TTL: 1hour long)
- **Usage**: Reduces blockchain API load, improves response times
- **TTLs**: SHORT (30s), MEDIUM (5min), LONG (1hr), VERY_LONG (24hr)

#### 4. **Authentication Cache**
- **Purpose**: Shared auth state across multiple backend instances
- **Pattern**: Session tokens, CSRF tokens, user auth state
- **Scope**: Required for horizontal scaling (multiple backend EC2 instances)

### Redis Configuration
- **Connection**: ioredis client (src/mallwallet/queue/redis.js)
- **Host**: `process.env.REDIS_HOST` or `127.0.0.1`
- **Port**: `process.env.REDIS_PORT` or `6379`
- **Lazy Connect**: Yes (connects only when first command issued)
- **Offline Queue**: Disabled (commands rejected outright if not connected)
- **Connect Timeout**: 2000ms (configurable via `REDIS_CONNECT_TIMEOUT_MS`)
- **TLS Support**: Yes (for encryption in transit)

### Docker Compose Redis Configuration
**Local Development** (docker-compose.prod.yml):
- Redis Sentinel setup (not cluster) for HA
- 3 Redis nodes: redis-node-1 (6379), redis-node-2 (6380), redis-node-3 (6381)
- 3 Sentinel nodes: redis-sentinel-1 (26379), redis-sentinel-2 (26380), redis-sentinel-3 (26381)
- Master: `mymaster`
- Failover enabled
- Persistence: AOF (append-only file)
- Memory: 512MB per node, LRU eviction policy
- Persistence: Every 900s (1 save), every 300s (10 saves), every 60s (10000 saves)

### Production Architecture Decision
**Approved**: AWS ElastiCache managed Redis (not self-managed)
- Multi-AZ replication group
- Automatic failover
- KMS encryption at rest and in transit
- Security group: backend access only on port 6379
- **NOT** Docker Compose Sentinel setup (too operational overhead for AWS)

---

## 3. VAULT — REQUIRED FOR TREASURY SIGNING

### Source Evidence
- **File**: `backend/src/config/index.js`, lines 370-371
- **Code**:
  ```javascript
  if (!process.env.VAULT_ADDR || !process.env.VAULT_TOKEN) {
    throw new Error('VAULT_ADDR and VAULT_TOKEN are required in production for treasury signing');
  }
  ```

### Vault Usage
- **Treasury Signing**: `getTreasuryMnemonic()` from `src/utils/keyManager.js`
  - Treasury operations (minting coins, burning, etc.) require signatures
  - Mnemonic stored in Vault, never passed in plaintext
  - KV v2 secret path: `secret/data/marketplace/treasury`
  - KV v2 key: `treasury_mnemonic`
  
- **Operator Mnemonic**: `getOperatorMnemonic()` from `src/utils/keyManager.js`
  - Used for admin/operator transactions
  - Stored in Vault (production)
  - Env fallback: `OPERATOR_MNEMONIC` with `ALLOW_OPERATOR_MNEMONIC=true` (dev only)
  
- **Faucet Mnemonic**: `getFaucetMnemonic()` from `src/utils/keyManager.js`
  - Used to sign faucet transactions
  - Stored in Vault (production)
  - Env fallback: `FAUCET_MNEMONIC` with `TEST_MODE=true` (dev only)

### Authentication Method
**AppRole (recommended for production)**:
- **Env Vars**: `VAULT_ROLE_ID` + `VAULT_SECRET_ID`
- **Flow**:
  1. Backend authenticates to Vault using AppRole credentials
  2. Vault returns short-lived client token (scoped to role)
  3. Token cached until 80% of lease duration (default: 3600s lease)
  4. Token refreshed automatically before expiry
  5. On token expiry, re-authenticate with AppRole

**Fallback (static token, NOT recommended)**:
- Env var: `VAULT_TOKEN`
- Only used if AppRole not configured
- No automatic refresh (long-lived credentials)

### Vault Configuration
**File Storage Backend** (for simplicity, not High Availability):
- Uses local filesystem (`/vault/file` path)
- Not suitable for production (single point of failure)
- For HA production: Use Consul, S3, or other backend

**KMS Auto-Unseal** (for production):
- Vault sealed with AWS KMS key
- Automatically unseals on startup (requires IAM permissions)
- No manual unsealing required
- Requires: `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (or IAM role)

**KV v2 Secrets Engine**:
- Path: `secret/data/marketplace/treasury`
- Structure:
  ```json
  {
    "treasury_mnemonic": "word1 word2 ... word24",
    "operator_mnemonic": "word1 word2 ... word24",
    "faucet_mnemonic": "word1 word2 ... word24"
  }
  ```

### Retry Logic
- **Max Retries**: 3 (configurable via `VAULT_MAX_RETRIES`)
- **Base Delay**: 200ms (configurable via `VAULT_RETRY_BASE_DELAY_MS`)
- **Exponential Backoff**: 2^attempt multiplier
- **Retryable Statuses**: 429 (rate limit), 5xx (server errors)
- **Non-Retryable**: 4xx auth/permission errors (fail immediately)

---

## 4. POSTGRESQL — NOT REQUIRED FOR CORE BACKEND

### Source Evidence
- **pg package**: Listed in package.json dependencies
- **Backend usage**: ZERO `require('pg')` statements
- **grep search**: No PostgreSQL imports anywhere in backend/src

### PostgreSQL Usage
PostgreSQL is used **only** by the optional **Explorer** service:
- Separate application: `explorer/backend/`
- Used for transaction indexing, block history, validator monitoring
- Can be deployed independently via docker-compose
- **Not** part of core Mallchain backend

### Decision
✅ **CORRECT**: Do NOT provision PostgreSQL in core Terraform infrastructure
- Only needed if Explorer service is deployed separately
- Create Explorer RDS separately when needed
- Core backend requires: MongoDB, Redis, Vault only

---

## 5. ENVIRONMENT VARIABLE DEPENDENCIES

### Critical Production Variables
```
# MongoDB
MONGO_URI=mongodb://...@host:27017/marketplace?...
MONGO_MAX_POOL_SIZE=20
MONGO_MIN_POOL_SIZE=2
MONGO_SERVER_SELECTION_TIMEOUT_MS=10000
MONGO_SOCKET_TIMEOUT_MS=45000
MONGO_TLS=false|true
MONGO_TLS_CA_FILE=<path>

# Redis
REDIS_HOST=<host>
REDIS_PORT=6379
REDIS_SENTINEL_HOSTS=host1:26379,host2:26380,...
REDIS_SENTINEL_MASTER=mymaster

# Vault (Treasury Signing)
VAULT_ADDR=http://vault:8200
VAULT_TOKEN=<token> (or use AppRole below)
VAULT_ROLE_ID=<role-id>
VAULT_SECRET_ID=<secret-id>
VAULT_SECRET_PATH=secret/data/marketplace/treasury

# Faucet
FAUCET_ENABLED=true
FAUCET_COOLDOWN_MS=60000
FAUCET_MNEMONIC=<mnemonic> (dev only; production uses Vault)

# Chain
CHAIN_RPC=http://validator:26657
CHAIN_REST=http://validator:1317
```

### Secret Injection Strategy (Production)
1. **Vault**: `getTreasuryMnemonic()`, `getOperatorMnemonic()`, `getFaucetMnemonic()`
2. **AWS Secrets Manager**: Pass via environment at container start
3. **Kubernetes Secrets**: If using K8s (not applicable here, using docker-compose)

---

## 6. STARTUP SEQUENCE

### Backend Initialization Order (src/index.js)
1. **Load config** (validate runtime secrets: Vault, JWT, Session, API keys)
2. **Express setup** (middleware, CORS, rate limiting)
3. **MongoDB connect** (async, logs warning if fails)
4. **Redis connect** (async, exits in production if fails)
5. **Cache service init** (only if Redis available)
6. **Background workers** (if Redis available)
7. **Socket.IO setup**
8. **HTTP server listen**

### Health Checks
- **GET /api/health**: Returns chain status, database status, Redis status
- **GET /api/ready**: Returns 503 if MongoDB or chain unavailable
- **GET /api/live**: Returns 200 if service process is alive

---

## 7. DEPLOYMENT ARCHITECTURE (FINAL)

### Services Required

| Service | Purpose | Count | Storage | Network | Notes |
|---------|---------|-------|---------|---------|-------|
| **Backend** | Node.js API server | 1+ | Logs only | Private | Can scale horizontally with Redis |
| **MongoDB** | Application data | 3 | 500GB+ persistent EBS | Private | Replica set, auth required |
| **Redis** | Job queue, cache | 3 | 1-2GB persistent | Private | ElastiCache recommended |
| **Vault** | Secret management | 1 | 10GB persistent | Private | KMS auto-unseal |
| **Validator** | Blockchain node | 1 | 500GB+ persistent | Private | RPC/REST localhost only |
| **RPC Proxy** | Public gateway | 1 | 10GB | Private→NLB | Forwards to validator localhost |
| **NLB** | TLS termination | 1 | — | Public | 26657/1317 TLS endpoints |

### Terraform Should Create
✅ **YES**:
- MongoDB (3 EC2 instances + 3x 500GB EBS volumes + security group)
- Redis (ElastiCache replication group + security group)
- Vault (1 EC2 instance + persistent EBS + KMS key + security group)

❌ **NO** (Already in docker-compose or handled separately):
- PostgreSQL (optional Explorer only)
- Blockchain Validator (handled by validator module)
- RPC Proxy (handled by rpc-proxy module)

---

## 8. SECURITY CONSIDERATIONS

### Secrets Management
- **Never** commit mnemonics, tokens, or credentials to Git
- **Always** use Vault or AWS Secrets Manager
- **AppRole** recommended for automatic token refresh
- **KMS auto-unseal** required for unattended startup

### Network Isolation
- MongoDB: Private subnet, security group ingress from backend only
- Redis: Private subnet, security group ingress from backend only
- Vault: Private subnet, security group ingress from backend only
- Validator RPC/REST: localhost-only upstream (RPC proxy bridges)

### Encryption
- **MongoDB**: TLS (configured in backend)
- **Redis**: Transit encryption (ElastiCache)
- **EBS**: KMS encryption for all persistent volumes
- **Vault**: KMS auto-unseal, transit encryption enabled

---

## 9. FINAL RECOMMENDATIONS

### ✅ INCLUDE IN TERRAFORM
1. **MongoDB** (3-node replica set on separate EC2 instances)
   - Persistent EBS 500GB per node (KMS encrypted)
   - Security group: backend access only :27017
   - Auth: MongoDB authentication + Vault-managed credentials
   
2. **Redis** (AWS ElastiCache managed)
   - Multi-AZ replication group
   - 3 nodes (cache.r6g.large recommended)
   - Automatic failover enabled
   - KMS encryption at rest and in transit
   - Security group: backend access only :6379
   
3. **Vault** (EC2 instance)
   - KMS auto-unseal
   - Persistent EBS 10GB
   - AppRole auth configured
   - Security group: backend access only :8200

### ❌ DO NOT INCLUDE IN CORE TERRAFORM
- PostgreSQL (only for optional Explorer service)

### NEXT ACTIONS
1. Implement MongoDB Terraform module (3-node replica set with persistent storage)
2. Verify Redis ElastiCache module compatibility with AWS provider v6.0
3. Verify Vault module with KMS auto-unseal
4. Run full plan with all three services
5. Document MongoDB backup/restore procedures

---

## CONCLUSION

The backend has **three non-negotiable service dependencies**:
1. **MongoDB** — Application data persistence
2. **Redis** — Job queue and caching (exits without it in production)
3. **Vault** — Treasury key management

PostgreSQL is **NOT** required for the core backend and should not be provisioned in the core Terraform configuration.

**MongoDB implementation is the critical remaining task** before final production plan.
