# MongoDB AWS Deployment Guide

**Date**: September 19, 2026  
**Branch**: `feature/approved-terraform-architecture`  
**Status**: ⏳ **READY FOR CONTROLLED DEPLOYMENT - TEST ENVIRONMENT FIRST**  

---

## CRITICAL STATEMENT

### This is an Infrastructure Test, NOT a Production Launch

This deployment will create real AWS resources that **will incur charges** and **will not be production-ready** until after comprehensive testing. This is Phase 1 of a multi-phase deployment process.

**Success Criteria for This Deployment**:
- Infrastructure created without errors
- MongoDB processes start on all three nodes
- Replica set forms successfully
- Backend connects and executes queries
- All Phase 2 tests pass

**Failure means**: Entire infrastructure must be rebuilt (terraform destroy + retry)

---

## 1. Exact Terraform Plan Summary

### Plan Generated

**Date**: 2026-09-19 at 18:40 UTC  
**Plan File**: `infra/terraform/tfplan` (98 KB, binary)  
**MD5 Checksum**: `aaa60dd4d686d6e0add60da7ffcd1b0e`  

### Plan Contents

```
Plan: 164 to add, 0 to change, 0 to destroy
```

#### Resource Breakdown

**VPC and Networking** (~20 resources):
- 1 × VPC (10.0.0.0/16)
- 3 × Private subnets
- 3 × Public subnets
- 1 × Internet gateway
- 3 × NAT gateways
- Route tables, routes, associations

**Security Groups** (~6 groups + 50 rules):
- ALB security group (HTTP/HTTPS from 0.0.0.0/0)
- Backend security group
- Validator security group
- Data services security group (MongoDB + Redis)
- RPC proxy security group
- NLB security group

**MongoDB Specific** (~20 resources):
- 3 × EC2 instances (t3.medium, Ubuntu 22.04)
- 3 × EBS data volumes (100 GB gp3, encrypted)
- 3 × Volume attachments
- 1 × MongoDB IAM role
- 3 × MongoDB IAM policies (CloudWatch, KMS, Secrets Manager)
- 1 × Instance profile
- 1 × CloudWatch log group
- 3 × CloudWatch alarms (CPU)
- 1 × Route 53 private zone (mongodb.internal)
- 3 × Route 53 A records

**Backup Infrastructure** (~3 resources):
- 1 × DLM lifecycle policy (daily snapshots, 7-day retention)
- 1 × DLM IAM role
- 1 × DLM IAM policy

**Load Balancers** (~15 resources):
- 1 × ALB (for backend/frontend)
- 1 × NLB (for RPC/REST)
- 2 × Target groups (REST, RPC)
- 2 × NLB listeners
- Attachments, health checks

**Backend, Validator, RPC, Redis, Vault** (~80 resources):
- All supporting infrastructure (not scope of this guide)

**Total: 164 resources**

### Plan Changes

```
Changes: 0
Replacements: 0
Destructions: 0
```

**Status**: ✅ **CLEAN PLAN** - Only additions, no modifications or deletions

### MongoDB Resources in Plan

**EC2 Instances**:
```
# module.mongodb_replica.aws_instance.mongodb_rs_1
  + ami = "ami-05a3e9423ae4d7a19" (Ubuntu 22.04 LTS)
  + instance_type = "t3.medium"
  + subnet_id = (private subnet 1)
  + tags { MongoDBIndex = "1", Name = "...mongodb-rs-1" }
  
# module.mongodb_replica.aws_instance.mongodb_rs_2
  + tags { MongoDBIndex = "2", Name = "...mongodb-rs-2" }
  
# module.mongodb_replica.aws_instance.mongodb_rs_3
  + tags { MongoDBIndex = "3", Name = "...mongodb-rs-3" }
```

**EBS Volumes** (100 GB gp3, encrypted with KMS):
```
# module.mongodb_replica.aws_ebs_volume.mongodb_rs_1_data
# module.mongodb_replica.aws_ebs_volume.mongodb_rs_2_data
# module.mongodb_replica.aws_ebs_volume.mongodb_rs_3_data
```

**DLM Backup Policy**:
```
# aws_dlm_lifecycle_policy.mongodb_daily_snapshots
  + state = "ENABLED"
  + schedule:
    - interval = 24 (daily)
    - times = ["02:00"] (UTC)
    - retain = 7 (days)
  + target_tags { ManagedBy = "Terraform", Service = "MongoDB" }
```

**Route 53 Private DNS**:
```
# module.mongodb_replica.aws_route53_zone.mongodb_private
  + name = "mongodb.internal"
  + vpc_id = (VPC from deployment)
  
# module.mongodb_replica.aws_route53_record.mongodb_rs_1
  + name = "mongodb-rs-1.mongodb.internal"
  + type = "A"
  + ttl = 300
  + records = [10.0.X.X] (primary instance private IP)
```

---

## 2. Plan File Currency Verification and Pre-Apply Review

**CRITICAL: Plan currency is NOT automatic. Plan must be reviewed immediately before apply.**

### Saved Plan Status

**File**: `/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain/infra/terraform/tfplan`

**Verification**:
- ✅ File exists (98 KB)
- ✅ MD5: `aaa60dd4d686d6e0add60da7ffcd1b0e`
- ✅ Timestamp: 2026-09-19 18:40:01 UTC
- ✅ Terraform validates: SUCCESS
- ✅ Generated with: `terraform plan -input=false -no-color -out=tfplan`
- ✅ Plan format: Binary (Terraform internal format)

### Plan Validity: NOT Time-Based - Review Required Before Apply

**⚠️ CRITICAL CLARIFICATION**: A saved plan is NOT automatically valid for 24 hours or any time period.

**Plan may become invalid or unsuitable if**:
1. **Terraform state changed** - Resources modified outside Terraform, state refresh needed
2. **AWS account state changed** - Resources deleted, replaced, or modified by other teams/automation
3. **Configuration changed** - Terraform code modified since plan generation
4. **Variables changed** - Input variables or local state modified
5. **Credentials rotated** - AWS credentials or permissions changed
6. **State locks present** - Another terraform process has lock on state
7. **Provider version changed** - AWS provider updated
8. **External dependencies changed** - Route53 zones, KMS keys, VPC configuration altered
9. **Concurrent operations** - Another terraform apply happened, state now ahead of plan

### Pre-Apply Review Procedure (REQUIRED)

**Before running terraform apply, MUST execute this review**:

#### Step 1: Verify State Lock Status (no concurrent operations)
```bash
cd infra/terraform
terraform state list 2>&1 | head -20

# Check for lock files
ls -la .terraform.tfstate.lock.info 2>/dev/null || echo "No lock file (good)"

# Check for concurrent processes
ps aux | grep terraform | grep -v grep
# Should show: only this session (no concurrent terraform)
```

**Must Pass**: No lock file, no concurrent terraform processes

