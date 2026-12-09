resource "aws_kms_key" "vault_master" {
  description             = "${var.cluster_name}-${var.environment} Vault master key (seals + EBS)"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  is_enabled              = true
  multi_region            = false

  tags = {
    Name     = "${var.cluster_name}-${var.environment}-vault-master-key"
    Service  = "vault"
    Rotation = "auto"
  }
}

resource "aws_kms_alias" "vault_master" {
  name          = "alias/${var.cluster_name}-${var.environment}-vault-master-key"
  target_key_id = aws_kms_key.vault_master.key_id
}

resource "aws_kms_key" "data_services" {
  description             = "${var.cluster_name}-${var.environment} data services encryption key (Postgres/Redis/MongoDB)"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  is_enabled              = true
  multi_region            = false

  tags = {
    Name     = "${var.cluster_name}-${var.environment}-data-services-key"
    Services = "postgres,redis,mongodb,ec2,alb-logs"
    Rotation = "auto"
  }
}

resource "aws_kms_alias" "data_services" {
  name          = "alias/${var.cluster_name}-${var.environment}-data-services-key"
  target_key_id = aws_kms_key.data_services.key_id
}

locals {
  app_subnet_cidr = "10.0.0.0/20"
}

# Backend EC2 Instance
module "backend_ec2" {
  source = "./modules/backend-ec2"

  enabled                   = var.backend_enabled
  cluster_name              = var.cluster_name
  environment               = var.environment
  instance_type             = var.backend_instance_type
  subnet_id                 = module.vpc.private_subnets[var.backend_subnet_index]
  security_group_id         = aws_security_group.backend.id
  associate_public_ip       = false
  root_volume_size_gb       = 100
  kms_key_id                = aws_kms_key.data_services.id
  iam_instance_profile_name = aws_iam_instance_profile.backend_ec2.name
  log_retention_days        = 7

  depends_on = [
    aws_security_group.backend,
    aws_iam_instance_profile.backend_ec2
  ]
}

# Validator EC2 Instance
module "validator_ec2" {
  source = "./modules/validator-ec2"

  enabled                   = var.validator_enabled
  cluster_name              = var.cluster_name
  environment               = var.environment
  instance_type             = var.validator_instance_type
  subnet_id                 = module.vpc.private_subnets[var.validator_subnet_index]
  availability_zone         = "${var.aws_region}${["a", "b", "c"][var.validator_subnet_index]}"
  security_group_id         = aws_security_group.validator.id
  data_volume_size_gb       = var.validator_data_volume_size_gb
  kms_key_id                = aws_kms_key.data_services.id
  iam_instance_profile_name = aws_iam_instance_profile.validator_ec2.name
  log_retention_days        = 30
  prevent_destroy           = var.validator_prevent_destroy

  depends_on = [
    aws_security_group.validator,
    aws_iam_instance_profile.validator_ec2
  ]
}

# RPC Proxy EC2 Instance
module "rpc_proxy" {
  source = "./modules/rpc-proxy"

  enabled                        = var.rpc_proxy_enabled
  cluster_name                   = var.cluster_name
  environment                    = var.environment
  instance_type                  = var.rpc_proxy_instance_type
  subnet_id                      = module.vpc.private_subnets[var.rpc_proxy_subnet_index]
  security_group_id              = aws_security_group.rpc_proxy.id
  associate_public_ip            = false
  upstream_rpc_host              = module.validator_ec2.private_ip
  upstream_rpc_port              = 26657
  upstream_rest_host             = module.validator_ec2.private_ip
  upstream_rest_port             = 1317
  rate_limit_requests_per_second = var.rpc_rate_limit_requests_per_second
  kms_key_id                     = aws_kms_key.data_services.id
  iam_instance_profile_name      = aws_iam_instance_profile.rpc_proxy_ec2.name
  log_retention_days             = 7

  depends_on = [
    aws_security_group.rpc_proxy,
    aws_iam_instance_profile.rpc_proxy_ec2,
    module.validator_ec2
  ]
}

