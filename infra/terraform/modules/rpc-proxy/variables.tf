# Variables for RPC Proxy Module

variable "enabled" {
  type        = bool
  description = "Enable RPC proxy instance"
  default     = true
}

variable "cluster_name" {
  type        = string
  description = "Cluster name prefix"
}

variable "environment" {
  type        = string
  description = "Environment name (staging, production)"
}

variable "instance_type" {
  type        = string
  description = "EC2 instance type for proxy"
  default     = "t3.large"
}

variable "subnet_id" {
  type        = string
  description = "Subnet ID where proxy will be placed"
}

variable "security_group_id" {
  type        = string
  description = "Security group ID to attach to proxy"
}

variable "associate_public_ip" {
  type        = bool
  description = "Associate public IP address"
  default     = false
}

variable "upstream_rpc_host" {
  type        = string
  description = "Upstream RPC host (validator private IP)"
}

variable "upstream_rpc_port" {
  type        = number
  description = "Upstream RPC port"
  default     = 26657
}

variable "upstream_rest_host" {
  type        = string
  description = "Upstream REST host (validator private IP)"
}

variable "upstream_rest_port" {
  type        = number
  description = "Upstream REST port"
  default     = 1317
}

variable "rate_limit_requests_per_second" {
  type        = number
  description = "Rate limit in requests per second per IP"
  default     = 10
}

variable "kms_key_id" {
  type        = string
  description = "KMS key ID for EBS encryption"
}

variable "iam_instance_profile_name" {
  type        = string
  description = "IAM instance profile name"
}

variable "log_retention_days" {
  type        = number
  description = "CloudWatch log retention in days"
  default     = 7
}