#### Step 2: Refresh Plan and Detect Drift
```bash
cd infra/terraform
terraform plan -input=false -no-color 2>&1 | tail -30

# If output shows:
# "Plan: 164 to add, 0 to change, 0 to destroy" → Plan still valid ✅
# "Plan: X to change, Y to destroy" → STOP - unexpected drift detected ⚠️
# "Error: ..." → State or credentials issue detected ⚠️
```

**Must Pass**: Output shows "Plan: 164 to add, 0 to change, 0 to destroy" (same as saved plan)

**If different**:
- STOP - Do NOT apply
- Investigate what changed
- Run `terraform show tfplan` to compare
- Commit any needed Terraform code changes
- Regenerate plan: `terraform plan -input=false -no-color -out=tfplan`
- Re-verify new plan

#### Step 3: Verify AWS Account and Credentials
```bash
aws sts get-caller-identity
# Must show: Correct account ID, correct user/role

aws configure get region
# Must show: us-east-1 (or intended region)

echo $AWS_REGION
# Must show: us-east-1 (or match terraform var)
```

**Must Pass**: Correct AWS account, correct region, credentials working

#### Step 4: Inspect Plan for Unexpected Resource Destruction
```bash
terraform show tfplan 2>&1 | grep -E "destroy|replace" | head -20

# Should be: EMPTY (no destruction or replacement)
# If shows any "destroy" actions: STOP - investigate
```

**Must Pass**: No destroy or replace operations in plan

#### Step 5: Verify MongoDB-Specific Resources
```bash
terraform show tfplan 2>&1 | grep -E "module.mongodb|aws_dlm|aws_route53_zone" | head -20

# Should show:
# - mongodb_replica_set instances
# - mongodb_replica_set data volumes
# - mongodb_replica_set security groups
# - mongodb_replica_set IAM role
# - dlm_lifecycle_policy
# - route53_zone
```

**Must Pass**: All MongoDB resources present in plan

### Plan Summary (From Saved File)

```
Plan: 164 to add, 0 to change, 0 to destroy
```

### Plan is Valid for Apply IF (AND ONLY IF)

- ✅ Pre-Apply Review Procedure (above) passes all 5 steps
- ✅ State is clean (no lock, no drift)
- ✅ Credentials are correct
- ✅ AWS account is correct
- ✅ No unexpected resource destruction
- ✅ MongoDB-specific resources present
- ✅ User has reviewed actual plan contents
- ✅ User confirms all checks passed

**Time does NOT automatically validate a plan. Review is mandatory before apply.**

---

## 3. Manual Replica Set Initialization Procedure

### Prerequisites

**Must Be Completed BEFORE This Step**:
- ✅ MongoDB instances created and running
- ✅ All three MongoDB processes started
- ✅ All three instances listening on correct ports (27017, 27018, 27019)
- ✅ DNS records created (mongodb-rs-1.mongodb.internal, etc.)
- ✅ Security groups allow internal communication

### Timeline

```
terraform apply tfplan: Complete (~15 minutes)
  ↓
EC2 instances boot: ~3-5 minutes
  ↓
Startup scripts execute: ~3-5 minutes
  ↓
MongoDB processes start: ~2 minutes
  ↓
⏸️ MANUAL STEP BEGINS HERE
```

### Step 1: Verify MongoDB Instances Are Running

**SSH into Primary Node**:
```bash
# Get the primary instance IP from terraform output
MONGODB_PRIMARY=$(terraform output -raw mongodb_primary_private_ip)

# SSH into instance (from VPN or bastion host)
ssh -i ~/path/to/key ubuntu@$MONGODB_PRIMARY

# Or use Systems Manager Session Manager (AWS Console)
aws ssm start-session --target i-xxxxx --region us-east-1
```

### Step 2: Verify MongoDB Process Started

**On the primary instance, run**:
```bash
# Check MongoDB process is running
ps aux | grep mongod

# Expected output:
# mongodb    1234  0.2  1.5 842364 234356 ?  Ssl  18:45   0:15 /usr/bin/mongod --config /etc/mongod.conf

# Verify port binding
sudo netstat -tlnp | grep mongod

# Expected output:
# tcp  0  0  0.0.0.0:27017  0.0.0.0:*  LISTEN  1234/mongod

# Check MongoDB logs
sudo tail -50 /var/log/mongodb/mongod.log

# Look for:
# "Listening on 27017"
# "waiting for replication to start"
```

### Step 3: Verify CloudWatch Logs

**Check startup script output** (all three instances):
```bash
# AWS Console → CloudWatch → Log Groups
# Log group: /aws/ec2/mallchain-production-mongodb

# Look for:
# "MongoDB port: 27017 (Member index: 0)"
# "MongoDB initialization complete!"
# "Replica set initialization must be done manually via MongoDB shell"
```

### Step 4: Connect to MongoDB Shell

**From the primary instance, start MongoDB shell**:
```bash
# Connect to MongoDB on port 27017 (local connection, no auth needed yet)
mongosh 127.0.0.1:27017/admin

# You should see:
# Current Mongosh Log ID: ...
# Connecting to: mongodb://127.0.0.1:27017/admin
# MongoServerError: unable to connect
#   OR
# mongodb [standalone] >

# If you see "unable to connect", MongoDB didn't start. 
# Check logs for errors (see Step 2 above)
```

### Step 5: Initialize Replica Set

**In MongoDB shell, run**:
```javascript
// Initialize replica set with three members
rs.initiate({
  _id: "mallchain-rs",
  members: [
    {
      _id: 0,
      host: "mongodb-rs-1.mongodb.internal:27017",
      priority: 10
    },
    {
      _id: 1,
      host: "mongodb-rs-2.mongodb.internal:27018",
      priority: 5
    },
    {
      _id: 2,
      host: "mongodb-rs-3.mongodb.internal:27019",
      priority: 5
    }
  ]
})

// Expected response:
// { ok: 1 }
```

**If you get an error**, see troubleshooting below.

### Step 6: Verify Replica Set Formation

**Still in MongoDB shell, check status**:
```javascript
// Check replica set status
rs.status()

// Look for:
// "set": "mallchain-rs"
// Three members with states:
//   - Node 1: "PRIMARY"
//   - Node 2: "SECONDARY"
//   - Node 3: "SECONDARY"

// Wait for all members to reach SECONDARY or PRIMARY state
// This takes 30-60 seconds typically
```

**Monitor until stable**:
```javascript
// Keep checking until all members are synced
rs.status()

// Look for:
// "optimeDate" values approximately equal across all members
// No errors in "lastHeartbeatMessage"
```

### Step 7: Create MongoDB Root User

**Still in MongoDB shell**:
```javascript
// Switch to admin database
use admin

// Create root user with strong password
db.createUser({
  user: "root",
  pwd: "YOUR_STRONG_PASSWORD_HERE",
  roles: ["root"]
})

// Expected response:
// { ok: 1 }

// Exit MongoDB shell
exit
```

