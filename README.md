# The Gallery on AWS

Staff app for The Gallery, a sneaker resale business, moved from Google Apps Script to AWS.
Staff use it on their phones to price-check pairs, log buys and sales, record Instagram sales,
and grade sneaker condition with AI. The Google Sheet is still the database.

> **About this repo:** this is the public version of a private production repo. The business's own Apps Script
> code (pricing rules, AI grading prompts, the scan page) is left out on purpose. `app/gas/Example.js` is a small
> stand-in written the same way, so the runtime and its tests still run. The infrastructure, pipeline and runtime
> are the same as in production, except that this repo's CI only tests and never deploys.

```
phone -> CloudFront -> ALB -> ECS Fargate (Node 22)
                                  |-> Google Sheets / Drive API (service account)
                                  |-> Bedrock (Claude), S3 (photos), KicksDB
Cognito sign-in · Secrets Manager · CloudWatch · Terraform · GitHub Actions (OIDC)
```

## What's here

| Folder | |
|---|---|
| `infra/` | Terraform for everything on AWS |
| `app/src/` | Express server, Cognito sign-in |
| `app/src/runtime/` | Apps Script services rebuilt for Node, so the original code runs unchanged |
| `app/gas/` | Example Apps Script (the real business code is private) |
| `app/test/` | Runtime tests and the example script against a fake Sheets backend |
| `.github/workflows/` | Tests (the production repo also builds and deploys) |
| `bootstrap/` | One-time AWS setup (state bucket, GitHub OIDC role) |

## Decisions

- **Keep the Sheet as the database.** The owner works in it every day and the pricing formulas live there.
- **Run the old code instead of rewriting it.** Less risk of changing business rules.
- **One Fargate task, no NAT gateway.** Cheaper (about $40/month total). At bigger scale: private subnets,
  VPC endpoints, more than one task with a shared lock.
- **Only CloudFront can reach the ALB** (prefix list + secret header). Staff sign in with Cognito.
- **No AWS keys in GitHub.** Deploys use OIDC.

## How I built it

<!-- Write this part yourself: why you started the migration, what you decided vs. what Claude Code
     implemented, what broke along the way (e.g. the OIDC subject format, the us-east-2 bucket), and what
     you'd do next. A few honest sentences beat a long section. -->

## Run it

```
cd app && npm ci && npm test
npm run dev   # local server on a fake sheet, no sign-in
```

Setup and deploy steps: [docs/SETUP.md](docs/SETUP.md)
