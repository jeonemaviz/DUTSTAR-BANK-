# DUTSTAR Neon session bridge: implementation and test status

## What was added on `neon-development-preview-migration`

- `lib/neon-auth-adapter.js`: small Node 22+ fetch-based wrapper for Managed Better Auth email/password sign-in and sign-up, email OTP verification, session lookup, sign-out, and documented Email OTP password-reset operations (send-verification-otp, check-verification-otp, and reset-password).
- `lib/neon-session-manager.js`: keeps upstream Neon Auth cookie name/value pairs inside the existing PostgreSQL-backed Express session, validates them against Managed Auth on session restoration, maps verified Neon identity fields into the existing DUTSTAR local-user contract, and revokes/destroys the session on sign-out.
- `test/neon-auth-adapter.test.js` and `test/neon-session-manager.test.js`: mock-based tests for request construction, cookie capture/forwarding, cookie rotation, verified-user mapping, session restoration, and logout.

## Session-secret answer

The current Railway `SESSION_SECRET` signs the DUTSTAR Express session cookie. It is not a database connection credential, Supabase service-role key, password encryption key, or source of customer passwords. It cannot retrieve customer rows or recover password hashes. It should remain private and unchanged while the existing preview session system is still in service.

The new bridge deliberately stores the opaque Neon Managed Auth cookie inside the server-side Express session. The browser receives only the existing DUTSTAR `dutstar.sid` cookie. This means the existing `SESSION_SECRET` can continue signing the outer DUTSTAR session cookie, but it does not authenticate users to Neon; Neon Auth independently validates the stored upstream session cookie.

## Tests run

Local Node.js `node --test` with mocked Managed Auth responses:

- 11 tests passed
- 0 failures

These tests validate adapter/session-manager behavior only. They do not establish connectivity to the actual Neon Auth branch or prove that all live Managed Auth response and cookie behavior matches the mock contract.

## Not yet wired into `server.js`

The helper modules are isolated and are not yet called by the running Express app. The app still uses Supabase Auth for signup/login/OTP, current-user middleware, password/PIN reauthentication, and admin account operations. It also queries the private Supabase `auth.users` schema and uses Supabase Storage for profile photos.

Do not point Railway at Neon or remove the current Supabase environment variables until the following are complete:

1. Wire the Neon session manager into the Express login, signup, verification, logout, and `current` middleware paths behind an explicit preview-only provider setting.
2. Replace private `auth.users` SQL with a DUTSTAR-owned signup-intent/expiry table and define safe cleanup for unverified Neon identities.
3. Replace the `req.supabaseUser` password/PIN verification paths with Managed Auth-supported OTP/reset flows.
4. Replace or deliberately disable Supabase service-role admin operations until supported Neon admin operations are implemented and tested.
5. Select and test profile-photo storage.
6. Run integration tests against this exact Neon branch and then a separate Railway preview deployment.

## Important security constraints

- Never print, commit, or send the Railway `SESSION_SECRET`, database URLs, Supabase service-role keys, Neon cookies, access tokens, or credential hashes.
- Never copy Supabase password hashes into Neon Auth.
- Do not log request bodies or cookie values.
- Keep the current preview service and production resources untouched until an explicit, verified cutover.


## Follow-up work in this commit

- Added the documented Neon Email OTP password-reset calls for the forget-password OTP type. This is the supported path for password reset; it is not equivalent to Supabase's updateUser password-with-nonce call.
- Added a session-manager verification method that persists any session cookie returned after email OTP verification and then checks whether Managed Auth has established a verified session.
- Expanded the mock test suite to 11 tests. All 11 pass locally. The added OTP tests validate request URL and payload shapes only; they do not send real email or exercise the actual Neon branch.
- The new helpers remain intentionally unwired. The Express routes, frontend's existing eight-digit OTP expectations, local profile metadata persistence, username uniqueness reservation, req.supabaseUser dependencies, admin identity management, and profile-photo storage still require coordinated integration before the provider flag can safely be enabled.


## Signup-intent preparation

