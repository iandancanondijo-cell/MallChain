# Outputs for Backend EC2 Module

output "instance_id" {
  value       = try(aws_instance.backend[0].id, "")
  description = "Backend EC2 instance ID"
}

output "instance_arn" {
  value       = try(aws_instance.backend[0].arn, "")
  description = "Backend EC2 instance ARN"
}

output "private_ip" {
  value       = try(aws_instance.backend[0].private_ip, "")
  description = "Backend EC2 private IP address"
}

output "private_dns" {
  value       = try(aws_instance.backend[0].private_dns, "")
  description = "Backend EC2 private DNS name"
}

output "primary_network_interface_id" {
  value       = try(aws_instance.backend[0].primary_network_interface_id, "")
  description = "Primary network interface ID"
}

output "log_group_name" {
  value       = try(aws_cloudwatch_log_group.backend[0].name, "")
  description = "CloudWatch log group name"
}

output "log_group_arn" {
  value       = try(aws_cloudwatch_log_group.backend[0].arn, "")
  description = "CloudWatch log group ARN"
}
