# MongoDB Replica Set (3 nodes for HA)
# Self-managed on EC2 instances with persistent EBS volumes
# Replica set: mallchain-rs with authentication enabled

data "aws_ami" "ubuntu_lts" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }

  filter {
    name   = "root-device-type"
    values = ["ebs"]
  }
}

# NOTE: MongoDB uses the shared "data" security group from root security-groups.tf
# This security group is managed at the root level and handles:
# - Ingress from backend on ports 27017-27019 (MongoDB)
# - Ingress on 6379 (Redis)
# - Internal communication on the data subnet CIDR
# We do NOT create a separate MongoDB security group here to avoid conflicts

# IAM role for MongoDB EC2 instances
resource "aws_iam_role" "mongodb" {
  name_prefix = "${var.cluster_name}-${var.environment}-mongodb-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = {
    Name = "${var.cluster_name}-${var.environment}-mongodb"
  }
}

# Policy for CloudWatch logs
resource "aws_iam_role_policy" "mongodb_cloudwatch" {
  name_prefix = "${var.cluster_name}-${var.environment}-mongodb-cloudwatch-"
  role        = aws_iam_role.mongodb.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogStreams"
        ]
        Resource = "arn:aws:logs:*:*:*"
      }
    ]
  })
}

# Policy for KMS encryption of EBS volumes
resource "aws_iam_role_policy" "mongodb_kms" {
  name_prefix = "${var.cluster_name}-${var.environment}-mongodb-kms-"
  role        = aws_iam_role.mongodb.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "kms:Decrypt",
          "kms:GenerateDataKey",
          "kms:DescribeKey"
        ]
        Resource = var.kms_key_arn
      }
    ]
  })
}

# Policy for AWS Secrets Manager access (MongoDB keyfile retrieval)
resource "aws_iam_role_policy" "mongodb_secrets_manager" {
  name_prefix = "${var.cluster_name}-${var.environment}-mongodb-secrets-"
  role        = aws_iam_role.mongodb.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "secretsmanager:GetSecretValue"
        ]
        Resource = "arn:aws:secretsmanager:*:*:secret:/mallchain/mongodb/keyfile"
      },
      {
        Effect = "Allow"
        Action = [
          "ec2:DescribeInstances",
          "ec2:DescribeTags"
        ]
        Resource = "*"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "mongodb" {
  name_prefix = "${var.cluster_name}-${var.environment}-mongodb-"
  role        = aws_iam_role.mongodb.name
}

# CloudWatch log group for MongoDB
resource "aws_cloudwatch_log_group" "mongodb" {
  name_prefix       = "/aws/ec2/${var.cluster_name}-${var.environment}-mongodb"
  retention_in_days = var.log_retention_days

  tags = {
    Name = "${var.cluster_name}-${var.environment}-mongodb"
  }
}

# MongoDB userdata script for first node (initiates replica set)
# NOTE: Replica set initialization is a separate manual step post-deployment
# This script starts MongoDB but does not initialize the replica set
data "aws_caller_identity" "current" {}

locals {
  mongodb_userdata = templatefile("${path.module}/../../userdata/mongodb-startup.sh", {
    cluster_name = var.cluster_name
    environment  = var.environment
    log_group    = aws_cloudwatch_log_group.mongodb.name
  })
}

# Generate random password for MongoDB root user
resource "random_password" "mongodb_root" {
  length  = 32
  special = true
  upper   = true
  lower   = true
  numeric = true

  keepers = {
    cluster_name = var.cluster_name
    environment  = var.environment
  }
}

# Node 1 (primary)
resource "aws_instance" "mongodb_rs_1" {
  ami                    = data.aws_ami.ubuntu_lts.id
  instance_type          = var.instance_type
  subnet_id              = var.subnet_ids[0]
  iam_instance_profile   = aws_iam_instance_profile.mongodb.name
  vpc_security_group_ids = [var.data_security_group_id]

  user_data_base64 = base64encode(local.mongodb_userdata)

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 50
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_arn
  }

  monitoring = true

  tags = {
    Name         = "${var.cluster_name}-${var.environment}-mongodb-rs-1"
    Role         = "mongodb-replica-primary"
    MongoDBIndex = "1"
  }

  depends_on = []
}

# EBS volume for MongoDB node 1 data
resource "aws_ebs_volume" "mongodb_rs_1_data" {
  availability_zone = aws_instance.mongodb_rs_1.availability_zone
  size              = var.data_volume_size_gb
  type              = "gp3"
  encrypted         = true
  kms_key_id        = var.kms_key_arn

  tags = {
    Name      = "${var.cluster_name}-${var.environment}-mongodb-rs-1-data"
    ManagedBy = "Terraform"
    Service   = "MongoDB"
  }
}

