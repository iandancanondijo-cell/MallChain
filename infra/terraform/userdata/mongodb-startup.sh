#!/bin/bash
set -e

# MongoDB startup script for EC2 instances
# This script:
# 1. Updates system packages
# 2. Installs MongoDB 7
# 3. Mounts and formats the EBS data volume
# 4. Configures MongoDB with replica set enabled
# 5. Retrieves keyfile from AWS Secrets Manager (shared across replica set)
# 6. Starts MongoDB service

export CLUSTER_NAME="${cluster_name}"
export ENVIRONMENT="${environment}"
export LOG_GROUP="${log_group}"

# AWS_REGION will be obtained from EC2 metadata, not as template variable

# Log to CloudWatch and console
log_message() {
  local msg="$1"
  echo "$(date '+%Y-%m-%d %H:%M:%S') [MongoDB] $msg" | tee -a /var/log/mongodb-startup.log
}

log_message "Starting MongoDB EC2 initialization..."

# Update system packages
log_message "Updating system packages..."
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get upgrade -y

# Install CloudWatch agent
log_message "Installing CloudWatch agent..."
wget -q https://s3.amazonaws.com/amazoncloudwatch-agent/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb
dpkg -i -E ./amazon-cloudwatch-agent.deb

# Install MongoDB 7
log_message "Installing MongoDB 7..."
apt-get install -y gnupg curl

# MongoDB GPG key
curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | gpg --dearmor | tee /usr/share/keyrings/mongodb-server-7.0.gpg > /dev/null

# Add MongoDB repository
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" | tee /etc/apt/sources.list.d/mongodb-org-7.0.list

apt-get update
apt-get install -y mongodb-org=7.0.0 mongodb-org-server=7.0.0 mongodb-org-shell=7.0.0 mongodb-org-mongos=7.0.0 mongodb-org-tools=7.0.0

# Prevent automatic upgrades of MongoDB
echo "mongodb-org hold" | dpkg --set-selections
echo "mongodb-org-server hold" | dpkg --set-selections
echo "mongodb-org-shell hold" | dpkg --set-selections
echo "mongodb-org-mongos hold" | dpkg --set-selections
echo "mongodb-org-tools hold" | dpkg --set-selections

log_message "MongoDB installed successfully"

# Wait for EBS volume to appear
log_message "Waiting for EBS data volume to attach..."
MAX_ATTEMPTS=60
ATTEMPT=0
while [ ! -b /dev/nvme1n1 ] && [ ! -b /dev/xvdf ] && [ $ATTEMPT -lt $MAX_ATTEMPTS ]; do
  sleep 1
  ATTEMPT=$((ATTEMPT + 1))
done

# Find the data volume device name
if [ -b /dev/nvme1n1 ]; then
  DATA_DEVICE="/dev/nvme1n1"
elif [ -b /dev/xvdf ]; then
  DATA_DEVICE="/dev/xvdf"
else
  log_message "ERROR: EBS data volume not found!"
  exit 1
fi

log_message "Found data volume: $DATA_DEVICE"

# Check if volume is already formatted
if ! sudo blkid $DATA_DEVICE; then
  log_message "Formatting data volume $DATA_DEVICE..."
  mkfs.ext4 -F $DATA_DEVICE
fi

# Mount data volume
log_message "Mounting data volume..."
mkdir -p /data/db
mount $DATA_DEVICE /data/db
chown -R mongodb:mongodb /data/db
chmod 755 /data/db

# Add to /etc/fstab for persistent mounting
UUID=$(blkid -s UUID -o value $DATA_DEVICE)
echo "UUID=$UUID /data/db ext4 defaults,nofail 0 2" >> /etc/fstab

log_message "Data volume mounted at /data/db"

# Determine MongoDB port based on AWS EC2 tag (reliable method)
# Gets instance metadata to identify which replica set member this is
log_message "Detecting MongoDB port from AWS EC2 tag..."

# Install AWS CLI if not available
if ! command -v aws &> /dev/null; then
  log_message "Installing AWS CLI..."
  apt-get install -y awscli
