# Network Load Balancer for Public RPC/REST Endpoints
# TLS termination, rate limiting via proxy, targets validator/proxy

resource "aws_lb" "rpc" {
  name               = "${var.cluster_name}-${var.environment}-nlb-rpc"
  internal           = false
  load_balancer_type = "network"
  security_groups    = [aws_security_group.nlb_rpc.id]
  subnets            = module.vpc.public_subnets

  enable_deletion_protection       = var.environment == "production"
  enable_cross_zone_load_balancing = true

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-nlb-rpc"
    Service     = "public-rpc"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Target Group for RPC (26657)
resource "aws_lb_target_group" "rpc" {
  name        = "${var.cluster_name}-${var.environment}-tg-rpc"
  port        = 26657
  protocol    = "TLS"
  vpc_id      = module.vpc.vpc_id
  target_type = "ip"

  health_check {
    enabled             = true
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 10
    port                = "26657"
    protocol            = "TCP"
  }

  stickiness {
    type            = "source_ip"
    enabled         = true
    cookie_duration = 86400
  }

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-tg-rpc"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Target Group for REST (1317)
resource "aws_lb_target_group" "rest" {
  name        = "${var.cluster_name}-${var.environment}-tg-rest"
  port        = 1317
  protocol    = "TLS"
  vpc_id      = module.vpc.vpc_id
  target_type = "ip"

  health_check {
    enabled             = true
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 10
    port                = "1317"
    protocol            = "TCP"
  }

  stickiness {
    type            = "source_ip"
    enabled         = true
    cookie_duration = 86400
  }

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-tg-rest"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# Register RPC proxy as target for RPC
resource "aws_lb_target_group_attachment" "rpc_proxy_rpc" {
  count = var.rpc_proxy_enabled ? 1 : 0

  target_group_arn = aws_lb_target_group.rpc.arn
  target_id        = module.rpc_proxy.private_ip
  port             = 26657
}

# Register RPC proxy as target for REST
resource "aws_lb_target_group_attachment" "rpc_proxy_rest" {
  count = var.rpc_proxy_enabled ? 1 : 0

  target_group_arn = aws_lb_target_group.rest.arn
  target_id        = module.rpc_proxy.private_ip
  port             = 1317
}

# NLB Listener for RPC (port 26657 TLS)
resource "aws_lb_listener" "rpc_tls" {
  load_balancer_arn = aws_lb.rpc.arn
  port              = 26657
  protocol          = "TLS"
  ssl_policy        = "ELBSecurityPolicy-TLS-1-2-2017-01"
  certificate_arn   = aws_acm_certificate.rpc_gateway.arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.rpc.arn
  }

  depends_on = [
    aws_acm_certificate.rpc_gateway
  ]
}

# NLB Listener for REST (port 1317 TLS)
resource "aws_lb_listener" "rest_tls" {
  load_balancer_arn = aws_lb.rpc.arn
  port              = 1317
  protocol          = "TLS"
  ssl_policy        = "ELBSecurityPolicy-TLS-1-2-2017-01"
  certificate_arn   = aws_acm_certificate.rpc_gateway.arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.rest.arn
  }

  depends_on = [
    aws_acm_certificate.rpc_gateway
  ]
}

# ACM Certificate for RPC gateway
resource "aws_acm_certificate" "rpc_gateway" {
  domain_name       = "rpc.${var.domain_name}"
  validation_method = "DNS"

  subject_alternative_names = [
    "rest.${var.domain_name}"
  ]

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-rpc-gateway-cert"
    Environment = var.environment
    Managed     = "terraform"
  }
}

# DNS validation for ACM certificate
resource "aws_route53_record" "rpc_gateway_validation" {
  for_each = var.create_dns_records ? {
    for dvo in aws_acm_certificate.rpc_gateway.domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      record = dvo.resource_record_value
      type   = dvo.resource_record_type
    }
  } : {}

  allow_overwrite = true
  name            = each.value.name
  records         = [each.value.record]
  ttl             = 60
  type            = each.value.type
  zone_id         = data.aws_route53_zone.main[0].zone_id
}

# Wait for certificate validation
resource "aws_acm_certificate_validation" "rpc_gateway" {
  certificate_arn = aws_acm_certificate.rpc_gateway.arn

  timeouts {
    create = "5m"
  }

  depends_on = [
    aws_route53_record.rpc_gateway_validation
  ]
}

# CloudWatch alarms for NLB
resource "aws_cloudwatch_metric_alarm" "nlb_target_count" {
  alarm_name          = "${var.cluster_name}-${var.environment}-nlb-healthy-targets"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 1
  metric_name         = "HealthyHostCount"
  namespace           = "AWS/NetworkELB"
  period              = 60
  statistic           = "Average"
  threshold           = 1
  alarm_description   = "NLB has no healthy targets"

  dimensions = {
    LoadBalancer = aws_lb.rpc.arn_suffix
    TargetGroup  = aws_lb_target_group.rpc.arn_suffix
  }

  treat_missing_data = "notBreaching"
}

# Output NLB details
output "nlb_rpc_dns_name" {
  value       = aws_lb.rpc.dns_name
  description = "NLB DNS name"
}

output "nlb_rpc_zone_id" {
  value       = aws_lb.rpc.zone_id
  description = "NLB canonical zone ID for Route53"
}

output "nlb_rpc_arn" {
  value       = aws_lb.rpc.arn
  description = "NLB ARN"
}

output "rpc_target_group_arn" {
  value       = aws_lb_target_group.rpc.arn
  description = "RPC target group ARN"
}

output "rest_target_group_arn" {
  value       = aws_lb_target_group.rest.arn
  description = "REST target group ARN"
}
