# Staff accounts. Only an admin can create users (no self sign-up); each gets a temporary password by email.

resource "aws_cognito_user_pool" "staff" {
  name                     = "${local.name}-staff"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = "ACTIVE"
  mfa_configuration        = "OPTIONAL"

  admin_create_user_config {
    allow_admin_create_user_only = true
    invite_message_template {
      email_subject = "Your login for The Gallery app"
      email_message = "Your username is {username} and your temporary password is {####}. Open the app link from Jay and sign in."
      sms_message   = "The Gallery app: username {username}, temporary password {####}"
    }
  }

  software_token_mfa_configuration { enabled = true }

  password_policy {
    minimum_length                   = 10
    require_lowercase                = true
    require_numbers                  = true
    require_symbols                  = false
    require_uppercase                = true
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

resource "random_string" "domain" {
  length  = 6
  special = false
  upper   = false
}

resource "aws_cognito_user_pool_domain" "staff" {
  domain                = "${local.name}-staff-${random_string.domain.result}"
  user_pool_id          = aws_cognito_user_pool.staff.id
  managed_login_version = 2
}

resource "aws_cognito_managed_login_branding" "staff" {
  client_id                   = aws_cognito_user_pool_client.app.id
  user_pool_id                = aws_cognito_user_pool.staff.id
  use_cognito_provided_values = true
}

resource "aws_cognito_user_pool_client" "app" {
  name                                 = "${local.name}-app"
  user_pool_id                         = aws_cognito_user_pool.staff.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["${local.public_url}/auth/callback"]
  logout_urls                          = ["${local.public_url}/signed-out"]
  prevent_user_existence_errors        = "ENABLED"
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
  access_token_validity                = 1
  id_token_validity                    = 1
  refresh_token_validity               = 30
  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
}

resource "aws_cognito_user" "admin" {
  user_pool_id = aws_cognito_user_pool.staff.id
  username     = var.admin_email
  attributes = {
    email          = var.admin_email
    email_verified = "true"
  }
  desired_delivery_mediums = ["EMAIL"]
  lifecycle { ignore_changes = [attributes] }
}
