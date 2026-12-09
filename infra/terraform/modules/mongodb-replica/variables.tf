variable "cluster_name" {
  type        = string
  description = "Cluster name prefix for resources"
}

variable "environment" {
  type        = string
  description = "Deployment environment (staging, production)"
}

variable "instance_type" {
  type        = string
  description = "EC2 instance type for MongoDB nodes"
  default     = "t3.xlarge"
}

variable "vpc_id" {
  type        = string
  description = "VPC ID for security group and subnet group"
}

variable "subnet_ids" {
  type        = list(string)
  description = "Private subnet IDs for the 3 MongoDB nodes (must be in different AZs)"

  validation {
    condition     = length(var.subnet_ids) == 3
    error_message = "Must provide exactly 3 subnet IDs (one for each MongoDB node in different AZs)."
  }
}

variable "data_security_group_id" {
  type        = string
  description = "Security group ID for MongoDB nodes (shared data services security group)"
}

variable "backend_security_group_id" {
  type        = string
  description = "Security group ID of backend EC2 for MongoDB access (DEPRECATED - kept for compatibility)"
  default     = ""
}

variable "app_subnet_cidr" {
  type        = string
  description = "CIDR block of the app subnet allowed to access MongoDB (DEPRECATED - using data security group instead)"
  default     = ""
}

variable "data_volume_size_gb" {
  type        = number
  description = "Size of MongoDB data EBS volume in GB"
  default     = 500

  validation {
    condition     = var.data_volume_size_gb >= 100
    error_message = "Data volume must be at least 100GB."
  }
}

variable "kms_key_arn" {
  type        = string
  description = "KMS key ARN for EBS volume encryption"
}

variable "log_retention_days" {
  type        = number
  description = "CloudWatch log retention period in days"
  default     = 30

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1827, 3653], var.log_retention_days)
    error_message = "Must be a valid CloudWatch log retention value."
  }
}

variable "alarm_actions" {
  type        = list(string)
  description = "SNS topic ARNs for CloudWatch alarms (optional)"
  default     = []
}
