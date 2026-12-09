variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type        = string
  description = "e.g. staging, production"
}

variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}

variable "cluster_name" {
  type    = string
  default = "mallchain"
}

# EC2 Instance Configuration
variable "backend_instance_type" {
  type        = string
  description = "Backend EC2 instance type"
  default     = "t3.xlarge"
}

variable "validator_instance_type" {
  type        = string
  description = "Validator EC2 instance type"
  default     = "t3.2xlarge"
}

variable "rpc_proxy_instance_type" {
  type        = string
  description = "RPC proxy EC2 instance type"
  default     = "t3.large"
}

variable "backend_enabled" {
  type        = bool
  description = "Enable backend EC2 instance"
  default     = true
}

variable "validator_enabled" {
  type        = bool
  description = "Enable validator EC2 instance"
  default     = true
}

variable "rpc_proxy_enabled" {
  type        = bool
  description = "Enable RPC proxy EC2 instance"
  default     = true
}

# Domain Configuration
variable "domain_name" {
  type        = string
  description = "Primary domain name (e.g., mallchain.network)"
  default     = "mallchain.network"
}

variable "create_dns_records" {
  type        = bool
  description = "Create Route53 DNS records (requires hosted zone to exist in AWS account)"
  default     = false
}

# Networking
variable "backend_subnet_index" {
  type        = number
  description = "Subnet index for backend (0-2)"
  default     = 0
}

variable "validator_subnet_index" {
  type        = number
  description = "Subnet index for validator (0-2)"
  default     = 1
}

variable "rpc_proxy_subnet_index" {
  type        = number
  description = "Subnet index for RPC proxy (0-2)"
  default     = 2
}

# EBS Configuration
variable "validator_data_volume_size_gb" {
  type        = number
  description = "Validator persistent storage size in GB"
  default     = 500
}

variable "validator_prevent_destroy" {
  type        = bool
  description = "Prevent accidental destruction of validator"
  default     = true
}

# RPC Configuration
variable "rpc_rate_limit_requests_per_second" {
  type        = number
  description = "Rate limit in requests per second per IP for RPC"
  default     = 10
}

# Legacy EKS variables (kept for backward compatibility, will be disabled)
variable "eks_node_instance_types" {
  type    = list(string)
  default = ["t3.large"]
}

variable "eks_min_nodes" {
  type    = number
  default = 2
}

variable "eks_max_nodes" {
  type    = number
  default = 6
}