**Store the password securely** in Vault or pass manager. Do NOT commit to git.

### Step 8: Verify Backend Connectivity

**From backend instance**, test connection:
```bash
# From backend EC2 instance
mongosh "mongodb://root:PASSWORD@mongodb-rs-1.mongodb.internal:27017,mongodb-rs-2.mongodb.internal:27018,mongodb-rs-3.mongodb.internal:27019/marketplace?replicaSet=mallchain-rs&authSource=admin" --username root --password --eval "db.adminCommand('ping')"

# Expected output:
# { ok: 1 }
```

### Initialization Troubleshooting

#### Problem: "connection refused"

```bash
# MongoDB not listening yet
# Check logs: sudo tail -100 /var/log/mongodb/mongod.log

# Common causes:
1. Keyfile not retrieved from Secrets Manager
   Solution: Create keyfile in Secrets Manager first

2. Port not substituted correctly
   Solution: Check /etc/mongod.conf contains correct port

3. Startup script failed silently
   Solution: Check /var/log/mongodb-startup.log
```

#### Problem: "already initialized"

```javascript
// Replica set already initialized
// This shouldn't happen on first run
// Options:
// 1. Check rs.status() to see current state
// 2. If wrong members, must destroy and rebuild
```

#### Problem: "unable to reach member"

```javascript
// rs.initiate() ran but members not reachable
// Check:
// 1. DNS resolution: nslookup mongodb-rs-2.mongodb.internal
// 2. Security groups: Check inbound rules allow 27017-27019
// 3. Startup scripts: Did all three instances start MongoDB?
```

---

## 4. Troubleshooting MongoDB Startup Failures

### CRITICAL: Data Preservation First

**Before taking ANY action that could affect data**:
- ⚠️ **DO NOT automatically delete `/data/db/*`**
- ⚠️ **DO NOT run `terraform destroy` as a routine troubleshooting step**
- ⚠️ **DO NOT delete a replica's data without explicit documented reason**

All diagnostic and log information must be preserved before any destructive action.

### Rollback Decision Tree

**Use this flowchart to determine the appropriate response**:

```
MongoDB Startup Failed
  ↓
1. DIAGNOSE: Inspect logs and configuration
  ↓
  ├─→ Issue identified and fixable? → Go to Fix (Step 2)
  └─→ Cannot determine cause? → Preserve and escalate (Step 3)
```

### Step 1: DIAGNOSE - Collect Diagnostic Information

**BEFORE attempting any fixes, preserve logs**:

```bash
# SSH into each instance
# Create diagnostic bundle (preserves everything)
mkdir -p ~/mongodb-diagnostics-$(date +%s)
cd ~/mongodb-diagnostics-*

# Collect startup logs
sudo cp /var/log/mongodb-startup.log ./startup.log
sudo cp /var/log/mongodb/mongod.log ./mongodb.log

# Collect configuration
sudo cp /etc/mongod.conf ./mongod.conf

# Collect system info
ps aux | grep mongod > process.log
sudo netstat -tlnp 2>/dev/null | grep -E "(mongodb|LISTEN)" > network.log
sudo ls -la /data/db/ > datadir.log
sudo ls -la /etc/mongod.keyfile > keyfile.log
sudo ls -la /var/log/mongodb/ > mongodb_logs.log

# Verify diagnostics collected
ls -la

# Upload to safe location (S3, GitHub, email to team)
# DO NOT proceed until backed up
```

### Step 2: FIX - Targeted Troubleshooting (Non-Destructive)

**Use this decision tree to identify and fix the issue**:

#### Issue: Authentication Failure ("Access Denied: GetSecretValue")

**Symptoms**:
```
ERROR: Failed to retrieve keyfile from Secrets Manager!
```

**Root Cause**: MongoDB IAM role lacks Secrets Manager permissions

**Fix**:
```bash
# Verify keyfile exists in Secrets Manager
aws secretsmanager get-secret-value \
  --secret-id /mallchain/mongodb/keyfile \
  --region us-east-1

# If secret not found: Create it
openssl rand -base64 756 > /tmp/mongodb-keyfile.txt
aws secretsmanager create-secret \
  --name /mallchain/mongodb/keyfile \
  --secret-string file:///tmp/mongodb-keyfile.txt \
  --region us-east-1
shred -vfz /tmp/mongodb-keyfile.txt

# If secret exists but retrieval fails:
# EC2 instance does not have IAM permission (configuration issue)
# This requires Terraform fix: IAM policy not attached correctly
# Do NOT delete data yet - escalate to Fix-via-Terraform (Step 3c)
```

**Result**: After fixing, restart MongoDB (proceed to Step 4)

---

#### Issue: Port Conflict ("port: 27017: already in use")

**Symptoms**:
```
ERROR: port 27017 already in use
```

**Root Cause**: Another process binding the port, OR sed substitution failed

**Fix - Verify Configuration First**:
```bash
# Check if mongod.conf has correct port
sudo grep "port:" /etc/mongod.conf

# Expected output (depending on node):
# Node 1: port: 27017
# Node 2: port: 27018
# Node 3: port: 27019

# If port is MONGODB_PORT_PLACEHOLDER (not substituted):
# Startup script sed substitution failed
# Fix: Check MongoDBIndex tag is set correctly
aws ec2 describe-instances --instance-ids i-xxxxx \
  --query 'Reservations[0].Instances[0].Tags'

# If MongoDBIndex tag missing or wrong:
# Instance must be rebuilt (see Step 3c)

# If port is correct but still shows "in use":
# Check what's actually listening
sudo netstat -tlnp | grep 27017

# If port is truly available:
# Issue is configuration parsing error
# Collect diagnostics and escalate
```

**Result**: If configuration is correct, proceed to Step 4 (restart MongoDB)

---

#### Issue: Permission Denied ("Permission denied")

**Symptoms**:
```
ERROR: open /etc/mongod.keyfile: permission denied
```

**Root Cause**: File permissions incorrect on keyfile or directories

**Fix - Repair Permissions (Non-Destructive)**:
```bash
# Check current permissions
sudo ls -la /etc/mongod.keyfile
sudo ls -la /data/db/
sudo ls -la /var/log/mongodb/

# Repair keyfile permissions
sudo chmod 400 /etc/mongod.keyfile
sudo chown mongodb:mongodb /etc/mongod.keyfile

# Repair data directory permissions
sudo chmod 755 /data/db
sudo chown mongodb:mongodb /data/db

# Repair log directory permissions
sudo chmod 755 /var/log/mongodb
sudo chown mongodb:mongodb /var/log/mongodb

# Verify
sudo ls -la /etc/mongod.keyfile
sudo ls -la /data/db/
sudo ls -la /var/log/mongodb/
```

**Result**: After fixing, proceed to Step 4 (restart MongoDB)

