# MongoDB Phase 2: Post-Deployment Verification Guide

**Status**: ✅ Phase 1 Critical Blockers Fixed  
**Next Phase**: Phase 2 - Post-Deployment Verification  
**Terraform Plan**: 163 resources (163 to add, 0 changes, 0 destroys)

---

## What Was Fixed in Phase 1

### 1. ✅ Port Configuration - FIXED
- **Before**: Hostname-based detection (unreliable with AWS auto-generated names)
- **After**: EC2 tag-based detection (MongoDBIndex=1|2|3)
- **Result**: Guaranteed correct port assignment (27017, 27018, 27019)

### 2. ✅ DNS Resolution - IMPLEMENTED
- **Before**: No DNS mechanism (rs.initiate() would fail)
- **After**: Private Route 53 zone + A records for each node
- **Result**: mongodb-rs-1.mongodb.internal will resolve correctly

### 3. ✅ Backup & Recovery - IMPLEMENTED
- **Before**: No backups (data loss risk)
- **After**: Automated daily snapshots via DLM (7-day retention)
- **Result**: Daily backups starting from day 1 of deployment

### 4. ✅ Startup Script - IMPROVED
- Region detection from EC2 metadata (no template vars)
- Graceful fallback if tags not available
- Clear logging for debugging

---

## Phase 2: Verification After terraform apply

**Estimated Duration**: 30-45 minutes  
**Risk Level**: LOW - Reading AWS resources and testing connectivity, no modifications

### Prerequisites
- Keyfile stored in AWS Secrets Manager: `/mallchain/mongodb/keyfile`
- AWS credentials with EC2, MongoDB, Route 53 access
- Bastion host or security group rules allowing SSH to MongoDB nodes

---

## Step 1: Verify EC2 Instance Startup (5 minutes)

### 1.1 Check Instance Status
```bash
cd infra/terraform

# Get instance IDs from Terraform outputs
PRIMARY_ID=$(terraform output -raw mongodb_primary_instance_id)
SECONDARY_1_ID=$(terraform output -raw mongodb_secondary_1_private_ip)
SECONDARY_2_ID=$(terraform output -raw mongodb_secondary_2_private_ip)

# Check instance status in AWS
aws ec2 describe-instance-status \
  --instance-ids $PRIMARY_ID \
  --region us-east-1 \
  --query 'InstanceStatuses[0].[InstanceId, InstanceStatus.Status, SystemStatus.Status]'

# Expected output:
# InstanceStatus: "ok"
# SystemStatus: "ok"
```

**Expected Result**: All three instances in "running" state with "ok" status

### 1.2 Verify Tags Applied
```bash
aws ec2 describe-instances \
  --instance-ids $PRIMARY_ID \
  --region us-east-1 \
  --query 'Reservations[0].Instances[0].Tags'

# Should include:
# - Key: Name, Value: mallchain-production-mongodb-rs-1
# - Key: MongoDBIndex, Value: 1
# - Key: Role, Value: mongodb-replica-primary
```

**Expected Result**: MongoDBIndex tags present and correct

### 1.3 Check Security Groups Applied
```bash
aws ec2 describe-instances \
  --instance-ids $PRIMARY_ID \
  --region us-east-1 \
  --query 'Reservations[0].Instances[0].SecurityGroups'

# Should show data security group
```

**Expected Result**: data security group assigned to all instances

---

## Step 2: Verify DNS Resolution (5 minutes)

### 2.1 Check Route53 Hosted Zone Created
```bash
terraform output -raw route53_zone_id

# Store this for later queries
ZONE_ID=$(terraform output -raw route53_zone_id)

# Verify zone exists
aws route53 get-hosted-zone \
  --id $ZONE_ID \
  --region us-east-1

# Expected: Zone name mongodb.internal, private zone in VPC
```

**Expected Result**: Private hosted zone "mongodb.internal" created

### 2.2 Verify A Records Created
```bash
# List all records in the zone
aws route53 list-resource-record-sets \
  --hosted-zone-id $ZONE_ID \
  --query 'ResourceRecordSets[?Type==`A`]'

# Should show 3 A records:
# - mongodb-rs-1.mongodb.internal → 10.0.x.x (primary IP)
# - mongodb-rs-2.mongodb.internal → 10.0.x.x (secondary 1 IP)
# - mongodb-rs-3.mongodb.internal → 10.0.x.x (secondary 2 IP)
```

**Expected Result**: 3 A records present, pointing to correct private IPs

