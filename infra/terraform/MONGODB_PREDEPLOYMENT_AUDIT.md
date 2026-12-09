# MongoDB Pre-Deployment Security & Functionality Audit

**Status**: ⚠️ **CRITICAL ISSUES IDENTIFIED - NOT YET READY FOR PRODUCTION**

**Date**: September 19, 2026  
**Auditor**: Kiro  
**Purpose**: Verify MongoDB implementation against production requirements before AWS deployment

---

## Executive Summary

The Terraform configuration passes validation and produces a clean plan. However, **the plan demonstrates configuration consistency, NOT that MongoDB will successfully start, authenticate, or connect to the backend.**

**Critical blockers identified:**
1. ❌ MongoDB port assignment unverified (27017/27018/27019)
2. ❌ DNS resolution mechanism not implemented or verified
3. ❌ Replica set initialization is manual (operational risk)
4. ❌ Security configuration untested (keyfile auth, network connectivity)
5. ❌ Backup/recovery not implemented

**Recommendation**: Address all critical issues before first `terraform apply`. Do not deploy to AWS until this audit passes.

---

## Issue 1: MongoDB Port Configuration - CRITICAL

### Problem
The startup script attempts to assign different ports to each node based on hostname:
- Node 1: 27017 (if hostname contains "mongodb-rs-1")
- Node 2: 27018 (if hostname contains "mongodb-rs-2")
- Node 3: 27019 (if hostname contains "mongodb-rs-3")

MongoDB's default port is 27017. Ports 27018 and 27019 are NOT automatically assigned.

### Current Implementation
```bash
# From mongodb-startup.sh (lines 101-112)
if [[ "$HOSTNAME" == *"mongo-rs-1"* ]] || [[ "$HOSTNAME" == *"mongodb-rs-1"* ]]; then
  MONGODB_PORT="27017"
elif [[ "$HOSTNAME" == *"mongo-rs-2"* ]] || [[ "$HOSTNAME" == *"mongodb-rs-2"* ]]; then
  MONGODB_PORT="27018"
elif [[ "$HOSTNAME" == *"mongo-rs-3"* ]] || [[ "$HOSTNAME" == *"mongodb-rs-3"* ]]; then
  MONGODB_PORT="27019"
else
  MONGODB_PORT="27017"
fi
```

### Verification Required

**1. AWS EC2 Instance Hostnames**

Need to verify that EC2 instances will have predictable hostnames matching the pattern. In AWS:
- EC2 instances assigned by Terraform tags: `Name = "mallchain-production-mongodb-rs-1"`, etc.
- The **private DNS name** (e.g., `ip-10-0-1-42.ec2.internal`) may not match `mongodb-rs-*` pattern
- The **EC2 hostname** (set by user data or EC2 metadata) depends on AWS region settings

**Required Test**:
```bash
# After first EC2 deployment, SSH into primary node and verify:
hostname
# Expected: should contain "mongodb-rs-1" or "mongo-rs-1"
# If not, the port assignment will fail (all nodes default to 27017)
```

**Issue**: The script has **no fallback for unpredictable hostnames**. If AWS assigns `ip-10-0-1-42.ec2.internal`, the port detection fails silently, and all nodes start on 27017.

### Correction Required

**Option A: Use AWS EC2 Tag-Based Hostname** (Recommended)
```bash
# In mongodb-startup.sh, detect node index from AWS tags
INSTANCE_ID=$(ec2-metadata --instance-id | cut -d' ' -f2)
NODE_INDEX=$(aws ec2 describe-instances \
  --instance-ids $INSTANCE_ID \
  --region $AWS_REGION \
  --query 'Reservations[0].Instances[0].Tags[?Key==`NodeIndex`].Value' \
  --output text)

if [ "$NODE_INDEX" == "1" ]; then
  MONGODB_PORT="27017"
elif [ "$NODE_INDEX" == "2" ]; then
  MONGODB_PORT="27018"
elif [ "$NODE_INDEX" == "3" ]; then
  MONGODB_PORT="27019"
fi
```

