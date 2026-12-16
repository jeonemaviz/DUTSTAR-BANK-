"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createNeonAuthWebhookHandler } = require("../lib/neon-auth-webhook");

function signedRequest(privateKey, publicJwk, payload, now = Date.now()) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const timestamp = String(now);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: publicJwk.kid })).toString("base64url");
  const payloadB64 = rawBody.toString("base64url");
  const signingPayloadB64 = Buffer.from(timestamp + "." + payloadB64).toString("base64url");
  const signingInput = headerB64 + "." + signingPayloadB64;
  const signature = crypto.sign(null, Buffer.from(signingInput), privateKey).toString("base64url");
  return {
    rawBody,
    headers: {
      "neon-better-auth-signature": headerB64 + ".." + signature,
      "neon-better-auth-signature-kid": publicJwk.kid,
      "neon-better-auth-timestamp": timestamp
    }
  };
}

function setup(payload, resendStatus = 200) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = "test-key";
  const calls = [];
  const handler = createNeonAuthWebhookHandler({
    neonAuthBaseUrl: "https://auth.example.test/neondb/auth",
    resendApiKey: "re_test",
    resendFromEmail: "account-confirmation@example.test",
    now: () => 1_800_000_000_000,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      if (String(url).includes(".well-known/jwks.json")) {
        return { ok: true, json: async () => ({ keys: [jwk] }) };
      }
      return { ok: resendStatus >= 200 && resendStatus < 300, status: resendStatus, json: async () => ({ id: "email-id" }) };
    }
  });
  const req = signedRequest(privateKey, jwk, payload, 1_800_000_000_000);
  return { handler, calls, req };
}

test("verifies Neon signature and sends an email-verification OTP through Resend", async () => {
  const { handler, calls, req } = setup({
    event_id: "event-1",
    event_type: "send.otp",
    user: { email: "customer@example.test" },
    event_data: { otp_code: "123456", otp_type: "email-verification", expires_at: "2027-01-01T00:00:00Z" }
  });
  const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ ...req, get: name => req.headers[name] }, response);
  assert.equal(response.statusCode, 200);
  const sent = calls.find(call => String(call.url) === "https://api.resend.com/emails");
  assert.ok(sent);
  const body = JSON.parse(sent.init.body);
  assert.deepEqual(body.to, ["customer@example.test"]);
  assert.match(body.subject, /Verify your DUTSTAR BANK email/);
  assert.match(body.html, /123456/);
  assert.equal(sent.init.headers.authorization, "Bearer re_test");
  assert.equal(sent.init.headers["Idempotency-Key"], "event-1");
});

test("rejects an expired or modified webhook before calling Resend", async () => {
  const { handler, calls, req } = setup({
    event_id: "event-2",
    event_type: "send.otp",
    user: { email: "customer@example.test" },
    event_data: { otp_code: "123456", otp_type: "forget-password" }
  });
  const modified = Buffer.from(JSON.stringify({ event_type: "send.otp", user: { email: "attacker@example.test" }, event_data: { otp_code: "123456" } }));
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ ...req, rawBody: modified, get: name => req.headers[name] }, response);
  assert.equal(response.statusCode, 401);
  assert.equal(calls.some(call => String(call.url) === "https://api.resend.com/emails"), false);
});

test("returns a retryable error when Resend rejects the message", async () => {
  const { handler, req } = setup({
    event_id: "event-3",
    event_type: "send.otp",
    user: { email: "customer@example.test" },
    event_data: { otp_code: "654321", otp_type: "forget-password" }
  }, 503);
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ ...req, get: name => req.headers[name] }, response);
  assert.equal(response.statusCode, 502);
  assert.match(response.body.error, /retry/);
});

test("ignores unrelated event types without sending email", async () => {
  const { handler, calls, req } = setup({ event_id: "event-4", event_type: "user.created", user: { email: "customer@example.test" } });
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ ...req, get: name => req.headers[name] }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.ignored, true);
  assert.equal(calls.some(call => String(call.url) === "https://api.resend.com/emails"), false);
});