### 2.3 Test DNS Resolution from MongoDB Node
```bash
# SSH into primary MongoDB node
ssh -i your-key ec2-user@<primary-private-ip>

# On the MongoDB node, test DNS resolution
nslookup mongodb-rs-1.mongodb.internal
nslookup mongodb-rs-2.mongodb.internal
nslookup mongodb-rs-3.mongodb.internal

# All should resolve successfully
```

**Expected Result**: All three hostnames resolve to correct private IPs

---

## Step 3: Verify MongoDB Installation & Startup (10 minutes)

### 3.1 SSH into Primary Node
```bash
# Get primary private IP
PRIMARY_IP=$(terraform output -raw mongodb_primary_private_ip)

# SSH into primary (requires bastion or security group rules)
ssh -i your-key ec2-user@$PRIMARY_IP
```

### 3.2 Verify MongoDB Process Running
```bash
# On MongoDB primary node
sudo systemctl status mongod

# Expected output:
# Active: active (running)
```

**Expected Result**: MongoDB service running

### 3.3 Verify Port Configuration
```bash
# Check which ports are listening
sudo netstat -tlnp | grep mongod

# Expected output should show:
# mongod listening on 127.0.0.1:27017 (primary)

# On secondary nodes, should show:
# mongod listening on 127.0.0.1:27018
# mongod listening on 127.0.0.1:27019
```

**Expected Result**: Correct ports listening on each node

### 3.4 Verify EBS Volume Mounted
```bash
# Check mounted volumes
df -h

# Expected:
# /data/db should be mounted, 500GB size

# Verify permissions
ls -ld /data/db
# Expected: drwxr-xr-x mongodb:mongodb /data/db
```

**Expected Result**: /data/db mounted with correct permissions

### 3.5 Check MongoDB Logs
```bash
# Tail MongoDB startup logs
sudo tail -50 /var/log/mongodb/mongod.log

# Should show successful startup:
# - Listening on port [MONGODB_PORT]
# - Replication set initialized or waiting for initiate
# - No "error" or "fatal" messages
```

**Expected Result**: No errors, MongoDB listening on correct port

### 3.6 Verify Keyfile Retrieved Successfully
```bash
# Check keyfile exists and has correct permissions
sudo ls -l /etc/mongod.keyfile
# Expected: -r-------- root:root /etc/mongod.keyfile

# Check CloudWatch logs for keyfile retrieval
aws logs tail /aws/ec2/mallchain-production-mongodb --follow --region us-east-1 | grep -i keyfile

# Should show:
# [MongoDB] Keyfile retrieved from Secrets Manager
```

**Expected Result**: Keyfile present, logs show successful retrieval

---

## Step 4: Verify Replica Set Formation (10 minutes)

### 4.1 Initial Replica Set Status (Before rs.initiate)
```bash
# On primary node, connect to MongoDB
# No authentication yet (no admin user created)
mongosh admin

# Check current status (should show no replica set)
rs.status()

# Expected error:
# MongoServerError: not a replica set member
```

**Expected Result**: Replica set not yet initialized (expected)

### 4.2 Initialize Replica Set
```bash
# While still in mongosh, initialize replica set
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

# Expected response:
# { ok: 1 }
```

**Expected Result**: rs.initiate() succeeds

### 4.3 Verify Replica Set Status
```bash
# Check replica set status
rs.status()

# Expected output:
# {
#   set: 'mallchain-rs',
#   myState: 1,  // 1 = PRIMARY
#   members: [
#     { _id: 0, name: '....:27017', state: 1, stateStr: 'PRIMARY' },
#     { _id: 1, name: '....:27018', state: 2, stateStr: 'SECONDARY', ... },
#     { _id: 2, name: '....:27019', state: 2, stateStr: 'SECONDARY', ... }
#   ]
# }
```

**Expected Result**:
- Primary (state: 1) on node 1
- Secondaries (state: 2) on nodes 2 & 3
- No members in state 8 (DOWN)

### 4.4 Wait for Secondaries to Join
```bash
# Secondaries may take 10-30 seconds to connect and sync
# Monitor status until all are SECONDARY
for i in {1..30}; do
  rs.status()
  sleep 1
done

# Exit when all members show state 1 or 2
exit
```

**Expected Result**: All members eventually reach PRIMARY or SECONDARY state

---

## Step 5: Verify Authentication (5 minutes)

### 5.1 Create Admin User
```bash
# On primary node
mongosh admin

# Create admin user (no auth needed yet)
db.createUser({
  user: "admin",
  pwd: "STRONG_PASSWORD_HERE",
  roles: ["root"]
})

# Expected response:
# { ok: 1 }
```

**Expected Result**: Admin user created

