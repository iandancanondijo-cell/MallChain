#!/bin/bash
set -e

# RPC Proxy Startup Script
# nginx reverse proxy with rate limiting for public RPC/REST endpoints

CLUSTER_NAME="mallchain"
ENVIRONMENT="production"

# Template variables (injected by Terraform)
UPSTREAM_RPC_HOST="${UPSTREAM_RPC_HOST}"
UPSTREAM_RPC_PORT="${UPSTREAM_RPC_PORT}"
UPSTREAM_REST_HOST="${UPSTREAM_REST_HOST}"
UPSTREAM_REST_PORT="${UPSTREAM_REST_PORT}"
RATE_LIMIT_RPS="${RATE_LIMIT_RPS}"

echo "[$(date)] Starting RPC proxy EC2 initialization..."

# Update system
apt-get update
apt-get upgrade -y
apt-get install -y curl wget git nginx snapd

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

echo "[$(date)] nginx installed"

# Configure nginx as RPC proxy with rate limiting
cat > /etc/nginx/sites-available/mallchain-rpc << 'EOF'
# Rate limiting configuration
limit_req_zone $binary_remote_addr zone=rpc_limit:10m rate=${RATE_LIMIT_RPS}r/s;
limit_req_zone $binary_remote_addr zone=rest_limit:10m rate=${RATE_LIMIT_RPS}r/s;

upstream mallchain_rpc {
    server ${UPSTREAM_RPC_HOST}:${UPSTREAM_RPC_PORT};
    keepalive 32;
}

upstream mallchain_rest {
    server ${UPSTREAM_REST_HOST}:${UPSTREAM_REST_PORT};
    keepalive 32;
}

server {
    listen 26657 ssl http2;
    listen [::]:26657 ssl http2;
    
    server_name _;
    
    ssl_certificate /etc/ssl/certs/self-signed.crt;
    ssl_certificate_key /etc/ssl/private/self-signed.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;
    
    # Logging
    access_log /var/log/nginx/rpc_access.log combined;
    error_log /var/log/nginx/rpc_error.log;
    
    # Rate limiting
    limit_req zone=rpc_limit burst=20 nodelay;
    
    # Proxy settings
    location / {
        proxy_pass http://mallchain_rpc;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        
        # Timeouts
        proxy_connect_timeout 60s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }
}

server {
    listen 1317 ssl http2;
    listen [::]:1317 ssl http2;
    
    server_name _;
    
    ssl_certificate /etc/ssl/certs/self-signed.crt;
    ssl_certificate_key /etc/ssl/private/self-signed.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;
    
    # Logging
    access_log /var/log/nginx/rest_access.log combined;
    error_log /var/log/nginx/rest_error.log;
    
    # Rate limiting
    limit_req zone=rest_limit burst=20 nodelay;
    
    # Proxy settings
    location / {
        proxy_pass http://mallchain_rest;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        
        # Timeouts
        proxy_connect_timeout 60s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }
}
EOF

# Generate self-signed certificate (NLB will handle TLS, but nginx needs one for local binding)
mkdir -p /etc/ssl/private
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
    -keyout /etc/ssl/private/self-signed.key \
    -out /etc/ssl/certs/self-signed.crt \
    -subj "/C=US/ST=State/L=City/O=Mallchain/CN=localhost"

# Enable nginx site
ln -sf /etc/nginx/sites-available/mallchain-rpc /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default

# Test nginx configuration
nginx -t

# Start nginx
systemctl start nginx
systemctl enable nginx

echo "[$(date)] nginx configured and started"

# Configure systemd service
cat > /etc/systemd/system/mallchain-rpc-proxy.service << 'EOF'
[Unit]
Description=Mallchain RPC Proxy
After=network.target nginx.service

[Service]
Type=oneshot
ExecStart=/bin/systemctl start nginx
ExecStop=/bin/systemctl stop nginx
RemainAfterExit=yes
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable mallchain-rpc-proxy.service

# Test upstream connectivity
echo "[$(date)] Testing upstream RPC connectivity..."
for i in {1..30}; do
  if curl -k -f https://127.0.0.1:26657/status >/dev/null 2>&1; then
    echo "[$(date)] RPC proxy test passed"
    break
  fi
  echo "[$(date)] Waiting for proxy to be ready... (attempt $i/30)"
  sleep 2
done

echo "[$(date)] RPC proxy EC2 initialization complete"
echo "[$(date)] RPC proxy listening on 0.0.0.0:26657 (public via NLB)"
echo "[$(date)] REST proxy listening on 0.0.0.0:1317 (public via NLB)"
echo "[$(date)] Rate limit: ${RATE_LIMIT_RPS} req/s per IP"
echo "[$(date)] Upstream RPC: ${UPSTREAM_RPC_HOST}:${UPSTREAM_RPC_PORT} (private)"
echo "[$(date)] Upstream REST: ${UPSTREAM_REST_HOST}:${UPSTREAM_REST_PORT} (private)"
