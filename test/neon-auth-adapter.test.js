"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createNeonAuthAdapter } = require("../lib/neon-auth-adapter");

function response({ status = 200, body = {}, cookies = [] } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => cookies },
    text: async () => JSON.stringify(body)
  };
}

test("requires a Managed Auth base URL", () => {
  assert.throws(() => createNeonAuthAdapter({}), /NEON_AUTH_BASE_URL/);
});

test("sign-in sends credentials to the documented endpoint and captures cookie pairs", async () => {
  let captured;
  const auth = createNeonAuthAdapter({
    baseUrl: "https://auth.example.test/neondb/auth/",
    origin: "https://preview.example.test",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return response({
        body: { user: { id: "neon-user-id", email: "test@example.test" }, token: "redacted-in-test" },
        cookies: ["__Secure-neon-auth.session_token=opaque; Path=/; HttpOnly; Secure; SameSite=None"]
      });
    }
  });

  const result = await auth.signInEmail({ email: "test@example.test", password: "test-only-password" });
  assert.equal(captured.url, "https://auth.example.test/neondb/auth/sign-in/email");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers.origin, "https://preview.example.test");
  assert.deepEqual(JSON.parse(captured.init.body), {
    email: "test@example.test",
    password: "test-only-password"
  });
  assert.deepEqual(result.cookies, ["__Secure-neon-auth.session_token=opaque"]);
});

test("getSession forwards the stored cookie jar without exposing it in output", async () => {
  let captured;
  const auth = createNeonAuthAdapter({
    baseUrl: "https://auth.example.test/neondb/auth",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return response({ body: { user: { id: "neon-user-id" }, session: { id: "session-id" } } });
    }
  });
  const result = await auth.getSession(["__Secure-neon-auth.session_token=opaque"]);
  assert.equal(captured.url, "https://auth.example.test/neondb/auth/get-session");
  assert.equal(captured.init.headers.cookie, "__Secure-neon-auth.session_token=opaque");
  assert.equal(result.data.user.id, "neon-user-id");
  assert.deepEqual(result.cookies, []);
});

test("rejects failed auth responses without logging or returning credentials", async () => {
  const auth = createNeonAuthAdapter({
    baseUrl: "https://auth.example.test",
    fetchImpl: async () => response({ status: 401, body: { message: "Invalid credentials", code: "INVALID_CREDENTIALS" } })
  });
  await assert.rejects(
    auth.signInEmail({ email: "test@example.test", password: "not-a-real-secret" }),
    error => error.status === 401 && error.code === "INVALID_CREDENTIALS" && error.message === "Invalid credentials"
  );
});


test("sends and checks password-reset OTP using the documented Email OTP endpoints", async () => {
  const calls = [];
  const auth = createNeonAuthAdapter({
    baseUrl: "https://auth.example.test/neondb/auth",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ body: { success: true } });
    }
  });
  await auth.sendPasswordResetOtp({ email: "user@example.test" });
  await auth.checkVerificationOtp({ email: "user@example.test", otp: "123456", type: "forget-password" });
  await auth.resetPasswordWithOtp({ email: "user@example.test", otp: "123456", password: "new-test-password" });
  assert.deepEqual(calls.map(call => call.url), [
    "https://auth.example.test/neondb/auth/email-otp/send-verification-otp",
    "https://auth.example.test/neondb/auth/email-otp/check-verification-otp",
    "https://auth.example.test/neondb/auth/email-otp/reset-password"
  ]);
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: "user@example.test", type: "forget-password" });
  assert.deepEqual(JSON.parse(calls[1].init.body), { email: "user@example.test", otp: "123456", type: "forget-password" });
  assert.deepEqual(JSON.parse(calls[2].init.body), { email: "user@example.test", otp: "123456", password: "new-test-password" });
});

test("exposes authenticated Neon Auth administration endpoints without leaking cookie values", async () => {
  const calls = [];
  const auth = createNeonAuthAdapter({
    baseUrl: "https://auth.example.test/neondb/auth",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ body: { id: "managed-user-id" } });
    }
  });
  const cookies = ["__Secure-neon-auth.session_token=opaque"];
  await auth.adminCreateUser(cookies, { email: "new@example.test", password: "test-password", name: "New User", role: "user" });
  await auth.adminUpdateUser(cookies, { userId: "managed-user-id", data: { name: "Updated User" } });
  await auth.adminSetUserRole(cookies, { userId: "managed-user-id", role: "admin" });
  await auth.adminBanUser(cookies, { userId: "managed-user-id", banReason: "test" });
  await auth.adminUnbanUser(cookies, { userId: "managed-user-id" });
  await auth.adminRemoveUser(cookies, { userId: "managed-user-id" });
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    "/neondb/auth/admin/create-user",
    "/neondb/auth/admin/update-user",
    "/neondb/auth/admin/set-role",
    "/neondb/auth/admin/ban-user",
    "/neondb/auth/admin/unban-user",
    "/neondb/auth/admin/remove-user"
  ]);
  assert.ok(calls.every(call => call.init.headers.cookie === cookies[0]));
});
