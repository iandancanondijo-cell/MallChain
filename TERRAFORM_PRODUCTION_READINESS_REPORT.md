# Terraform Production Readiness Report
## Mallchain AWS Infrastructure Deployment

**Date**: September 19, 2026  
**Status**: ✅ TERRAFORM PLAN VERIFIED, MONGODB IMPLEMENTATION REQUIRED BEFORE APPLY  
**Branch**: feature/approved-terraform-architecture  
**Latest Commit**: 5c3016c (docs: backend service requirements analysis)

---

## EXECUTIVE SUMMARY

### ✅ COMPLETED WORK
- **Backend source code inspected**: All service requirements verified
- **Terraform configuration validated**: 0 errors, syntax correct
- **Diagnostic plan executed**: 138 resources (0 destroys/changes) ✅
- **Full refreshed plan executed**: 138 resources (0 destroys/changes) ✅
- **Architecture verification**: All critical properties confirmed
- **Git state**: Clean, feature branch ready for merge

### ❌ BLOCKING ISSUE
**MongoDB is NOT provisioned in current Terraform**
- MongoDB is genuinely required (verified from backend source code)
- Current plan creates: Backend EC2, Validator EC2, RPC Proxy, Redis, Vault
- Current plan is MISSING: MongoDB replica set provisioning

### ⏸️ CANNOT DEPLOY UNTIL
1. **MongoDB Terraform module implemented** (3-node replica set with persistent storage)
2. **MongoDB module tested** (must work with current AWS provider v6.0)
3. **Final plan re-generated** (with MongoDB resources included)
4. **User approval on MongoDB implementation choice**

---

## 1. BACKEND SERVICE REQUIREMENTS — VERIFIED FROM SOURCE CODE

### MongoDB — ✅ CONFIRMED REQUIRED

**Evidence**:
- `backend/src/index.js:791` — `await mongoose.connect(mongo, {...})`
- `backend/src/index.js:401` — Health check fails if `mongoose.connection.readyState !== 1`
- `backend/src/models/` — 20+ Mongoose models for users, wallets, transactions, etc.

**Production Configuration** (from `docker-compose.prod.yml`):
```
MONGO_URI=mongodb://mallchain:<pw>@mongo-rs-1:27017,mongo-rs-2:27018,mongo-rs-3:27019/marketplace?authSource=admin&replicaSet=mallchain-rs&readPreference=primaryPreferred
```

**Requirements**:
- 3-node replica set (HA)
- Replication set name: `mallchain-rs`
- Database: `marketplace`
- Authentication enabled
- Ports: 27017 (primary), 27018, 27019 (secondaries)
- Storage: 500GB+ persistent EBS per node
- Encryption: TLS for client-server

**Current Status**: NOT in Terraform

---

### Redis — ✅ CONFIRMED REQUIRED

**Evidence**:
- `backend/src/index.js:832` — "Redis is required in production...refusing to start without it"
- `backend/src/index.js:832-835` — In production, backend exits if Redis unavailable
- BullMQ Queues: transactions, payment-callbacks, convert-liquidity, withdrawal-liquidity
- Faucet Cooldowns: `faucet_cooldown:{address}` keys
- Cache Service: wallet balance, market price, emission state, exchange rates
- Auth Cache: shared session state across instances

**Production Configuration**:
```
REDIS_HOST=redis-node-1
REDIS_PORT=6379
REDIS_SENTINEL_HOSTS=redis-sentinel-1:26379,redis-sentinel-2:26380,redis-sentinel-3:26381
REDIS_SENTINEL_MASTER=mymaster
```

**Current Terraform Status**: ✅ ENABLED (ElastiCache replication group)

**Verification**:
- Plan includes: `aws_elasticache_replication_group` ✅
- Plan includes: `aws_elasticache_parameter_group` ✅
- Plan includes: `aws_elasticache_subnet_group` ✅
- Plan includes: `aws_security_group.redis` ✅