- Added `lib/neon-signup-store.js`, a DUTSTAR-owned PostgreSQL store for short-lived pending signup metadata. It replaces the need to inspect or delete rows in Supabase's private `auth.users` schema when Neon is selected.
- The store keeps only signup profile metadata (such as name, username and contact fields); it never stores passwords, OTPs, authentication cookies, tokens, or credential hashes. Pending entries expire after five minutes by default and can be consumed once after successful verification.
- Added `test/neon-signup-store.test.js` for metadata storage, email normalization, one-time consumption, and validation. These tests have been authored but have not yet been executed in the repository runtime.
- This module is not yet connected to the Express routes. The current signup/login/session routes remain Supabase-specific. The next integration step must use the store and session manager together, then add route-level tests for signup, OTP verification, login, `/api/me`, and logout before enabling `AUTH_PROVIDER=neon`.


## Express auth-provider integration added (migration branch only)

- Added an explicit `AUTH_PROVIDER` switch. It defaults to `supabase`; Neon is selected only when `AUTH_PROVIDER=neon`.
- In Neon mode, the app requires an explicit `DATABASE_URL` for the Neon branch and does not fall back to `SUPABASE_DATABASE_URL`. The Supabase client and service-role client are not initialized in Neon mode, even if old Supabase variables remain configured.
- Routed customer signup, email verification, resend-code, email/username login, logout, and current-session middleware through the Neon adapter/session manager when Neon mode is selected.
- Persisted the Neon upstream cookie inside the existing server-side Express session. Signup profile metadata is stored in the allowlisted, five-minute DUTSTAR signup-intent table and merged into local customer provisioning only after email verification.
- Updated the signup OTP UI/backend validation to accept 6–8 numeric digits, rather than hard-coding the previous Supabase eight-digit format.
- Preserved existing local customer IDs and profile fields when Neon session refreshes do not return optional profile metadata.
- Added a `npm test` script, syntax-check tests for the server/frontend/backend entrypoints, and a GitHub Actions workflow for this migration branch.

## Explicitly unavailable in Neon mode at this stage

- Password changes and transaction-PIN changes are guarded and return a clear 503 response. Their OTP/reset implementation must be completed and tested before enabling those settings.
- Admin-created authentication identities and admin email changes/deletion remain unavailable because Supabase service-role admin APIs are deliberately disabled in Neon mode.
- Supabase Storage profile-photo upload is unavailable in Neon mode; avatar selection and profile data stored in PostgreSQL remain available.
- Existing Supabase password hashes and Supabase sessions are not migrated. Customers need a secure password reset/re-enrolment in Neon Auth.
- These route changes have not been deployed to Railway and have not been exercised against the live Neon Auth branch. GitHub Actions run 4 completed successfully: all 19 mock/unit and JavaScript syntax tests passed. The passing tests do not verify live Neon endpoint, email delivery, or database behavior.

## Preview cutover requirements

Only the separate migration branch and a separate Railway preview deployment may be used for validation. Before starting that deployment, configure its own Neon-branch `DATABASE_URL`, `AUTH_PROVIDER=neon`, `NEON_AUTH_BASE_URL`, and matching `NEON_AUTH_ORIGIN`; keep production and the current Supabase-backed preview variables unchanged. Confirm the Neon branch contains the complete DUTSTAR schema and required records before using it. Do not enable Neon mode against the existing Supabase database.

Before a wider cutover, add and pass integration tests for actual Neon signup/OTP/login/session/logout, verify email delivery and cookie behavior, and complete password/PIN changes, admin identity lifecycle, profile-photo storage, and account-data reconciliation.


The migration CI installs dependencies with `npm install` (not `npm ci`) because this repository does not currently contain a committed npm lockfile; the workflow does not enable setup-node's lockfile-dependent npm cache.


## Isolated Railway migration preview (2026-12-15)

- Created a separate Railway service in the existing `development-preview` environment: `dutstar-neon-migration-preview`.
- Service ID: `934b698e-324f-4622-81ec-c7b4c1a3daca`.
- It is connected to `jeonemaviz/DUTSTAR-BANK-` branch `neon-development-preview-migration`, commit `e209e06c13b44691429e21f3fd03fefce3e9b3c9`.
- Railway deployment `ef703f70-8501-44e6-97c0-c43b2890b0bc` reached `SUCCESS`; the service reports Online with one running replica and no Railway warnings or recent failures.
- Preview URL: `https://dutstar-neon-migration-preview-development-preview.up.railway.app`.
- The service has its own generated `SESSION_SECRET`, `AUTH_PROVIDER=neon`, Neon branch database connection, Neon Auth base URL, and the service origin is registered as a trusted Neon Auth origin.
- The existing Supabase-backed `dutstar-preview` service remains connected to the `development-preview` GitHub branch and was not changed by this deployment.
- The new service does not configure Supabase client credentials; the existing Supabase preview remains the fallback for features not yet ported.