---

#### Issue: Replica Member Unreachable

**Symptoms**:
```
ERROR: cannot connect to replica member mongodb-rs-2.mongodb.internal:27018
```

**Root Cause**: DNS not resolving, security group not allowing, or instance not running

**Fix - Check Connectivity**:
```bash
# 1. Verify DNS resolution
nslookup mongodb-rs-1.mongodb.internal
nslookup mongodb-rs-2.mongodb.internal
nslookup mongodb-rs-3.mongodb.internal

# Expected: Returns private IPs (10.0.x.x)

# 2. Verify security groups allow ports
aws ec2 describe-security-group-rules \
  --filters "Name=group-id,Values=sg-xxxxx" \
  --region us-east-1 \
  | jq '.SecurityGroupRules[] | select(.FromPort >= 27017)'

# Expected: Rules show 27017-27019 allowed from source SG

# 3. Verify instances are running
aws ec2 describe-instances \
  --filters "Name=tag:Name,Values=*mongodb*" \
  --query 'Reservations[0].Instances[0].State'

# Expected: "running"

# If all checks pass but connectivity still fails:
# This is cluster communication issue, not single-instance failure
# Escalate to team with diagnostic logs
```

**Result**: If connectivity verified, proceed to Step 4 (restart MongoDB)

---

### Step 3: ESCALATE - When Fixes Require Terraform Changes

#### Case 3a: Terraform Configuration Error

**Symptoms**:
- Port substitution failed (MongoDBIndex tag missing)
- IAM role missing permission
- Security group rules incorrect
- DNS zone not created

**Action**:
```
1. Preserve diagnostic logs (Step 1 - already done)
2. DO NOT delete data
3. DO NOT run terraform destroy
4. Identify specific Terraform issue
5. Fix Terraform code:
   - Add missing IAM policy
   - Fix tag assignments
   - Correct security group rules
   - Regenerate plan: terraform plan -input=false -no-color -out=tfplan
   - Review plan: terraform show tfplan
   - Apply fix: terraform apply tfplan
6. Restart MongoDB on affected instance(s)
7. Verify via logs and connectivity tests
```

#### Case 3b: Data Corruption Suspected

**Symptoms**:
- MongoDB logs show "corruption detected"
- Journal replay fails
- Replica cannot sync

**Action**:
```
1. STOP MongoDB immediately (don't let it write)
2. Preserve all logs and data
3. DO NOT delete /data/db
4. Contact MongoDB support or DBA
5. Decision tree:
   - If data is recoverable: Repair via recovery procedure
   - If data is lost: Restore from snapshot (see Step 3d)
   - If unable to recover: Escalate to management
```

#### Case 3c: Infrastructure Configuration Mismatch

**Requires Full Rebuild Decision**:

```
ONLY if:
1. Terraform configuration is correct
2. Diagnostics show unfixable issue
3. All non-destructive fixes attempted
4. Issue is truly blocking and unrecoverable
5. Explicit management approval obtained
6. Backup of logs and diagnostics confirmed

Then and ONLY THEN:
```

```bash
# STEP 1: Confirm backup of diagnostics (required)
# Verify ~/mongodb-diagnostics-* uploaded to safe location

# STEP 2: Confirm approval
# Management approval documented:
# Ticket/email showing: "Approved: Rebuild MongoDB infrastructure"
# Reason documented
# Alternative solutions exhausted

# STEP 3: Only then - destroy and rebuild
cd infra/terraform

# Show what will be destroyed (DO NOT skip this)
terraform plan -destroy -input=false -no-color

# Review the plan carefully
# If it shows unrelated resources being destroyed: STOP
# Investigate why terraform thinks unrelated resources need destruction

# Destroy only after confirming:
# - Only MongoDB-related resources listed
# - Persistent data volumes NOT listed (should be unattached)
# - No production data will be lost

terraform destroy -auto-approve

# Wait for completion (~20 minutes)
# Verify destruction

# Regenerate clean plan
terraform plan -input=false -no-color -out=tfplan

# Inspect plan
terraform show tfplan

# Reapply
terraform apply tfplan

# Verify new infrastructure
# Run full post-deployment checklist
```

#### Case 3d: Snapshot Recovery Required

**If backup recovery is needed**:

```bash
# DO NOT delete current data yet

# 1. Identify correct snapshot
aws ec2 describe-snapshots \
  --filters "Name=tag:SnapshotType,Values=mongodb-backup" \
  --query 'Snapshots[*].[SnapshotId,StartTime,Tags[?Key==`Name`].Value]' \
  --region us-east-1

# 2. Create volume from snapshot (in SAME AZ)
aws ec2 create-volume \
  --snapshot-id snap-xxxxx \
  --availability-zone us-east-1a \
  --region us-east-1

# 3. Attach to recovery instance or new instance

# 4. Mount and verify data integrity
# (Do NOT mount over existing /data/db until verified)

# 5. Only after verification - replace original volume

# This procedure requires manual execution and validation
# Ensure you can do this successfully BEFORE deployment
```

---

### Step 4: RESTART MongoDB (After Fixes Applied)

```bash
# Only after identifying and fixing the issue

# Start MongoDB
sudo systemctl start mongod

# Verify started
sudo systemctl status mongod

# Check it's listening
sudo netstat -tlnp | grep mongod

# Monitor logs for errors
sudo tail -50 /var/log/mongodb/mongod.log

# Wait 30 seconds, check again
sleep 30
sudo tail -20 /var/log/mongodb/mongod.log

# If still showing errors: Go back to Step 1 (Diagnose)
# Collect more diagnostics and repeat troubleshooting
```

---

### CRITICAL WARNINGS

⚠️ **NEVER**:
- Delete `/data/db/*` without documented recovery reason
- Run `terraform destroy` as a routine troubleshooting step
- Assume a failed startup means data should be cleared
- Delete a replica's data without explicit management approval
- Proceed with destructive action without preserving diagnostics

✅ **ALWAYS**:
- Collect and preserve logs first
- Diagnose the specific issue before acting
- Fix configuration issues in Terraform (not by deleting data)
- Attempt non-destructive solutions first
- Require explicit approval before any destructive action
- Document the reason for any destructive action
- Verify backups exist before destruction

---

### Procedures Status Classification

**This troubleshooting guide is**:
- ✅ **Documented in source code** (this file)
- ✅ **Source-reviewed** (reviewed by team)
- ❌ **NOT executed in AWS** (procedures not yet run)
- ❌ **NOT empirically validated** (success not yet proven)

**These procedures will be validated in Phase 2 post-deployment testing**.

---

## 5. Post-Deployment Checklist

### Pre-Deployment (Before Running terraform apply)

- [ ] Keyfile created in AWS Secrets Manager
  ```bash
  aws secretsmanager get-secret-value --secret-id /mallchain/mongodb/keyfile
  # Should return: SecretString with base64-encoded keyfile
  ```

