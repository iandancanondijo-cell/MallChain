#!/bin/bash
set -e

# Backend EC2 Startup Script
# Runs: Backend API (Node.js), V14 Frontend (nginx static), docker-compose

CLUSTER_NAME="mallchain"
ENVIRONMENT="production"
REPO_URL="https://github.com/marketplaced/MarketplaceBlockchain-Mallchain.git"
REPO_DIR="/opt/mallchain"

echo "[$(date)] Starting backend EC2 initialization..."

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

# Install docker-compose
curl -L "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" -o /usr/local/bin/docker-compose
chmod +x /usr/local/bin/docker-compose

echo "[$(date)] Docker and docker-compose installed"

# Clone repository
git clone ${REPO_URL} ${REPO_DIR}
cd ${REPO_DIR}

echo "[$(date)] Repository cloned to ${REPO_DIR}"

# Set up environment variables
# Note: In production, these should come from AWS Secrets Manager
# For now, we create a basic .env file
cat > ${REPO_DIR}/backend/.env << 'EOF'
NODE_ENV=production
PORT=4000
MONGODB_URI=mongodb://localhost:27017/mallchain
REDIS_URL=redis://localhost:6379
BLOCKCHAIN_RPC_URL=http://127.0.0.1:26657
BLOCKCHAIN_REST_URL=http://127.0.0.1:1317
BLOCKCHAIN_CHAINID=mallchain-1
FRONTEND_URL=http://localhost:5173
CORS_ORIGIN=*
LOG_LEVEL=info
EOF

echo "[$(date)] Environment configuration created"

# Start docker-compose services
cd ${REPO_DIR}
docker-compose -f docker-compose.prod.yml up -d

echo "[$(date)] Docker-compose services started"

# Wait for services to be healthy
for i in {1..60}; do
  if curl -f http://localhost:4000/health >/dev/null 2>&1; then
    echo "[$(date)] Backend health check passed"
    break
  fi
  echo "[$(date)] Waiting for backend to be ready... (attempt $i/60)"
  sleep 10
done

# Configure systemd service for auto-restart
cat > /etc/systemd/system/mallchain-backend.service << 'EOF'
[Unit]
Description=Mallchain Backend Services
After=network.target docker.service
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=/opt/mallchain
ExecStart=/usr/local/bin/docker-compose -f docker-compose.prod.yml up -d
ExecStop=/usr/local/bin/docker-compose -f docker-compose.prod.yml down
RemainAfterExit=yes
Restart=always
RestartSec=30

User=ubuntu

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable mallchain-backend.service

echo "[$(date)] Backend EC2 initialization complete"
echo "[$(date)] Backend API is running on http://127.0.0.1:4000"
echo "[$(date)] Frontend is available on http://127.0.0.1:80"