## Data migration preflight results

- The Supabase development-preview source contains records in 13 tables: users (1), wallets (3), transactions (3), audit_logs (16), system_wallets (3), ledger_postings (6), transaction_status_history (3), international_transfer_requests (2), user_sessions (1), user_notifications (1), vault_mode_subscriptions (1), customer_preferences (1), customer_profiles (1), and vault_credentials (1).
- All 26 corresponding public tables on the Neon migration branch currently contain zero rows.
- A column-level comparison found 222 columns on each side. The only reported default-expression difference is the `vault_mode_subscriptions.id` sequence default on Supabase versus a `GENERATED BY DEFAULT AS IDENTITY` column on Neon; explicit ID imports are supported by that identity mode.
- The three Neon-only notification triggers are identified and must be disabled during a bulk data restore to avoid generating duplicate notification rows. The wallet account-number trigger must remain active only if its behavior is confirmed not to overwrite imported values.
- No customer rows, auth identities, sessions, or storage objects have been copied yet. The initial data-import workflow draft was removed before use because it had not passed full validation. Do not run an unreviewed dump/restore workflow.

## Data and identity import requirements

- Use a single controlled, encrypted PostgreSQL dump/restore workflow against the exact development-preview source and Neon migration branch. Never transfer customer rows through chat output or split the transfer into smaller connector calls.
- Use direct (non-pooled) PostgreSQL URLs for dump/restore. Keep both URLs in a protected execution environment; do not commit them, print them, or paste them into chat.
- Preserve the public user IDs, account numbers, wallets, balances, ledger postings, transactions, audit history, preferences, notification state, vault subscriptions, and vault credential hashes. Exclude `public.user_sessions`: Supabase sessions are not portable to Neon Auth and users must sign in again.
- Supabase Auth password hashes and sessions are not portable to Managed Better Auth. Each existing user must complete a secure Neon password enrollment/reset. The old `public.users.auth_user_id` mapping is reconciled to the new Neon identity when the verified user next signs in; local numeric user IDs and account references remain stable.
- Supabase Storage objects/profile-photo files are not included in a PostgreSQL dump. Their bucket and object migration must be completed separately before claiming profile-photo migration is complete.
- Neon Auth is currently using Neon's shared SMTP sender `auth@mail.myneon.app`. The desired `infomail.click` sender is not configured on Neon; custom SMTP credentials and a delivery test are still required for that sender.
- Do not switch the existing Supabase-backed preview or production to Neon until the data import is reconciled and the missing authentication, password/PIN, admin, and storage workflows have passed end-to-end tests.


## Live preview deployment verification (latest)

- The separate Neon migration service has a Railway `/health` healthcheck configured with a 60-second timeout. The latest deployment `706d3ca3-9bd2-4514-9c2f-00c88b4aa12f` reached `SUCCESS`; Railway reports `Online`, one running replica, zero warnings, and the runtime log confirms the `/health` check succeeded.
- The application connected to the Neon branch and created `public.neon_signup_intents`; the table exists and is empty.
- The latest GitHub Actions run for commit `40b8a9bc8c3c71822e128b19549a894848d2f267` completed successfully.
- A fresh identity count shows eight verified Neon Auth identities already exist on the branch, while Supabase development-preview has one verified Auth identity. The configured preview administrator email is present in both providers. The seven other Neon identities were not deleted or changed; they remain unmapped until reconciled.
- The public DUTSTAR data tables remain empty on Neon. The Neon branch has zero local users, wallets, transactions, ledger postings, pending signup intents, and Neon Auth sessions. No customer data import has been run.
- A temporary, empty Railway data-runner service was created while evaluating a single secure dump/restore path, then removed before it received a source, variables, or deployment. No data was transferred. The bulk-import execution was blocked by safety checks; do not work around that restriction by exporting rows through SQL results or splitting the copy into smaller calls.
- Neon Auth still uses the shared Neon sender. The requested `NOTIFICATION <account-confirmation@infomail.click>` sender has not been configured or tested. The password/PIN update routes, admin identity lifecycle, and Supabase Storage profile-photo migration remain unavailable in Neon mode.
