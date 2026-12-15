# DUTSTAR development-preview: Neon migration plan

## Scope and safety boundary

This migration is limited to the Git branch `neon-development-preview-migration`, the Neon branch `dutstar-development-preview-auth-migration-2`, and the Railway `DUTSTAR development-preview` environment. Do not change production Supabase, production Railway, or `dutstar.online`.

## Current verified baseline

- The Neon migration branch exists and Neon Managed Auth is enabled.
- The existing preview app is an Express/Node.js service using PostgreSQL directly through `pg`, Supabase Auth through `@supabase/supabase-js`, and PostgreSQL-backed Express sessions.
- The current server code queries Supabase's private `auth.users` schema for pending-signup cleanup and lookup. It also uses Supabase Auth session refresh, admin user creation, reauthentication, email verification, and Supabase Storage for profile photos.
- The app's banking modules use direct SQL against the `public` schema. The current code does not use Supabase `.from()` for its main ledger queries.
- The 26 DUTSTAR public tables have been created on the Neon branch, but the application account/ledger rows have not yet been imported.
- The current Railway preview remains connected to the existing preview Supabase setup. It must not be pointed at Neon until the code and data gates below pass.

## Migration design

1. **Identity compatibility**
   - Replace Supabase Auth calls with the supported Neon Managed Auth compatibility client/API where method parity is documented.
   - Remove direct queries against Supabase's private `auth.users` and `auth.sessions` schemas. Pending-signup expiry must be implemented using a DUTSTAR-owned public table or supported Neon Auth APIs.
   - Rework the server-side session middleware so it validates Neon Auth sessions/tokens and maps the Neon identity to `public.users.auth_user_id`.
   - Preserve DUTSTAR role checks in `public.users`; never trust a client-supplied role.
   - Rework administrator user creation and password/PIN verification flows to APIs supported by Managed Auth. Do not assume Supabase `admin.createUser`, `reauthenticate`, or `updateUser(password)` have equivalent Managed Auth methods.
   - Supabase password hashes and existing Supabase sessions cannot be imported into Neon Managed Auth. Existing users must complete a secure password reset/re-enrolment flow. Do not copy Supabase password hashes into Neon Auth.

2. **Application data**
   - Use a direct, encrypted PostgreSQL migration from the development-preview Supabase database to this Neon branch, with explicit source/target checks and a repeatable dry-run.
   - Preserve primary keys and foreign-key relationships across the DUTSTAR public tables.
   - Migrate financial records and balances as one consistent snapshot; validate row counts, key relationships, wallet totals, and ledger postings before allowing writes.
   - Review credential-bearing records separately. Do not expose password hashes, transaction PIN hashes, vault passcodes, API keys, or session tokens in logs, chat, Git, or migration output.
   - Preserve profile-photo objects separately; database rows alone do not move Supabase Storage files. Select and test a replacement storage path before switching the preview.

3. **Preview-only deployment**
   - Add Neon connection/auth configuration only to a separate Railway preview deployment after the migration runner and code changes are tested.
   - Keep the current preview service available as rollback until sign-up, verification, sign-in, sign-out, session restoration, role checks, profile access, wallets, transfers, history, vault, admin operations, and notifications pass.
   - Do not merge to `development-preview` or change its live Railway variables until a reviewable change set is ready and the preview cutover is explicitly approved.

## Current blockers

- The application is not yet compatible with Neon Managed Auth.
- Data rows have not been transferred.
- Existing Supabase password hashes and sessions are not portable.
- Profile-photo storage migration is not designed or tested.
- No Railway Neon cutover has been performed.

## Completion criteria

A migration is complete only when the preview database has verified DUTSTAR data, authentication works with a re-enrolment path, all critical application workflows pass on the Neon-backed preview, and rollback remains available. A successful deployment or healthy `/health` response alone is not sufficient.
