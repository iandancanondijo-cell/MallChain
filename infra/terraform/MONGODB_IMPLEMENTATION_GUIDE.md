# MongoDB Replica Set Implementation Guide

## Overview

MongoDB is now fully integrated into the Mallchain Terraform configuration as a self-managed 3-node replica set running on EC2 instances. This document describes the implementation, current status, and required manual steps for production deployment.

## Architecture

### Deployment Model
- **3 EC2 instances** (t3.xlarge): Primary + 2 Secondaries
- **3 EBS volumes** (500GB gp3 each): Encrypted with KMS, mounted at `/data/db`
- **Private subnets**: Distributed across 3 availability zones (HA)
- **Shared security group**: Uses root-level `aws_security_group.data` for unified MongoDB + Redis access control
- **Replica set name**: `mallchain-rs`
- **Database name**: `marketplace`
- **Authentication**: Enabled with admin user (keyfile-based internal replication)

### Network Connectivity

```
Backend EC2 (private)
  ↓ Port 27017-27019 (TCP)
  ↓ Security group rule: data_mongodb_from_backend
MongoDB Nodes (private, 3 AZs)
  ↓ Port 27017-27019 (TCP, internal)
  ↓ Security group rule: data_mongodb_internal
Replica Set Internal Communication
```

**Security Groups**:
- `data_mongodb_from_backend`: Ingress from backend on ports 27017-27019
- `data_mongodb_internal`: Ingress from VPC CIDR on ports 27017-27019 (for replica set internal communication)

### Storage & Persistence
- **OS Volume**: 50GB gp3 (root), encrypted with KMS
- **Data Volume**: 500GB gp3, encrypted with KMS
- **Mount Point**: `/data/db` (persistent across deployments)
- **EBS backup**: Configure AWS Data Lifecycle Manager for automated snapshots (recommended)

### Encryption
- **At-rest**: KMS key `data_services` (shared with Redis, Vault)
- **In-transit**: MongoDB uses keyfile authentication (internal) + optional TLS (configurable)
- **Log data**: CloudWatch Logs retention 30 days

## Terraform Resources Added

### EC2 Instances (3)
- `aws_instance.mongodb_rs_1` (primary)
- `aws_instance.mongodb_rs_2` (secondary)
- `aws_instance.mongodb_rs_3` (secondary)

### EBS Volumes (3)
- `aws_ebs_volume.mongodb_rs_1_data`
- `aws_ebs_volume.mongodb_rs_2_data`
- `aws_ebs_volume.mongodb_rs_3_data`

### IAM (1 role + policies)
- `aws_iam_role.mongodb`: Assume role policy (EC2 service)
- `aws_iam_role_policy.mongodb_cloudwatch`: CloudWatch logs permissions
- `aws_iam_role_policy.mongodb_kms`: KMS encrypt/decrypt permissions
- `aws_iam_instance_profile.mongodb`: Instance profile for EC2

### CloudWatch (1 log group + 3 alarms)
- `aws_cloudwatch_log_group.mongodb`: `/aws/ec2/mallchain-production-mongodb`
- `aws_cloudwatch_metric_alarm.mongodb_rs_1_cpu`: CPU > 80% threshold
- `aws_cloudwatch_metric_alarm.mongodb_rs_2_cpu`: CPU > 80% threshold
- `aws_cloudwatch_metric_alarm.mongodb_rs_3_cpu`: CPU > 80% threshold

### Security Groups (updated)
- `aws_security_group_rule.data_mongodb_from_backend`: Backend → MongoDB (27017-27019)
- `aws_security_group_rule.data_mongodb_internal`: Internal replica set communication (27017-27019)

## Terraform Plan Summary

```
Plan: 156 to add, 0 to change, 0 to destroy

Resource Breakdown:
  - MongoDB EC2 instances: 3
  - MongoDB EBS volumes: 3
  - CloudWatch log groups: 1
  - CloudWatch alarms: 3
  - IAM roles/policies: 1 role + 2 policies + 1 instance profile
  - Security group rules: 2 (for MongoDB)
  - Total MongoDB resources: ~18
  - Existing infrastructure: ~138
```

## Pre-Deployment Requirements

### 1. AWS Secrets Manager - Keyfile Storage