resource "aws_volume_attachment" "mongodb_rs_1_data" {
  device_name = "/dev/sdf"
  instance_id = aws_instance.mongodb_rs_1.id
  volume_id   = aws_ebs_volume.mongodb_rs_1_data.id
}

# Node 2 (secondary)
resource "aws_instance" "mongodb_rs_2" {
  ami                    = data.aws_ami.ubuntu_lts.id
  instance_type          = var.instance_type
  subnet_id              = var.subnet_ids[1]
  iam_instance_profile   = aws_iam_instance_profile.mongodb.name
  vpc_security_group_ids = [var.data_security_group_id]

  user_data_base64 = base64encode(local.mongodb_userdata)

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 50
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_arn
  }

  monitoring = true

  tags = {
    Name         = "${var.cluster_name}-${var.environment}-mongodb-rs-2"
    Role         = "mongodb-replica-secondary"
    MongoDBIndex = "2"
  }

  depends_on = []
}

# EBS volume for MongoDB node 2 data
resource "aws_ebs_volume" "mongodb_rs_2_data" {
  availability_zone = aws_instance.mongodb_rs_2.availability_zone
  size              = var.data_volume_size_gb
  type              = "gp3"
  encrypted         = true
  kms_key_id        = var.kms_key_arn

  tags = {
    Name      = "${var.cluster_name}-${var.environment}-mongodb-rs-2-data"
    ManagedBy = "Terraform"
    Service   = "MongoDB"
  }
}

resource "aws_volume_attachment" "mongodb_rs_2_data" {
  device_name = "/dev/sdf"
  instance_id = aws_instance.mongodb_rs_2.id
  volume_id   = aws_ebs_volume.mongodb_rs_2_data.id
}

# Node 3 (secondary)
resource "aws_instance" "mongodb_rs_3" {
  ami                    = data.aws_ami.ubuntu_lts.id
  instance_type          = var.instance_type
  subnet_id              = var.subnet_ids[2]
  iam_instance_profile   = aws_iam_instance_profile.mongodb.name
  vpc_security_group_ids = [var.data_security_group_id]

  user_data_base64 = base64encode(local.mongodb_userdata)

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 50
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_arn
  }

  monitoring = true

  tags = {
    Name         = "${var.cluster_name}-${var.environment}-mongodb-rs-3"
    Role         = "mongodb-replica-secondary"
    MongoDBIndex = "3"
  }

  depends_on = []
}

# EBS volume for MongoDB node 3 data
resource "aws_ebs_volume" "mongodb_rs_3_data" {
  availability_zone = aws_instance.mongodb_rs_3.availability_zone
  size              = var.data_volume_size_gb
  type              = "gp3"
  encrypted         = true
  kms_key_id        = var.kms_key_arn

  tags = {
    Name      = "${var.cluster_name}-${var.environment}-mongodb-rs-3-data"
    ManagedBy = "Terraform"
    Service   = "MongoDB"
  }
}

resource "aws_volume_attachment" "mongodb_rs_3_data" {
  device_name = "/dev/sdf"
  instance_id = aws_instance.mongodb_rs_3.id
  volume_id   = aws_ebs_volume.mongodb_rs_3_data.id
}

# CloudWatch alarms for MongoDB instances
resource "aws_cloudwatch_metric_alarm" "mongodb_rs_1_cpu" {
  alarm_name          = "${var.cluster_name}-${var.environment}-mongodb-rs-1-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = "2"
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = "300"
  statistic           = "Average"
  threshold           = "80"
  alarm_description   = "MongoDB RS1 CPU utilization is high"
  alarm_actions       = var.alarm_actions

  dimensions = {
    InstanceId = aws_instance.mongodb_rs_1.id
  }
}

resource "aws_cloudwatch_metric_alarm" "mongodb_rs_2_cpu" {
  alarm_name          = "${var.cluster_name}-${var.environment}-mongodb-rs-2-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = "2"
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = "300"
  statistic           = "Average"
  threshold           = "80"
  alarm_description   = "MongoDB RS2 CPU utilization is high"
  alarm_actions       = var.alarm_actions

  dimensions = {
    InstanceId = aws_instance.mongodb_rs_2.id
  }
}

resource "aws_cloudwatch_metric_alarm" "mongodb_rs_3_cpu" {
  alarm_name          = "${var.cluster_name}-${var.environment}-mongodb-rs-3-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = "2"
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = "300"
  statistic           = "Average"
  threshold           = "80"
  alarm_description   = "MongoDB RS3 CPU utilization is high"
  alarm_actions       = var.alarm_actions

  dimensions = {
    InstanceId = aws_instance.mongodb_rs_3.id
  }
}