module "vault_server" {
  source = "./modules/vault-server"

  cluster_name    = var.cluster_name
  environment     = var.environment
  aws_region      = var.aws_region
  vpc_id          = module.vpc.vpc_id
  subnet_ids      = module.vpc.private_subnets
  app_subnet_cidr = local.app_subnet_cidr
  kms_key_arn     = aws_kms_key.vault_master.arn
}

# MongoDB Replica Set (3 nodes for HA)
# Self-managed on EC2 instances with persistent EBS volumes
# Uses the shared "data" security group for unified MongoDB + Redis access control
module "mongodb_replica" {
  source = "./modules/mongodb-replica"

  cluster_name           = var.cluster_name
  environment            = var.environment
  instance_type          = "t3.xlarge"
  vpc_id                 = module.vpc.vpc_id
  subnet_ids             = [module.vpc.private_subnets[0], module.vpc.private_subnets[1], module.vpc.private_subnets[2]]
  data_security_group_id = aws_security_group.data.id
  data_volume_size_gb    = 500
  kms_key_arn            = aws_kms_key.data_services.arn
  log_retention_days     = 30
}

# NOTE: PostgreSQL intentionally not provisioned
# PostgreSQL is NOT required by the core backend (verified from code inspection)
# Only used by optional Explorer service, which can be deployed separately if needed

# NOTE: Temporarily disabled pending module fixes
# Redis module has unsupported argument names in current AWS provider
# This will be re-enabled after module compatibility review
# module "redis_sentinel" {
#   source = "./modules/redis-sentinel"
#
#   cluster_name               = var.cluster_name
#   environment                = var.environment
#   aws_region                 = var.aws_region
#   vpc_id                     = module.vpc.vpc_id
#   subnet_ids                 = module.vpc.private_subnets
#   app_subnet_cidr            = local.app_subnet_cidr
#   node_type                  = "cache.r6g.large"
#   engine_version             = "7"
#   num_cache_clusters         = 3
#   automatic_failover_enabled = true
#   kms_key_arn                = aws_kms_key.data_services.arn
# }

# PostgreSQL is NOT needed for the core Mallchain backend
# (verified: pg package is in dependencies but never used in code)
# The Explorer service uses PostgreSQL, but Explorer is a separate optional service
# DECISION: Do NOT provision PostgreSQL RDS in core Terraform configuration
# If Explorer is deployed in the future, provision Postgres separately

# Redis is REQUIRED in production for:
# - BullMQ job queue (faucet cooldowns, background tasks)
# - Shared auth cache state across instances
# - Cache service for blockchain queries and prices
# Backend explicitly refuses to start in production without Redis available
module "redis_sentinel" {
  source = "./modules/redis-sentinel"

  cluster_name               = var.cluster_name
  environment                = var.environment
  aws_region                 = var.aws_region
  vpc_id                     = module.vpc.vpc_id
  subnet_ids                 = module.vpc.private_subnets
  app_subnet_cidr            = local.app_subnet_cidr
  node_type                  = "cache.r6g.large"
  engine_version             = "7.0"
  num_cache_clusters         = 3
  automatic_failover_enabled = true
  kms_key_arn                = aws_kms_key.data_services.arn
}

module "nginx_ingress" {
  source = "./modules/nginx-ingress"

  cluster_name       = var.cluster_name
  environment        = var.environment
  aws_region         = var.aws_region
  vpc_id             = module.vpc.vpc_id
  public_subnet_ids  = module.vpc.public_subnets
  private_subnet_ids = module.vpc.private_subnets
  domain_name        = var.domain_name
  subject_alternative_names = [
    "www.${var.domain_name}",
    "api.${var.domain_name}",
    "app.${var.domain_name}",
  ]
  backend_target_port          = 4000
  frontend_target_port         = 80
  sentry_target_port           = 9000
  rate_limit_per_ip            = 2000
  rate_limit_window_minutes    = 5
  http_5xx_alarm_threshold_pct = 5
}
