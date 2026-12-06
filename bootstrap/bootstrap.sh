#!/usr/bin/env bash
# One-time setup, run in AWS CloudShell (signed in to the account that will host the app):
#   bash bootstrap.sh <github-owner>/<repo> [oidc-subject]
# GitHub's OIDC subject can include immutable ids ("repo:Owner@123/Repo@456:environment:production").
# The deploy workflow prints the exact subject in its first step; pass it as the second argument if it differs.
# Creates: the Terraform state bucket, GitHub's OIDC identity provider, and the role GitHub Actions deploys with.
# Safe to run again.
set -euo pipefail

REPO="${1:?usage: bash bootstrap.sh <github-owner>/<repo> [oidc-subject]}"
SUBJECT="${2:-repo:${REPO}:environment:production}"
REGION="${AWS_REGION:-us-east-1}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
BUCKET="gallery-tfstate-${ACCOUNT}-${REGION}"
ROLE="gallery-github-deploy"
OIDC_URL="token.actions.githubusercontent.com"
OIDC_ARN="arn:aws:iam::${ACCOUNT}:oidc-provider/${OIDC_URL}"

echo "Account ${ACCOUNT}, region ${REGION}, repo ${REPO}"

# 1. Terraform state bucket (versioned, encrypted, private; Terraform locks with a lock file in it)
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  if [ "$REGION" = "us-east-1" ]; then aws s3api create-bucket --bucket "$BUCKET" >/dev/null
  else aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null; fi
fi
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "$BUCKET" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
echo "State bucket: ${BUCKET}"

# 2. GitHub OIDC provider (lets GitHub Actions get short-lived AWS credentials; no access keys stored anywhere)
if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  aws iam create-open-id-connect-provider --url "https://${OIDC_URL}" --client-id-list sts.amazonaws.com >/dev/null
fi

# 3. Deploy role: only this repo's main branch (production environment) can assume it
cat > /tmp/trust.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "${OIDC_ARN}" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "${OIDC_URL}:aud": "sts.amazonaws.com",
        "${OIDC_URL}:sub": "${SUBJECT}"
      }
    }
  }]
}
EOF
if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE" --policy-document file:///tmp/trust.json
else
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document file:///tmp/trust.json \
    --description "GitHub Actions deploys The Gallery (Terraform + ECR + ECS)" >/dev/null
fi
# Everything except IAM (PowerUserAccess), plus IAM limited to this project's own roles.
aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/PowerUserAccess
cat > /tmp/iam.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "ProjectRoles", "Effect": "Allow",
      "Action": ["iam:CreateRole","iam:DeleteRole","iam:GetRole","iam:UpdateRole","iam:TagRole","iam:UntagRole",
                 "iam:UpdateAssumeRolePolicy","iam:PutRolePolicy","iam:GetRolePolicy","iam:DeleteRolePolicy",
                 "iam:AttachRolePolicy","iam:DetachRolePolicy","iam:ListRolePolicies","iam:ListAttachedRolePolicies",
                 "iam:ListInstanceProfilesForRole","iam:PassRole"],
      "Resource": "arn:aws:iam::${ACCOUNT}:role/gallery-ecs-*" },
    { "Sid": "ServiceLinkedRoles", "Effect": "Allow", "Action": "iam:CreateServiceLinkedRole", "Resource": "*",
      "Condition": { "StringEquals": { "iam:AWSServiceName": ["ecs.amazonaws.com","elasticloadbalancing.amazonaws.com"] } } }
  ]
}
EOF
aws iam put-role-policy --role-name "$ROLE" --policy-name project-iam --policy-document file:///tmp/iam.json

cat <<EOF

Done. In GitHub: ${REPO} > Settings > Environments > New environment "production", then
Settings > Secrets and variables > Actions > Variables, add:
  AWS_DEPLOY_ROLE_ARN = arn:aws:iam::${ACCOUNT}:role/${ROLE}
  TF_STATE_BUCKET     = ${BUCKET}
  SPREADSHEET_ID      = (the Google Sheet id)
  ALERT_EMAIL         = (where alarms go)
  ADMIN_EMAIL         = (your login for the app)
EOF