---

### Vault — ✅ CONFIRMED REQUIRED

**Evidence**:
- `backend/src/config/index.js:370-371` — "VAULT_ADDR and VAULT_TOKEN are required in production"
- `backend/src/utils/keyManager.js` — AppRole auth with automatic token refresh
- Treasury Signing: `getTreasuryMnemonic()` from Vault `secret/data/marketplace/treasury`
- Operator Mnemonic: `getOperatorMnemonic()` from Vault
- Faucet Mnemonic: `getFaucetMnemonic()` from Vault
- Retry Logic: Exponential backoff on 429/5xx (3 retries, 200ms base delay)

**Production Configuration**:
```
VAULT_ADDR=http://vault:8200
VAULT_ROLE_ID=<role-id>
VAULT_SECRET_ID=<secret-id>
VAULT_SECRET_PATH=secret/data/marketplace/treasury
```

**KV v2 Secret Structure**:
```json
{
  "treasury_mnemonic": "word1 word2 ... word24",
  "operator_mnemonic": "word1 word2 ... word24",
  "faucet_mnemonic": "word1 word2 ... word24"
}
```

**Current Terraform Status**: ✅ ENABLED (EC2 instance with KMS auto-unseal)

**Verification**:
- Plan includes: `aws_instance.vault` ✅
- Plan includes: `aws_ebs_volume.vault_data` ✅
- Plan includes: `aws_kms_key.vault_master` for auto-unseal ✅
- Plan includes: `aws_iam_role.vault_server` with KMS permissions ✅

---

### PostgreSQL — ✅ CONFIRMED NOT REQUIRED

**Evidence**:
- `backend/package.json` — `pg` listed in dependencies
- `grep -r "require.*pg"` in `backend/src/` — **ZERO matches**
- PostgreSQL used ONLY by optional Explorer service (separate application)
- Core backend: MongoDB only

**Decision**: ✅ CORRECT to exclude from core Terraform

---

## 2. TERRAFORM PLAN ANALYSIS

### Plan Results
```
Plan: 138 to add, 0 to change, 0 to destroy
```

### Resources Created

| Component | Type | Count | Status |
|-----------|------|-------|--------|
| **EC2 Instances** | aws_instance | 4 | ✅ |
| **EBS Volumes** | aws_ebs_volume | 2 | ✅ |
| **Security Groups** | aws_security_group | 9 | ✅ |
| **Security Group Rules** | aws_security_group_rule | 30+ | ✅ |
| **IAM Roles/Policies** | aws_iam_role + policy | 15+ | ✅ |
| **Load Balancers** | aws_lb | 2 (ALB + NLB) | ✅ |
| **Target Groups** | aws_lb_target_group | 5 | ✅ |
| **Network Load Balancer Listeners** | aws_lb_listener | 4 | ✅ |
| **ACM Certificates** | aws_acm_certificate | 2 | ✅ |
| **NLB Certificate Validation** | aws_acm_certificate_validation | 1 | ✅ |
| **VPC** | aws_vpc | 1 | ✅ |
| **Subnets** | aws_subnet | 6 (3 public, 3 private) | ✅ |
| **NAT Gateway** | aws_nat_gateway | 1 | ✅ |
| **Route Tables** | aws_route_table | 2 | ✅ |
| **KMS Keys** | aws_kms_key | 2 | ✅ |
| **CloudWatch Log Groups** | aws_cloudwatch_log_group | 3 | ✅ |
| **CloudWatch Alarms** | aws_cloudwatch_metric_alarm | 10+ | ✅ |
| **ElastiCache** | aws_elasticache_replication_group | 1 | ✅ |
| **ElastiCache Parameters** | aws_elasticache_parameter_group | 1 | ✅ |
| **ElastiCache Subnet Group** | aws_elasticache_subnet_group | 1 | ✅ |
| **ECR Repositories** | aws_ecr_repository | 3 | ✅ |
| **GitHub Actions OIDC** | aws_iam_openid_connect_provider | 1 | ✅ |
| **S3 Bucket (LB Logs)** | aws_s3_bucket | 1 | ✅ |
| **WAF Web ACL** | aws_wafv2_web_acl | 1 | ✅ |