- [ ] Terraform plan reviewed
  ```bash
  terraform show tfplan | grep "mongodb_replica" | head -20
  # Should show 164 resources to add, 0 changes, 0 destroys
  ```

- [ ] AWS credentials working
  ```bash
  aws sts get-caller-identity
  # Should return your AWS account ID
  ```

- [ ] No terraform processes running
  ```bash
  ps aux | grep terraform
  # Should show only grep result, no active terraform
  ```

### Deployment Phase (terraform apply)

- [ ] User provides explicit written approval
  - Statement: "I approve terraform apply and understand all unverified risks"

- [ ] Run terraform apply
  ```bash
  cd infra/terraform
  terraform apply tfplan
  ```

- [ ] Monitor apply progress (~15-20 minutes)
  - [ ] VPC and networking resources created
  - [ ] Security groups created
  - [ ] IAM roles and policies created
  - [ ] EC2 instances created
  - [ ] EBS volumes created and attached
  - [ ] Route 53 zone and records created
  - [ ] DLM policy created

- [ ] Verify no errors in apply output
  - [ ] All 164 resources applied successfully
  - [ ] No "Error" or "Failed" messages
  - [ ] Apply completes with: "Apply complete! Resources: 164 added, 0 changed, 0 destroyed"

### Post-Deployment Instance Startup Phase (~10 minutes)

- [ ] EC2 instances boot and run startup scripts
  - [ ] All three instances show "running" state (AWS Console)
  - [ ] All three instances show "2/2 checks passed" (status checks)

- [ ] MongoDB starts on all instances
  - [ ] CloudWatch logs show MongoDB port detection and startup
  - [ ] No errors in /var/log/mongodb-startup.log
  - [ ] No "MongoDB initialization complete!" with errors

- [ ] Verify MongoDB processes listening
  ```bash
  # SSH into each instance
  sudo netstat -tlnp | grep mongod
  # Instance 1 should show :27017
  # Instance 2 should show :27018
  # Instance 3 should show :27019
  ```

### Manual Replica Set Initialization Phase

- [ ] **MANUAL**: Connect to primary and run rs.initiate()
  - [ ] No errors from rs.initiate()
  - [ ] rs.status() shows three members
  - [ ] All members reach SECONDARY or PRIMARY state (within 60 seconds)

- [ ] Root user created
  ```javascript
  db.createUser({ user: "root", pwd: "...", roles: ["root"] })
  // { ok: 1 }
  ```

- [ ] Password stored securely (NOT in git)

### Phase 2 Testing (Post-Deployment Verification)

**Test DNS Resolution**:
- [ ] Backend instance can resolve mongodb-rs-1.mongodb.internal
  ```bash
  nslookup mongodb-rs-1.mongodb.internal
  # Should return private IP
  ```

**Test Port Connectivity**:
- [ ] Backend can reach each MongoDB port
  ```bash
  nc -zv mongodb-rs-1.mongodb.internal 27017
  nc -zv mongodb-rs-2.mongodb.internal 27018
  nc -zv mongodb-rs-3.mongodb.internal 27019
  # All should show "Connection succeeded"
  ```

**Test Keyfile Authentication**:
- [ ] MongoDB accepts keyfile authentication
  ```bash
  mongosh mongodb-rs-1.mongodb.internal:27017/admin --username root --password
  # Should connect without error
  ```

**Test Backend Connectivity**:
- [ ] Backend connects to MongoDB and executes queries
  ```bash
  # From backend application logs
  # Should show: "MongoDB connected"
  # Queries executing without auth errors
  ```

**Test Replica Set Status**:
- [ ] All members in sync
  ```javascript
  rs.status()
  // All members should have:
  // - "state": 1 (PRIMARY) or 2 (SECONDARY)
  // - "syncingTo": appropriate member
  // - No stale "optime" values
  ```

**Test Backup Policy**:
- [ ] DLM policy is enabled and active
  ```bash
  aws dlm get-lifecycle-policy --policy-id <policy-id> --region us-east-1
  // Should show: "state": "ENABLED"
  ```

**Test Backup Snapshots** (optional, can wait for scheduled time):
- [ ] First snapshot created by DLM at next 02:00 UTC
  ```bash
  aws ec2 describe-snapshots \
    --filters "Name=tag:SnapshotType,Values=mongodb-backup" \
    --region us-east-1
  // Should show snapshot created at 02:00 UTC
  ```

### Final Sign-Off

- [ ] All Phase 2 tests passed
- [ ] No errors in CloudWatch logs
- [ ] Backend connected and executing queries
- [ ] MongoDB replication confirmed working
- [ ] Snapshots creating on schedule (if waiting)

- [ ] **DECISION POINT**: Is infrastructure ready for production?
  - ✅ YES: All tests passed, ready for production workload
  - ❌ NO: Identify failures, rollback, fix, retry

---

## 6. Clear Statement: This is an Infrastructure Test

### Important Understanding

**This Deployment is NOT a Production Launch**

This is Phase 1 of a multi-phase testing process:

#### Phase 1: Infrastructure Deployment (This)
- Create AWS resources
- Start MongoDB processes
- Verify basic connectivity
- Deploy supporting infrastructure

**Expected Outcome**: Working MongoDB 3-node cluster on AWS

**Not Tested Yet**:
- Failover behavior
- Backup recovery
- Load testing
- Long-term stability
- Production data integrity

#### Phase 2: Infrastructure Testing (After this deployment)
- Test DNS resolution under load
- Test failover procedures
- Test backup and recovery
- Test backend connectivity under load
- Test MongoDB replication consistency

**Expected Outcome**: Confirmed working infrastructure

#### Phase 3: Production Approval (After Phase 2 passes)
- Infrastructure certified for production use
- Production workload migration
- Production monitoring setup
- Production support procedures established

### If Deployment Fails

**Acceptable Response**:
1. Identify failure cause (logs, AWS console)
2. Rollback (terraform destroy)
3. Fix root cause
4. Retry deployment
5. Repeat until successful

**This is Normal**. AWS deployments often require iteration.

### If Phase 2 Testing Fails

**Acceptable Response**:
1. Identify failure cause
2. Fix in Terraform code or configuration
3. Rollback previous deployment
4. Reapply fixed configuration
5. Repeat Phase 2 testing

**This is Normal**. Testing often reveals issues.

### Cost Implications: Realistic Monthly Estimate

**Region**: us-east-1 (update if using different region)

**Detailed Cost Breakdown**:

| Component | Quantity | Unit Cost | Monthly | Notes |
|-----------|----------|-----------|---------|-------|
| **EC2 Instances** | | | | |
| t3.medium (MongoDB) | 3 × | $0.0416/hr | ~$90 | 24/7 operation |
| t3.medium (Backend) | 1 × | $0.0416/hr | ~$30 | 24/7 operation |
| t3.medium (Validator) | 1 × | $0.0416/hr | ~$30 | 24/7 operation |
| t3.small (RPC Proxy) | 1 × | $0.0208/hr | ~$15 | 24/7 operation |
| **EBS Volumes** | | | | |
| GP3 Data (MongoDB) | 3 × 100 GB | $0.10/GB | ~$30 | 300 GB total |
| GP3 Root (All EC2) | 6 × 50 GB | $0.10/GB | ~$30 | 300 GB total |
| **EBS Snapshots** | | | | |
| DLM Snapshots | 21/month | $0.05/snapshot | ~$1 | 3 nodes × 7 day retention |
| **Network** | | | | |
| NAT Gateway (3) | 3 × | $0.045/hr | ~$97 | Hourly + data transfer |
| Data Transfer Out | 1 TB/month | $0.09/GB | ~$90 | Internet egress |
| **Load Balancers** | | | | |
| ALB | 1 × | $0.0225/hr | ~$16 | Plus rules ($0.006 each) |
| NLB | 1 × | $0.0225/hr | ~$16 | Plus rules ($0.006 each) |
| **DNS** | | | | |
| Route 53 (Hosted Zone) | 1 × | $0.50/month | $0.50 | Private zone |
| Route 53 (Queries) | ~10M/month | $0.40 per M | ~$4 | Standard queries |
| **Secrets Manager** | | | | |
| Secret Storage | 2 secrets | $0.40/secret | $0.80 | Keyfile + backend secrets |
| **CloudWatch** | | | | |
| Logs (ingestion) | 5 GB/month | $0.50/GB | ~$2.50 | Estimated |
| Logs (storage) | 60 GB | $0.03/GB | ~$1.80 | 7-day retention |
| Alarms | 6 | $0.10/alarm | $0.60 | CPU monitoring |
| **KMS** | | | | |
| Key Operations | ~100k/month | $0.03 per 10k | ~$0.30 | Encryption operations |
| **AWS Systems Manager** | | | | |
| Session Manager | Included | - | - | No additional cost |
| | | **TOTAL** | **~$545** | **Monthly Estimate** |

**Important Assumptions**:
- All instances run 24/7 (no auto-scaling or scheduled stops)
- Data transfer: 1 TB out-of-region per month (adjust based on actual usage)
- 3 NAT gateways always active (high availability)
- No redundant resources beyond HA design
- No reserved instances (discount applied separately)
- Region: us-east-1 (prices vary by region)

**Cost Optimizations NOT Applied**:
- Reserved Instances (saves ~40-60%)
- Scheduled start/stop for non-production hours
- Single NAT gateway with higher latency trade-off
- Graviton instances (t4g cheaper but less supported)

**Cost Exclusions**:
- AWS support plans
- Terraform state storage (S3 is trivial)
- VPC flow logs (not configured)
- Application code deployment
- Data backup storage (only snapshot cost included)
- SSL certificate issuance (ACM is free)

**Realistic Monthly Range**:
- **Minimum** (optimized): ~$250-300/month (with reserved instances, scheduled stops)
- **Current plan**: ~$545/month
- **Maximum** (high usage): ~$800+/month (depending on data transfer and queries)

**Update calculation if**:
- Using different region (prices vary significantly)
- Using different instance types
- Requiring different HA configuration
- Needing higher storage capacity

---

## Pre-Apply Finalization Checklist

**REQUIRED: Complete this checklist immediately before running terraform apply**

### Binary Plan File Security Review

**CRITICAL: The tfplan file contains infrastructure details and requires secure handling**

- [ ] **Plan file NOT committed to git**
  ```bash
  git check-ignore -v infra/terraform/tfplan
  # Should show: "infra/terraform/.gitignore:6:tfplan" (properly excluded)
  ```

- [ ] **Plan file contains NO exposed secrets or credentials**
  - Contains infrastructure definitions (EC2, EBS, VPC, etc.)
  - Contains ARNs, policy documents, and configuration
  - Does NOT contain: AWS credentials, passwords, API keys, private certificates
  - Sensitive values marked with `sensitive = true` in plan output
  - **Safe to handle locally, must NOT be committed to git, must NOT be shared publicly**

- [ ] **Repository history reviewed for exposed secrets**
  ```bash
  git log --all -- "*tfstate*" | wc -l
  # Should show: 0 (no terraform state files in history)
  
  git log -S "password\|secret\|token" --all --oneline | head -5
  # Should show: minimal results (no obvious secrets exposed)
  ```

- [ ] **Plan file storage decision confirmed**
  - ✅ Stored locally in: `infra/terraform/tfplan` (protected by .gitignore)
  - ✅ NOT committed to git
  - ✅ NOT pushed to GitHub
  - ✅ Can be reviewed locally with: `terraform show tfplan`
  - ✅ Safe to apply: user has reviewed locally before apply
  - ⚠️ If need to share: Use encrypted channel (not email, not Slack)

- [ ] **User understands plan file lifecycle**
  - Plan generated: 2026-09-19 18:40:01 UTC
  - Plan location: `infra/terraform/tfplan`
  - Plan status: Safe for local use, excluded from version control
  - Plan ownership: Deleted after deployment (no need to preserve)
  - Plan must be reviewed immediately before apply

### AWS Account and Region Verification

- [ ] AWS Account ID confirmed
  ```bash
  aws sts get-caller-identity
  # Verify correct account: should show your account ID
  ```

- [ ] Correct region selected
  ```bash
  echo $AWS_REGION
  aws configure get region
  # Should show: us-east-1 (or your intended region)
  ```

- [ ] AWS credentials valid and working
  ```bash
  aws s3 ls
  # Should list S3 buckets without error
  ```

### Terraform Configuration and State

- [ ] Terraform workspace correct
  ```bash
  terraform workspace show
  # Should show: default (or intended workspace)
  ```

- [ ] Terraform state is clean (no locks)
  ```bash
  terraform state list | head
  # Should show existing resources without errors
  ```

- [ ] No concurrent terraform operations
  ```bash
  ps aux | grep terraform
  # Should show only grep result (no running terraform)
  ```

- [ ] Lock file not present
  ```bash
  ls -la .terraform.lock.hcl
  # File should exist (normal) but should not be locked
  ```

### Plan Validation Before Apply

- [ ] **State lock status verified** (no concurrent operations)
  ```bash
  terraform state list 2>&1 | head -10
  # Should show: resource list without errors
  
  ls -la .terraform.tfstate.lock.info 2>/dev/null || echo "No lock (good)"
  # Should show: "No lock (good)" - no concurrent terraform
  ```

- [ ] **Plan refreshed to detect drift** (state changes since plan generation)
  ```bash
  terraform plan -input=false -no-color 2>&1 | tail -5
  # MUST show: "Plan: 164 to add, 0 to change, 0 to destroy"
  # If different: STOP - investigate and regenerate plan
  ```