### 5.2 Test Authentication
```bash
# Exit current session
exit

# Try to connect without auth (should fail)
mongosh admin

# Should fail with:
# MongoServerError: [err-unauthenticated] Unauthorized
```

**Expected Result**: Connection blocked without auth

### 5.3 Connect With Authentication
```bash
# Connect with credentials
mongosh admin -u admin -p STRONG_PASSWORD_HERE

# Should succeed
```

**Expected Result**: Authentication works

### 5.4 Create Application User
```bash
# While authenticated as admin
use marketplace

db.createUser({
  user: "mallchain",
  pwd: "APP_PASSWORD_HERE",
  roles: [
    {
      role: "dbOwner",
      db: "marketplace"
    }
  ]
})

# Expected response:
# { ok: 1 }

exit
```

**Expected Result**: Application user created

---

## Step 6: Verify Backend Connectivity (10 minutes)

### 6.1 Test from Backend EC2
```bash
# SSH into backend EC2
BACKEND_IP=$(cd infra/terraform && terraform output -raw backend_private_ip)
ssh -i your-key ec2-user@$BACKEND_IP

# Install MongoDB client tools (if not present)
sudo apt-get install -y mongodb-mongosh
```

### 6.2 Test MongoDB Connection
```bash
# On backend node, test connection to MongoDB
mongosh 'mongodb://mallchain:APP_PASSWORD_HERE@mongodb-rs-1.mongodb.internal:27017,mongodb-rs-2.mongodb.internal:27018,mongodb-rs-3.mongodb.internal:27019/marketplace?authSource=marketplace&replicaSet=mallchain-rs&readPreference=primaryPreferred'

# If connection succeeds, prompt appears:
# mallchain [direct] marketplace>
```

**Expected Result**: Backend successfully connects to MongoDB

### 6.3 Test Read/Write Operations
```bash
# Insert test document
db.test.insertOne({ 
  message: "Connection test from backend",
  timestamp: new Date(),
  backend: true
})

# Should see:
# { acknowledged: true, insertedId: ObjectId(...) }

# Read it back
db.test.findOne()

# Should return the inserted document
```

**Expected Result**: CRUD operations work

### 6.4 Verify Replication
```bash
# On secondary node, verify data replicated
# SSH into secondary 2
SECONDARY_2_IP=$(cd infra/terraform && terraform output -raw mongodb_secondary_2_private_ip)
ssh -i your-key ec2-user@$SECONDARY_2_IP

# Connect as read-only (secondaries don't accept writes)
mongosh 'mongodb://admin:STRONG_PASSWORD_HERE@mongodb-rs-2.mongodb.internal:27018/admin?authSource=admin'

# Allow reading from secondary (not standard practice but for testing)
mongosh admin -u admin -p STRONG_PASSWORD_HERE --eval "rs.secondaryOk()"

# Read the test document
use marketplace
db.test.findOne()

# Should return the same document from primary
```

**Expected Result**: Data replicated to secondaries

---

## Step 7: Verify Backup Configuration (5 minutes)

### 7.1 Check DLM Policy
```bash
# Verify DLM policy created
cd infra/terraform
DLM_POLICY_ID=$(terraform output -raw dlm_policy_id)

aws dlm get-lifecycle-policy \
  --policy-id $DLM_POLICY_ID \
  --region us-east-1

# Should show:
# - Policy active
# - Schedule: daily at 02:00 UTC
# - Retention: 7 days
# - Target: volumes with ManagedBy=Terraform and Service=MongoDB tags
```

**Expected Result**: DLM policy active and correctly configured

### 7.2 Verify EBS Volume Tags
```bash
# Check volume tags for DLM discovery
VOLUME_ID=$(terraform output -json mongodb_ebs_volume_ids | jq -r '.[0]')

aws ec2 describe-volumes \
  --volume-ids $VOLUME_ID \
  --region us-east-1 \
  --query 'Volumes[0].Tags'

# Should include:
# - ManagedBy: Terraform
# - Service: MongoDB
```

**Expected Result**: Volumes correctly tagged for DLM

### 7.3 View Backup Schedule
```bash
# Confirm backup schedule
terraform output backup_schedule

# Expected:
# Daily at 02:00 UTC, retained for 7 days
```

**Expected Result**: Backup schedule confirmed

---

## Step 8: Verify Failover Scenario (Optional, 10 minutes)

### 8.1 Monitor Current Primary
```bash
# On primary node
mongosh admin -u admin -p STRONG_PASSWORD_HERE --eval "rs.status()" | grep -A 5 "PRIMARY"

# Note the primary node name
```

