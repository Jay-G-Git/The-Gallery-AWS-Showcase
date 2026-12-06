# Execution role (start the task) and task role (what the app can do).

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:ecs:${var.region}:${local.account_id}:*"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${local.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "execution_secrets" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.keys.arn, aws_secretsmanager_secret.generated.arn]
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  name   = "read-app-secrets"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets.json
}

resource "aws_iam_role" "task" {
  name               = "${local.name}-ecs-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "task" {
  statement {
    sid       = "GradingPhotos"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.photos.arn}/grading/*"]
  }
  # Cross-region inference profiles (us.*) route to these regions, so the call needs both the profile and the
  # underlying model in each destination region.
  statement {
    sid     = "ClaudeOnBedrock"
    actions = ["bedrock:InvokeModel"]
    resources = concat(
      [for id in values(var.bedrock_model_map) : "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/${id}"],
      [for id in values(var.bedrock_model_map) : "arn:aws:bedrock:*::foundation-model/${replace(id, "/^(us|global)\\./", "")}"],
    )
  }
  # Claude on Bedrock is sold through AWS Marketplace; the first call subscribes the account to these two products.
  statement {
    sid       = "ClaudeMarketplaceView"
    actions   = ["aws-marketplace:ViewSubscriptions"]
    resources = ["*"]
  }
  statement {
    sid       = "ClaudeMarketplaceSubscription"
    actions   = ["aws-marketplace:Subscribe"]
    resources = ["*"]
    condition {
      test     = "ForAnyValue:StringEquals"
      variable = "aws-marketplace:ProductId"
      values   = var.bedrock_marketplace_product_ids
    }
  }
}

resource "aws_iam_role_policy" "task" {
  name   = "app-permissions"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task.json
}
