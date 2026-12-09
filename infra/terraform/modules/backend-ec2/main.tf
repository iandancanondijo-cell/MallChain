# Backend EC2 Instance Module
# Runs: Backend API, V14 Frontend (nginx), docker-compose

resource "aws_instance" "backend" {
  count = var.enabled ? 1 : 0

  ami           = data.aws_ami.ubuntu_lts.id
  instance_type = var.instance_type
  subnet_id     = var.subnet_id

  vpc_security_group_ids      = [var.security_group_id]
  associate_public_ip_address = var.associate_public_ip
  iam_instance_profile        = var.iam_instance_profile_name

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size_gb
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_id
  }

  user_data_base64 = base64encode(file("${path.module}/../../userdata/backend-startup.sh"))

  monitoring = true

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-backend"
    Service     = "backend"
    Component   = "application"
    Environment = var.environment
    Managed     = "terraform"
  }

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [
    var.security_group_id
  ]
}

# Data source to get latest Ubuntu LTS AMI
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

  filter {
    name   = "state"
    values = ["available"]
  }
}

# CloudWatch monitoring for backend
resource "aws_cloudwatch_log_group" "backend" {
  count = var.enabled ? 1 : 0

  name              = "/aws/ec2/${var.cluster_name}-${var.environment}-backend"
  retention_in_days = var.log_retention_days

  kms_key_id = var.kms_key_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-backend-logs"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Alarm for high CPU
resource "aws_cloudwatch_metric_alarm" "backend_cpu" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-backend-high-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "Backend CPU > 80%"

  dimensions = {
    InstanceId = aws_instance.backend[0].id
  }
}

# Alarm for high network traffic
resource "aws_cloudwatch_metric_alarm" "backend_network" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-backend-high-network"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "NetworkIn"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 1000000000 # 1GB
  alarm_description   = "Backend network input > 1GB"

  dimensions = {
    InstanceId = aws_instance.backend[0].id
  }
}
