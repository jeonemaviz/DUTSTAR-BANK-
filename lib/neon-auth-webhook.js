"use strict";

const crypto = require("node:crypto");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function createNeonAuthWebhookHandler({
  neonAuthBaseUrl,
  resendApiKey,
  resendFromEmail,
  query,
  fetchImpl = globalThis.fetch,
  now = () => Date.now()
} = {}) {
  if (!neonAuthBaseUrl) throw new Error("NEON_AUTH_BASE_URL is required for the Neon Auth email webhook.");
  if (!fetchImpl) throw new Error("A fetch implementation is required.");
  let jwksCache = { expiresAt: 0, keys: [] };

  async function getJwks() {
    if (jwksCache.expiresAt > now() && jwksCache.keys.length) return jwksCache.keys;
    const base = neonAuthBaseUrl.endsWith("/") ? neonAuthBaseUrl : neonAuthBaseUrl + "/";
    const response = await fetchImpl(new URL(".well-known/jwks.json", base).toString());
    if (!response.ok) throw new Error("Neon Auth signing keys could not be retrieved.");
    const payload = await response.json();
    if (!Array.isArray(payload.keys)) throw new Error("Neon Auth signing keys response is invalid.");
    jwksCache = { expiresAt: now() + 5 * 60 * 1000, keys: payload.keys };
    return jwksCache.keys;
  }

  async function verifyRequest(req) {
    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : null;
    if (!rawBody) throw new Error("Raw webhook body is required.");
    const headers = req.headers || {};
    const get = name => typeof req.get === "function" ? req.get(name) : headers[name] || headers[name.toLowerCase()];
    const signature = get("neon-better-auth-signature");
    const kid = get("neon-better-auth-signature-kid");
    const timestamp = get("neon-better-auth-timestamp");
    if (!signature || !kid || !timestamp) throw new Error("Required Neon webhook signature headers are missing.");
    const numericTimestamp = Number(timestamp);
    const timestampMs = Number.isFinite(numericTimestamp)
      ? (numericTimestamp < 1e12 ? numericTimestamp * 1000 : numericTimestamp)
      : Date.parse(timestamp);
    if (!Number.isFinite(timestampMs) || Math.abs(now() - timestampMs) > 5 * 60 * 1000) {
      throw new Error("Neon webhook timestamp is invalid or expired.");
    }
    const [headerB64, emptyPayload, signatureB64] = String(signature).split(".");
    if (!headerB64 || emptyPayload !== "" || !signatureB64) throw new Error("Neon webhook signature format is invalid.");
    const keys = await getJwks();
    const jwk = keys.find(key => key.kid === kid);
    if (!jwk) throw new Error("Neon webhook signing key was not found.");
    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const payloadB64 = rawBody.toString("base64url");
    const signaturePayloadB64 = Buffer.from(String(timestamp) + "." + payloadB64, "utf8").toString("base64url");
    const signingInput = headerB64 + "." + signaturePayloadB64;
    const valid = crypto.verify(null, Buffer.from(signingInput), publicKey, Buffer.from(signatureB64, "base64url"));
    if (!valid) throw new Error("Neon webhook signature verification failed.");
    return JSON.parse(rawBody.toString("utf8"));
  }

  async function sendEmail(payload) {
    if (!resendApiKey || !resendFromEmail) throw new Error("Resend email delivery is not configured.");
    const type = payload.event_type;
    const event = payload.event_data || {};
    const email = String(payload.user?.email || "").trim();
    if (!email) throw new Error("Neon Auth webhook has no recipient email.");
    let subject, html, text;
    let authTemplate={};if(typeof query==="function"){try{const row=(await query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];authTemplate=(row?.settings?.emailTemplates?.auth?.enabled===false?{}:row?.settings?.emailTemplates?.auth)||{}}catch(error){console.warn("DUTSTAR auth email template lookup failed:",error.message)}}
    if (type === "send.otp") {
      const code = String(event.otp_code || "");
      if (!/^\d{6,8}$/.test(code)) throw new Error("Neon Auth webhook OTP is invalid.");
      const otpType = String(event.otp_type || "");
      subject = (authTemplate.enabled!==false&&authTemplate.subject) ? authTemplate.subject : (otpType === "forget-password"
        ? "Reset your DUTSTAR BANK password"
        : otpType === "email-verification"
          ? "Verify your DUTSTAR BANK email"
          : "Your DUTSTAR BANK sign-in code");
      const expiry = event.expires_at ? new Date(event.expires_at).toLocaleString("en-GB", { timeZone: "UTC", timeZoneName: "short" }) : "soon";
      const accent=/^#[0-9a-f]{6}$/i.test(authTemplate.accent||"")?authTemplate.accent:"#c8a65a";
      const background=/^#[0-9a-f]{6}$/i.test(authTemplate.background||"")?authTemplate.background:"#f3f6fa";
      const banner=escapeHtml(authTemplate.bannerTitle||"DUTSTAR BANK"),subtitle=escapeHtml(authTemplate.bannerSubtitle||"Secure account access"),heading=escapeHtml(authTemplate.heading||"Verify your email");const authBody=escapeHtml(String(authTemplate.body||"Your security code is: {{code}}. This code expires {{expiry}}. Do not share it with anyone.")).replace(/\{\{code\}\}/g,escapeHtml(code)).replace(/\{\{expiry\}\}/g,escapeHtml(expiry));
      html = "<div style=\"font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#172033;background:"+background+";padding:18px\"><header style=\"background:#102b4e;color:#fff;padding:22px;border-bottom:4px solid "+accent+"\"><h2>"+banner+"</h2><p>"+subtitle+"</p></header><h2>"+heading+"</h2><p>"+authBody.replace(/\n/g,"<br>")+"</p><p style=\"font-size:30px;font-weight:700;letter-spacing:8px\">"+escapeHtml(code)+"</p><p>If you did not request this code, you can ignore this email.</p></div>";
      text = "DUTSTAR BANK security code: " + code + ". This code expires " + expiry + ". Do not share it with anyone.";
    } else if (type === "send.magic_link") {
      const authLink = new URL(String(event.link_url || ""));
      const expectedAuthHost = new URL(neonAuthBaseUrl).host;
      const token = authLink.searchParams.get("token");
      if (authLink.protocol !== "https:" || authLink.host !== expectedAuthHost || !token || token.length > 256) {
        throw new Error("Neon Auth magic link is invalid.");
      }
      const link = new URL("https://dutstar.online/auth/magic-link/callback");
      link.searchParams.set("token", token);
      subject = "Your DUTSTAR BANK secure sign-in link";
      html = "<div style=\"font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#172033\"><h2>DUTSTAR BANK</h2><p>An administrator has requested a secure sign-in link for your account.</p><p><a href=\"" + escapeHtml(link.toString()) + "\">Sign in securely</a></p><p>This link expires in 5 minutes and can only be used once. If you did not expect it, contact DUTSTAR BANK support.</p></div>";
      text = "Sign in securely with DUTSTAR BANK: " + link.toString() + ". This link expires in 5 minutes and can only be used once.";
    } else {
      return { ignored: true };
    }

    const from = resendFromEmail.includes("<") ? resendFromEmail : "NOTIFICATION <" + resendFromEmail + ">";
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: "Bearer " + resendApiKey,
        "content-type": "application/json",
        ...(payload.event_id ? { "Idempotency-Key": String(payload.event_id) } : {})
      },
      body: JSON.stringify({ from, to: [email], subject, html, text })
    });
    if (!response.ok) throw new Error("Resend rejected the Neon Auth email (HTTP " + response.status + ").");
    return { sent: true };
  }

  return async function neonAuthWebhook(req, res) {
    let payload;
    try {
      payload = await verifyRequest(req);
    } catch (error) {
      return res.status(401).json({ error: "Webhook signature validation failed." });
    }
    try {
      const result = await sendEmail(payload);
      return res.status(200).json({ success: true, ignored: Boolean(result.ignored) });
    } catch (error) {
      console.error("Neon Auth email delivery failed:", error.message);
      return res.status(502).json({ error: "Email delivery failed. Neon Auth may retry this event." });
    }
  };
}

module.exports = { createNeonAuthWebhookHandler };