**Option B: Set Custom Hostname via User Data** (Alternative)
```bash
# In mongodb-startup.sh, set hostname explicitly
NODE_NUMBER=$(echo $INSTANCE_ID | tail -c 2)  # Extract from instance ID
hostnamectl set-hostname mongodb-rs-$NODE_NUMBER
# Then port detection works as coded
```

**Option C: Use Standard 27017 for All** (Simplest)
```bash
# All nodes on same port (requires all in same subnet with no port conflicts)
# BUT: Defeats the purpose of using different ports for monitoring/debugging
MONGODB_PORT="27017"
```

### Current Status
❌ **UNVERIFIED** - No test confirming hostname matches pattern  
❌ **FALLBACK MISSING** - Silent failure if hostname doesn't match  
❌ **RISKY** - All nodes could start on 27017, causing bind failures

### Required Action
1. **Update startup script** to detect node index reliably (Option A recommended)
2. **Add verification** that port assignment succeeded
3. **Test** with actual AWS EC2 instances before production deploy

---

## Issue 2: DNS Resolution - CRITICAL

### Problem
The `rs.initiate()` configuration uses hostnames:
```javascript
mongodb-rs-1.internal:27017
mongodb-rs-2.internal:27018
mongodb-rs-3.internal:27019
```

These hostnames **must resolve** to MongoDB nodes for replica set to form. No DNS mechanism is configured.

