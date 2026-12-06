output "app_url" {
  description = "Open this on the phone and Add to Home Screen."
  value       = local.public_url
}

output "ecr_repository_url" { value = aws_ecr_repository.app.repository_url }
output "ecs_cluster" { value = aws_ecs_cluster.main.name }
output "ecs_service" { value = aws_ecs_service.app.name }
output "photo_bucket" { value = aws_s3_bucket.photos.bucket }
output "app_keys_secret" {
  description = "Paste the Google service account key and the Apps Script properties here (Secrets Manager console)."
  value       = aws_secretsmanager_secret.keys.name
}
output "cognito_user_pool_id" { value = aws_cognito_user_pool.staff.id }
output "dashboard" { value = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards/dashboard/${aws_cloudwatch_dashboard.app.dashboard_name}" }
