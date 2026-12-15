# DUTSTAR — Neon full migration runbook

## Scope and safety boundary

This runbook stages the migration from the production Supabase project to the isolated Neon branch. It does **not** authorize a production cutover.

- Supabase source project: `gsyvcroepgbqnrjgythl`
- Neon project: `old-frost-95410205`
- Neon target branch: `dutstar-migration` (`br-withered-base-bd8ooo3f`)
- GitHub presentation branch: `dutstar-migration-presentation`
- Schema baseline: `migrations/20261215_neon_dutstar_schema_baseline.sql`

Never point the production Railway service at Neon until the application compatibility work, data reconciliation, authentication rehearsal, backup and rollback plan, and explicit cutover approval are complete. Production Supabase remains the source of truth during preparation.

## Source inventory (aggregate counts only)

The inspected Supabase source currently contains:

- 26 public application tables, 222 columns, 114 constraints, 64 indexes, 17 sequences, 5 public functions, and 4 application triggers.
- 232 rows across the public application tables. This includes 3 rows in `public.user_sessions`; **do not migrate those session rows** because their cookies and stored Supabase tokens are not valid Neon sessions.
- 8 verified Supabase Auth users and 8 email identities; no social-provider identities and no MFA factors.
- 43 Supabase Auth sessions and 80 refresh tokens. Do not migrate these tokens.
- 6 `public.users` records linked to Supabase Auth users by `auth_user_id`; 2 additional Auth accounts have no matching `public.users` row. No app-only users or broken auth links were found.
- No Supabase Storage buckets or objects were present in the inspected project.

Neon now has 8 Managed Better Auth user records corresponding to the 8 verified source Auth accounts. Their `emailVerified` flags are preserved as verified. No passwords or active sessions were imported.

## Authentication compatibility decision

Neon's current Managed Better Auth cannot import Supabase password hashes. Existing users must complete a password re-enrolment/reset flow before password sign-in works in Neon. Their Supabase sessions and refresh tokens cannot be carried over.

Neon branch configuration is staged with:
- Email/password sign-in enabled.
- Sign-up enabled.
- Email verification required, using OTP codes.
- Verification email on sign-up and sign-in enabled.
- Auto sign-in after verification enabled.
- Session revocation after password reset enabled.

The current Neon sender is the shared development sender (`auth@mail.myneon.app`). Before production, configure a dedicated SMTP provider and verify delivery. Do not put SMTP passwords or API keys in this repository or in chat.

## Application-data transfer

The target Neon schema has been created and schema-verified. The target public tables are currently empty; the actual customer and financial rows have **not** been copied yet.

The production application uses Supabase Auth-specific calls in `server.js` and Supabase Storage calls for profile photos. Before cutover, replace those integrations with Neon Managed Better Auth equivalents and a supported file-storage path. Keep authentication and application data server-side; the current source has RLS enabled on all 26 public tables and no public RLS policies, so do not expose the database directly to browsers or enable a browser-facing Data API without a separately reviewed authorization design.

### Data export/import rehearsal

Use a secure operator environment with `pg_dump`, `pg_restore`, `psql`, and network access to both databases. Supply connection strings through protected environment variables only; never commit them.

1. Take and retain a recoverable backup of the Supabase source.
2. Export only the public application data, excluding `public.user_sessions`:
   ```sh
   pg_dump --format=custom --data-only --schema=public \
     --exclude-table=public.user_sessions \
     --no-owner --no-acl \
     --file=dutstar-public-data.dump \
     "$SUPABASE_DATABASE_URL"
   ```
3. Before restoring, disable only the four application triggers on the Neon target to avoid generating duplicate welcome/transaction notifications or changing wallet account numbers:
   ```sql
   ALTER TABLE public.users DISABLE TRIGGER dutstar_user_welcome_notification;
   ALTER TABLE public.transactions DISABLE TRIGGER dutstar_transaction_notification;
   ALTER TABLE public.international_transfer_requests DISABLE TRIGGER dutstar_international_transfer_notification;
   ALTER TABLE public.wallets DISABLE TRIGGER dutstar_wallet_account_no_generate;
   ```
4. Restore the data to the isolated Neon branch:
   ```sh
   pg_restore --dbname="$NEON_MIGRATION_DATABASE_URL" \
     --data-only --no-owner --no-acl --exit-on-error --single-transaction \
     dutstar-public-data.dump
   ```
5. Re-enable all four triggers even if the restore fails:
   ```sql
   ALTER TABLE public.users ENABLE TRIGGER dutstar_user_welcome_notification;
   ALTER TABLE public.transactions ENABLE TRIGGER dutstar_transaction_notification;
   ALTER TABLE public.international_transfer_requests ENABLE TRIGGER dutstar_international_transfer_notification;
   ALTER TABLE public.wallets ENABLE TRIGGER dutstar_wallet_account_no_generate;
   ```
6. Remap the six application-user auth references to the new Neon Auth IDs by verified email:
   ```sql
   UPDATE public.users AS u
   SET auth_user_id = n.id::text
   FROM neon_auth."user" AS n
   WHERE lower(u.email) = lower(n.email)
     AND u.auth_user_id IS DISTINCT FROM n.id::text;

   DO $$
   BEGIN
     IF EXISTS (SELECT 1 FROM public.users WHERE auth_user_id IS NULL) THEN
       RAISE EXCEPTION 'Some DUTSTAR application users have no Neon Auth mapping';
     END IF;
   END $$;
   ```
7. Reconcile every table's row count, key totals, wallet balances, transaction/ledger references, sequence positions, and user-to-auth mapping. The source counts above are the baseline; do not accept a migration with unexplained differences.
8. Confirm that no Supabase session or refresh-token values were imported. All users must establish new Neon sessions.

The SQL above is an operator runbook, not a command that has been executed by this repository commit. Review and rehearse it on the isolated Neon branch before any production change.

## Required application changes before cutover

- Replace Supabase Auth session validation, refresh, reauthentication, password updates, admin-user creation, and pending-signup queries with Managed Better Auth flows.
- Implement the existing DUTSTAR username/email login and password reset UX against Neon Auth. Existing password-based users need a password reset/re-enrolment.
- Update email verification UI for Neon OTP semantics; Neon verification codes expire after 5 minutes.
- Configure a dedicated SMTP provider and test sign-up, verification, password reset, and notification email delivery.
- Replace Supabase Storage upload/delete/public URL code if profile photos are to be stored outside the database. The inspected Supabase Storage project currently has no buckets or objects.
- Preserve numeric DUTSTAR `public.users.id` values and all wallet, transaction, ledger, audit, and profile foreign keys. Map `public.users.auth_user_id` to the new Neon Auth user UUIDs by verified email.
- Keep the application on a server-side direct Neon connection for database operations. Use a pooled connection for ordinary application traffic and a direct connection for schema migrations.
- Add a reviewed authorization design for RLS. The source currently has RLS enabled but no policies on the 26 public tables; do not assume Supabase JWT claims or `auth.uid()` behavior exists in Neon.

## Cutover gates

Do not switch Railway production or change the production Supabase project until:
- the data restore and reconciliation pass;
- all 8 Auth accounts are mapped and the password re-enrolment plan is tested;
- customer/admin login, OTP, password reset, profile, wallet, transfers, ledger, notifications, and sessions pass end-to-end tests;
- SMTP and any required file storage are configured and tested;
- backups, rollback steps, monitoring, and a maintenance window are agreed;
- the user explicitly approves production cutover.
