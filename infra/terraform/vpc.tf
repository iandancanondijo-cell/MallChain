# VPC Configuration with Public/Private/Data/Validator Subnets
# Network segmentation at the cloud layer:
# - Public subnets: ALB, NLB only
# - App subnets (private): Backend, RPC proxy
# - Data subnets (private): MongoDB, Redis
# - Validator subnets (private): Blockchain validator/node

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 6.0"

  name = "${var.cluster_name}-${var.environment}"
  cidr = var.vpc_cidr

  azs = ["${var.aws_region}a", "${var.aws_region}b", "${var.aws_region}c"]
  private_subnets = [
    cidrsubnet(var.vpc_cidr, 4, 1), # 10.0.1.0/20 - App tier (backend, RPC proxy)
    cidrsubnet(var.vpc_cidr, 4, 2), # 10.0.2.0/20 - Data tier (MongoDB, Redis)
    cidrsubnet(var.vpc_cidr, 4, 3), # 10.0.3.0/20 - Validator tier (blockchain node)
  ]
  public_subnets = [
    cidrsubnet(var.vpc_cidr, 6, 32), # 10.0.32.0/26 - Public ALB/NLB
    cidrsubnet(var.vpc_cidr, 6, 33), # 10.0.33.0/26 - Public ALB/NLB
    cidrsubnet(var.vpc_cidr, 6, 34), # 10.0.34.0/26 - Public ALB/NLB
  ]

  enable_nat_gateway   = true
  single_nat_gateway   = var.environment != "production" # one shared NAT for staging cost, one-per-AZ in prod for HA
  enable_dns_hostnames = true
  enable_dns_support   = true

  # Required tags for the AWS Load Balancer Controller to auto-discover
  # subnets for public vs. internal load balancers.
  public_subnet_tags = {
    "kubernetes.io/role/elb" = "1"
  }
  private_subnet_tags = {
    "kubernetes.io/role/internal-elb" = "1"
  }

  tags = {
    Name        = "${var.cluster_name}-${var.environment}-vpc"
    Environment = var.environment
    Managed     = "terraform"
  }
}
