# Setup and cutover runbook

Each step says where it happens. Keys and passwords are only ever typed by you, into Google or AWS.
Nothing secret goes into the repo or a chat.

## 1. Google: a service account for the app (about 10 minutes)

1. Go to **console.cloud.google.com**, signed in as the account that owns the sheet, and create a project named
   `the-gallery-aws`.
2. Go to **APIs & Services → Library** and enable **Google Sheets API** and **Google Drive API**.
3. Go to **IAM & Admin → Service Accounts → Create service account**. Name it `gallery-app` and skip the roles.
4. Open it, go to **Keys → Add key → Create new key → JSON**. A `.json` file downloads. Keep it private.
5. Copy the service account's email (`gallery-app@...iam.gserviceaccount.com`). Share these with it:
   - **The_Gallery_Sales_System** sheet → Share → that email → **Editor**
   - **The Gallery Instagram Sales** sheet (if used) → **Editor**
   - **The Gallery - Grading Photos** Drive folder → **Viewer**. This lets the AI see photos of older pairs.

## 2. Apps Script: copy the script properties

In the Apps Script editor, go to **⚙ Project Settings → Script Properties**. Note `KICKS_KEY` and `IG_FILE_ID`.
You'll paste them in step 5.

## 3. AWS: one-time bootstrap (CloudShell)

In the AWS console (us-east-1), open **CloudShell** and run:

```
git clone https://github.com/<you>/the-gallery-aws.git && cd the-gallery-aws
bash bootstrap/bootstrap.sh <you>/the-gallery-aws
```

If the first deploy fails with "Not authorized to perform sts:AssumeRoleWithWebIdentity", GitHub is sending its newer
subject format with ids. The deploy's first step prints it (`"sub": "repo:Owner@123/Repo@456:environment:production"`);
run the bootstrap again with that value as a second argument.

## 4. GitHub: environment and variables

In the repo, go to **Settings → Environments → New environment** and name it `production`. Then go to
**Settings → Secrets and variables → Actions → Variables** and add the five variables the bootstrap printed:
`AWS_DEPLOY_ROLE_ARN`, `TF_STATE_BUCKET`, `SPREADSHEET_ID`, `ALERT_EMAIL`, `ADMIN_EMAIL`.

Then go to **Actions → test-and-deploy → Run workflow**. The first run takes about 15 minutes, because
CloudFront is slow to create. It ends with `Live at https://xxxx.cloudfront.net`. The app won't work yet, because
it has no keys.

## 5. AWS: paste the keys (Secrets Manager)

Open **Secrets Manager → `gallery/app-keys` → Retrieve secret value → Edit → Plaintext**. Replace the contents with:

```json
{
  "GOOGLE_SA_JSON": "<the whole contents of the .json key file, as one string>",
  "GAS_PROPERTIES": "{\"KICKS_KEY\":\"<KicksDB key>\",\"IG_FILE_ID\":\"<Instagram sheet id>\"}"
}
```

Then restart the app so it picks them up: **ECS → Clusters → gallery → gallery-app → Update service →
Force new deployment**.

## 6. Check it, then add staff

1. Check your email for the Cognito invite (sent to `ADMIN_EMAIL`). Open the app URL, sign in with the temporary
   password, and set your own.
2. Try **Price check** on a shoe you know, then **Log buy/sell** on a test pair and delete the rows afterwards.
   Then try **Train AI** on one pair.
3. Add staff: go to **Cognito → User pools → gallery-staff → Users → Create user**, enter their email, and choose
   "Send an email invitation".
4. Watch the **CloudWatch dashboard** ("the-gallery") for calls and errors.

## 7. Cutover

1. Send staff the new link. On iPhone they open it in Safari, then Share → **Add to Home Screen**.
2. After a few days with no problems, go to Apps Script → **Deploy → Manage deployments**. Change each web app to
   **Who has access: Only myself**. This closes the old "anyone with the link" app. The sheet menus keep working.

**Rollback:** the old Apps Script deployment still works until step 7.2. Send staff the old link again, and
re-enable access if you already switched it off.

## Notes

- **AI grading** uses Claude on Bedrock. The task role is allowed to subscribe to the two Claude models on first
  use. If the first grade fails with a Marketplace or access error, open **Bedrock → Playground** once with each
  model, then try again.
- **Sheet menu items** (fill prices, size breakdown, run grading test) still run in Apps Script. Grading photos
  saved by the new app live in S3, so the Apps Script grading test can't read them. Use the app for grading
  from now on.
- **Cost guardrail:** set an AWS Budget (**Billing → Budgets**) at about $60 a month with an email alert.
