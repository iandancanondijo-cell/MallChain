#!/bin/bash
set -e

# Validator EC2 Startup Script
# Runs: Mallchain validator/node with persistent storage
# CRITICAL: RPC bound to 127.0.0.1 (localhost) only, no public exposure

CLUSTER_NAME="mallchain"
ENVIRONMENT="production"
BLOCKCHAIN_HOME="/home/marketplaced/.marketplaced"
VALIDATOR_USER="marketplaced"

echo "[$(date)] Starting validator EC2 initialization..."

# Update system
apt-get update
apt-get upgrade -y
apt-get install -y curl wget git snapd

# Install and start AWS SSM Agent for administrative access
# Per AWS documentation: Ubuntu 22.04 LTS requires snap installation, not apt
# Reference: https://docs.aws.amazon.com/systems-manager/latest/userguide/agent-install-ubuntu-64-snap.html
echo "[$(date)] Installing SSM Agent via snap..."
if ! snap install amazon-ssm-agent --classic; then
  echo "[$(date)] ERROR: SSM Agent snap installation failed"
  # Log output for debugging
  journalctl -n 50 > /var/log/ssm-agent-install-error.log
  exit 1
fi

# Start the SSM Agent service
echo "[$(date)] Starting SSM Agent service..."
if ! snap start amazon-ssm-agent; then
  echo "[$(date)] WARNING: SSM Agent start command returned non-zero exit code"
  # Don't exit; continue with other startup tasks
fi

# Verify SSM Agent is running
echo "[$(date)] Verifying SSM Agent status..."
if snap services amazon-ssm-agent | grep -q "active"; then
  echo "[$(date)] SUCCESS: SSM Agent is running"
else
  echo "[$(date)] WARNING: SSM Agent status unclear; see logs below"
  snap services amazon-ssm-agent
  snap logs amazon-ssm-agent -n 20
fi

# Install Docker
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
usermod -aG docker ubuntu

echo "[$(date)] Docker installed"

# Create blockchain user
if ! id -u ${VALIDATOR_USER} > /dev/null 2>&1; then
  useradd -m -d /home/${VALIDATOR_USER} -s /bin/bash ${VALIDATOR_USER}
  echo "[$(date)] Created user: ${VALIDATOR_USER}"
fi

# Mount persistent EBS volume
echo "[$(date)] Setting up persistent storage..."

# Find the device (usually /dev/nvme1n1 or /dev/sdf)
DEVICE=""
for dev in /dev/nvme1n1 /dev/sdf /dev/xvdf; do
  if [ -b $dev ]; then
    DEVICE=$dev
    break
  fi
done

if [ -z "$DEVICE" ]; then
  echo "[$(date)] ERROR: Could not find persistent EBS device"
  exit 1
fi

echo "[$(date)] Found persistent device: $DEVICE"

# Format device if needed
if ! sudo blkid $DEVICE >/dev/null 2>&1; then
  echo "[$(date)] Formatting device $DEVICE..."
  sudo mkfs.ext4 $DEVICE
fi

# Create mount point
mkdir -p ${BLOCKCHAIN_HOME}

# Mount device
if ! grep -q $DEVICE /etc/fstab; then
  echo "[$(date)] Mounting device..."
  sudo mount $DEVICE ${BLOCKCHAIN_HOME}
  echo "$DEVICE ${BLOCKCHAIN_HOME} ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
  echo "[$(date)] Device mounted and added to fstab"
fi

# Set permissions
sudo chown ${VALIDATOR_USER}:${VALIDATOR_USER} ${BLOCKCHAIN_HOME}
sudo chmod 755 ${BLOCKCHAIN_HOME}

echo "[$(date)] Persistent storage configured"

# Initialize blockchain node
# Note: This assumes the validator binary and init script are available
# Adjust based on actual Mallchain node setup

mkdir -p ${BLOCKCHAIN_HOME}/config
mkdir -p ${BLOCKCHAIN_HOME}/data

echo "[$(date)] Blockchain directories created"

# Start validator container
# This is a simplified example - adjust based on actual Mallchain Docker image

cat > /etc/docker/daemon.json << 'EOF'
{
  "log-driver": "awslogs",
  "log-opts": {
    "awslogs-group": "/aws/ec2/mallchain-production-validator",
    "awslogs-region": "us-east-1",
    "awslogs-stream-prefix": "ecs"
  }
}
EOF

systemctl restart docker

echo "[$(date)] Starting validator container..."

docker run -d \
  --name mallchain-validator \
  --user ${VALIDATOR_USER} \
  -p 127.0.0.1:26657:26657 \
  -p 127.0.0.1:1317:1317 \
  -p 0.0.0.0:26656:26656 \
  -v ${BLOCKCHAIN_HOME}:${BLOCKCHAIN_HOME} \
  --restart unless-stopped \
  marketplace/mallchain:latest \
  start

echo "[$(date)] Validator container started"

# Configure systemd service for auto-restart
cat > /etc/systemd/system/mallchain-validator.service << 'EOF'
[Unit]
Description=Mallchain Validator Node
After=network.target docker.service
Requires=docker.service

[Service]
Type=simple
ExecStart=/usr/bin/docker start mallchain-validator
ExecStop=/usr/bin/docker stop mallchain-validator
Restart=always
RestartSec=30

User=root

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable mallchain-validator.service

# Wait for validator to be healthy
echo "[$(date)] Waiting for validator to start..."
for i in {1..60}; do
  if curl -f http://127.0.0.1:26657/status >/dev/null 2>&1; then
    echo "[$(date)] Validator health check passed"
    break
  fi
  echo "[$(date)] Waiting for validator to be ready... (attempt $i/60)"
  sleep 10
done

echo "[$(date)] Validator EC2 initialization complete"
echo "[$(date)] Validator RPC is bound to 127.0.0.1:26657 (private)"
echo "[$(date)] Validator REST is bound to 127.0.0.1:1317 (private)"
echo "[$(date)] Validator P2P is listening on 0.0.0.0:26656 (for peer connections)"
echo "[$(date)] Persistent storage: ${BLOCKCHAIN_HOME} (500GB EBS)"