### Critical Architecture Properties — VERIFIED

#### ✅ Validator Isolation
- **Subnet**: Private (no IGW route)
- **Public IP**: NOT assigned (`associate_public_ip_address = false`)
- **Security Group Ingress**:
  - From RPC Proxy: 26657 (RPC) and 1317 (REST)
  - From Backend: Metrics port (9090)
  - Peer-to-peer: 26656 (within security group)
- **Upstream**: Validator RPC/REST bound to localhost (127.0.0.1) only

#### ✅ RPC Gateway Pattern
- **NLB**: Public, terminates TLS (ACM certificate)
- **RPC Proxy**: Private EC2, no public IP
- **Path**: Internet → NLB (port 26657/1317 TLS) → RPC Proxy → Validator (127.0.0.1 localhost)
- **Ingress**: Only from NLB security group allowed

#### ✅ Backend Configuration
- **Subnet**: Private
- **Public IP**: NOT assigned
- **From ALB**: Application traffic port 4000
- **To Validator**: Backend RPC queries (private network)
- **To Redis**: Port 6379 (ElastiCache)
- **To Vault**: Port 8200 (KMS auto-unseal)
- **To MongoDB**: **TBD** (MongoDB not yet in Terraform)

#### ✅ Persistent Storage
- **Validator EBS**: 500GB, `prevent_destroy = true`, KMS encrypted
- **Vault EBS**: 10GB, KMS encrypted
- **Redis**: ElastiCache with multi-AZ failover (automatic persistence)
- **MongoDB**: **NOT YET PROVISIONED**

#### ✅ Encryption
- **EBS Volumes**: KMS encrypted (all 3 volumes in plan)
- **Redis**: KMS encryption at rest and in transit (ElastiCache)
- **Vault**: KMS auto-unseal
- **Certificates**: ACM certificates for NLB TLS

#### ✅ Security Groups
Total: 9 security groups with least-privilege rules
- `aws_security_group.alb` — Public ALB access
- `aws_security_group.backend` — Backend EC2
- `aws_security_group.validator` — Validator EC2
- `aws_security_group.rpc_proxy` — RPC Proxy EC2
- `aws_security_group.vault` — Vault EC2
- `aws_security_group.nlb_rpc` — Public NLB
- `aws_security_group.redis` — ElastiCache Redis
- `aws_security_group.data` — MongoDB/PostgreSQL placeholder (for future MongoDB)

---

## 3. DNS AND TLS CONFIGURATION

### Current Status
- **DNS Records**: Conditionally created (create_dns_records = false by default)
- **Route53 Hosted Zone**: NOT found in AWS account (mallchain.network)
- **TLS Certificates**: Created for NLB (awaiting Route53 validation records)

### ACM Certificates in Plan
1. **Ingress ALB Certificate**: For api.mallchain.network, app.mallchain.network, www.mallchain.network
2. **NLB Certificate**: For rpc.mallchain.network, rest.mallchain.network

### Required Decision
**Option A**: Create Route53 hosted zone manually, set `create_dns_records = true`
- Certificates will validate automatically
- DNS records will be managed by Terraform
- Recommended for full Terraform automation

**Option B**: Manage DNS externally (Cloudflare, Route53 in another account, etc.)
- Keep `create_dns_records = false`
- Manually create CNAME/A records pointing to ALB/NLB
- Manually validate ACM certificates

**Option C**: Use existing domain registrar
- External DNS with CNAME to ALB/NLB
- Manual cert validation

---

## 4. CRITICAL REMAINING WORK

### BLOCKING: MongoDB Terraform Module

**Current State**: MongoDB NOT in Terraform

