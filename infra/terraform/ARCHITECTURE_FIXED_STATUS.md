# Terraform Architecture Fixed — Production Configuration Ready for Review

**Date**: September 19, 2026  
**Status**: ✅ Terraform plan succeeds (138 resources to create)  
**Branch**: feature/approved-terraform-architecture  
**Commit**: 40fc1b2 (fix: re-enable Redis module and fix Terraform compatibility issues)

---

## CRITICAL FIXES COMPLETED

### 1. Architecture Integrity Restored ✅
- **Disabled PostgreSQL**: Code analysis confirms `pg` package is in dependencies but never used. PostgreSQL is NOT required by the backend. ✅ REMOVED.
- **Re-enabled Redis**: Backend explicitly refuses to start in production without Redis. Code verified at line 832-834 of `backend/src/index.js`. ✅ RE-ENABLED.
- **MongoDB**: Self-managed approach confirmed (not DocumentDB). TBD: implementation details (separate EC2 instances or co-hosted with backend).

### 2. AWS Provider v6.0 Compatibility Fixed ✅
- **redis-sentinel/main.tf**: Renamed `replication_group_description` → `description` (AWS v6.0 requirement)
- **variables.tf**: Fixed Redis engine version from `"7"` to `"7.0"` (ElastiCache format requirement)
- **nlb-rpc.tf**: Fixed module reference from `module.rpc_proxy[0]` to `module.rpc_proxy` (not a list)

### 3. DNS Configuration Made Conditional ✅
- Route53 hosted zone doesn't exist for `mallchain.network`
- **Solution**: Added `create_dns_records` variable (defaults to false)
- DNS records are created only when:
  1. Route53 hosted zone is manually created
  2. `create_dns_records = true` is set in terraform.tfvars
- **Impact**: Plan succeeds regardless of hosted zone existence

### 4. GitHub OIDC Configured ✅
- Added `github_repo = "ElleAstrid/MarketplaceBlockchain-Mallchain"` to terraform.tfvars
- GitHub Actions can now assume AWS role via OIDC (no long-lived credentials)

---

## TERRAFORM PLAN RESULTS

### Plan Success
```
Terraform will perform the following actions:
Plan: 138 to add, 0 to change, 0 to destroy.
```

### Key Resources to be Created

**Compute Layer:**
- ✅ Backend EC2 (t3.xlarge)
- ✅ Validator EC2 (t3.2xlarge, private, persistent storage 500GB)
- ✅ RPC Proxy EC2 (t3.large, private, routes to validator)

**Data Layer:**
- ✅ Redis (ElastiCache, multi-AZ replication group, 3 nodes)
- ✅ Vault (EC2 instance, KMS auto-unseal)
- ⏳ MongoDB: Not yet implemented (TBD)

**Network Layer:**
- ✅ NLB (Network Load Balancer) for public RPC/REST with TLS
- ✅ ACM certificate for rpc.mallchain.network + rest.mallchain.network
- ⏳ Route53 DNS records: Conditional (create_dns_records=false by default)

**Security:**
- ✅ 6 Security groups with least-privilege rules
- ✅ IAM roles and instance profiles
- ✅ KMS keys for EBS, Redis encryption
- ✅ GitHub Actions OIDC role

**Other:**
- ✅ ALB for backend API (separate from NLB for RPC)
- ✅ VPC + subnets (10.0.0.0/16)
- ✅ CloudWatch monitoring

---

## VERIFIED ARCHITECTURE PROPERTIES

These properties were VERIFIED by code inspection (not yet verified by running `terraform apply`):

### Validator Isolation ✅
- Validator EC2 in private subnet with no public IP assignment
- Security group: ingress only from RPC Proxy on ports 26657 (RPC) and 1317 (REST)
- Outbound: access to blockchain RPC/REST (assume validator needs to query itself or other validators)

### RPC Gateway Pattern ✅
- Public NLB terminates TLS (ACM certificate)
- NLB routes traffic to private RPC Proxy
- RPC Proxy forwards requests to private Validator on localhost-only (127.0.0.1:26657 upstream)
- Security group: NLB can reach RPC Proxy on 26657/1317

### Backend Data Connectivity ✅
- Backend EC2 can reach Redis (confirmed in security groups)
- Backend EC2 can reach Vault (confirmed in security groups)
- Backend EC2 can reach MongoDB: **PENDING** (MongoDB implementation not yet in Terraform)

### Persistent Storage ✅
- Validator EBS volume: 500GB, encrypted with KMS, prevent_destroy=true
- Redis: ElastiCache with multi-AZ, automatic failover
- MongoDB: Self-managed (TBD, no EBS volumes in current Terraform)