MongoDB replica set authentication requires a **shared keyfile** (same content on all 3 nodes). The Terraform deployment expects this keyfile to be stored in AWS Secrets Manager:

**Secret Path**: `/mallchain/mongodb/keyfile`

**To generate and store the keyfile**:

```bash
# Generate a 756-character base64-encoded keyfile
openssl rand -base64 756 > /tmp/mongodb-keyfile.txt

# Store in AWS Secrets Manager
aws secretsmanager create-secret \
  --name /mallchain/mongodb/keyfile \
  --secret-string file:///tmp/mongodb-keyfile.txt \
  --region us-east-1

# Verify the secret was created
aws secretsmanager get-secret-value \
  --secret-id /mallchain/mongodb/keyfile \
  --region us-east-1 \
  --query 'SecretString' \
  --output text | head -c 50
```

**⚠️ CRITICAL**: If the keyfile is not stored in Secrets Manager before deployment, the MongoDB EC2 instances will fail to start. The startup script will exit with an error message.

### 2. IAM Permissions for Secrets Manager Access

The MongoDB EC2 instances need IAM permissions to read from Secrets Manager. This is already configured in the Terraform module:

```json
{
  "Effect": "Allow",
  "Action": [
    "secretsmanager:GetSecretValue"
  ],
  "Resource": "arn:aws:secretsmanager:us-east-1:*:secret:/mallchain/mongodb/keyfile"
}
```

## Deployment Steps

### Step 1: Generate and Store Keyfile (Pre-Apply)

```bash
# In the main project directory
cd /home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain

# Generate keyfile
openssl rand -base64 756 > /tmp/mongodb-keyfile.txt

# Store in AWS Secrets Manager
aws secretsmanager create-secret \
  --name /mallchain/mongodb/keyfile \
  --secret-string file:///tmp/mongodb-keyfile.txt \
  --region us-east-1 \
  --tags Key=Cluster,Value=mallchain Key=Environment,Value=production

# Verify
aws secretsmanager get-secret-value \
  --secret-id /mallchain/mongodb/keyfile \
  --region us-east-1 | jq '.SecretString' | head -c 50
```

### Step 2: Apply Terraform

```bash
cd infra/terraform

# Refresh plan to ensure everything is in sync
terraform plan -out=tfplan

# Review the plan carefully - should show 156 resources to add, 0 changes, 0 destroys

# Apply (this will NOT initialize the replica set, only provision instances)
terraform apply tfplan
```

### Step 3: Wait for EC2 Instances to Boot

```bash
# Monitor instance status
aws ec2 describe-instance-status \
  --instance-ids $(terraform output -raw mongodb_primary_instance_id) \
  --region us-east-1 \
  --query 'InstanceStatuses[0].InstanceStatus.Status'

# Wait for: "ok" status (may take 2-3 minutes)
```

### Step 4: SSH into Primary Node and Initialize Replica Set

```bash
# Get the primary instance ID
PRIMARY_ID=$(cd infra/terraform && terraform output -raw mongodb_primary_instance_id)

# SSH into the primary (requires bastion or security group rules allowing SSH)
# Once connected, initialize the replica set:

# Connect to MongoDB
mongosh admin --host localhost

# Initialize the replica set
rs.initiate({
  _id: "mallchain-rs",
  members: [
    {
      _id: 0,
      host: "mongodb-rs-1.internal:27017",
      priority: 10  # This is the primary
    },
    {
      _id: 1,
      host: "mongodb-rs-2.internal:27018",
      priority: 5
    },
    {
      _id: 2,
      host: "mongodb-rs-3.internal:27019",
      priority: 5
    }
  ]
})

# Wait a few seconds for replica set to stabilize

# Verify replica set status
rs.status()

# Create the admin user (if not already created)
db.createUser({
  user: "admin",
  pwd: "PASSWORD_FROM_TERRAFORM_OUTPUT",
  roles: ["root"]
})

# Exit
exit
```

**Note**: The exact hostnames depend on AWS-generated DNS names. Use the Terraform outputs `mongodb_primary_private_dns`, `mongodb_secondary_1_private_dns`, `mongodb_secondary_2_private_dns` for accurate values.

### Step 5: Create Application Database and User

