# Route53 DNS Records for Mallchain Public Services

# NOTE: Route53 hosted zone must be created manually if using a real domain
# For testing/staging, set create_dns_records = false to skip DNS record creation
# If you want to create DNS records, first create the Route53 hosted zone manually
# Get hosted zone for domain (must exist before applying this configuration)
data "aws_route53_zone" "main" {
  count = var.create_dns_records ? 1 : 0
  name  = var.domain_name
}

# A record for main app domain (app.mallchain.network)
resource "aws_route53_record" "app" {
  count   = var.create_dns_records ? 1 : 0
  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = "app.${var.domain_name}"
  type    = "A"

  alias {
    name                   = module.nginx_ingress.alb_dns_name
    zone_id                = module.nginx_ingress.alb_zone_id
    evaluate_target_health = true
  }
}

# A record for API domain (api.mallchain.network)
resource "aws_route53_record" "api" {
  count   = var.create_dns_records ? 1 : 0
  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = "api.${var.domain_name}"
  type    = "A"

  alias {
    name                   = module.nginx_ingress.alb_dns_name
    zone_id                = module.nginx_ingress.alb_zone_id
    evaluate_target_health = true
  }
}

# A record for RPC domain (rpc.mallchain.network)
resource "aws_route53_record" "rpc" {
  count   = var.create_dns_records ? 1 : 0
  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = "rpc.${var.domain_name}"
  type    = "A"

  alias {
    name                   = aws_lb.rpc.dns_name
    zone_id                = aws_lb.rpc.zone_id
    evaluate_target_health = true
  }

  depends_on = [
    aws_lb.rpc
  ]
}

# A record for REST domain (rest.mallchain.network)
resource "aws_route53_record" "rest" {
  count   = var.create_dns_records ? 1 : 0
  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = "rest.${var.domain_name}"
  type    = "A"

  alias {
    name                   = aws_lb.rpc.dns_name
    zone_id                = aws_lb.rpc.zone_id
    evaluate_target_health = true
  }

  depends_on = [
    aws_lb.rpc
  ]
}

# Outputs for DNS records
output "route53_app_fqdn" {
  value       = var.create_dns_records ? aws_route53_record.app[0].fqdn : null
  description = "V14 app FQDN"
}

output "route53_api_fqdn" {
  value       = var.create_dns_records ? aws_route53_record.api[0].fqdn : null
  description = "Backend API FQDN"
}

output "route53_rpc_fqdn" {
  value       = var.create_dns_records ? aws_route53_record.rpc[0].fqdn : null
  description = "Public RPC FQDN"
}

output "route53_rest_fqdn" {
  value       = var.create_dns_records ? aws_route53_record.rest[0].fqdn : null
  description = "Public REST FQDN"
}