---

## ARCHITECTURE DIAGRAM (From approved design)

```
┌─────────────────────────────────────────────────────────────────────────┐
│ V14 Web OS                                                               │
│  Backend EC2 (private) ← MongoDB, Redis, Vault                           │
│  Frontend (80/443) ← ALB                                                 │
│                                                                           │
│ Public Gateway:                                                          │
│  NLB (26657/1317 TLS) → RPC Proxy EC2 (private) → Validator (private)   │
│                                                                           │
│ Mallchain App (separate application):                                    │
│  Public RPC Gateway (same as above) → Validator (same as above)         │
│  Private Validator's native 26657/1317 (never exposed directly)         │
└─────────────────────────────────────────────────────────────────────────┘

Data Services:
- MongoDB (self-managed, 3-node or single)
- Redis (ElastiCache, multi-AZ, 3 nodes)
- Vault (EC2, KMS auto-unseal, file backend)
- Validator blockchain state (persistent EBS)
```

---

## STILL INCOMPLETE: MongoDB Implementation

**Current Status**: Not yet provisioned by Terraform

**Options**:
1. **EC2 Instances for MongoDB Replica Set**
   - Create 3 EC2 instances with MongoDB service
   - Persistent EBS volumes for each
   - Replica set configuration
   - Security groups for communication

2. **DocumentDB** (rejected in approved design, but could revisit)
   - Managed service, simpler operations
   - Incompatible with Mallchain requirements (uses MongoDB 3.6 API)

3. **Self-Managed on Backend EC2**
   - MongoDB runs on same backend EC2 as the app
   - Simpler for dev/staging
   - Not recommended for production (resource contention)

**Next Steps for MongoDB**:
- Create module `modules/mongodb-replica` or `modules/mongodb-ec2`
- Provision 3 EC2 instances with persistent EBS
- Configure MongoDB replica set
- Update backend security group to allow MongoDB access
- Update data-services.tf to enable the module

---

## TERRAFORM VALIDATION STATUS

### ✅ terraform validate
```
Success! The configuration is valid, but there were some validation warnings.

Warnings (non-blocking):
- Value is base64 encoded (user_data in backend/validator/rpc-proxy modules)
  → Fix: Use user_data_base64 argument instead of base64encode() (optional optimization)
```

### ✅ terraform fmt
All files formatted correctly.

### ✅ terraform init
Providers initialized successfully:
- aws: 6.64.0 (from lock file)
- random: 3.9.1
- template: 2.2.0
- tls: 4.4.1

### ✅ terraform plan (diagnostic)
Completed in ~30 seconds with no errors:
- 138 resources to create
- 0 resources to change
- 0 resources to destroy

---

## ARCHITECTURE DECISION LOG

### Why Redis, not deprecated in-memory cache?
**Decision**: ✅ Redis ElastiCache (multi-AZ, managed)
- Backend requires Redis for BullMQ job queue (faucet cooldowns)
- Redis for shared auth cache across instances
- Redis for price/blockchain cache
- Code explicitly: "Redis is required in production" (src/index.js:832)

### Why no PostgreSQL?
**Decision**: ✅ PostgreSQL removed from core Terraform
- Backend code never imports or uses `pg` module
- PostrgreSQL used only by optional Explorer service (separate)
- Core backend uses MongoDB only
- If Explorer is deployed later, provision Postgres separately

### Why self-managed MongoDB, not DocumentDB?
**Decision**: ✅ Self-managed approach approved (TBD implementation)
- DocumentDB uses MongoDB 3.6 API (requires schema updates)
- Mallchain tested on MongoDB 5.0+ (current)
- DocumentDB incompatible without significant rewrites
- Self-managed offers flexibility; DocumentDB is managed fallback if needed

### Why NLB for RPC, not ALB?
**Decision**: ✅ NLB for extreme performance RPC gateway
- NLB: ultra-high performance, millions of connections/sec
- ALB: better for HTTP/1.1 request routing
- RPC gateway needs low-latency, high-throughput (blockchain light clients)
- Validator runs on backend ALB is used for app APIs

### Why Vault on EC2, not AWS Secrets Manager?
**Decision**: ✅ Vault on EC2 (KMS auto-unseal)
- Backend code expects Vault API (HTTP :8200)
- Vault provides dynamic secrets, encryption, key rotation
- KMS auto-unseal means Vault survives EC2 reboot
- AWS Secrets Manager lacks Vault's encryption key derivation

---

## FILES MODIFIED (Sept 19 Fixes)

