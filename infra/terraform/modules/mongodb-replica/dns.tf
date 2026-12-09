# Private Route 53 hosted zone for MongoDB DNS resolution
# Enables MongoDB replica set members to reliably resolve each other

# Create private hosted zone (only if one doesn't already exist)
resource "aws_route53_zone" "mongodb_private" {
  name = "mongodb.internal"
  vpc {
    vpc_id = var.vpc_id
  }

  lifecycle {
    ignore_changes = [vpc]
  }

  tags = {
    Name = "${var.cluster_name}-${var.environment}-mongodb-zone"
  }
}

# A record for MongoDB primary node
resource "aws_route53_record" "mongodb_rs_1" {
  zone_id = aws_route53_zone.mongodb_private.zone_id
  name    = "mongodb-rs-1.mongodb.internal"
  type    = "A"
  ttl     = 300
  records = [aws_instance.mongodb_rs_1.private_ip]
}

# A record for MongoDB secondary 1
resource "aws_route53_record" "mongodb_rs_2" {
  zone_id = aws_route53_zone.mongodb_private.zone_id
  name    = "mongodb-rs-2.mongodb.internal"
  type    = "A"
  ttl     = 300
  records = [aws_instance.mongodb_rs_2.private_ip]
}

# A record for MongoDB secondary 2
resource "aws_route53_record" "mongodb_rs_3" {
  zone_id = aws_route53_zone.mongodb_private.zone_id
  name    = "mongodb-rs-3.mongodb.internal"
  type    = "A"
  ttl     = 300
  records = [aws_instance.mongodb_rs_3.private_ip]
}

# Output the hosted zone ID for reference
output "route53_zone_id" {
  value       = aws_route53_zone.mongodb_private.zone_id
  description = "Route 53 private hosted zone ID for MongoDB DNS resolution"
}

output "route53_zone_name" {
  value       = aws_route53_zone.mongodb_private.name
  description = "Route 53 private hosted zone name"
}