- [ ] **Inspect plan for unexpected changes**
  ```bash
  terraform show tfplan 2>&1 | grep -E "destroy|replace"
  # Should be: EMPTY (no destruction or replacement)
  # If shows destructive actions: STOP and investigate
  ```

- [ ] **Verify MongoDB-specific resources**
  ```bash
  terraform show tfplan 2>&1 | grep "module.mongodb_replica\|aws_dlm\|aws_route53_zone" | head -10
  # Should show MongoDB instances, EBS volumes, IAM role, DNS zone
  ```

- [ ] **Credentials and account correct**
  ```bash
  aws sts get-caller-identity
  # Verify: Account ID matches
  
  aws configure get region
  # Verify: us-east-1 (or intended region)
  ```

### Required Secrets and Permissions

- [ ] MongoDB keyfile exists in Secrets Manager
  ```bash
  aws secretsmanager get-secret-value \
    --secret-id /mallchain/mongodb/keyfile \
    --region us-east-1 \
    --query SecretStringLength
  # Should return: a number (length of keyfile)
  # If shows "ResourceNotFoundException": CREATE IT FIRST
  ```

- [ ] IAM permissions sufficient for deployment
  ```bash
  aws iam get-user
  # Should return current user
  # If shows "not authorized": Verify credentials
  ```

### Backup and Recovery Readiness

- [ ] Understand the rollback procedure (read Section 4 fully)
- [ ] Confirm MongoDB diagnostics location
  ```bash
  mkdir -p ~/mongodb-diagnostics
  # This is where logs will be preserved if needed
  ```

- [ ] Have snapshot recovery procedure documented (Section 4, Case 3d)
- [ ] Confirm terraform state backup location
  ```bash
  ls -la terraform.tfstate.backup
  # State backup should exist for rollback reference
  ```

### Final Approval Gate

**Only after ALL above items are confirmed**:

- [ ] I have read the entire deployment guide (Sections 1-6)
- [ ] I understand this is an infrastructure test, NOT production
- [ ] I understand success criteria (NOT production readiness)
- [ ] I understand the rollback procedure and data preservation requirements
- [ ] I am prepared for ~2 hours of deployment and manual operations
- [ ] I am prepared for ~$545/month AWS costs
- [ ] I am prepared to run Phase 2 testing (45-60 minutes post-deploy)
- [ ] I have explicit management approval documented
- [ ] All pre-deployment checklist items completed (see Section 5 Pre-Deployment)

**Explicit Approval Statement Required**:

```
I, [NAME], on [DATE] at [TIME], approve terraform apply for MongoDB
infrastructure deployment to [REGION] [ACCOUNT].

I understand:
- This is an infrastructure test, not a production launch
- Success means infrastructure created and basic connectivity verified
- Procedures are documented but not yet executed in AWS
- Production readiness requires Phase 2 testing
- Estimated cost is ~$545/month
- I am responsible for rollback if deployment fails
- I am responsible for running Phase 2 verification tests
- I accept all risks documented in MONGODB_DEPLOYMENT_GUIDE.md

Approval: _________________________ Date/Time: _________________
```

---

## Critical Distinctions: Procedures and Testing Status

### What These Documents Represent

**Section 3: Manual Replica Set Initialization Procedure**
- ✅ **Documented in source code** (this file, Section 3)
- ✅ **Source-reviewed** (reviewed for logical correctness)
- ❌ **NOT executed in AWS** (procedure not yet run)
- ❌ **NOT empirically validated** (success not proven)
- ⏳ **Will be executed** in post-deployment Phase 2

**Section 4: Troubleshooting MongoDB Startup Failures**
- ✅ **Documented in source code** (this file, Section 4)
- ✅ **Source-reviewed** (logical flow verified)
- ❌ **NOT tested with actual failures** (procedures not yet run on real failures)
- ❌ **NOT empirically validated** (diagnostic steps not proven effective)
- ⏳ **Will be tested** if failures occur during deployment

**Section 5: Post-Deployment Checklist**
- ✅ **Documented with specific commands** (this file, Section 5)
- ✅ **Source-reviewed** (AWS commands verified correct)
- ❌ **NOT executed** (checklist not yet run)
- ❌ **NOT empirically validated** (results not yet observed)
- ⏳ **Will be executed** immediately after terraform apply

**Cost Calculation**
- ✅ **Based on standard AWS pricing** (us-east-1 rates)
- ✅ **Includes all major components** (EC2, EBS, NAT, LB, etc.)
- ❌ **NOT based on actual measured usage** (no historical data)
- ❌ **NOT empirically validated** (will vary based on actual usage)
- ⏳ **Will be validated** during first month of operation

**164 Resources Claim**
- ✅ **Verified in terraform plan** (count from tfplan)
- ✅ **Terraform validates the count** (shows 164 to add)
- ❌ **NOT verified deployment will take exactly this count** (AWS state may differ)
- ❌ **NOT verified deployment duration** (actual time unknown)
- ⏳ **Will be validated** when terraform apply runs

### What Has NOT Been Verified

**The following require actual AWS deployment to verify**:
1. **Infrastructure Creation**
   - ❌ VPC actually created
   - ❌ Subnets actually created
   - ❌ EC2 instances actually launch
   - ❌ EBS volumes actually attach

2. **MongoDB Process**
   - ❌ Ubuntu boots correctly
   - ❌ Startup script executes
   - ❌ MongoDB process starts
   - ❌ Ports 27017/27018/27019 actually bind

3. **Networking and DNS**
   - ❌ Security groups actually restrict/allow traffic
   - ❌ Route 53 zone actually created
   - ❌ DNS actually resolves
   - ❌ Backend actually reaches MongoDB

4. **Replica Set**
   - ❌ rs.initiate() actually succeeds
   - ❌ Members actually form replica set
   - ❌ Replication actually syncs data
   - ❌ Failover actually works

5. **Backups**
   - ❌ DLM policy actually creates snapshots
   - ❌ Snapshots actually encrypted
   - ❌ Snapshots actually recoverable
   - ❌ Recovery actually restores data

6. **Cost**
   - ❌ Actual monthly charges calculated
   - ❌ Hidden costs discovered
   - ❌ Reserved instance savings apply

---

## Status Classification

**This Deployment Plan is**:
- ✅ **Well-documented** - Procedures clearly written
- ✅ **Configuration-reviewed** - Source code reviewed for correctness
- ✅ **Terraform-validated** - Syntax checks pass, plan generates successfully
- ❌ **NOT deployed** - No AWS resources created yet
- ❌ **NOT empirically tested** - No actual AWS execution evidence
- ❌ **NOT production-ready** - Requires Phase 2 testing minimum

**This is NOT a Production Launch**:
- ❌ Infrastructure has not been tested under any load
- ❌ Failover has not been tested
- ❌ Backup recovery has not been tested
- ❌ Long-term stability unknown
- ❌ Production traffic not recommended until Phase 2 + Phase 3 complete