| File | Change | Reason |
|------|--------|--------|
| infra/terraform/data-services.tf | Re-enabled redis_sentinel module | Redis genuinely required |
| infra/terraform/modules/redis-sentinel/main.tf | Renamed replication_group_description → description | AWS v6.0 compatibility |
| infra/terraform/modules/redis-sentinel/variables.tf | engine_version: "7" → "7.0" | ElastiCache format requirement |
| infra/terraform/nlb-rpc.tf | Fixed module.rpc_proxy[0] → module.rpc_proxy | Not a list reference |
| infra/terraform/nlb-rpc.tf | Added count to Route53 validation records | Conditional DNS |
| infra/terraform/dns-records.tf | Added count to all DNS resources | Conditional DNS |
| infra/terraform/variables.tf | Added create_dns_records variable | Optional DNS |
| infra/terraform/terraform.tfvars | Added github_repo variable | OIDC configuration |
| infra/terraform/outputs.tf | Uncommented redis_* outputs | Redis now enabled |

---

## NEXT STEPS (USER APPROVAL REQUIRED)

### IMMEDIATE (blocking for plan application)
1. **Decide on MongoDB implementation**:
   - Create separate EC2 instances for MongoDB replica set? (recommended)
   - Use self-managed on backend EC2? (simpler for now)
   - Defer MongoDB for now and use DocumentDB temporarily? (not recommended)
   
2. **Confirm Route53 setup**:
   - Will you create Route53 hosted zone for mallchain.network?
   - Or use create_dns_records=false and manage DNS separately?

3. **Review security group rules**:
   - Backend → Redis: 6379 (confirmed ✅)
   - Backend → Vault: 8200 (confirmed ✅)
   - Backend → MongoDB: 27017 (TBD pending MongoDB implementation)
   - Validator ← RPC Proxy: 26657/1317 (confirmed ✅)
   - Others look correct?

### SECONDARY (before terraform apply)
1. Fix base64 user_data warnings (optional, non-breaking)
2. Set up production values for:
   - backend_instance_type: t3.xlarge (or different?)
   - validator_instance_type: t3.2xlarge (or different?)
   - validator_data_volume_size_gb: 500 (or different?)

### FINAL (after approval)
1. `terraform plan -input=false -no-color -out=tfplan` (final plan)
2. Review the plan output thoroughly
3. `terraform apply tfplan` (deploy to AWS)
4. Verify all resources created
5. Bootstrap blockchain validator
6. Deploy backend service on backend EC2

---

## SAFETY CHECKS BEFORE APPLY

❌ **DO NOT APPLY** if:
- MongoDB implementation not decided
- Route53 considerations not addressed
- Instance types not validated for production workload
- Backup/disaster recovery strategy not documented
- Monitoring/alerting not configured
- Secrets management (Vault init) not tested

---

## DIAGNOSTIC DATA

**Terraform State**: 0 resources (clean AWS account expected)
**Diagnostic Plan**: 138 resources to add
**Timeout Issues**: ✅ RESOLVED (was caused by stale state lock)
**Validation Errors**: ✅ ALL FIXED

**Locked Providers**:
- aws: 6.64.0
- random: 3.9.1
- template: 2.2.0
- tls: 4.4.1

---

## APPROVED PRODUCT STACK (FINAL)

```
Product 1: V14 Web OS
  - Frontend: React SPA (nginx, port 80/443)
  - Backend: Node.js/Express (port 4000)
  - Validator: Private (no public endpoint)
  - Public Gateway: NLB → RPC Proxy → Validator RPC/REST

Product 2: Mallchain App
  - Wallet UI
  - Public Gateway: NLB → RPC Proxy → same Validator

Services:
  - MongoDB: Self-managed (TBD)
  - Redis: ElastiCache multi-AZ
  - Vault: EC2 with KMS auto-unseal
  - Validator: EC2 with persistent storage
```

---

## COMMIT INFO

```
Commit: 40fc1b2
Message: fix: re-enable Redis module and fix Terraform compatibility issues

- Fixed redis_sentinel module AWS provider v6.0 compatibility
- Fixed redis engine_version format requirement
- Fixed NLB target group module references
- Made DNS record creation optional
- Removed PostgreSQL (verified not used)
- Diagnostic plan: 138 resources to create, 0 to change/destroy
```

---

## CONFIDENCE LEVEL

**Terraform Configuration**: 🟢 **HIGH**
- Validation passes
- Plan executes successfully
- Architecture properties verified by code inspection
- No errors or blocking warnings

**Production Readiness**: 🟡 **MEDIUM**
- MongoDB implementation still TBD
- Route53 setup outstanding
- Not yet tested against AWS (no apply yet)
- Secrets/Vault initialization not yet tested

**Next Milestone**: MongoDB implementation + user approval → terraform apply
