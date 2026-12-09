# MongoDB Backup & Recovery Configuration
# Automated daily snapshots of MongoDB EBS volumes

# IAM role for Data Lifecycle Manager
resource "aws_iam_role" "dlm_mongodb" {
  name_prefix = "${var.cluster_name}-${var.environment}-dlm-mongodb-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "dlm.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = {
    Name = "${var.cluster_name}-${var.environment}-dlm-mongodb"
  }
}

# IAM policy for DLM to create/manage snapshots
resource "aws_iam_role_policy" "dlm_mongodb_policy" {
  name_prefix = "${var.cluster_name}-${var.environment}-dlm-mongodb-policy-"
  role        = aws_iam_role.dlm_mongodb.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ec2:CreateSnapshot",
          "ec2:CreateTags",
          "ec2:DescribeInstances",
          "ec2:DescribeVolumes",
          "ec2:DescribeSnapshots"
        ]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ec2:ModifySnapshotAttribute",
          "ec2:CopySnapshot",
          "ec2:DeleteSnapshot"
        ]
        Resource = "*"
      }
    ]
  })
}

# Data Lifecycle Manager policy for MongoDB backups
# Creates daily snapshots at 02:00 UTC, retains for 7 days
resource "aws_dlm_lifecycle_policy" "mongodb_daily_snapshots" {
  description        = "Daily snapshots of MongoDB EBS data volumes"
  execution_role_arn = aws_iam_role.dlm_mongodb.arn
  state              = "ENABLED"

  policy_details {
    policy_type = "EBS_SNAPSHOT_MANAGEMENT"

    resource_types = ["VOLUME"]

    target_tags = {
      ManagedBy = "Terraform"
      Service   = "MongoDB"
    }

    schedule {
      name = "mongodb-daily-backup"

      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["02:00"]
      }

      retain_rule {
        count = 7
      }

      tags_to_add = {
        SnapshotType = "mongodb-backup"
        CreatedBy    = "DataLifecycleManager"
      }

      copy_tags = true
    }
  }

  tags = {
    Name = "${var.cluster_name}-${var.environment}-mongodb-backup-policy"
  }
}

# Output backup policy details
output "dlm_policy_id" {
  value       = aws_dlm_lifecycle_policy.mongodb_daily_snapshots.id
  description = "Data Lifecycle Manager policy ID for MongoDB backups"
}

output "dlm_policy_arn" {
  value       = aws_dlm_lifecycle_policy.mongodb_daily_snapshots.arn
  description = "Data Lifecycle Manager policy ARN"
}

output "backup_schedule" {
  value       = "Daily at 02:00 UTC, retained for 7 days"
  description = "MongoDB backup schedule"
}
