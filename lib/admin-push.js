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
function ensureCustomerSchema(pool) {
  if (!schemaByPool.has(pool) || !pool.__dutstarCustomerPushReady) {
    const ready = pool.query(`CREATE TABLE IF NOT EXISTS public.customer_push_subscriptions (
      id bigserial PRIMARY KEY,
      user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      endpoint text NOT NULL UNIQUE,
      p256dh text NOT NULL,
      auth text NOT NULL,
      user_agent text,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz
    )`).then(() => pool.query("CREATE INDEX IF NOT EXISTS customer_push_subscriptions_user_idx ON public.customer_push_subscriptions(user_id)"));
    pool.__dutstarCustomerPushReady = ready.catch(error => { pool.__dutstarCustomerPushReady = null; throw error; });
  }
  return pool.__dutstarCustomerPushReady;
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
async function sendAdminPush(pool, payload, userId) {
  let config;
  try { config = vapidConfig(); } catch (error) { console.error("DUTSTAR push configuration error:", error.message); return { configured:false, sent:0, failed:0, stale:0, error:error.message }; }
  if (!config) return { configured:false, sent:0, failed:0, stale:0 };
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS public.admin_app_settings (setting_key text PRIMARY KEY, settings jsonb NOT NULL, updated_by bigint, updated_at timestamptz NOT NULL DEFAULT now())");
    const settingsResult=await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"]);
    const pushSettings=settingsResult.rows[0]?.settings?.push||{};
    const category=String(payload.category||"systemAlerts");
    if(pushSettings.enabled===false||pushSettings[category]===false)return { configured:true, sent:0, failed:0, stale:0, skipped:true };
    await ensureSchema(pool);
    const rows = userId ? await pool.query("SELECT id,endpoint,p256dh,auth FROM public.admin_push_subscriptions WHERE admin_user_id=$1",[userId]) : await pool.query("SELECT id,endpoint,p256dh,auth FROM public.admin_push_subscriptions");
    let sent=0,failed=0,stale=0;
    await Promise.all(rows.rows.map(async subscription => {
      try {
        const response = await sendOne(subscription, payload, config);
        if (response.status === 404 || response.status === 410) {
          await pool.query("DELETE FROM public.admin_push_subscriptions WHERE id=$1", [subscription.id]); stale++;
        } else if (response.ok) {
          await pool.query("UPDATE public.admin_push_subscriptions SET last_used_at=now() WHERE id=$1", [subscription.id]); sent++;
        } else { failed++; console.warn("DUTSTAR push provider returned HTTP", response.status); }
      } catch (error) { failed++; console.warn("DUTSTAR push delivery failed:", error.message); }
    }));
    return { configured:true, subscriptions:rows.rows.length, sent, failed, stale };
  } catch (error) {
    console.error("DUTSTAR push dispatch failed:", error.message);
    return { configured:true, sent:0, failed:1, error:error.message };
  }
}
const customerDispatcherByPool = new WeakMap();
async function sendCustomerPush(pool, userId, payload) {
  let config;
  try { config = vapidConfig(); }
  catch (error) { console.error("DUTSTAR customer push configuration error:", error.message); return { configured:false, sent:0, failed:1, error:error.message }; }
  if (!config) return { configured:false, sent:0, failed:0, stale:0 };
  try {
    await ensureCustomerSchema(pool);
    const prefsResult = await pool.query("SELECT preferences FROM public.user_notification_preferences WHERE user_id=$1", [userId]);
    const prefs = prefsResult.rows[0]?.preferences || {};
    const categoryMap = { transaction:"transactions", wallet:"wallets", security:"security", account:"account", announcement:"announcements" };
    const preference = categoryMap[String(payload.category || "").toLowerCase()];
    if (preference && prefs[preference] === false) return { configured:true, sent:0, failed:0, stale:0, skipped:true };
    const rows = await pool.query("SELECT id,endpoint,p256dh,auth FROM public.customer_push_subscriptions WHERE user_id=$1", [userId]);
    let sent=0,failed=0,stale=0;
    await Promise.all(rows.rows.map(async subscription => {
      try {
        const response = await sendOne(subscription, payload, config);
        if (response.status === 404 || response.status === 410) {
          await pool.query("DELETE FROM public.customer_push_subscriptions WHERE id=$1", [subscription.id]);
          stale++;
        } else if (response.ok) {
          await pool.query("UPDATE public.customer_push_subscriptions SET last_used_at=now() WHERE id=$1", [subscription.id]);
          sent++;
        } else {
          failed++;
          console.warn("DUTSTAR customer push provider returned HTTP", response.status);
        }
      } catch (error) {
        failed++;
        console.warn("DUTSTAR customer push delivery failed:", error.message);
      }
    }));
    return { configured:true, subscriptions:rows.rows.length, sent, failed, stale };
  } catch (error) {
    console.error("DUTSTAR customer push dispatch failed:", error.message);
    return { configured:true, sent:0, failed:1, error:error.message };
  }
}
function startCustomerNotificationDispatcher(pool) {
  if (customerDispatcherByPool.has(pool)) return customerDispatcherByPool.get(pool);
  let lastId = 0, initialized = false, busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await ensureCustomerSchema(pool);
      if (!initialized) {
        const max = await pool.query("SELECT COALESCE(MAX(id),0)::bigint AS id FROM public.user_notifications");
        lastId = Number(max.rows[0]?.id || 0); initialized = true; return;
      }
      const result = await pool.query("SELECT id,user_id,category,title,body,data FROM public.user_notifications WHERE id>$1 ORDER BY id ASC LIMIT 100", [lastId]);
      for (const row of result.rows) {
        lastId = Number(row.id);
        await sendCustomerPush(pool, row.user_id, {
          title: row.title || "DUTSTAR BANK update",
          body: row.body || "There is a new update on your account.",
          page: "Notifications",
          tag: "customer-notification-" + row.id,
          category: row.category
        });
      }
    } catch (error) { console.error("DUTSTAR customer notification poll failed:", error.message); }
    finally { busy = false; }
  };
  const timer = setInterval(tick, 5000);
  if (typeof timer.unref === "function") timer.unref();
  customerDispatcherByPool.set(pool, timer);
  tick();
  return timer;
}
const adminActivityDispatcherByPool = new WeakMap();
function startAdminActivityDispatcher(pool) {
  if (adminActivityDispatcherByPool.has(pool)) return adminActivityDispatcherByPool.get(pool);
  let lastId=0,initialized=false,busy=false;
  const tick=async()=>{
    if(busy)return;
    busy=true;
    try{
      await ensureSchema(pool);
      if(!initialized){
        const max=await pool.query("SELECT COALESCE(MAX(id),0)::bigint AS id FROM public.transactions");
        lastId=Number(max.rows[0]?.id||0);initialized=true;return;
      }
      const result=await pool.query("SELECT id FROM public.transactions WHERE id>$1 ORDER BY id ASC LIMIT 100",[lastId]);
      for(const row of result.rows){
        lastId=Number(row.id);
        await sendAdminPush(pool,{title:"New customer transaction",body:"A new transaction was recorded. Sign in to review the activity.",page:"Admin Dashboard",tag:"admin-transaction-"+row.id,category:"systemAlerts"});
      }
    }catch(error){console.error("DUTSTAR administrator activity push poll failed:",error.message);}
    finally{busy=false;}
  };
  const timer=setInterval(tick,7000);
  if(typeof timer.unref==="function")timer.unref();
  adminActivityDispatcherByPool.set(pool,timer);
  tick();
  return timer;
}
module.exports = { ensureSchema, ensureCustomerSchema, sendAdminPush, sendCustomerPush, startCustomerNotificationDispatcher, startAdminActivityDispatcher, vapidConfig };
