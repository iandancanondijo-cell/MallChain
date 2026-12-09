# Terraform Architecture Fix Plan

**Date**: September 19, 2026
**Status**: Implementation in Progress

## INVESTIGATION RESULTS

### Backend Service Requirements (from code analysis)

**REQUIRED in production:**
- ✅ **MongoDB**: Mongoose connection required. Verified in `backend/src/index.js:791` - `await mongoose.connect(mongo, {...})`. Health check at `/api/health` fails if `mongoose.connection.readyState !== 1`.
- ✅ **Redis**: ioredis client required for production. Verified in `backend/src/index.js:823` - `global.redisClient = require('./mallwallet/queue/redis')()`. Code explicitly states: "Redis is required in production (shared BullMQ/faucet/auth-cache state) — refusing to start without it."
- ✅ **Vault**: Used for secret management. Backend tries Vault first, falls back to plaintext mnemonics only if unreachable.

**NOT REQUIRED:**
- ❌ **PostgreSQL**: `pg` package is listed in `package.json` dependencies but is **never used** in any backend code. No requires of 'pg' or 'postgres' found anywhere. The Explorer service (running at port 4100) uses Postgres, but Explorer is a separate optional service, not the core backend.

### Terraform Configuration Issues

**Current state** (data-services.tf):
- ✅ Backend EC2 module: present and enabled
- ✅ Validator EC2 module: present and enabled  
- ✅ RPC Proxy EC2 module: present and enabled
- ✅ Vault server module: present and enabled
- ❌ PostgreSQL module: **DISABLED (commented out)** — correct decision (not needed)
- ❌ Redis module: **DISABLED (commented out)** — **WRONG** (needed in production)
- ❌ MongoDB module: **DISABLED (commented out)** — **WRONG** (needed, using self-managed instead)

### AWS Provider v6.0 Compatibility Issues

The modules use deprecated argument names from older AWS provider versions:

**redis-sentinel/main.tf**:
- Line 59: `replication_group_description` — **deprecated** in AWS provider v6.0+
- **Fix**: Rename to `description`

**postgres-stateful/main.tf**:
- Line 90: `preferred_backup_window` — **deprecated** in AWS provider v6.0+
- Line 91: `preferred_maintenance_window` — **deprecated** in AWS provider v6.0+
- Line 92: `final_snapshot_identifier_prefix` — **deprecated** in AWS provider v6.0+
- **Fix**: These are now under `backup_window`, `maintenance_window`, and structured differently in v6.0

### MongoDB Architecture

Current approved design uses **self-managed MongoDB** (not DocumentDB):
- EC2 instance(s) provisioned for MongoDB
- Persistent EBS volumes for data storage
- KMS encryption for data at rest
- Security group controlling access from backend
- **NOT currently provisioned** because module is commented out

## CORRECTIVE ACTIONS

### Action 1: Remove PostgreSQL Completely
- Delete `modules/postgres-stateful/` directory (module not needed)
- Remove postgres-stateful from data-services.tf (already commented)
- Remove postgres reference from variables.tf if present
- Remove from outputs.tf references

**Rationale**: PostgreSQL is not used by the backend. Only the optional Explorer service uses it, and Explorer can be optionally deployed separately if needed.

### Action 2: Re-enable and Fix Redis Module
The redis-sentinel module needs two fixes:
1. **AWS provider compatibility**: Rename `replication_group_description` → `description`
2. **Re-enable in data-services.tf**: Uncomment the module block

**Rationale**: Redis is explicitly required in production for BullMQ, faucet cooldowns, and shared auth cache state. Backend refuses to start without it in production.

### Action 3: Implement Self-Managed MongoDB
Either:
- Option A: Create a new module for self-managed MongoDB (EC2 + EBS + MongoDB service)
- Option B: Use backend EC2 to run MongoDB alongside the backend app
- Option C: Use AWS DocumentDB (managed, but was explicitly rejected in favor of self-managed)