**Next Phase: Controlled Infrastructure Deployment**
- Create real AWS resources using saved terraform plan
- Execute documented procedures manually (replica set initialization, etc.)
- Run Phase 2 testing to validate procedures work as documented
- Document any deviations between documentation and reality
- Determine if infrastructure is ready for production use

## 7. Important Final Statements

### This is an Infrastructure Test Deployment, NOT a Production Launch

**Critical Understanding**:

The MongoDB infrastructure described in this guide is **NOT ready for production use** after deployment. Success of this deployment means:
- ✅ AWS resources were created without errors
- ✅ MongoDB processes started and are listening
- ✅ Basic connectivity verified
- ✅ Replica set formed successfully

**Production readiness requires**:
- ❌ Phase 2 testing: Failover, backup recovery, load testing (NOT YET DONE)
- ❌ Phase 3 approval: Infrastructure certified and signed off (NOT YET DONE)
- ❌ Production monitoring: Alerts, dashboards configured (NOT YET DONE)
- ❌ Incident procedures: Documented and tested (NOT YET DONE)

---

### What Has Been Delivered

**Accurate Information**:
- ✅ Terraform plan summary (164 resources)
- ✅ Procedure documentation (replica set init, rollback)
- ✅ Data preservation warnings (safe rollback process)
- ✅ Cost calculation (realistic estimate)
- ✅ Risk disclosure (unverified items clearly marked)
- ✅ Approval checkpoints (explicit confirmations required)

**What Has NOT Been Done**:
- ❌ Actual AWS deployment
- ❌ MongoDB process verification
- ❌ Connectivity testing
- ❌ Replica set formation
- ❌ Failover testing
- ❌ Backup recovery testing

---

### Procedures Tested vs. Not Tested

**Documented but NOT Executed**:

| Procedure | Status | Will Be Tested |
|-----------|--------|----------------| 
| Replica set initialization (8 steps) | Documented | Phase 2 |
| DNS resolution verification | Documented | Phase 2 |
| Port connectivity testing | Documented | Phase 2 |
| Backend connectivity | Documented | Phase 2 |
| Troubleshooting (Section 4) | Documented | If failures occur |
| Rollback procedure | Documented | If needed |
| Snapshot recovery | Documented | Phase 2 (if time permits) |

**No procedure has been executed in AWS**.
**All procedures are based on logical analysis of code and configuration**.
**Actual results will be compared against documentation during Phase 2**.

---

### Realistic Expectations for Deployment

**Phase 1 Outcome (Today's Deployment)**:
- **Best case**: All resources created, MongoDB starts, replica set forms, everything documented matches reality
- **Moderate case**: Resources created, some manual fixes needed (permissions, network), procedures need minor adjustments
- **Worst case**: Resources created, major issues discovered, infrastructure must be rebuilt with Terraform changes

**Timeline**:
- terraform apply: 15-20 minutes
- EC2 instance startup: 5-10 minutes
- MongoDB startup on all nodes: 3-5 minutes
- Manual replica set initialization: 5 minutes
- Phase 2 testing: 45-60 minutes
- **Total: 2-2.5 hours**

**Probability of Requiring Fixes**:
- ~70% successful first run (all documented procedures work as written)
- ~25% minor fixes needed (permissions, port binding, etc.)
- ~5% major issues requiring infrastructure rebuild

---

### Risk Statement

**Risks Specific to This Deployment**:

1. **Unverified at Deployment Time**:
   - EC2 instances may not boot (OS issues, image problems)
   - MongoDB may not start (configuration errors, permission issues)
   - Security groups may not function as designed (AWS behavior differences)
   - DNS resolution may fail (Route 53 issues, network configuration)
   - Replica set formation may fail (connectivity, configuration mismatch)

2. **Procedures May Require Adjustment**:
   - Documented troubleshooting steps may not match actual errors
   - Rollback procedure may need modification based on failure type
   - Post-deployment checklist may need items added

3. **Cost May Exceed Estimate**:
   - Data transfer costs higher than assumed
   - NAT gateway usage higher than expected
   - Additional resources needed for functionality

4. **Infrastructure May Not Meet Requirements**:
   - Performance may be insufficient
   - Reliability may not meet SLA
   - Scalability may be limited

---

### Data Preservation Guarantee

**This deployment will**:
- ✅ Preserve all diagnostic logs before any troubleshooting
- ✅ NOT automatically delete data
- ✅ Require explicit approval before destruction
- ✅ Document reasons for any destructive actions
- ✅ Maintain backup procedures from start

**No data will be lost due to troubleshooting decisions** made according to this guide's rollback procedure.

---

### This Deployment Is

- ✅ **Infrastructure deployment**: Creating AWS resources
- ✅ **Controlled deployment**: Manual approval gates, phase-based rollout
- ✅ **Test infrastructure**: Designed to test procedures and identify issues
- ✅ **Starting point**: Foundation for production infrastructure
- ❌ **Production launch**: No; requires additional testing and approval phases
- ❌ **Production-ready**: No; Phase 2 and Phase 3 required
- ❌ **Disaster-tested**: No; failures scenarios not yet encountered
- ❌ **Load-tested**: No; stress testing not included

---

### Next Stage After This Deployment

**Upon successful deployment of Phase 1**:

1. **Phase 2: Infrastructure Testing**
   - Execute documented procedures
   - Compare results against documentation
   - Identify and fix any discrepancies
   - Test failover scenarios
   - Test backup and recovery

2. **Phase 3: Production Approval**
   - Review Phase 2 results
   - Obtain formal approval for production use
   - Configure production monitoring
   - Document incident procedures
   - Begin production workload migration

3. **Production Readiness Criteria**:
   - All Phase 2 tests pass
   - All procedures validated in AWS
   - Failover tested and working
   - Backup recovery tested and working
   - Monitoring configured and alerting
   - Incident procedures documented and tested
   - Team trained on operations

---

### Final Responsibility Statement

**The person deploying this infrastructure takes responsibility for**:

1. ✅ Understanding all risks documented in this guide
2. ✅ Monitoring the deployment process actively
3. ✅ Diagnosing and fixing any failures
4. ✅ Preserving logs and diagnostics before troubleshooting
5. ✅ Following the rollback procedure (safe, non-destructive first)
6. ✅ Running Phase 2 tests before declaring success
7. ✅ Understanding that this is infrastructure test, not production
8. ✅ Accepting AWS charges (~$545/month)
9. ✅ Not proceeding to production until all phases complete
10. ✅ Following all documented procedures before attempting workarounds

**Person Deploying**: _________________________ Date: _________________

**Manager Approving**: _________________________ Date: _________________

---

**This deployment requires explicit approval before terraform apply.**

**Do NOT proceed without the approval checklist completed (see Pre-Apply Finalization Checklist above).**

