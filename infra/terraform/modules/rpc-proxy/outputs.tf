# Outputs for RPC Proxy Module

output "instance_id" {
  value       = try(aws_instance.rpc_proxy[0].id, "")
  description = "RPC proxy EC2 instance ID"
}

output "instance_arn" {
  value       = try(aws_instance.rpc_proxy[0].arn, "")
  description = "RPC proxy EC2 instance ARN"
}

output "private_ip" {
  value       = try(aws_instance.rpc_proxy[0].private_ip, "")
  description = "RPC proxy EC2 private IP address"
}

output "private_dns" {
  value       = try(aws_instance.rpc_proxy[0].private_dns, "")
  description = "RPC proxy EC2 private DNS name"
}

output "primary_network_interface_id" {
  value       = try(aws_instance.rpc_proxy[0].primary_network_interface_id, "")
  description = "Primary network interface ID"
}

output "log_group_name" {
  value       = try(aws_cloudwatch_log_group.rpc_proxy[0].name, "")
  description = "CloudWatch log group name"
}

output "log_group_arn" {
  value       = try(aws_cloudwatch_log_group.rpc_proxy[0].arn, "")
  description = "CloudWatch log group ARN"
}
