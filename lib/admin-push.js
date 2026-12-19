"use strict";
const crypto = require("crypto");
const schemaByPool = new WeakMap();

function decode(value) {
  return Buffer.from(String(value || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
function encode(value) {
  return Buffer.from(value).toString("base64url");
}
function ensureSchema(pool) {
  if (!schemaByPool.has(pool)) {
    schemaByPool.set(pool, pool.query(`CREATE TABLE IF NOT EXISTS public.admin_push_subscriptions (
      id bigserial PRIMARY KEY,
      admin_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      endpoint text NOT NULL UNIQUE,
      p256dh text NOT NULL,
      auth text NOT NULL,
      user_agent text,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz
    )`).then(() => pool.query("CREATE INDEX IF NOT EXISTS admin_push_subscriptions_user_idx ON public.admin_push_subscriptions(admin_user_id)")).catch(error => {
      schemaByPool.delete(pool);
      throw error;
    }));
  }
  return schemaByPool.get(pool);
}
function vapidConfig() {
  const publicKey = String(process.env.WEB_PUSH_VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(process.env.WEB_PUSH_VAPID_PRIVATE_KEY || "").trim();
  if (!publicKey || !privateKey) return null;
  const raw = decode(publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("WEB_PUSH_VAPID_PUBLIC_KEY must be an uncompressed P-256 public key.");
  return { publicKey, x: encode(raw.subarray(1, 33)), y: encode(raw.subarray(33, 65)), privateKey };
}
function vapidToken(endpoint, config) {
  const audience = new URL(endpoint).origin;
  const header = encode(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: process.env.WEB_PUSH_VAPID_SUBJECT || "mailto:support@dutstar.online"
  }));
  const unsigned = header + "." + payload;
  const key = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: config.x, y: config.y, d: config.privateKey, ext: true, key_ops: ["sign"] },
    format: "jwk"
  });
  const signature = crypto.sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return unsigned + "." + encode(signature);
}
function encryptPayload(subscription, payload) {
  const clientRaw = decode(subscription.p256dh);
  const authSecret = decode(subscription.auth);
  if (clientRaw.length !== 65 || clientRaw[0] !== 4 || authSecret.length < 16) throw new Error("Invalid Web Push subscription keys.");
  const clientPublicKey = crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: encode(clientRaw.subarray(1, 33)), y: encode(clientRaw.subarray(33, 65)), ext: true },
    format: "jwk"
  });
  const ephemeral = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ephemeralJwk = ephemeral.publicKey.export({ format: "jwk" });
  const serverRaw = Buffer.concat([Buffer.from([4]), decode(ephemeralJwk.x), decode(ephemeralJwk.y)]);
  const sharedSecret = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: clientPublicKey });
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), clientRaw, serverRaw]);
  const inputKeyMaterial = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync("sha256", inputKeyMaterial, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", inputKeyMaterial, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const plaintext = Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = serverRaw.length;
  return Buffer.concat([header, serverRaw, encrypted]);
}
async function sendOne(subscription, payload, config) {
  const endpoint = new URL(subscription.endpoint);
  if (endpoint.protocol !== "https:") throw new Error("Push endpoint must use HTTPS.");
  const body = encryptPayload(subscription, payload);
  return fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: "vapid t=" + vapidToken(subscription.endpoint, config) + ", k=" + config.publicKey,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "TTL": "86400",
      "Urgency": "high"
    },
    body,
    signal: AbortSignal.timeout(12000)
  });
}
async function sendAdminPush(pool, payload) {
  let config;
  try { config = vapidConfig(); } catch (error) { console.error("DUTSTAR push configuration error:", error.message); return; }
  if (!config) return;
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS public.admin_app_settings (setting_key text PRIMARY KEY, settings jsonb NOT NULL, updated_by bigint, updated_at timestamptz NOT NULL DEFAULT now())");
    const settingsResult=await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"]);
    const pushSettings=settingsResult.rows[0]?.settings?.push||{};
    const category=String(payload.category||"systemAlerts");
    if(pushSettings.enabled===false||pushSettings[category]===false)return;
    await ensureSchema(pool);
    const rows = await pool.query("SELECT id,endpoint,p256dh,auth FROM public.admin_push_subscriptions");
    await Promise.all(rows.rows.map(async subscription => {
      try {
        const response = await sendOne(subscription, payload, config);
        if (response.status === 404 || response.status === 410) {
          await pool.query("DELETE FROM public.admin_push_subscriptions WHERE id=$1", [subscription.id]);
        } else if (response.ok) {
          await pool.query("UPDATE public.admin_push_subscriptions SET last_used_at=now() WHERE id=$1", [subscription.id]);
        } else {
          console.warn("DUTSTAR push provider returned HTTP", response.status);
        }
      } catch (error) {
        console.warn("DUTSTAR push delivery failed:", error.message);
      }
    }));
  } catch (error) {
    console.error("DUTSTAR push dispatch failed:", error.message);
  }
}
module.exports = { ensureSchema, sendAdminPush, vapidConfig };
