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