fi

# Get instance metadata
INSTANCE_ID=$(ec2-metadata --instance-id 2>/dev/null | cut -d' ' -f2 || echo "unknown")
AWS_REGION=$(ec2-metadata --availability-zone 2>/dev/null | sed 's/[a-z]$//' | cut -d' ' -f2 || echo "us-east-1")
log_message "Instance ID: $INSTANCE_ID, Region: $AWS_REGION"

# Query EC2 tags to find MongoDBIndex tag
MONGODB_INDEX=$(aws ec2 describe-instances \
  --instance-ids "$INSTANCE_ID" \
  --region "$AWS_REGION" \
  --query 'Reservations[0].Instances[0].Tags[?Key==`MongoDBIndex`].Value' \
  --output text 2>/dev/null || echo "")

# Fallback: parse from Name tag if MongoDBIndex not found
if [ -z "$MONGODB_INDEX" ] || [ "$MONGODB_INDEX" == "None" ]; then
  log_message "MongoDBIndex tag not found, trying Name tag fallback..."
  NAME_TAG=$(aws ec2 describe-instances \
    --instance-ids "$INSTANCE_ID" \
    --region "$AWS_REGION" \
    --query 'Reservations[0].Instances[0].Tags[?Key==`Name`].Value' \
    --output text 2>/dev/null || echo "")
  
  # Extract number from name like "mallchain-production-mongodb-rs-1"
  # Use simple string manipulation instead of regex to avoid template issues
  if [[ "$NAME_TAG" == *"-rs-1" ]]; then
    MONGODB_INDEX="1"
  elif [[ "$NAME_TAG" == *"-rs-2" ]]; then
    MONGODB_INDEX="2"
  elif [[ "$NAME_TAG" == *"-rs-3" ]]; then
    MONGODB_INDEX="3"
  fi
  
  if [ -n "$MONGODB_INDEX" ]; then
    log_message "Extracted index from Name tag: $MONGODB_INDEX"
  fi
fi

# Assign port based on index
case "$MONGODB_INDEX" in
  1)
    MONGODB_PORT="27017"
    MONGODB_MEMBER_INDEX=0
    MONGODB_PRIORITY=10
    log_message "Detected: Primary node (index 1), port 27017, priority 10"
    ;;
  2)
    MONGODB_PORT="27018"
    MONGODB_MEMBER_INDEX=1
    MONGODB_PRIORITY=5
    log_message "Detected: Secondary 1 (index 2), port 27018, priority 5"
    ;;
  3)
    MONGODB_PORT="27019"
    MONGODB_MEMBER_INDEX=2
    MONGODB_PRIORITY=5
    log_message "Detected: Secondary 2 (index 3), port 27019, priority 5"
    ;;
  *)
    log_message "WARNING: Could not determine MongoDB index from tags, defaulting to 27017"
    MONGODB_PORT="27017"
    MONGODB_MEMBER_INDEX=0
    MONGODB_PRIORITY=1
    ;;
esac

log_message "MongoDB port: $MONGODB_PORT (Member index: $MONGODB_MEMBER_INDEX)"

# Create MongoDB configuration file
log_message "Creating MongoDB configuration..."
cat > /etc/mongod.conf <<'MONGO_CONFIG'
# MongoDB configuration file

# Network interfaces
net:
  port: MONGODB_PORT_PLACEHOLDER
  bindIp: 0.0.0.0
  ipv6: false

# Storage
storage:
  dbPath: /data/db
  engine: wiredTiger
  wiredTiger:
    engineConfig:
      cacheSizeGB: 2
  journal:
    enabled: true

# Replication
replication:
  replSetName: mallchain-rs
  oplogSizeMB: 1024

# Security
security:
  authorization: enabled
  keyFile: /etc/mongod.keyfile

# Process management
processManagement:
  pidFilePath: /var/run/mongodb/mongod.pid
  fork: false

# Logging
systemLog:
  destination: file
  path: /var/log/mongodb/mongod.log
  logAppend: true
  logRotate: rename