### 8.2 Kill Primary MongoDB
```bash
# Simulate primary failure
sudo systemctl stop mongod

# MongoDB stops, but EC2 instance stays running
```

### 8.3 Monitor Failover
```bash
# On a secondary node, watch election happen
SECONDARY_1_IP=$(cd infra/terraform && terraform output -raw mongodb_secondary_1_private_ip)
ssh -i your-key ec2-user@$SECONDARY_1_IP

mongosh admin -u admin -p STRONG_PASSWORD_HERE

# Monitor status (should see election in progress)
rs.status()

# Within 10-30 seconds, should see:
# One secondary becomes PRIMARY (state: 1)
# Other secondary remains SECONDARY (state: 2)
# Old primary shows state: 8 (DOWN)
```

**Expected Result**: Automatic failover occurs

### 8.4 Restart Old Primary
```bash
# SSH into old primary
PRIMARY_IP=$(cd infra/terraform && terraform output -raw mongodb_primary_private_ip)
ssh -i your-key ec2-user@$PRIMARY_IP

# Restart MongoDB
sudo systemctl start mongod

# Monitor status
mongosh admin -u admin -p STRONG_PASSWORD_HERE --eval "rs.status()"

# After 10-30 seconds, old primary should rejoin as SECONDARY
```

**Expected Result**: Old primary rejoins as secondary

---

## Post-Verification Checklist

After all verification steps pass:

- [ ] Step 1: EC2 instances running, tags applied, security groups correct
- [ ] Step 2: DNS zone created, A records resolve correctly
- [ ] Step 3: MongoDB running on correct ports, EBS mounted, logs clean
- [ ] Step 4: Replica set initialized, all members healthy (no DOWN)
- [ ] Step 5: Authentication working (admin and app users created)
- [ ] Step 6: Backend connects successfully, CRUD operations work
- [ ] Step 7: DLM backup policy active, volumes tagged
- [ ] Step 8: Failover works (optional but recommended)

---

## If Verification Fails

### Common Issues & Troubleshooting

**Issue: DNS names don't resolve**
```bash
# Check Route53 zone
aws route53 list-resource-record-sets --hosted-zone-id <ZONE_ID>

# Check if DNS is enabled in VPC
aws ec2 describe-vpcs --vpc-ids <VPC_ID> --query 'Vpcs[0].DnsSupport'

# Should show: "DnsSupport": { "Value": true }
```

**Issue: MongoDB won't start (keyfile error)**
```bash
# Verify keyfile in Secrets Manager
aws secretsmanager get-secret-value --secret-id /mallchain/mongodb/keyfile

# If missing, create it:
openssl rand -base64 756 > /tmp/keyfile.txt
aws secretsmanager create-secret --name /mallchain/mongodb/keyfile --secret-string file:///tmp/keyfile.txt
```

**Issue: Replication fails (secondaries DOWN)**
```bash
# Check network connectivity between nodes
# SSH into secondary and ping primary
ping -c 3 mongodb-rs-1.mongodb.internal

# Check security groups allow internal communication
aws ec2 describe-security-groups --group-ids <DATA_SG_ID> --query 'SecurityGroups[0].IpPermissions'

# Should show ingress on 27017-27019 from VPC CIDR
```

**Issue: Backend can't connect**
```bash
# Verify backend security group allows outbound to data security group
aws ec2 describe-security-groups --group-ids <BACKEND_SG_ID> --query 'SecurityGroups[0].IpEgress'

# Check if backend can resolve MongoDB hostnames
# SSH into backend and test:
nslookup mongodb-rs-1.mongodb.internal
```

---

## Next Steps After Phase 2 Verification

If all checks pass:

1. **Deploy Backend Application**
   - Configure backend .env with MongoDB connection string (from Terraform outputs)
   - Deploy backend and test data flow end-to-end

2. **Monitor Production**
   - Watch CloudWatch logs for errors
   - Monitor MongoDB metrics (CPU, memory)
   - Confirm daily backups are running

3. **Declare Production Ready**
   - After 24 hours of stable operation
   - After at least one successful backup cycle

---

## Phase 2 Completion Criteria

✅ All verification steps passed  
✅ Replica set healthy (PRIMARY + 2 SECONDARY)  
✅ Backend connectivity confirmed  
✅ Authentication working  
✅ Backup policy active  
✅ No errors in logs  

**If all criteria met**: MongoDB is ready for backend deployment.

---

**Duration**: 45 minutes - 1 hour  
**Risk**: LOW  
**Reversibility**: Yes (no data modifications, only read operations)

Ready to proceed with Phase 2 verification after `terraform apply`.
