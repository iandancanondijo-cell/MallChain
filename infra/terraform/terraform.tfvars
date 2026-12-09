environment  = "production"
aws_region   = "us-east-1"
domain_name  = "mallchain.network"
vpc_cidr     = "10.0.0.0/16"
cluster_name = "mallchain"

# EC2 Instance Types
backend_instance_type   = "t3.xlarge"
validator_instance_type = "t3.2xlarge"
rpc_proxy_instance_type = "t3.large"

# Enable/Disable Components
backend_enabled   = true
validator_enabled = true
rpc_proxy_enabled = true

# Storage
validator_data_volume_size_gb = 500
validator_prevent_destroy     = true

# Networking
backend_subnet_index   = 0
validator_subnet_index = 1
rpc_proxy_subnet_index = 2

# RPC Rate Limiting
rpc_rate_limit_requests_per_second = 10

# GitHub OIDC for Actions CI/CD
github_repo = "ElleAstrid/MarketplaceBlockchain-Mallchain"