# Monitoring
setParameter:
  maxTransactionLockRequestTimeoutMillis: 10000
MONGO_CONFIG

# Replace port placeholder
sed -i "s/MONGODB_PORT_PLACEHOLDER/$MONGODB_PORT/" /etc/mongod.conf

# Verify configuration file
log_message "MongoDB configuration created"

# Retrieve keyfile from AWS Secrets Manager (shared across all replica set nodes)
# The keyfile is stored in Secrets Manager as /mallchain/mongodb/keyfile
log_message "Retrieving keyfile from AWS Secrets Manager..."
KEYFILE_SECRET=$(aws secretsmanager get-secret-value \
  --secret-id "/mallchain/mongodb/keyfile" \
  --region $AWS_REGION \
  --query 'SecretString' \
  --output text 2>/dev/null || echo "")

if [ -z "$KEYFILE_SECRET" ]; then
  log_message "ERROR: Failed to retrieve keyfile from Secrets Manager!"
  log_message "This is expected on first deployment. A keyfile must be created and stored in Secrets Manager before MongoDB can start."
  log_message "See deployment documentation for instructions to generate and store the keyfile."
  exit 1
fi

echo "$KEYFILE_SECRET" > /etc/mongod.keyfile
chmod 400 /etc/mongod.keyfile
chown mongodb:mongodb /etc/mongod.keyfile

log_message "Keyfile retrieved from Secrets Manager"

# Set up CloudWatch agent configuration
log_message "Configuring CloudWatch agent..."
cat > /opt/aws/amazon-cloudwatch-agent/etc/config.json <<'CW_CONFIG'
{
  "logs": {
    "logs_collected": {
      "files": {
        "collect_list": [
          {
            "file_path": "/var/log/mongodb/mongod.log",
            "log_group_name": "LOG_GROUP_PLACEHOLDER",
            "log_stream_name": "{instance_id}",
            "timezone": "UTC"
          },
          {
            "file_path": "/var/log/mongodb-startup.log",
            "log_group_name": "LOG_GROUP_PLACEHOLDER",
            "log_stream_name": "{instance_id}-startup",
            "timezone": "UTC"
          }
        ]
      }
    }
  },
  "metrics": {
    "namespace": "Mallchain/MongoDB",
    "metrics_collected": {
      "cpu": {
        "measurement": [
          {
            "name": "cpu_usage_idle",
            "rename": "CPU_IDLE",
            "unit": "Percent"
          }
        ],
        "metrics_collection_interval": 60
      },
      "mem": {
        "measurement": [
          "mem_used_percent"
        ],
        "metrics_collection_interval": 60
      },
      "disk": {
        "measurement": [
          "used_percent"
        ],
        "metrics_collection_interval": 60,
        "resources": [
          "/data/db"
        ]
      }
    }
  }
}
CW_CONFIG

# Replace log group placeholder
sed -i "s|LOG_GROUP_PLACEHOLDER|$LOG_GROUP|g" /opt/aws/amazon-cloudwatch-agent/etc/config.json

# Start MongoDB
log_message "Starting MongoDB service..."
systemctl start mongod
systemctl enable mongod

# Wait for MongoDB to be ready
log_message "Waiting for MongoDB to start..."
MAX_ATTEMPTS=30
ATTEMPT=0
while [ $ATTEMPT -lt $MAX_ATTEMPTS ]; do
  if mongosh --port $MONGODB_PORT --eval "db.adminCommand('ping')" > /dev/null 2>&1; then
    log_message "MongoDB is ready!"
    break
  fi
  sleep 1
  ATTEMPT=$((ATTEMPT + 1))
done

if [ $ATTEMPT -eq $MAX_ATTEMPTS ]; then
  log_message "WARNING: MongoDB may not be fully started yet, but continuing..."
fi

# Start CloudWatch agent
log_message "Starting CloudWatch agent..."
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config \
  -m ec2 \
  -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/config.json

log_message "MongoDB initialization complete!"
log_message "Replica set initialization must be done manually via MongoDB shell"
log_message "See deployment documentation for replica set initialization steps"
