# Validator EC2 Instance Module
# Runs: Mallchain validator/node with persistent EBS storage
# CRITICAL: No public IP, RPC bound to localhost only

resource "aws_instance" "validator" {
  count = var.enabled ? 1 : 0

  ami           = data.aws_ami.ubuntu_lts.id
  instance_type = var.instance_type
  subnet_id     = var.subnet_id

  vpc_security_group_ids      = [var.security_group_id]
  associate_public_ip_address = false # CRITICAL: No public IP for validator
  iam_instance_profile        = var.iam_instance_profile_name

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 50
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_id
  }

  user_data_base64 = base64encode(file("${path.module}/../../userdata/validator-startup.sh"))

  monitoring = true

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-validator"
    Service     = "validator"
    Component   = "blockchain"
    Environment = var.environment
    Managed     = "terraform"
  }

  lifecycle {
    create_before_destroy = true
    # Prevent accidental termination
    prevent_destroy = true
  }

  depends_on = [
    var.security_group_id,
    aws_ebs_volume.validator_data
  ]
}

# Persistent EBS volume for blockchain state
# CRITICAL: delete_on_termination = false
resource "aws_ebs_volume" "validator_data" {
  count = var.enabled ? 1 : 0

  availability_zone = var.availability_zone
  size              = var.data_volume_size_gb
  type              = "gp3"
  iops              = 3000
  throughput        = 125
  encrypted         = true
  kms_key_id        = var.kms_key_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-validator-data"
    Service     = "validator"
    Component   = "blockchain-state"
    Environment = var.environment
    Managed     = "terraform"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Attach persistent EBS volume to validator instance
resource "aws_volume_attachment" "validator_data" {
  count = var.enabled ? 1 : 0

  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.validator_data[0].id
  instance_id                    = aws_instance.validator[0].id
  stop_instance_before_detaching = true

  depends_on = [
    aws_instance.validator,
    aws_ebs_volume.validator_data
  ]
}

# Data source for Ubuntu LTS AMI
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

# CloudWatch log group for validator
resource "aws_cloudwatch_log_group" "validator" {
  count = var.enabled ? 1 : 0

  name              = "/aws/ec2/${var.cluster_name}-${var.environment}-validator"
  retention_in_days = var.log_retention_days

  kms_key_id = var.kms_key_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-validator-logs"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Alarm for validator disk space
resource "aws_cloudwatch_metric_alarm" "validator_disk" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-validator-disk-usage"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "DiskSpaceUsage"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "Validator disk usage > 80%"

  dimensions = {
    InstanceId = aws_instance.validator[0].id
  }
}

# Alarm for validator CPU
resource "aws_cloudwatch_metric_alarm" "validator_cpu" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-validator-high-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 85
  alarm_description   = "Validator CPU > 85%"

  dimensions = {
    InstanceId = aws_instance.validator[0].id
  }
}

# Alarm for validator memory (requires custom agent)
# Note: Memory alarm requires CloudWatch agent on instance
