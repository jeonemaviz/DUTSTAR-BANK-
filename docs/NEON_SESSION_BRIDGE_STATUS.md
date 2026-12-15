# DUTSTAR Neon session bridge: implementation and test status

## What was added on `neon-development-preview-migration`

- `lib/neon-auth-adapter.js`: small Node 22+ fetch-based wrapper for the documented Managed Better Auth endpoints used for email/password sign-in, sign-up, email OTP verification, session lookup, sign-out, and password reset.
- `lib/neon-session-manager.js`: keeps upstream Neon Auth cookie name/value pairs inside the existing PostgreSQL-backed Express session, validates them against Managed Auth on session restoration, maps verified Neon identity fields into the existing DUTSTAR local-user contract, and revokes/destroys the session on sign-out.
- `test/neon-auth-adapter.test.js` and `test/neon-session-manager.test.js`: mock-based tests for request construction, cookie capture/forwarding, cookie rotation, verified-user mapping, session restoration, and logout.

## Session-secret answer

The current Railway `SESSION_SECRET` signs the DUTSTAR Express session cookie. It is not a database connection credential, Supabase service-role key, password encryption key, or source of customer passwords. It cannot retrieve customer rows or recover password hashes. It should remain private and unchanged while the existing preview session system is still in service.

The new bridge deliberately stores the opaque Neon Managed Auth cookie inside the server-side Express session. The browser receives only the existing DUTSTAR `dutstar.sid` cookie. This means the existing `SESSION_SECRET` can continue signing the outer DUTSTAR session cookie, but it does not authenticate users to Neon; Neon Auth independently validates the stored upstream session cookie.

## Tests run

Local Node.js `node --test` with mocked Managed Auth responses:

- 9 tests passed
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
