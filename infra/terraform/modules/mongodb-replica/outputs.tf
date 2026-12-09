output "primary_instance_id" {
  value       = aws_instance.mongodb_rs_1.id
  description = "Primary MongoDB instance ID"
}

output "primary_private_ip" {
  value       = aws_instance.mongodb_rs_1.private_ip
  description = "Primary MongoDB private IP address"
}

output "primary_private_dns" {
  value       = aws_instance.mongodb_rs_1.private_dns
  description = "Primary MongoDB private DNS name"
}

output "secondary_1_instance_id" {
  value       = aws_instance.mongodb_rs_2.id
  description = "Secondary 1 MongoDB instance ID"
}

output "secondary_1_private_ip" {
  value       = aws_instance.mongodb_rs_2.private_ip
  description = "Secondary 1 MongoDB private IP address"
}

output "secondary_1_private_dns" {
  value       = aws_instance.mongodb_rs_2.private_dns
  description = "Secondary 1 MongoDB private DNS name"
}

output "secondary_2_instance_id" {
  value       = aws_instance.mongodb_rs_3.id
  description = "Secondary 2 MongoDB instance ID"
}

output "secondary_2_private_ip" {
  value       = aws_instance.mongodb_rs_3.private_ip
  description = "Secondary 2 MongoDB private IP address"
}

output "secondary_2_private_dns" {
  value       = aws_instance.mongodb_rs_3.private_dns
  description = "Secondary 2 MongoDB private DNS name"
}

output "iam_role_arn" {
  value       = aws_iam_role.mongodb.arn
  description = "IAM role ARN for MongoDB instances"
}

output "cloudwatch_log_group_name" {
  value       = aws_cloudwatch_log_group.mongodb.name
  description = "CloudWatch log group name for MongoDB"
}

output "replica_set_name" {
  value       = "mallchain-rs"
  description = "MongoDB replica set name"
}

output "connection_string_template" {
  value       = "mongodb://[user]:[password]@${aws_instance.mongodb_rs_1.private_dns}:27017,${aws_instance.mongodb_rs_2.private_dns}:27018,${aws_instance.mongodb_rs_3.private_dns}:27019/marketplace?authSource=admin&replicaSet=mallchain-rs&readPreference=primaryPreferred"
  description = "MongoDB connection string template (replace [user] and [password])"
  sensitive   = true
}

output "ebs_volume_ids" {
  value = [
    aws_ebs_volume.mongodb_rs_1_data.id,
    aws_ebs_volume.mongodb_rs_2_data.id,
    aws_ebs_volume.mongodb_rs_3_data.id
  ]
  description = "MongoDB data EBS volume IDs"
}

output "root_password_generated" {
  value       = random_password.mongodb_root.result
  description = "Generated MongoDB root password (store in Vault)"
  sensitive   = true
}