```bash
# Connect with authentication
mongosh admin -u admin -p PASSWORD_HERE --host mongodb-rs-1.internal

# Create application database
use marketplace

# Create application user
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

# Verify user creation
db.getUsers()

# Exit
exit
```

### Step 6: Verify Backend Connectivity

```bash
# SSH into backend EC2
BACKEND_ID=$(cd infra/terraform && terraform output -raw backend_instance_id)

# Connect to MongoDB from backend
# First, install MongoDB client tools if not already present
sudo apt-get install -y mongodb-mongosh

# Test connection
mongosh 'mongodb://mallchain:APP_PASSWORD_HERE@mongodb-rs-1.internal:27017,mongodb-rs-2.internal:27018,mongodb-rs-3.internal:27019/marketplace?authSource=marketplace&replicaSet=mallchain-rs'

# If connection succeeds, type: exit
```

## Post-Deployment Verification

### 1. Replica Set Status

```bash
# SSH into primary node
mongosh admin -u admin -p PASSWORD_HERE

# Check replica set status
rs.status()

# Expected output:
# {
#   set: 'mallchain-rs',
#   date: ...,
#   myState: 1,  // 1 = primary, 2 = secondary
#   members: [
#     { _id: 0, name: '...primary...', state: 1 (PRIMARY) },
#     { _id: 1, name: '...secondary...', state: 2 (SECONDARY) },
#     { _id: 2, name: '...secondary...', state: 2 (SECONDARY) }
#   ],
#   ok: 1
# }
```

### 2. Data Replication

```bash
# On primary
mongosh admin -u admin -p PASSWORD

use marketplace
db.test.insertOne({ message: "Hello from primary", timestamp: new Date() })

# On secondary (read-only)
mongosh admin -u admin -p PASSWORD --eval "rs.secondaryOk()"

use marketplace
db.test.findOne()

# Should see the document inserted on primary
```

### 3. Failover Test (Optional)

```bash
# Stop primary MongoDB
# SSH into primary: sudo systemctl stop mongod

# Monitor replica set election
mongosh admin -u admin -p PASSWORD -eval "rs.status()" --host secondary-ip:27018

# Should see: one of the secondaries becomes primary (state: 1)
# Restart primary: sudo systemctl start mongod
# Should rejoin as secondary
```

### 4. CloudWatch Monitoring

- **Log Group**: `/aws/ec2/mallchain-production-mongodb`
- **Metrics**: CloudWatch alarms for CPU > 80% on each node
- **Review logs**: Check for MongoDB startup messages, initialization status, replication lag

```bash
# View MongoDB logs
aws logs tail /aws/ec2/mallchain-production-mongodb --follow --region us-east-1
```

## Critical Limitations & Operational Notes

### Keyfile Management
- Keyfile is retrieved from AWS Secrets Manager at each node startup
- Keyfile must be rotated manually in Secrets Manager + MongoDB (complex procedure)
- Consider implementing automated keyfile rotation in a future iteration

### Replica Set Initialization
- Replica set is **NOT automatically initialized** by Terraform
- Manual `rs.initiate()` required post-deployment
- **Replica set names and ports must match the Terraform configuration**:
  - Replica set: `mallchain-rs`
  - Primary: port 27017
  - Secondary 1: port 27018
  - Secondary 2: port 27019

### Backup & Recovery
- **No automated backups configured** (AWS Data Lifecycle Manager can be added)
- Recommended: Enable EBS snapshot schedule for `mongodb_rs_*_data` volumes
- Recovery: Restore from EBS snapshot and restart MongoDB on corresponding instance

### Monitoring
- **No MongoDB-specific monitoring** (CPU/memory only via CloudWatch)
- Consider installing MongoDB Enterprise monitoring or self-hosted Prometheus exporters
- Monitor replication lag, oplog size, and index health

### Scaling
- Current configuration: t3.xlarge with 500GB EBS
- To scale: Update `instance_type` variable and `data_volume_size_gb` in terraform.tfvars
- Horizontal scaling (more replicas): Extend module to support N nodes (future work)

### TLS/Encryption
- MongoDB uses keyfile authentication (internal only)
- Client-to-server: No encryption by default (connections are private subnet only)
- To add TLS: Update MongoDB config and certificates in startup script (future work)

