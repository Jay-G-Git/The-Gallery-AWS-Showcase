# The Gallery: CloudFront -> ALB -> ECS Fargate, Cognito, S3, Secrets Manager, Bedrock.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Bucket, region and key come from -backend-config in CI (see .github/workflows/deploy.yml and bootstrap/).
  backend "s3" {
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "the-gallery", ManagedBy = "terraform" }
  }
}

data "aws_caller_identity" "me" {}
data "aws_availability_zones" "azs" { state = "available" }

locals {
  name       = "gallery"
  account_id = data.aws_caller_identity.me.account_id
  public_url = "https://${aws_cloudfront_distribution.app.domain_name}"
}