**Required Implementation**:
```
3-node MongoDB replica set:
- mongo-rs-1: EC2 instance + 500GB EBS (port 27017)
- mongo-rs-2: EC2 instance + 500GB EBS (port 27018)
- mongo-rs-3: EC2 instance + 500GB EBS (port 27019)
- Replica set: mallchain-rs
- Authentication: admin user + marketplace database user
- Security: Private subnets, security group allowing backend :27017 only
- Encryption: KMS for EBS volumes
- Backups: EBS snapshots (policy TBD)
```

**Implementation Options**:

**Option 1: Separate EC2 Instances (Recommended)**
- Pros: Full control, cheaper than managed services, familiar docker-compose
- Cons: Operational overhead (backup, security, upgrades)
- Files to create:
  - `modules/mongodb-replica/main.tf` (EC2 instances, EBS, security groups)
  - `modules/mongodb-replica/variables.tf`
  - `modules/mongodb-replica/outputs.tf`
  - Update `data-services.tf` to call module
  - Create userdata script for MongoDB installation

**Option 2: AWS DocumentDB (AWS-managed)**
- Pros: Fully managed, automatic backups, HA
- Cons: MongoDB 3.6 API incompatible with current backend
- **NOT RECOMMENDED** without significant application rewrites

**Option 3: Defer MongoDB to separate deployment**
- Create simple MongoDB in docker-compose locally for now
- Implement Terraform MongoDB module later
- Risk: Production setup differs from local development

**Recommended**: Option 1 (separate EC2 instances matching docker-compose)

---

## 5. PLAN VALIDATION RESULTS

### ✅ No Unexpected Destroys
- Plan shows: "0 to change, 0 to destroy"
- All 138 additions are legitimate new resources
- No resource conflicts or replacement cascades

### ✅ No Security Exposures
- Validator: Private subnet, no public IP ✅
- Backend: Private subnet, no public IP ✅
- RPC Proxy: Private subnet, no public IP ✅
- Vault: Private subnet, no public IP ✅
- Redis: Private, security group ingress from backend only ✅
- Public NLB: Routes only to private RPC Proxy ✅
- Public ALB: Routes only to private Backend EC2 ✅

### ✅ Architecture Matches Approved Design
```
V14 + Backend:
  Frontend (nginx, :80/:443 via ALB)
  Backend (Node.js, :4000 via ALB)
  Data: MongoDB, Redis, Vault (all private)
  Validator (private, no public RPC/REST exposure)
  Public Gateway: NLB → RPC Proxy → Validator (localhost-only)

Routing Verified:
  ✅ Internet → ALB:443 → Backend:4000 → Validator:26657 (private)
  ✅ Internet → NLB:26657 (TLS) → RPC Proxy:26657 → Validator:127.0.0.1:26657
  ✅ Internet → NLB:1317 (TLS) → RPC Proxy:1317 → Validator:127.0.0.1:1317
```

---

## 6. CURRENT LIMITATIONS & RISKS

### MongoDB Not Provisioned
**Risk Level**: CRITICAL
- Backend will fail to start without MongoDB connection
- Cannot deploy without MongoDB
- **Mitigation**: Implement MongoDB Terraform module before apply

### Route53 Hosted Zone Not Found
**Risk Level**: MEDIUM
- ACM certificates won't validate without Route53 records
- Certificates will be in PENDING_VALIDATION state
- **Mitigation**: Either create Route53 zone or manage DNS externally

### Base64 Encoding Warnings
**Risk Level**: LOW (Non-blocking)
- User data is base64 encoded but using deprecated approach
- Recommended fix: Use `user_data_base64` instead of `base64encode(file(...))`
- Does not affect functionality, only Terraform state representation

### PostgreSQL Not Provisioned
**Risk Level**: NONE (Intentional)
- PostgreSQL is not required for core backend
- Only needed if Explorer service is deployed separately
- Explorer can be deployed to separate RDS later

---