**Current approach**: Commented mongo-replica module suggests self-managed approach was planned. Need to implement properly.

### Action 4: Terraform Plan Diagnosis
After modules are fixed:
1. Run diagnostic plan with `-refresh=false` to isolate AWS API latency
2. If still hangs, use `TF_LOG=INFO` to identify exact resource causing delay
3. Most likely culprits: vault_server module querying AWS Secrets Manager, or external data sources

## APPROVED PRODUCTION ARCHITECTURE (FINAL STATE)

After fixes, Terraform should provision:

### Compute Tier
- **Backend EC2**: t3.large (docker-compose with backend app)
- **Validator EC2**: t3.xlarge (dedicated blockchain validator, private RPC/REST)
- **RPC Proxy EC2**: t3.medium (public RPC/REST gateway, routes to validator)

### Data Tier
- **MongoDB**: Self-managed on EC2 or separate instances
  - 3-node replica set for HA (or single node for dev)
  - Persistent EBS volumes (100GB with auto-scaling)
  - KMS encryption at rest
  - Security group: backend access only
- **Redis**: Managed via ElastiCache
  - Multi-AZ replication group (3+ nodes)
  - Automatic failover enabled
  - KMS encryption at rest and in transit
  - Security group: backend access only
- **Vault**: Self-managed on EC2
  - File storage backend
  - KMS-sealed auto-unseal
  - Integration for secret management

### Network Tier
- **NLB** (Network Load Balancer): Public RPC/REST endpoints
  - TLS termination (ACM certificate)
  - Routes to RPC Proxy (private)
- **Route53**: DNS records
  - app.domain.com → Backend
  - api.domain.com → Backend  
  - rpc.domain.com → NLB → RPC Proxy
  - rest.domain.com → NLB → RPC Proxy

### Security
- 6 Security groups with least-privilege ingress/egress
- IAM roles and instance profiles
- KMS encryption for EBS, RDS (if any), ElastiCache

## VALIDATION PLAN

1. **After fixes**: `terraform fmt -recursive && terraform validate` (must exit 0)
2. **Run diagnostic plan**: `terraform plan -refresh=false -input=false -parallelism=1 -out=/tmp/diagnostic.tfplan`
3. **Confirm plan output**:
   - No "Resource will be destroyed" for mongo/redis
   - Backend/Validator/RPC-Proxy EC2 instances present
   - MongoDB persistent storage configured
   - Redis replication group configured
   - Vault instance present
   - Security groups: 6 total
   - NLB present
   - Route53 records present
   - No PostgreSQL resources

4. **Final plan**: `terraform plan -input=false -no-color -out=tfplan`
5. **Ready for review**: User approval before any `terraform apply`

## TIMELINE

- **Immediate** (now): Disable postgres, fix redis module, re-enable in data-services.tf
- **Next**: Run diagnostic plan, identify timeout cause
- **Then**: Implement self-managed MongoDB (either create new module or adapt existing approach)
- **Final**: Complete plan, ready for review and user approval

---

## Files to Modify

1. `infra/terraform/modules/redis-sentinel/main.tf` — Fix `replication_group_description` → `description`
2. `infra/terraform/data-services.tf` — Re-enable redis_sentinel, remove postgres_stateful commented block
3. `infra/terraform/modules/postgres-stateful/` — Delete entire directory (or keep if needed for future Explorer deployment)
4. `infra/terraform/variables.tf` — Remove postgres-specific variables if present
5. `infra/terraform/outputs.tf` — Remove postgres_stateful references (if commented, can leave)
6. MongoDB implementation — TBD after these fixes

## Next Immediate Step

Run: `terraform plan -refresh=false -input=false -parallelism=1 -out=/tmp/diagnostic.tfplan`

If it completes, report the plan summary (Plan: X to add, Y to change, Z to destroy).  
If it hangs, run with `TF_LOG=INFO` and identify the exact resource causing delay.
