# Variables for Backend EC2 Module

variable "enabled" {
  type        = bool
  description = "Enable backend EC2 instance"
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
  description = "EC2 instance type"
  default     = "t3.xlarge"
}

variable "subnet_id" {
  type        = string
  description = "Subnet ID where instance will be placed"
}

variable "security_group_id" {
  type        = string
  description = "Security group ID to attach to instance"
}

variable "associate_public_ip" {
  type        = bool
  description = "Associate public IP address"
  default     = false
}

variable "root_volume_size_gb" {
  type        = number
  description = "Root volume size in GB"
  default     = 100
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
