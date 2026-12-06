variable "region" {
  description = "AWS region for everything."
  type        = string
  default     = "us-east-1"
}

variable "image_tag" {
  description = "Container image tag to run (CI passes the git commit SHA)."
  type        = string
  default     = "bootstrap"
}

variable "spreadsheet_id" {
  description = "Google Sheets ID of The_Gallery_Sales_System (the part of its URL between /d/ and /edit)."
  type        = string
}

variable "alert_email" {
  description = "Email that gets CloudWatch alarms (confirm the subscription email once)."
  type        = string
}

variable "admin_email" {
  description = "First staff login, created in Cognito with a temporary password sent by email."
  type        = string
}

variable "ai_provider" {
  description = "bedrock (Claude on Amazon Bedrock) or anthropic (Claude API key in the app secret)."
  type        = string
  default     = "bedrock"
  validation {
    condition     = contains(["bedrock", "anthropic"], var.ai_provider)
    error_message = "ai_provider must be bedrock or anthropic."
  }
}

variable "bedrock_model_map" {
  description = "Model names used in the grading code -> Bedrock inference profile IDs."
  type        = map(string)
  default = {
    "claude-haiku-5-5"  = "us.anthropic.claude-haiku-5-5"
    "claude-sonnet-5-5" = "us.anthropic.claude-sonnet-5-5"
  }
}

variable "bedrock_marketplace_product_ids" {
  description = "AWS Marketplace product IDs of the Claude models (from their Bedrock model cards)."
  type        = list(string)
  default     = ["prod-pjfguoisodbd6", "prod-6cyn7tgqazjhu"] # Claude Sonnet 5.5, Claude Haiku 5.5
}

variable "task_cpu" {
  type    = number
  default = 512
}

variable "task_memory" {
  type    = number
  default = 2048
}

variable "log_retention_days" {
  type    = number
  default = 30
}
