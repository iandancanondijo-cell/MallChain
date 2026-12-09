# Variables for Validator EC2 Module

variable "enabled" {
  type        = bool
  description = "Enable validator EC2 instance"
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
  description = "EC2 instance type for validator"
  default     = "t3.2xlarge"
}

variable "subnet_id" {
  type        = string
  description = "Subnet ID where validator will be placed (PRIVATE subnet required)"
}

variable "availability_zone" {
  type        = string
  description = "Availability zone for validator and persistent storage"
}

variable "security_group_id" {
  type        = string
  description = "Security group ID to attach to validator"
}

variable "data_volume_size_gb" {
  type        = number
  description = "Validator persistent storage volume size in GB"
  default     = 500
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
  default     = 30
}

variable "prevent_destroy" {
  type        = bool
  description = "Prevent accidental destruction of validator"
  default     = true
}