## Terraform Outputs for Backend Configuration

After successful deployment, use these Terraform outputs to configure the backend `.env`:

```bash
cd infra/terraform

# Connection string template
terraform output -raw mongodb_connection_string_template

# Example output:
# mongodb://[user]:[password]@mongodb-rs-1.ec2-internal-dns:27017,mongodb-rs-2.ec2-internal-dns:27018,mongodb-rs-3.ec2-internal-dns:27019/marketplace?authSource=admin&replicaSet=mallchain-rs&readPreference=primaryPreferred

# Individual node IPs/DNSs for debugging
terraform output mongodb_primary_private_dns
terraform output mongodb_secondary_1_private_dns
terraform output mongodb_secondary_2_private_dns

# CloudWatch log group
terraform output -raw mongodb_cloudwatch_log_group_name
```

### Backend .env Configuration

```bash
# backend/.env

# MongoDB connection (from Terraform outputs)
MONGODB_URI="mongodb://mallchain:APP_PASSWORD_HERE@mongodb-rs-1.internal:27017,mongodb-rs-2.internal:27018,mongodb-rs-3.internal:27019/marketplace?authSource=marketplace&replicaSet=mallchain-rs&readPreference=primaryPreferred"

# Or use individual components
MONGO_USER=mallchain
MONGO_PASSWORD=APP_PASSWORD_HERE
MONGO_HOSTS="mongodb-rs-1.internal:27017,mongodb-rs-2.internal:27018,mongodb-rs-3.internal:27019"
MONGO_DB=marketplace
MONGO_REPLICA_SET=mallchain-rs
```

## Troubleshooting

### MongoDB Won't Start (Keyfile Error)
```
ERROR: Failed to retrieve keyfile from Secrets Manager!
This is expected on first deployment...
```
**Solution**: Ensure keyfile is stored in AWS Secrets Manager at `/mallchain/mongodb/keyfile` before Terraform apply.

### Replica Set Initialization Fails
```
ERR: Unsupported replica set member...
```
**Solution**: Ensure the `rs.initiate()` configuration matches Terraform outputs for hostnames and ports.

### Backend Can't Connect to MongoDB
```
Error: connect ECONNREFUSED
```
**Solution**:
1. Verify MongoDB is running: SSH into MongoDB node and run `sudo systemctl status mongod`
2. Check security groups allow backend → data on ports 27017-27019
3. Verify backend .env MongoDB connection string matches Terraform outputs

### Replication Lag Detected
```
rs.status() shows oplog too small or replication lag > 10s
```
**Solution**:
1. Check network connectivity between nodes
2. Increase oplog size in MongoDB config: `oplogSizeMB: 5120` (restart required)
3. Review MongoDB logs for errors

## Next Steps

1. **Generate keyfile** and store in Secrets Manager (BEFORE terraform apply)
2. **Run terraform apply** to provision infrastructure
3. **SSH into primary node** and initialize replica set
4. **Verify connectivity** from backend to MongoDB
5. **Configure backend .env** with MongoDB connection string
6. **Deploy backend application** and test end-to-end
7. **Set up automated backups** (EBS snapshots)
8. **Monitor logs** in CloudWatch for errors/warnings

## Files Modified

- `infra/terraform/modules/mongodb-replica/main.tf`: EC2, EBS, IAM, CloudWatch
- `infra/terraform/modules/mongodb-replica/variables.tf`: Module variables
- `infra/terraform/modules/mongodb-replica/outputs.tf`: Module outputs
- `infra/terraform/userdata/mongodb-startup.sh`: Startup script (keyfile from Secrets Manager)
- `infra/terraform/data-services.tf`: MongoDB module instantiation
- `infra/terraform/security-groups.tf`: MongoDB ingress rules
- `infra/terraform/outputs.tf`: Root-level MongoDB outputs

## Related Documentation

- `TERRAFORM_PRODUCTION_READINESS_REPORT.md`: Overall architecture verification
- `BACKEND_SERVICE_REQUIREMENTS_ANALYSIS.md`: Backend MongoDB requirements (source-level evidence)
- `docker-compose.prod.yml`: Reference MongoDB configuration (local development)
