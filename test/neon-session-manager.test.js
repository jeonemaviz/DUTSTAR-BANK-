"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createNeonSessionManager, mapNeonUser, mergeCookiePairs } = require("../lib/neon-session-manager");

function mockRequest(initial = []) {
  return {
    session: {
      neonAuthCookies: initial,
      save(callback) { callback(null); },
      destroy(callback) { this.destroyed = true; callback(null); }
    }
  };
}

test("merges rotated cookie pairs by cookie name", () => {
  assert.deepEqual(
    mergeCookiePairs(["session=old", "other=keep"], ["session=new", "extra=value"]),
    ["session=new", "other=keep", "extra=value"]
  );
});

test("maps verified Neon identity into the local identity contract", () => {
  const mapped = mapNeonUser({ id: "neon-id", email: "USER@example.test", emailVerified: true, name: "Preview User" });
  assert.equal(mapped.id, "neon-id");
  assert.equal(mapped.email, "user@example.test");
  assert.ok(mapped.email_confirmed_at);
  assert.equal(mapped.user_metadata.full_name, "Preview User");
});

test("login persists the upstream cookie server-side and validates it before returning a local user", async () => {
  const req = mockRequest();
  let saved = 0;
  req.session.save = callback => { saved += 1; callback(null); };
  const auth = {
    async signInEmail() { return { data: {}, cookies: ["__Secure-neon-auth.session_token=opaque"] }; },
    async getSession(cookies) {
      assert.deepEqual(cookies, ["__Secure-neon-auth.session_token=opaque"]);
      return { data: { user: { id: "neon-id", email: "user@example.test", emailVerified: true, name: "Preview User" }, session: { id: "session-id" } }, cookies: [] };
    },
    async signOut() {}
  };
  const manager = createNeonSessionManager({ auth, ensureLocalUser: async user => ({ id: 7, email: user.email, role: "customer" }) });
  const result = await manager.signIn(req, { email: "user@example.test", password: "test-password" });
  assert.equal(saved, 1);
  assert.deepEqual(req.session.neonAuthCookies, ["__Secure-neon-auth.session_token=opaque"]);
  assert.equal(result.localUser.id, 7);
  assert.equal(result.authUser.id, "neon-id");
});

test("session restoration rejects unverified or missing identities", async () => {
  const req = mockRequest(["session=opaque"]);
  const manager = createNeonSessionManager({
    auth: { async getSession() { return { data: { user: { id: "id", email: "u@example.test", emailVerified: false } }, cookies: [] }; } },
    ensureLocalUser: async () => { throw new Error("must not be called"); }
  });
  assert.equal(await manager.getAuthenticatedUser(req), null);
});

test("migrated password enrolment verifies Neon before replacing the current Supabase session", async () => {
  const req = mockRequest();
  req.session.authAccessToken = "legacy-access";
  req.session.authRefreshToken = "legacy-refresh";
  req.sessionID = "existing-customer-session";
  let destroyed = false;
  let saved = 0;
  req.session.destroy = callback => { destroyed = true; callback(null); };
  req.session.save = callback => { saved += 1; callback(null); };
  const auth = {
    async signInEmail({ email, password }) {
      assert.equal(email, "user@example.test");
      assert.equal(password, "new-password");
      return { cookies: ["neon-session=enrolled"] };
    },
    async getSession(cookies) {
      assert.deepEqual(cookies, ["neon-session=enrolled"]);
      return { data: { user: { id: "neon-id", email: "user@example.test", emailVerified: true, name: "Preview User" }, session: { id: "neon-session-id" } }, cookies: ["neon-session=rotated"] };
    }
  };
  const manager = createNeonSessionManager({
    auth,
    ensureLocalUser: async (user, options) => { assert.equal(options.expectedUserId, 7); return { id: 7, email: user.email, authUserId: user.id, role: "customer" }; }
  });
  const result = await manager.convertLegacySession(req, { email: "user@example.test", password: "new-password" }, 7);
  assert.equal(result.localUser.id, 7);
  assert.equal(destroyed, false);
  assert.equal(req.sessionID, "existing-customer-session");
  assert.equal(saved, 1);
  assert.equal(req.session.authAccessToken, undefined);
  assert.equal(req.session.authRefreshToken, undefined);
  assert.deepEqual(req.session.neonAuthCookies, ["neon-session=rotated"]);
});

test("failed Neon enrolment leaves the working Supabase session untouched", async () => {
  const req = mockRequest();
  req.session.authAccessToken = "legacy-access";
  req.session.authRefreshToken = "legacy-refresh";
  const manager = createNeonSessionManager({
    auth: {
      async signInEmail() { return { cookies: ["neon-session=bad"] }; },
      async getSession() { return { data: { user: { id: "neon-id", email: "user@example.test", emailVerified: false } }, cookies: [] }; }
    },
    ensureLocalUser: async () => { throw new Error("must not be called"); }
  });
  await assert.rejects(() => manager.convertLegacySession(req, { email: "user@example.test", password: "new-password" }), /could not be verified/i);
  assert.equal(req.session.authAccessToken, "legacy-access");
  assert.equal(req.session.authRefreshToken, "legacy-refresh");
  assert.deepEqual(req.session.neonAuthCookies, []);
});

