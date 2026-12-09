# Outputs for Validator EC2 Module

output "instance_id" {
  value       = try(aws_instance.validator[0].id, "")
  description = "Validator EC2 instance ID"
}

output "instance_arn" {
  value       = try(aws_instance.validator[0].arn, "")
  description = "Validator EC2 instance ARN"
}

output "private_ip" {
  value       = try(aws_instance.validator[0].private_ip, "")
  description = "Validator EC2 private IP address (NO PUBLIC IP)"
}

output "private_dns" {
  value       = try(aws_instance.validator[0].private_dns, "")
  description = "Validator EC2 private DNS name"
}

output "primary_network_interface_id" {
  value       = try(aws_instance.validator[0].primary_network_interface_id, "")
  description = "Primary network interface ID"
}

output "ebs_volume_id" {
  value       = try(aws_ebs_volume.validator_data[0].id, "")
  description = "Validator persistent EBS volume ID"
}

output "ebs_volume_arn" {
  value       = try(aws_ebs_volume.validator_data[0].arn, "")
  description = "Validator persistent EBS volume ARN"
}

output "ebs_volume_size_gb" {
  value       = try(aws_ebs_volume.validator_data[0].size, 0)
  description = "Validator persistent EBS volume size in GB"
}

output "log_group_name" {
  value       = try(aws_cloudwatch_log_group.validator[0].name, "")
  description = "CloudWatch log group name"
}

output "log_group_arn" {
  value       = try(aws_cloudwatch_log_group.validator[0].arn, "")
  description = "CloudWatch log group ARN"
}