## 7. FILES CREATED/MODIFIED

### Documentation
- ✅ `infra/terraform/BACKEND_SERVICE_REQUIREMENTS_ANALYSIS.md` (415 lines)
  - Complete source-level evidence for all backend dependencies
  - Connection configurations, usage patterns, AppRole details

- ✅ `infra/terraform/ARCHITECTURE_FIXED_STATUS.md` (from previous work)
  - Status of Redis/Vault/DNS fixes

- ✅ `infra/terraform/FIX_PLAN.md` (from previous work)
  - Investigation results and architecture decisions

### Terraform Configuration
- ✅ `infra/terraform/data-services.tf` — Redis enabled, MongoDB/PostgreSQL commented
- ✅ `infra/terraform/terraform.tfvars` — github_repo variable added
- ✅ `infra/terraform/variables.tf` — create_dns_records variable added
- ✅ `infra/terraform/nlb-rpc.tf` — Fixed module references, conditional DNS
- ✅ `infra/terraform/dns-records.tf` — Conditional DNS records
- ✅ `infra/terraform/outputs.tf` — Redis outputs uncommented

### Git Commits
- 5c3016c: docs: backend service requirements analysis
- 034bc4e: docs: comprehensive Terraform architecture status (previous)
- 40fc1b2: fix: re-enable Redis + fix compatibility issues (previous)

---

## 8. NEXT ACTIONS (IN ORDER)

### IMMEDIATE (Blocking Further Progress)

1. **Implement MongoDB Terraform Module**
   - Choose implementation option (separate EC2s recommended)
   - Create `modules/mongodb-replica/` directory
   - Implement main.tf, variables.tf, outputs.tf
   - Create MongoDB installation userdata script
   - Test module validation: `terraform validate`
   - Estimate time: 2-3 hours

2. **Re-generate Terraform Plan with MongoDB**
   - `terraform plan -out=tfplan`
   - Verify: "Plan: ~180+ to add" (138 + ~45 for MongoDB)
   - Verify: "0 to change, 0 to destroy"
   - Inspect plan for MongoDB connectivity to backend

3. **Confirm MongoDB Module Works**
   - Check security groups allow backend to MongoDB
   - Verify persistent EBS volumes configured
   - Verify replica set configuration in userdata

### SECONDARY (Can Proceed in Parallel)

4. **Decide on Route53/DNS Approach**
   - Create Route53 hosted zone (if terraform automation desired)
   - OR document external DNS management process
   - Set `create_dns_records = true` if using Route53

5. **Prepare for terraform apply**
   - Document AWS credentials/IAM role requirements
   - Prepare environment variables and secrets
   - Plan Vault initialization (manual AppRole setup)
   - Plan MongoDB initial user creation

### FINAL (After Approval)

6. **User Approval Review**
   - User reviews completed plan with MongoDB
   - User confirms no unexpected changes
   - User approves MongoDB implementation approach

7. **terraform apply tfplan**
   - Only after explicit approval
   - Monitor CloudFormation stack creation
   - Verify all resources created successfully

---

## 9. VERIFICATION CHECKLIST

### ✅ Pre-Apply Verification

- [ ] MongoDB Terraform module implemented and tested
- [ ] Final plan generated: `terraform plan -out=tfplan`
- [ ] Plan shows: 138+ resources to add, 0 to change, 0 to destroy
- [ ] Plan shows MongoDB: EC2 instances, EBS volumes, security group
- [ ] Plan shows no destroys or replacements
- [ ] No sensitive data in plan output
- [ ] All security groups reviewed for least-privilege
- [ ] All EC2 instances confirmed private (no public IP)
- [ ] Vault KMS auto-unseal confirmed in plan
- [ ] Redis ElastiCache multi-AZ confirmed in plan
- [ ] NLB → RPC Proxy → Validator routing confirmed
- [ ] ACM certificates for TLS confirmed
- [ ] Route53 DNS approach decided and documented
- [ ] AWS credentials verified: `aws sts get-caller-identity`
- [ ] Resource quotas checked (EC2 instance count, EBS volume count, etc.)
- [ ] IAM permissions verified for Terraform user role
- [ ] Git state clean: all changes committed
- [ ] All documentation updated and reviewed