### Current Implementation
- **Terraform Configuration**: No Route 53 hosted zone created
- **Startup Script**: No DNS registration mechanism
- **Documentation**: Assumes `.internal` domain exists (it doesn't)

### AWS DNS Options

**Option 1: AWS Route 53 Private Hosted Zone** (Recommended for Production)
```terraform
# Create private hosted zone
resource "aws_route53_zone" "mongodb_private" {
  name    = "mongodb.internal"
  vpc {
    vpc_id = var.vpc_id
  }
  tags = {
    Name = "mongodb-private-zone"
  }
}

# Create A records for each node
resource "aws_route53_record" "mongodb_rs_1" {
  zone_id = aws_route53_zone.mongodb_private.zone_id
  name    = "mongodb-rs-1.mongodb.internal"
  type    = "A"
  ttl     = 300
  records = [aws_instance.mongodb_rs_1.private_ip]
}
```

**Option 2: VPC Endpoints + DNS Resolution** (Alternative)
- Use VPC DNS resolution for private IPs
- Configure `/etc/hosts` in each MongoDB instance
- **Problem**: Not dynamic; requires manual updates if IPs change

**Option 3: Hostname from EC2 Private DNS** (Simplest, Limited)
```javascript
rs.initiate({
  members: [
    { _id: 0, host: aws_instance.mongodb_rs_1.private_dns + ":27017" },
    { _id: 1, host: aws_instance.mongodb_rs_2.private_dns + ":27018" },
    { _id: 2, host: aws_instance.mongodb_rs_3.private_dns + ":27019" }
  ]
})
```
AWS generates private DNS names automatically (e.g., `ip-10-0-1-42.ec2.internal`). These are guaranteed to resolve within VPC.

### Verification Required

**Critical Test** (before `rs.initiate()`):
```bash
# SSH into primary MongoDB node
mongosh admin

# Attempt to resolve each secondary hostname
db.adminCommand({ping: 1})  # Test connection from primary

# Manually test DNS resolution
nslookup mongodb-rs-1.internal
nslookup mongodb-rs-2.internal
nslookup mongodb-rs-3.internal
# All must resolve to correct private IPs
```

### Current Status
❌ **NOT IMPLEMENTED** - No DNS mechanism configured  
❌ **WILL FAIL** - `.internal` domain doesn't exist  
❌ **rs.initiate() BLOCKED** - Cannot form replica set without DNS

### Required Action
1. **Implement Route 53 private hosted zone** in Terraform
2. **Create A records** for mongodb-rs-1, mongodb-rs-2, mongodb-rs-3
3. **Test DNS resolution** from within VPC before `rs.initiate()`
4. **Update documentation** with correct hostnames (from Terraform outputs)

---

## Issue 3: Replica Set Initialization - OPERATIONAL RISK

### Problem
Replica set initialization is **entirely manual**. Procedure:
1. Deploy infrastructure with `terraform apply`
2. Wait for EC2 instances to boot
3. SSH into primary node
4. Manually execute `rs.initiate({...})`
5. Manually create admin user
6. Deploy backend

**Risks**:
- If initialization steps are missed, backend fails silently
- No automation to verify replica set is healthy
- Manual steps are error-prone (hostname typos, wrong port numbers)
- Deployment takes 20+ minutes with manual steps
- Failed initialization leaves infrastructure partially functional

### Current Implementation
Documentation says: "Replica set initialization is a separate manual step post-deployment"

### Idempotent Initialization Solution

**Recommended Approach: Lambda Function for Post-Deploy Initialization**

Create a Lambda that runs after Terraform deployment:
```bash
# What it would do:
1. Get MongoDB node IPs/DNS from Terraform outputs
2. Connect to primary node
3. Check if replica set already initialized (rs.status())
4. If not initialized, run rs.initiate()
5. Create admin user if not exists
6. Verify all members joined (health check)
7. Return status to CloudFormation/Lambda response
```

**Alternative: User Data Script with Retry Logic**

Modify MongoDB startup script to:
```bash
# After MongoDB starts on primary node:
if [ "$IS_PRIMARY" == "true" ]; then
  # Wait for secondary nodes to start
  sleep 60
  
  # Initialize replica set (idempotent: rs.initiate() fails gracefully if already done)
  mongosh admin << EOF
    rs.initiate({
      _id: "mallchain-rs",
      members: [
        { _id: 0, host: "$PRIMARY_DNS:27017", priority: 10 },
        { _id: 1, host: "$SECONDARY_1_DNS:27018", priority: 5 },
        { _id: 2, host: "$SECONDARY_2_DNS:27019", priority: 5 }
      ]
    })
EOF
  
  # Monitor status
  for i in {1..30}; do
    STATUS=$(mongosh admin --eval 'rs.status().ok' --quiet)
    if [ "$STATUS" == "1" ]; then
      echo "Replica set initialized successfully"
      break
    fi
    sleep 5
  done
fi
```

### Verification Required

**Test Sequence**:
1. ✅ Manual initialization works (tested in non-prod)
2. ✅ Idempotent - can run twice without error
3. ✅ Handles failure gracefully (secondary not available yet)
4. ✅ Backend can connect after initialization
5. ✅ Failover works (kill primary, secondary becomes primary)

### Current Status
❌ **MANUAL ONLY** - No automation  
❌ **ERROR-PRONE** - Requires operator to execute exact commands  
❌ **OPERATIONALLY RISKY** - Failed initialization leaves ambiguous state

### Required Action
1. **Implement idempotent initialization** in startup script or Lambda
2. **Add health checks** to verify replica set formed successfully
3. **Test initialization procedure** with actual AWS EC2 instances
4. **Document rollback procedure** if initialization fails

---

## Issue 4: Security Configuration - UNTESTED

### Problem Statements

#### 4.1 Keyfile Authentication - Not Verified
- Keyfile stored in AWS Secrets Manager: ✅ Documented
- Keyfile retrieved on startup: ✅ Code exists
- **Actual authentication works**: ❌ UNTESTED

**Test Required**:
```bash
# 1. Start MongoDB on primary with keyfile
mongosh admin --eval "db.adminCommand({ping: 1})"
# Expected: works without password (admin user not yet created)

# 2. Create admin user
db.createUser({user: "admin", pwd: "test", roles: ["root"]})

# 3. Try to connect without auth - should fail
mongosh admin --eval "db.adminCommand({ping: 1})"
# Expected: Error 13 (Unauthorized)

# 4. Connect with auth - should succeed
mongosh admin -u admin -p test --eval "db.adminCommand({ping: 1})"
# Expected: { ok: 1 }

# 5. Replica set members authenticate with keyfile (automatic)
# Verify in logs that internal replication works
tail -f /var/log/mongodb/mongod.log | grep -i "replication"
```

#### 4.2 Backend-to-MongoDB Connectivity - Not Verified
- Security groups allow 27017-27019: ✅ Configured
- Backend can resolve MongoDB hostname: ❌ UNTESTED
- Backend connection string works: ❌ UNTESTED

**Test Required**:
```bash
# SSH into backend EC2
# Attempt MongoDB connection using exact connection string:
mongosh 'mongodb://mallchain:PASSWORD@mongodb-rs-1.internal:27017,mongodb-rs-2.internal:27018,mongodb-rs-3.internal:27019/marketplace?authSource=marketplace&replicaSet=mallchain-rs'

# Expected: successful connection
# Actual: will likely fail (DNS won't resolve, or keyfile issue)
```

#### 4.3 Replica Set Communication - Not Verified
- Internal replication on 27017-27019: ✅ Configured
- Replica set members reach each other: ❌ UNTESTED
- Replication lag acceptable: ❌ UNTESTED

**Test Required**:
```bash
# On primary
mongosh admin -u admin -p PASSWORD --eval "rs.status()"

# Expected output:
# {
#   members: [
#     { _id: 0, name: '...:27017', state: 1, stateStr: 'PRIMARY' },
#     { _id: 1, name: '...:27018', state: 2, stateStr: 'SECONDARY', optime: {...} },
#     { _id: 2, name: '...:27019', state: 2, stateStr: 'SECONDARY', optime: {...} }
#   ]
# }

# If any member shows state: 8 (DOWN), network/DNS is broken
```

#### 4.4 Security Group Rules - Not Deployed Yet
- Rules exist in Terraform: ✅ Yes
- Rules actually created in AWS: ❌ Not yet (pending terraform apply)
- Rules work as expected: ❌ UNTESTED

**Verification after deployment**:
```bash
aws ec2 describe-security-groups \
  --group-ids sg-xxxxx \
  --region us-east-1 \
  --query 'SecurityGroups[0].IpPermissions[?FromPort==`27017`]'

# Must show:
# - Ingress on 27017-27019 from backend security group
# - Ingress on 27017-27019 from VPC CIDR (internal replication)
```

### Current Status
❌ **ALL SECURITY CONFIGURATION UNTESTED**  
❌ **RISK**: Infrastructure deploys, but MongoDB doesn't work  
❌ **RISK**: Silent failures without clear error messages

### Required Action
1. **Write test suite** for MongoDB configuration
2. **Test after first deployment** before deploying backend
3. **Verify keyfile authentication** works
4. **Verify backend connectivity** works
5. **Verify replica set communication** works
6. **Document any configuration adjustments** needed

---

## Issue 5: Backup & Recovery - Not Implemented

### Problem
Production MongoDB without backups is unacceptable. Current implementation:
- ❌ No EBS snapshot schedule
- ❌ No backup automation
- ❌ No restore procedure documented
- ❌ No RTO/RPO targets defined

### Production Requirements
**Acceptable for initial launch**:
- Daily EBS snapshots (automated via AWS Data Lifecycle Manager)
- 7-day retention
- Documented restore procedure

**Not acceptable**:
- No backups
- Manual backup process
- No restore testing

### Required Action Before Production
1. **Create AWS Data Lifecycle Manager policy**:
   - Target: MongoDB EBS volumes (mongodb-rs-*-data)
   - Schedule: Daily at 2 AM UTC
   - Retention: 7 days

2. **Document restore procedure**:
   - How to create volume from snapshot
   - How to attach to new instance
   - How to restart MongoDB
   - How to verify data integrity

3. **Test restore** (non-prod):
   - Restore from snapshot
   - Verify MongoDB starts
   - Verify data intact

4. **Terraform code** to create backup policy:
```terraform
resource "aws_dlm_lifecycle_policy" "mongodb_backups" {
  description = "Daily snapshots of MongoDB EBS volumes"
  execution_role_arn = aws_iam_role.dlm.arn
  state = "ENABLED"
  
  policy_details {
    policy_type = "EBS_SNAPSHOT_MANAGEMENT"
    
    resource_types = ["VOLUME"]
    
    target_tags = {
      Name = "mongodb-rs-*-data"
    }
    
    schedules {
      name = "daily-backups"
      
      create_rule {
        interval = 24
        interval_unit = "HOURS"
        times = ["02:00"]
      }
      
      retain_rule {
        count = 7
      }
      
      tags_to_add = {
        BackupPolicy = "mongodb-daily"
      }
    }
  }
}
```

### Current Status
❌ **NO BACKUP AUTOMATION CONFIGURED**  
❌ **PRODUCTION-CRITICAL RISK**: Data loss without recovery  
❌ **COMPLIANCE ISSUE**: Likely violates your operational requirements

### Required Action
1. Implement DLM lifecycle policy in Terraform
2. Test restore procedure
3. Document backup retention policy
4. Define RTO (Recovery Time Objective) and RPO (Recovery Point Objective)

---

## Issue 6: Failover & HA - Configured But Untested

### Problem
Replica set failover is configured:
- 3 members spread across 3 AZs ✅
- Quorum possible (2 of 3) ✅
- Automatic failover enabled ✅

**BUT**:
- Never tested with actual instances
- Failover behavior unknown
- Time to failover unknown
- Data loss during failover not verified

### Verification Required

**Test Failover** (after first deployment):
```bash
# 1. Monitor replica set status
mongosh admin -u admin -p PASSWORD --eval "rs.status()" --host primary-ip

# 2. SSH into primary and kill MongoDB
sudo systemctl stop mongod

# 3. Observe failover (should take 5-10 seconds)
# Re-run rs.status() - should show new primary

# 4. Verify data intact on new primary
use marketplace
db.test.findOne()

# 5. Restart original primary
sudo systemctl start mongod

# 6. Verify it rejoins as secondary
```

### Current Status
⚠️ **CONFIGURED BUT UNTESTED** - Behavior unknown  
⚠️ **RISK**: Failover may not work as expected

### Required Action
1. Test failover after first deployment
2. Document failover time
3. Verify no data loss during failover
4. Plan for manual intervention if needed

---

## Issue 7: Client TLS - NOT IMPLEMENTED

### Assessment
You noted TLS is listed as "future enhancement." **This requires a decision**:

**Option A: Deploy without TLS** (Current plan)
- Backend → MongoDB: Same VPC, private network only
- Risk: Internal network eavesdropping (low, but possible)
- Time to market: Faster
- Compliance: May not meet enterprise requirements

**Option B: Implement TLS before launch** (Recommended)
- Generate MongoDB server certificates
- Configure TLS in mongod.conf
- Update backend connection string to use `tls=true`
- Time: 2-4 hours additional work
- Compliance: Better

**Recommendation**: Implement TLS before first production deployment.

### Required Implementation
1. Generate CA certificate (or use AWS Certificate Manager)
2. Generate server certificates for each MongoDB node
3. Update mongod.conf to enable TLS
4. Update backend connection string: `mongodb://...?tls=true&tlsCAFile=/path/to/ca.pem`
5. Test TLS connection

### Current Status
⚠️ **TLS NOT IMPLEMENTED** - Should be addressed before production

---

## Combined Verification Checklist

### Before First terraform apply
- [ ] Verify startup script hostname detection or update for Tag-based detection
- [ ] Implement Route 53 private hosted zone (or alternative DNS)
- [ ] Verify EC2 instance naming follows expected pattern
- [ ] Test port assignment with actual EC2 instances
- [ ] Implement backup policy (DLM or equivalent)
- [ ] Implement optional: TLS configuration

### After terraform apply (Before Backend Deployment)
- [ ] Verify EC2 instances started successfully
- [ ] SSH into primary node and verify MongoDB running
- [ ] Check mongod.conf port matches expected value
- [ ] Test DNS resolution of secondary nodes
- [ ] Initialize replica set manually (or verify automation worked)
- [ ] Create admin and application users
- [ ] Verify keyfile authentication works
- [ ] Test backend connectivity to MongoDB
- [ ] Verify replica set health: `rs.status()`
- [ ] Test failover (kill primary, monitor election)
- [ ] Verify data replication (insert on primary, read from secondary)
- [ ] Review CloudWatch logs for errors

### Before Declaring "Production Ready"
- [ ] Backup/restore procedure tested
- [ ] Failover tested and time-to-failover documented
- [ ] Security groups verified in AWS console
- [ ] TLS connectivity verified (if implemented)
- [ ] Load test with backend application
- [ ] Monitoring and alerting configured

---

## Summary of Critical Blockers

| Issue | Status | Blocker | Impact |
|-------|--------|---------|--------|
| Port Configuration | ⚠️ Risky | YES | All nodes may start on port 27017 (bind failure) |
| DNS Resolution | ❌ Missing | YES | Cannot form replica set (hostnames don't resolve) |
| Replica Init | ⚠️ Manual | MEDIUM | Operational risk, error-prone, not automated |
| Security (Untested) | ⚠️ Config only | MEDIUM | May fail after deployment (auth, connectivity) |
| Backup/Recovery | ❌ Missing | YES | Production data loss risk |
| TLS | ❌ Not implemented | MEDIUM | Network security gap (internal only, but still risky) |

---

## Recommended Next Steps

### Phase 1: Fix Critical Blockers (Before First Deployment)
1. **DNS**: Implement Route 53 private hosted zone + A records
2. **Port Configuration**: Add Tag-based hostname detection
3. **Backup Policy**: Implement DLM lifecycle policy
4. **Test Startup**: Verify startup script works with actual EC2 (use sandbox/dev environment)

### Phase 2: Test Configuration (After First Terraform Apply)
1. SSH into MongoDB nodes and verify operation
2. Test DNS resolution between nodes
3. Initialize replica set (automated or manual)
4. Test backend connectivity
5. Verify security groups in AWS console

### Phase 3: Validate Security & Operations
1. Test failover scenario
2. Test backup/restore
3. Implement TLS (if decided for initial launch)
4. Final security review

### Phase 4: Production Deployment
1. Apply Terraform with all fixes in place
2. Verify all manual tests pass
3. Deploy backend application
4. Monitor for 24+ hours before declaring success

---

## Files Requiring Changes

**High Priority**:
- `infra/terraform/userdata/mongodb-startup.sh`: Port detection, hostname, idempotent init
- `infra/terraform/modules/mongodb-replica/main.tf`: Add DNS infrastructure
- `infra/terraform/data-services.tf`: Add backup policy resources
- `MONGODB_IMPLEMENTATION_GUIDE.md`: Update with DNS setup, TLS info

**Medium Priority**:
- `backend/.env`: Document final MongoDB URI
- Deployment runbook: Add verification steps

---

## Conclusion

**Current Status**: ⚠️ **NOT READY FOR PRODUCTION DEPLOYMENT**

The Terraform configuration is structurally sound and passes validation. However, critical operational gaps remain:

1. **Port configuration** may fail silently
2. **DNS resolution** not implemented
3. **Backup/recovery** missing
4. **No verification** that components actually work together
5. **Manual initialization** is error-prone

**Recommendation**: 
- Address all critical blockers (DNS, port config, backups)
- Test startup script with actual EC2 instances in sandbox
- Complete Phase 2 verification steps after first `terraform apply`
- Only then proceed with backend deployment

**Timeline Estimate**:
- Fixes: 3-5 hours
- Testing: 2-3 hours
- Total: 5-8 hours before production-ready status

**This is not a failure of the implementation—it's confirmation that infrastructure as complex as MongoDB requires systematic pre-deployment verification before committing to production.**

---

**Next Action**: Review this audit with your team, decide on TLS implementation, and approve proceeding to Phase 1 (Critical Blockers fixes).
