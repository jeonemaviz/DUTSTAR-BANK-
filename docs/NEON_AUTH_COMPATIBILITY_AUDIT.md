# DUTSTAR Neon Auth compatibility audit

Audited against the `development-preview` source branch on 2026-12-15 and Neon's Managed Auth / JavaScript SDK migration documentation.

## Existing code dependencies

| Existing implementation | Current usage | Migration requirement |
| --- | --- | --- |
| `signUp` | Customer signup with profile metadata | Map to the documented Supabase-compatible signup API; test metadata persistence and verification-required behavior. |
| `verifyOtp` | Eight-digit email signup verification | Use Managed Auth email OTP verification; adapt UI/API to the OTP length and response shape configured by Neon. |
| `resend` | Resend signup verification | Map to the Managed Auth email OTP send method and prevent duplicate/unverified account cleanup from querying private auth tables. |
| `signInWithPassword` | Email/password login | Supabase-compatible adapter documents this method shape; test server-side session persistence. |
| `getUser`, `refreshSession`, `setSession` | Express session validation and refresh | Must be validated against the installed Neon SDK adapter. Do not assume Supabase refresh-token semantics or storage behavior are identical. |
| `auth.admin.createUser` | Admin creates customer accounts | No drop-in Supabase service-role admin client has been established. Implement a supported server-side Managed Auth admin flow or redesign this operation. |
| `auth.admin.updateUserById` | Admin updates customer name/email | No drop-in service-role admin method established. Keep app profile/role changes in controlled SQL and implement email changes only through supported verification flows. |
| `auth.admin.deleteUser` | Admin permanent account deletion | No drop-in service-role admin method established. Design a safe account-deletion workflow that handles Neon Auth identity and dependent DUTSTAR records. |
| `reauthenticate` and `updateUser({ password, nonce })` | Password/PIN update email verification | Managed Auth does not support changing a password through `updateUser()`. Use the documented password-reset flow; PIN updates need a separate, one-time verified authorization flow. |
| Supabase Storage bucket/upload/public URL/remove | Profile photo storage | Storage objects do not move with PostgreSQL rows. Select and test Neon Object Storage or another compatible storage service and migrate object bytes separately. |
| Direct `auth.users` SQL | Pending signup expiry and lookup | Remove. Private Supabase Auth schema is not present on Neon; use a DUTSTAR-owned signup-intent table with expiry or supported Auth APIs. |

## Confirmed compatibility facts

- Neon's `@neon/neon-js/supabase` entry point provides a `SupabaseAuthAdapter` intended to preserve supported Supabase-style calls, including `signUp` and `signInWithPassword`.
- The adapter's success/error result shape is `{ data, error }`; Better Auth's default adapter instead uses a different method surface and throws on failures.
- Managed Auth supports email/password and email OTP. Email verification UI and response handling must be adapted and tested.
- Supabase password hashes cannot be transferred into Managed Auth. Existing users need password reset/re-enrolment or another supported sign-in method.
- Managed Auth `updateUser()` does not change passwords or email addresses. Password changes must use the password-reset flow.
- Supabase phone/SMS/WhatsApp sign-in, SAML SSO, and Web3 sign-in are not supported by Managed Auth.
- Do not enable Neon Data API just because the existing server uses `@supabase/supabase-js` for Auth. DUTSTAR ledger operations currently use direct PostgreSQL via `pg`; Data API is only needed if the app intentionally adopts PostgREST-style `.from()` queries.

## Implementation order

1. Build a small isolated auth adapter module using the current Neon SDK and the exact supported Supabase-compatible methods.
2. Replace auth-private-schema SQL with a public signup-intent table and expiry rules.
3. Implement and test server-side session verification/refresh with Neon-issued credentials; do not rely on browser-only SDK storage in Express.
4. Replace service-role admin operations with explicitly supported Managed Auth admin APIs and preserve server-side role enforcement.
5. Replace password/PIN update verification with supported reset/OTP flows.
6. Choose and test profile-photo object storage.
7. Add integration tests for signup, email verification, login, logout, reload/session restoration, account recovery, admin user creation/update/deletion, and protected routes.
8. Only after those pass, run a secure data migration and a separate Railway preview cutover.

## Safety rules

- Never log, print, commit, or send credentials, auth tokens, password hashes, transaction PIN hashes, vault passcodes, or connection strings.
- Do not write a Neon `DATABASE_URL` or Neon Auth secret into the current Railway service until the compatibility and data migration gates pass.
- Keep the existing preview deployment available for rollback and keep production completely out of scope.
