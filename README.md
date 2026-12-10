DUTSTAR BANK 🏦
Responsive internal-ledger application with customer portal, private vault, Super Admin and Staff Admin roles.
Operating boundary
This app is an internal ledger only. It does not connect to banks, card networks, SWIFT, ACH, payment processors, mobile money or FX liquidity providers. Transfers are internal customer-to-customer book entries. There are no real deposits, withdrawals, external remittances or currency conversions. Admin credits/debits are ledger adjustments, not proof of cash received or paid. Do not present this application as a licensed bank or customer funds as safeguarded deposits.
Wallet currencies: USD (primary), EUR and GBP.
Deploy on Railway
Upload the contents of this ZIP to the root of your GitHub repository and commit them to main.
In the Railway project DUTSTAR BANK, create a service from the GitHub repository jeonemaviz/DUTSTAR-BANK- (branch main).
Add a Railway Volume mounted at /app/data (0.5 GB is sufficient for initial evaluation; Railway Free supports up to 0.5 GB of volume storage).
Set these service variables:
NODE_ENV=production
DB_FILE=/app/data/dutstar.sqlite
SESSION_SECRET = a unique long random secret
ADMIN_EMAIL = your administrator email
ADMIN_PASSWORD = a unique strong password
Deploy. Railway should detect Node.js, run npm install, start with npm start, and health-check /health.
Generate a Railway public domain for the service.
Do not put production secrets in GitHub or share them in chat. Enter them directly in Railway's Variables panel.
Railway plan and storage
Railway Free includes a limited monthly usage allowance and up to 0.5 GB of volume storage. Free resources and usage limits may change. The Hobby plan currently has a $5/month minimum usage commitment, including $5 of usage credit; additional usage can cost extra. Check your Railway billing page before upgrading or enabling larger resources. Volume storage is metered separately as part of resource usage.
The database file must be placed on the attached Railway Volume. Without it, SQLite data can be lost when the service is redeployed or replaced. A single-instance SQLite deployment is intended for evaluation and low-volume use, not a high-availability banking core.
Run locally
Requires Node.js 20+.
cp .env.example .env
# Change SESSION_SECRET and ADMIN_PASSWORD before first start.
npm install
npm start
Open http://localhost:3000.
The initial administrator is created only when the database is first initialized. Changing ADMIN_PASSWORD later does not reset an existing admin password.
Features
Customer registration and login with bcrypt password hashing.
Separate USD, EUR and GBP wallets.
Internal same-currency customer transfers.
Transaction history and unique references.
Customer private vault and password change.
Super Admin and Staff Admin panels.
Customer activation/suspension/restriction controls.
Auditable ledger credit/debit adjustments.
Role-based access checks and audit trail.
HTTP security headers and API rate limiting.
Before real-world financial use
This is a starter project, not a certified banking core. Obtain independent security and legal/regulatory review. Add CSRF protection, persistent session storage, MFA, verified email, password reset, KYC/AML workflows, account recovery, monitoring, backups, reconciliation and operational controls. Never store card PINs, CVVs or plaintext passwords.
