# New outputs for EC2-based architecture
# These are added alongside existing outputs

# Backend EC2 Outputs
output "backend_instance_id" {
  value       = module.backend_ec2.instance_id
  description = "Backend EC2 instance ID"
}

output "backend_private_ip" {
  value       = module.backend_ec2.private_ip
  description = "Backend EC2 private IP"
}

output "backend_private_dns" {
  value       = module.backend_ec2.private_dns
  description = "Backend EC2 private DNS"
}

# Validator EC2 Outputs
output "validator_instance_id" {
  value       = module.validator_ec2.instance_id
  description = "Validator EC2 instance ID"
}

output "validator_private_ip" {
  value       = module.validator_ec2.private_ip
  description = "Validator EC2 private IP (NO PUBLIC IP)"
}

output "validator_private_dns" {
  value       = module.validator_ec2.private_dns
  description = "Validator EC2 private DNS"
}

output "validator_ebs_volume_id" {
  value       = module.validator_ec2.ebs_volume_id
  description = "Validator persistent EBS volume ID"
}

output "validator_ebs_volume_size_gb" {
  value       = module.validator_ec2.ebs_volume_size_gb
  description = "Validator persistent EBS volume size in GB"
}

# RPC Proxy Outputs
output "rpc_proxy_instance_id" {
  value       = module.rpc_proxy.instance_id
  description = "RPC proxy EC2 instance ID"
}

output "rpc_proxy_private_ip" {
  value       = module.rpc_proxy.private_ip
  description = "RPC proxy EC2 private IP"
}

output "rpc_proxy_private_dns" {
  value       = module.rpc_proxy.private_dns
  description = "RPC proxy EC2 private DNS"
}

# Security Group Outputs
output "security_group_alb_id" {
  value       = aws_security_group.alb.id
  description = "ALB security group ID"
}

output "security_group_backend_id" {
  value       = aws_security_group.backend.id
  description = "Backend security group ID"
}

output "security_group_validator_id" {
  value       = aws_security_group.validator.id
  description = "Validator security group ID"
}

output "security_group_data_id" {
  value       = aws_security_group.data.id
  description = "Data services security group ID"
}

output "security_group_rpc_proxy_id" {
  value       = aws_security_group.rpc_proxy.id
  description = "RPC proxy security group ID"
}

output "security_group_nlb_rpc_id" {
  value       = aws_security_group.nlb_rpc.id
  description = "NLB RPC security group ID"
}

# NLB Outputs (from nlb-rpc.tf)
# (outputs defined in nlb-rpc.tf are automatically exported)

# VPC Outputs
output "vpc_id" {
  value       = module.vpc.vpc_id
  description = "VPC ID"
}

output "vpc_cidr_block" {
  value       = module.vpc.vpc_cidr_block
  description = "VPC CIDR block"
}

output "private_subnets" {
  value       = module.vpc.private_subnets
  description = "Private subnet IDs"
}

output "public_subnets" {
  value       = module.vpc.public_subnets
  description = "Public subnet IDs"
}

# Traffic Paths Summary (documentation)
output "traffic_paths" {
  value = {
    v14_app = "Internet → https://app.mallchain.network → ALB → Backend EC2 :80 (nginx) → Frontend"
    api     = "Internet → https://api.mallchain.network → ALB → Backend EC2 :4000 → Backend API → Validator :26657 (private)"
    rpc     = "Internet → https://rpc.mallchain.network → NLB → RPC Proxy :26657 → Validator :26657 (private, localhost)"
    rest    = "Internet → https://rest.mallchain.network → NLB → RPC Proxy :1317 → Validator :1317 (private, localhost)"
  }
  description = "Public traffic paths for all services"
}

# Architecture Summary
output "architecture_summary" {
  value = {
    validator_public_ip    = "NONE (Private subnet, no public IP)"
    validator_rpc_binding  = "127.0.0.1:26657 (localhost only, not exposed)"
    validator_rest_binding = "127.0.0.1:1317 (localhost only, not exposed)"
    validator_p2p_binding  = "0.0.0.0:26656 (for peer connections)"
    public_rpc_endpoint    = "rpc.mallchain.network:26657 (via NLB + proxy)"
    public_rest_endpoint   = "rest.mallchain.network:1317 (via NLB + proxy)"
    rate_limiting          = var.rpc_rate_limit_requests_per_second
    validator_storage      = "${var.validator_data_volume_size_gb}GB persistent EBS (delete_on_termination = false)"
  }
  description = "Architecture summary"
}
