# IAM Roles and Instance Profiles for EC2 Instances

# Backend EC2 IAM Role
resource "aws_iam_role" "backend_ec2" {
  name = "${var.cluster_name}-${var.environment}-backend-ec2-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-backend-ec2-role"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Backend EC2 policies
resource "aws_iam_role_policy" "backend_secrets" {
  name = "${var.cluster_name}-${var.environment}-backend-secrets"
  role = aws_iam_role.backend_ec2.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret"
        ]
        Resource = "arn:aws:secretsmanager:${var.aws_region}:${data.aws_caller_identity.current.account_id}:secret:${var.cluster_name}/${var.environment}/*"
      },
      {
        Effect = "Allow"
        Action = [
          "kms:Decrypt",
          "kms:DescribeKey"
        ]
        Resource = aws_kms_key.data_services.arn
      }
    ]
  })
}

# Backend EC2 CloudWatch policy
resource "aws_iam_role_policy" "backend_cloudwatch" {
  name = "${var.cluster_name}-${var.environment}-backend-cloudwatch"
  role = aws_iam_role.backend_ec2.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "cloudwatch:PutMetricData",
          "logs:PutLogEvents",
          "logs:CreateLogStream",
          "logs:CreateLogGroup"
        ]
        Resource = "*"
      }
    ]
  })
}

# Backend EC2 Instance Profile
resource "aws_iam_instance_profile" "backend_ec2" {
  name = "${var.cluster_name}-${var.environment}-backend-ec2-profile"
  role = aws_iam_role.backend_ec2.name
}

# Backend EC2 SSM Policy (for Systems Manager Session Manager access)
resource "aws_iam_role_policy_attachment" "backend_ssm" {
  role       = aws_iam_role.backend_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Validator EC2 IAM Role
resource "aws_iam_role" "validator_ec2" {
  name = "${var.cluster_name}-${var.environment}-validator-ec2-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-validator-ec2-role"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Validator EC2 CloudWatch policy
resource "aws_iam_role_policy" "validator_cloudwatch" {
  name = "${var.cluster_name}-${var.environment}-validator-cloudwatch"
  role = aws_iam_role.validator_ec2.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "cloudwatch:PutMetricData",
          "logs:PutLogEvents",
          "logs:CreateLogStream",
          "logs:CreateLogGroup"
        ]
        Resource = "*"
      }
    ]
  })
}

# Validator EC2 KMS policy (for EBS encryption)
resource "aws_iam_role_policy" "validator_kms" {
  name = "${var.cluster_name}-${var.environment}-validator-kms"
  role = aws_iam_role.validator_ec2.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "kms:Decrypt",
          "kms:DescribeKey",
          "kms:GenerateDataKey"
        ]
        Resource = aws_kms_key.data_services.arn
      }
    ]
  })
}

# Validator EC2 Instance Profile
resource "aws_iam_instance_profile" "validator_ec2" {
  name = "${var.cluster_name}-${var.environment}-validator-ec2-profile"
  role = aws_iam_role.validator_ec2.name
}

# Validator EC2 SSM Policy (for Systems Manager Session Manager access)
resource "aws_iam_role_policy_attachment" "validator_ssm" {
  role       = aws_iam_role.validator_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# RPC Proxy EC2 IAM Role
resource "aws_iam_role" "rpc_proxy_ec2" {
  name = "${var.cluster_name}-${var.environment}-rpc-proxy-ec2-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-rpc-proxy-ec2-role"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# RPC Proxy CloudWatch policy
resource "aws_iam_role_policy" "rpc_proxy_cloudwatch" {
  name = "${var.cluster_name}-${var.environment}-rpc-proxy-cloudwatch"
  role = aws_iam_role.rpc_proxy_ec2.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "cloudwatch:PutMetricData",
          "logs:PutLogEvents",
          "logs:CreateLogStream",
          "logs:CreateLogGroup"
        ]
        Resource = "*"
      }
    ]
  })
}

# RPC Proxy Instance Profile
resource "aws_iam_instance_profile" "rpc_proxy_ec2" {
  name = "${var.cluster_name}-${var.environment}-rpc-proxy-ec2-profile"
  role = aws_iam_role.rpc_proxy_ec2.name
}

# RPC Proxy EC2 SSM Policy (for Systems Manager Session Manager access)
resource "aws_iam_role_policy_attachment" "rpc_proxy_ssm" {
  role       = aws_iam_role.rpc_proxy_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Data source for current AWS account
data "aws_caller_identity" "current" {}

# Outputs
output "backend_iam_role_arn" {
  value       = aws_iam_role.backend_ec2.arn
  description = "Backend IAM role ARN"
}

output "validator_iam_role_arn" {
  value       = aws_iam_role.validator_ec2.arn
  description = "Validator IAM role ARN"
}

output "rpc_proxy_iam_role_arn" {
  value       = aws_iam_role.rpc_proxy_ec2.arn
  description = "RPC proxy IAM role ARN"
}
