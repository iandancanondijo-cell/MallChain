# RPC Proxy Module
# nginx reverse proxy for public RPC/REST endpoints
# Rate limiting, TLS termination via NLB

resource "aws_instance" "rpc_proxy" {
  count = var.enabled ? 1 : 0

  ami           = data.aws_ami.ubuntu_lts.id
  instance_type = var.instance_type
  subnet_id     = var.subnet_id

  vpc_security_group_ids      = [var.security_group_id]
  associate_public_ip_address = var.associate_public_ip
  iam_instance_profile        = var.iam_instance_profile_name

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 50
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_id
  }

  user_data_base64 = base64encode(templatefile("${path.module}/../../userdata/rpc-proxy-startup.sh", {
    UPSTREAM_RPC_HOST  = var.upstream_rpc_host
    UPSTREAM_RPC_PORT  = var.upstream_rpc_port
    UPSTREAM_REST_HOST = var.upstream_rest_host
    UPSTREAM_REST_PORT = var.upstream_rest_port
    RATE_LIMIT_RPS     = var.rate_limit_requests_per_second
  }))

  monitoring = true

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-rpc-proxy"
    Service     = "rpc-proxy"
    Component   = "gateway"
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

# CloudWatch log group for RPC proxy
resource "aws_cloudwatch_log_group" "rpc_proxy" {
  count = var.enabled ? 1 : 0

  name              = "/aws/ec2/${var.cluster_name}-${var.environment}-rpc-proxy"
  retention_in_days = var.log_retention_days

  kms_key_id = var.kms_key_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-rpc-proxy-logs"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Alarm for high CPU
resource "aws_cloudwatch_metric_alarm" "rpc_proxy_cpu" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-rpc-proxy-high-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "CPUUtilization"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 75
  alarm_description   = "RPC proxy CPU > 75%"

  dimensions = {
    InstanceId = aws_instance.rpc_proxy[0].id
  }
}

# Alarm for high network traffic
resource "aws_cloudwatch_metric_alarm" "rpc_proxy_network" {
  count = var.enabled ? 1 : 0

  alarm_name          = "${var.cluster_name}-${var.environment}-rpc-proxy-high-network"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "NetworkIn"
  namespace           = "AWS/EC2"
  period              = 300
  statistic           = "Average"
  threshold           = 5000000000 # 5GB
  alarm_description   = "RPC proxy network input > 5GB"

  dimensions = {
    InstanceId = aws_instance.rpc_proxy[0].id
  }
}