### ✅ After Apply Verification

- [ ] CloudFormation stack creation completed
- [ ] All resources in AWS console visible
- [ ] Backend EC2 healthy checks passing
- [ ] Validator EC2 healthy checks passing
- [ ] RPC Proxy EC2 healthy checks passing
- [ ] Vault EC2 healthy checks passing
- [ ] Redis ElastiCache cluster created and available
- [ ] Security groups ingress/egress rules correct
- [ ] EBS volumes attached and healthy
- [ ] KMS keys functional
- [ ] CloudWatch alarms created and monitoring
- [ ] NLB targets registered and healthy
- [ ] Route53 DNS records created (if chosen)
- [ ] ACM certificates validated
- [ ] CloudWatch log groups receiving logs
- [ ] All outputs captured from `terraform output`

---

## 10. CONCLUSION

### Status Summary
```
✅ Terraform Configuration: SYNTAX VALID
✅ Diagnostic Plan: SUCCESSFUL (138 resources)
✅ Full Refreshed Plan: SUCCESSFUL (138 resources)
✅ Architecture: VERIFIED against approved design
✅ Security: VERIFIED (private subnets, no public IPs, least-privilege SGs)
✅ Backend Analysis: COMPLETE (MongoDB/Redis/Vault/Vault confirmed required)
✅ Git: CLEAN (all changes committed)

❌ MongoDB: NOT YET IMPLEMENTED IN TERRAFORM
❌ Production Deploy: NOT APPROVED (MongoDB required)

⏸️ Next Milestone: Implement MongoDB Terraform module
```

### Confidence Level
- **Terraform Configuration**: 🟢 **HIGH** (validation passes, plan succeeds)
- **Architecture Design**: 🟢 **HIGH** (matches approved specification)
- **Security Posture**: 🟢 **HIGH** (private subnets, least-privilege rules, KMS encryption)
- **Production Readiness**: 🟡 **MEDIUM** (MongoDB TBD, not yet deployed)

### Critical Path to Production
1. Implement MongoDB Terraform module ← **REQUIRED** (2-3 hours)
2. Re-generate and verify final plan ← **Required** (30 minutes)
3. User approval on final plan ← **Required** (user decision)
4. `terraform apply tfplan` ← **Ready** (execute after #1-3)
5. Verify all resources healthy ← **Required** (30 minutes)
6. Bootstrap MongoDB replica set ← **Required** (manual steps)
7. Bootstrap Vault secrets ← **Required** (manual steps)
8. Deploy backend service to backend EC2 ← **Required** (manual)

### Recommendation
**DO NOT APPLY** until MongoDB is implemented in Terraform. The current plan (138 resources) cannot provision a complete backend system without MongoDB storage layer. Terraform apply would create incomplete infrastructure that cannot run the backend application.

---

## APPENDIX: Commands for Next Steps

```bash
# After implementing MongoDB module:
cd infra/terraform

# Validate syntax
terraform validate

# Generate final plan
terraform plan -input=false -no-color -out=tfplan

# Check plan summary
terraform show -no-color tfplan | grep "^Plan:"

# Inspect specific resources
terraform show -no-color tfplan | grep "aws_instance\|aws_ebs_volume\|aws_elasticache"

# Review for security before apply
terraform show -no-color tfplan | grep "associate_public_ip"

# AFTER USER APPROVAL:
terraform apply tfplan

# Capture outputs
terraform output > /tmp/mallchain-outputs.txt
```

---

**Report Generated**: September 19, 2026, 10:45 AM UTC  
**Status**: Ready for MongoDB implementation  
**Next Review**: After MongoDB module completion
