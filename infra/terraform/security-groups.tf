# Security Groups for Mallchain Production
# Six-tier security model: ALB, Backend, Validator, Data, RPC Gateway, Internal

# 1. ALB (Application Load Balancer) Security Group
resource "aws_security_group" "alb" {
  name        = "${var.cluster_name}-${var.environment}-alb-sg"
  description = "ALB security group - public access to web services"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-alb-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "alb_http" {
  type              = "ingress"
  from_port         = 80
  to_port           = 80
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.alb.id
  description       = "HTTP from public"
}

resource "aws_security_group_rule" "alb_https" {
  type              = "ingress"
  from_port         = 443
  to_port           = 443
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from public"
}

resource "aws_security_group_rule" "alb_egress" {
  type              = "egress"
  from_port         = 0
  to_port           = 0
  protocol          = "-1"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.alb.id
  description       = "Allow all outbound"
}

# 2. Backend EC2 Security Group
resource "aws_security_group" "backend" {
  name        = "${var.cluster_name}-${var.environment}-backend-sg"
  description = "Backend EC2 security group - internal API access"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-backend-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "backend_from_alb" {
  type                     = "ingress"
  from_port                = 4000
  to_port                  = 4000
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.alb.id
  security_group_id        = aws_security_group.backend.id
  description              = "Backend API from ALB"
}

resource "aws_security_group_rule" "backend_frontend" {
  type                     = "ingress"
  from_port                = 80
  to_port                  = 80
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.alb.id
  security_group_id        = aws_security_group.backend.id
  description              = "Frontend nginx from ALB"
}

resource "aws_security_group_rule" "backend_to_validator" {
  type                     = "egress"
  from_port                = 26657
  to_port                  = 26657
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.validator.id
  security_group_id        = aws_security_group.backend.id
  description              = "Backend to validator RPC"
}

resource "aws_security_group_rule" "backend_to_data" {
  type                     = "egress"
  from_port                = 27017
  to_port                  = 27019
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.data.id
  security_group_id        = aws_security_group.backend.id
  description              = "Backend to MongoDB (ports 27017-27019)"
}

resource "aws_security_group_rule" "backend_to_redis" {
  type                     = "egress"
  from_port                = 6379
  to_port                  = 6379
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.data.id
  security_group_id        = aws_security_group.backend.id
  description              = "Backend to Redis"
}

resource "aws_security_group_rule" "backend_dns" {
  type              = "egress"
  from_port         = 53
  to_port           = 53
  protocol          = "udp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.backend.id
  description       = "DNS queries"
}

resource "aws_security_group_rule" "backend_internet" {
  type              = "egress"
  from_port         = 443
  to_port           = 443
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.backend.id
  description       = "HTTPS outbound for service calls"
}

# 3. Validator Security Group
resource "aws_security_group" "validator" {
  name        = "${var.cluster_name}-${var.environment}-validator-sg"
  description = "Validator security group - blockchain node"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-validator-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "validator_from_backend" {
  type                     = "ingress"
  from_port                = 26657
  to_port                  = 26657
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.backend.id
  security_group_id        = aws_security_group.validator.id
  description              = "RPC from backend"
}

resource "aws_security_group_rule" "validator_from_proxy" {
  type                     = "ingress"
  from_port                = 26657
  to_port                  = 26657
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.rpc_proxy.id
  security_group_id        = aws_security_group.validator.id
  description              = "RPC from proxy"
}

resource "aws_security_group_rule" "validator_from_proxy_rest" {
  type                     = "ingress"
  from_port                = 1317
  to_port                  = 1317
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.rpc_proxy.id
  security_group_id        = aws_security_group.validator.id
  description              = "REST from proxy"
}

resource "aws_security_group_rule" "validator_p2p" {
  type              = "ingress"
  from_port         = 26656
  to_port           = 26656
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.validator.id
  description       = "P2P communication"
}

resource "aws_security_group_rule" "validator_metrics" {
  type              = "ingress"
  from_port         = 26660
  to_port           = 26660
  protocol          = "tcp"
  cidr_blocks       = [module.vpc.vpc_cidr_block]
  security_group_id = aws_security_group.validator.id
  description       = "Prometheus metrics (internal only)"
}

resource "aws_security_group_rule" "validator_egress" {
  type              = "egress"
  from_port         = 0
  to_port           = 0
  protocol          = "-1"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.validator.id
  description       = "Allow all outbound"
}

# 4. Data Services Security Group (MongoDB, Redis)
resource "aws_security_group" "data" {
  name        = "${var.cluster_name}-${var.environment}-data-sg"
  description = "Data services security group - MongoDB, Redis"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-data-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "data_mongodb_from_backend" {
  type                     = "ingress"
  from_port                = 27017
  to_port                  = 27019
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.backend.id
  security_group_id        = aws_security_group.data.id
  description              = "MongoDB from backend (ports 27017-27019)"
}

resource "aws_security_group_rule" "data_redis_from_backend" {
  type                     = "ingress"
  from_port                = 6379
  to_port                  = 6379
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.backend.id
  security_group_id        = aws_security_group.data.id
  description              = "Redis from backend"
}

resource "aws_security_group_rule" "data_mongodb_internal" {
  type              = "ingress"
  from_port         = 27017
  to_port           = 27019
  protocol          = "tcp"
  cidr_blocks       = [module.vpc.vpc_cidr_block]
  security_group_id = aws_security_group.data.id
  description       = "MongoDB internal replica set communication (all ports)"
}

resource "aws_security_group_rule" "data_egress" {
  type              = "egress"
  from_port         = 0
  to_port           = 0
  protocol          = "-1"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.data.id
  description       = "Allow all outbound"
}

# 5. RPC Proxy Security Group
resource "aws_security_group" "rpc_proxy" {
  name        = "${var.cluster_name}-${var.environment}-rpc-proxy-sg"
  description = "RPC proxy security group - public RPC gateway"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-rpc-proxy-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "rpc_proxy_from_nlb" {
  type                     = "ingress"
  from_port                = 26657
  to_port                  = 26657
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.nlb_rpc.id
  security_group_id        = aws_security_group.rpc_proxy.id
  description              = "RPC from NLB"
}

resource "aws_security_group_rule" "rpc_proxy_rest_from_nlb" {
  type                     = "ingress"
  from_port                = 1317
  to_port                  = 1317
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.nlb_rpc.id
  security_group_id        = aws_security_group.rpc_proxy.id
  description              = "REST from NLB"
}

resource "aws_security_group_rule" "rpc_proxy_to_validator" {
  type                     = "egress"
  from_port                = 26657
  to_port                  = 26657
  protocol                 = "tcp"
  source_security_group_id = aws_security_group.validator.id
  security_group_id        = aws_security_group.rpc_proxy.id
  description              = "Proxy to validator RPC"
}

resource "aws_security_group_rule" "rpc_proxy_dns" {
  type              = "egress"
  from_port         = 53
  to_port           = 53
  protocol          = "udp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.rpc_proxy.id
  description       = "DNS queries"
}

resource "aws_security_group_rule" "rpc_proxy_https" {
  type              = "egress"
  from_port         = 443
  to_port           = 443
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.rpc_proxy.id
  description       = "HTTPS outbound for SSM and service calls"
}

# 6. NLB Security Group
resource "aws_security_group" "nlb_rpc" {
  name        = "${var.cluster_name}-${var.environment}-nlb-rpc-sg"
  description = "NLB security group - public RPC/REST access"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-nlb-rpc-sg"
    Environment = var.environment
    Managed     = "terraform"
  }
}

resource "aws_security_group_rule" "nlb_rpc_public" {
  type              = "ingress"
  from_port         = 26657
  to_port           = 26657
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.nlb_rpc.id
  description       = "RPC from public internet"
}

resource "aws_security_group_rule" "nlb_rest_public" {
  type              = "ingress"
  from_port         = 1317
  to_port           = 1317
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.nlb_rpc.id
  description       = "REST from public internet"
}

resource "aws_security_group_rule" "nlb_egress" {
  type              = "egress"
  from_port         = 0
  to_port           = 0
  protocol          = "-1"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.nlb_rpc.id
  description       = "Allow all outbound"
}