test("password reset converts only the current Express session and keeps it alive", async () => {
  const req = mockRequest(["legacy=opaque"]);
  req.session.authAccessToken = "legacy-access";
  req.session.authRefreshToken = "legacy-refresh";
  req.sessionID = "current-device-session";
  let destroyed = false;
  let saved = 0;
  req.session.destroy = callback => { destroyed = true; callback(null); };
  req.session.save = callback => { saved += 1; callback(null); };
  const auth = {
    async signInEmail() { return { data: {}, cookies: ["neon-session=new-cookie"] }; },
    async getSession(cookies) {
      assert.deepEqual(cookies, ["neon-session=new-cookie"]);
      return { data: { user: { id: "neon-id", email: "user@example.test", emailVerified: true, name: "Preview User" } }, cookies: [] };
    }
  };
  const manager = createNeonSessionManager({
    auth,
    ensureLocalUser: async user => ({ id: 7, email: user.email, role: "customer" })
  });
  const result = await manager.signInAfterPasswordReset(req, { email: "user@example.test", password: "new-password" });
  assert.equal(destroyed, false);
  assert.equal(req.sessionID, "current-device-session");
  assert.equal(saved, 2);
  assert.equal(req.session.authAccessToken, undefined);
  assert.equal(req.session.authRefreshToken, undefined);
  assert.deepEqual(req.session.neonAuthCookies, ["neon-session=new-cookie"]);
  assert.equal(result.localUser.id, 7);
});

test("logout revokes the upstream session and destroys the local session", async () => {
  const req = mockRequest(["session=opaque"]);
  let revoked = false;
  const manager = createNeonSessionManager({
    auth: { async getSession() {}, async signOut(cookies) { revoked = cookies[0] === "session=opaque"; } },
    ensureLocalUser: async () => null
  });
  await manager.signOut(req);
  assert.equal(revoked, true);
  assert.equal(req.session.destroyed, true);
});


test("email OTP verification persists the rotated session cookie and restores the local user", async () => {
  const req = mockRequest();
  const auth = {
    async verifyEmailOtp({ email, otp }) {
      assert.equal(email, "user@example.test");
      assert.equal(otp, "123456");
      return { data: { success: true }, cookies: ["session=verified-cookie"] };
    },
    async getSession(cookies) {
      assert.deepEqual(cookies, ["session=verified-cookie"]);
      return { data: { user: { id: "neon-id", email: "user@example.test", emailVerified: true, name: "Preview User" } }, cookies: [] };
    }
  };
  const manager = createNeonSessionManager({
    auth,
    ensureLocalUser: async user => ({ id: 12, email: user.email, role: "customer" })
  });
  const result = await manager.verifyEmailOtp(req, { email: "user@example.test", otp: "123456" });
  assert.equal(result.verified, true);
  assert.equal(result.authenticated.localUser.id, 12);
  assert.deepEqual(req.session.neonAuthCookies, ["session=verified-cookie"]);
});


test("signup stores the Neon upstream cookie in the server-side Express session", async () => {
  const req = mockRequest();
  const auth = {
    async signUpEmail({ email, password, name }) {
      assert.equal(email, "new@example.test");
      assert.equal(password, "test-password");
      assert.equal(name, "New Customer");
      return { data: { user: { id: "neon-new" } }, cookies: ["signup-session=opaque"] };
    },
    async getSession() { throw new Error("Signup must not require a verified session before OTP confirmation."); }
  };
  const manager = createNeonSessionManager({
    auth,
    ensureLocalUser: async () => { throw new Error("Local account creation must wait until email verification."); }
  });
  await manager.signUp(req, { email: "new@example.test", password: "test-password", name: "New Customer" });
  assert.deepEqual(req.session.neonAuthCookies, ["signup-session=opaque"]);
});

test("verified signup metadata is merged before local customer provisioning", async () => {
  const req = mockRequest();
  let captured;
  const auth = {
    async verifyEmailOtp() { return { data: { success: true }, cookies: ["session=verified"] }; },
    async getSession() {
      return { data: { user: { id: "neon-id", email: "new@example.test", emailVerified: true, name: "New Customer" } }, cookies: [] };
    }
  };
  const manager = createNeonSessionManager({
    auth,
    ensureLocalUser: async user => { captured = user; return { id: 13, email: user.email, role: "customer" }; }
  });
  await manager.verifyEmailOtp(req, { email: "new@example.test", otp: "123456" }, {
    username: "newuser1", phone_number: "123456", country: "Nigeria", address_line: "Test Street"
  });
  assert.equal(captured.user_metadata.username, "newuser1");
  assert.equal(captured.user_metadata.phone_number, "123456");
  assert.equal(captured.user_metadata.country, "Nigeria");
  assert.equal(captured.user_metadata.address_line, "Test Street");
});

test("clears only the local Express session after password reset revokes Neon sessions", async () => {
  const req = mockRequest(["session=revoked"]);
  const manager = createNeonSessionManager({
    auth: { async getSession() {}, async signOut() { throw new Error("upstream session is already revoked"); } },
    ensureLocalUser: async () => null
  });
  await manager.clearLocalSession(req);
  assert.equal(req.session.destroyed, true);
});
