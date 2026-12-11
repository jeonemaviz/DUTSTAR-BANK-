# DUTSTAR BANK

Responsive internal-ledger application with a customer portal, private vault, Super Admin and Staff Admin roles. The application stores its ledger and server-side sessions in PostgreSQL.

## Operating boundary

This app is an internal ledger only. It does not connect to banks, card networks, SWIFT, ACH, payment processors, mobile money or FX liquidity providers. Transfers are internal customer-to-customer book entries. There are no real deposits, withdrawals, external remittances or currency conversions. Admin credits/debits are ledger adjustments, not proof of cash received or paid. Do not present this application as a licensed bank or customer funds as safeguarded deposits.

Wallet currencies: USD, EUR and GBP.

## Database

Production database: Supabase PostgreSQL 17.

The Railway service must have `DATABASE_URL` set to the PostgreSQL connection URI from the Supabase Dashboard → Connect. For Railway's persistent Node.js service, use the Supabase Session pooler connection string if Railway cannot reach the direct IPv6 endpoint. Do not use the Supabase publishable key as a database password.

Keep the database connection URI secret. Configure it only in Railway Variables. The application uses PostgreSQL for the ledger and a PostgreSQL-backed session store. It no longer uses SQLite or a Railway volume for database persistence.

The schema is managed in the Supabase project. Core tables are `public.users`, `public.wallets`, `public.transactions`, and `public.audit_logs`. A `public.user_sessions` table is created by the session store at startup.

## Railway deployment

Repository: `jeonemaviz/DUTSTAR-BANK-`, branch `main`.

Required Railway service variables:

- `DATABASE_URL`: Supabase PostgreSQL session-pooler URI (secret).
- `SUPABASE_URL`: Supabase project URL.
- `SUPABASE_PUBLISHABLE_KEY`: Supabase publishable key.
- `SESSION_SECRET`: unique long random secret.
- `ADMIN_EMAIL`: administrator email used for server-side role assignment.
- `STAFF_EMAIL_ALLOWLIST`: comma-separated staff emails.
- `NODE_ENV=production`.

The application requires Node.js 22 or newer. Railway should install dependencies with npm and start the service with `npm start`. Health check: `/health`. A healthy response reports `database: postgresql`.

Do not put production secrets in GitHub or share them in chat. Enter them directly in Railway's Variables panel. The old `DB_FILE` variable is ignored and can be removed from Railway after the PostgreSQL deployment is confirmed.

## Local development

Requires Node.js 22+.

1. Copy `.env.example` to `.env`.
2. Set the PostgreSQL URI and Supabase Auth settings.
3. Set a unique `SESSION_SECRET`.
4. Run `npm install` and `npm start`.
5. Open `http://localhost:3000`.

## Features

- Supabase Auth email/password sign-in and email OTP signup verification.
- Separate USD, EUR and GBP wallets.
- Internal same-currency customer transfers using PostgreSQL transactions.
- Transaction history and unique references.
- Customer private vault and password change.
- Super Admin and Staff Admin panels with server-side role checks.
- Customer activation, suspension and restriction controls.
- Auditable ledger credit/debit adjustments.
- PostgreSQL-backed server sessions.
- HTTP security headers and API rate limiting.

## Before real-world financial use

This is a starter project, not a certified banking core. Obtain independent security and legal/regulatory review. Add CSRF protection, MFA, password recovery, KYC/AML workflows, account recovery, monitoring, backups, reconciliation and operational controls. Never store card PINs, CVVs or plaintext passwords.
