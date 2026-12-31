const express = require("express");
const session = require("express-session");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const { createClient } = require("@supabase/supabase-js");
const { Pool, types } = require("pg");
const PgSession = require("connect-pg-simple")(session);
const WebSocket = require("ws");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");

types.setTypeParser(20, value => Number(value));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const AUTH_PROVIDER = String(process.env.AUTH_PROVIDER || "supabase").trim().toLowerCase();
if (!["supabase", "neon"].includes(AUTH_PROVIDER)) throw new Error("AUTH_PROVIDER must be supabase or neon.");
// Database and identity providers are independent so Neon data can be cut over while
// Supabase continues validating existing customer sessions and passwords.
const DATABASE_PROVIDER = String(process.env.DATABASE_PROVIDER || AUTH_PROVIDER).trim().toLowerCase();
if (!["supabase", "neon"].includes(DATABASE_PROVIDER)) throw new Error("DATABASE_PROVIDER must be supabase or neon.");
// Supabase standby is opt-in only. With the Neon cutover complete, no Supabase
// database or session connection is created unless an operator explicitly enables it.
const SUPABASE_SESSION_STANDBY = process.env.SUPABASE_SESSION_STANDBY === "true";
const LEGACY_SUPABASE_DATABASE_URL = DATABASE_PROVIDER === "neon" && SUPABASE_SESSION_STANDBY
  ? (process.env.SUPABASE_DATABASE_URL || process.env.DATABASE_URL || "")
  : "";
const DATABASE_URL = DATABASE_PROVIDER === "neon"
  ? (process.env.NEON_DATABASE_URL || "")
  : (process.env.DATABASE_URL || process.env.SUPABASE_DATABASE_URL);
if (!DATABASE_URL) throw new Error(DATABASE_PROVIDER === "neon" ? "NEON_DATABASE_URL must point directly to the selected Neon branch." : "DATABASE_URL is required. Configure the PostgreSQL connection string in Railway.");
const postgresSslOptions = ({ supabase = false } = {}) => {
  if (process.env.PGSSLMODE === "disable") return false;
  const options = { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== "false" };
  // Supabase's database root CA is supplied out-of-band through Railway, never committed.
  if (supabase && process.env.SUPABASE_SSL_CA) {
    options.ca = process.env.SUPABASE_SSL_CA.replace(/\\n/g, "\n");
  }
  return options;
};
const pool = new Pool({
  connectionString: DATABASE_URL,
  // Validate PostgreSQL server certificates by default; only explicitly disable for local development.
  ssl: postgresSslOptions({ supabase: DATABASE_PROVIDER !== "neon" }),
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
});
pool.on("error", err => console.error("PostgreSQL pool error:", err.message));
// Optional legacy session pool; disabled by default after the Neon cutover.
const legacySupabasePool = LEGACY_SUPABASE_DATABASE_URL && LEGACY_SUPABASE_DATABASE_URL !== DATABASE_URL
  ? new Pool({ connectionString: LEGACY_SUPABASE_DATABASE_URL, ssl: postgresSslOptions({ supabase: true }), max: 1, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000, application_name: "dutstar-supabase-hot-standby" })
  : null;
if (legacySupabasePool) legacySupabasePool.on("error", err => console.error("Supabase standby connection error:", err.message));
// Store Express sessions in the active application database. After the Neon cutover,
// the legacy Supabase pool is standby-only and must never back authenticated sessions.
const sessionStorePool = pool;
if (!sessionStorePool) throw new Error("A PostgreSQL session store is required.");

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
// Create Supabase clients only when Supabase Auth is actively selected or its
// explicitly enabled session standby is required.
const SUPABASE_CLIENT_ENABLED = AUTH_PROVIDER === "supabase" || SUPABASE_SESSION_STANDBY;
const supabase = SUPABASE_CLIENT_ENABLED && SUPABASE_URL && SUPABASE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      realtime: { transport: WebSocket }
    })
  : null;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const supabaseAdmin = SUPABASE_CLIENT_ENABLED && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }) : null;
const adminEmail = (process.env.ADMIN_EMAIL || "offixiatoolz@gmail.com").trim().toLowerCase();
const staffEmails = new Set((process.env.STAFF_EMAIL_ALLOWLIST || "bg.offixia@gmail.com").split(",").map(v => v.trim().toLowerCase()).filter(Boolean));
const currencies = ["USD", "EUR", "GBP"];
const money = cents => (Number(cents) / 100).toFixed(2);
const cents = value => Math.round(Number(value) * 100);
const ref = () => "DST" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 7).toUpperCase();
const accountNo = () => "DS" + Math.floor(1000000000 + Math.random() * 8999999999);

async function query(text, params) {
  return pool.query(text, params || []);
}
let customerProfileUsernameMigration;
async function ensureCustomerProfileUsername() {
  if (!customerProfileUsernameMigration) {
    customerProfileUsernameMigration = (async () => {
      await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
      await query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
      await query("ALTER TABLE public.users ADD COLUMN IF NOT EXISTS email_verified_by_admin boolean NOT NULL DEFAULT false");
      await query("UPDATE public.users u SET email_verified_by_admin=true WHERE NOT u.email_verified_by_admin AND EXISTS (SELECT 1 FROM public.audit_logs a WHERE a.action='ADMIN_CUSTOMER_CREATED' AND a.details ILIKE '%' || u.email || '%')");
    })().catch(error => {
      customerProfileUsernameMigration = null;
      throw error;
    });
  }
  return customerProfileUsernameMigration;
}
async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
async function audit(actor, action, details) {
  await query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [actor || null, action, String(details || "").slice(0, 500)]);
}
async function createWallets(uid, client) {
  const runner = client || pool;
  if (client) {
    // Wallet IDs are identity-backed. Keep the sequence ahead of existing
    // rows after imports/restores, and serialize concurrent provisioning.
    await runner.query("SELECT pg_advisory_xact_lock(hashtextextended('dutstar:wallets:id-sequence', 0))");
    await runner.query(
      "SELECT setval(pg_get_serial_sequence('public.wallets','id'), GREATEST((SELECT COALESCE(MAX(id),0)+1 FROM public.wallets), (SELECT last_value+1 FROM public.wallets_id_seq)), false)"
    );
  }
  for (const currency of currencies) {
    await runner.query("INSERT INTO public.wallets(user_id,currency,balance_cents) VALUES($1,$2,0) ON CONFLICT(user_id,currency) DO NOTHING", [uid, currency]);
  }
}
async function retireExpiredPendingSignups(email) {
  const normalized = email ? String(email).trim().toLowerCase() : null;
  if (DATABASE_PROVIDER === "neon") {
    await query("CREATE TABLE IF NOT EXISTS public.pending_supabase_signups (email text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())");
    const result = await query(
      "DELETE FROM public.pending_supabase_signups WHERE created_at <= NOW() - INTERVAL '5 minutes'" + (normalized ? " AND lower(email)=$1" : "") + " RETURNING email",
      normalized ? [normalized] : []
    );
    if (result.rowCount) console.log("Retired " + result.rowCount + " expired unverified signup(s).");
    return result.rowCount;
  }
  const params = normalized ? [normalized] : [];
  const emailClause = normalized ? " AND lower(email)=$1" : "";
  const result = await query(
    "DELETE FROM auth.users WHERE email_confirmed_at IS NULL AND created_at <= NOW() - INTERVAL '5 minutes'" + emailClause + " RETURNING id",
    params
  );
  if (result.rowCount) console.log("Retired " + result.rowCount + " expired unverified signup(s).");
  return result.rowCount;
}
async function findPendingSignup(email) {
  if (DATABASE_PROVIDER === "neon") {
    await query("CREATE TABLE IF NOT EXISTS public.pending_supabase_signups (email text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())");
    const result = await query("SELECT email, created_at FROM public.pending_supabase_signups WHERE lower(email)=$1 AND created_at > NOW() - INTERVAL '5 minutes' ORDER BY created_at DESC LIMIT 1", [String(email).trim().toLowerCase()]);
    return result.rows[0] || null;
  }
  const result = await query(
    "SELECT id, created_at FROM auth.users WHERE lower(email)=$1 AND email_confirmed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [String(email).trim().toLowerCase()]
  );
  return result.rows[0] || null;
}
function authReady(res) {
  if (AUTH_PROVIDER === "neon") {
    if (!neonAuth || !neonSessionManager || !neonSignupStore) {
      res.status(503).json({ error: "Neon authentication is not configured. Check NEON_AUTH_BASE_URL." });
      return false;
    }
    return true;
  }
  if (!supabase) {
    res.status(503).json({ error: "Authentication is not configured. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in Railway variables." });
    return false;
  }
  return true;
}
const publicUser = user => ({
  id: user.id, name: user.name, email: user.email, role: user.role,
  status: user.status, accountNo: user.account_no
});
function roleFor(email) {
  const normalized = String(email || "").toLowerCase();
  if (normalized === adminEmail) return "super_admin";
  if (staffEmails.has(normalized)) return "staff_admin";
  return "customer";
}
async function ensureLocalUser(authUser, options = {}) {
  const preserveAuthUserId = options.preserveAuthUserId === true;
  const runner = options.client || pool;
  const run = (sql, params) => runner.query(sql, params || []);
  await ensureCustomerProfileUsername();
  const email = String(authUser.email || "").trim().toLowerCase();
  if (!email) throw new Error("A valid account email address is required.");
  if (!authUser.email_confirmed_at) {
    const adminVerified = await run("SELECT id FROM public.users WHERE auth_user_id=$1 AND lower(email)=lower($2) AND email_verified_by_admin=true AND status='active' LIMIT 1", [authUser.id, email]);
    if (!adminVerified.rowCount) throw new Error("Email verification is required before this account can sign in.");
    authUser.email_confirmed_at = new Date().toISOString();
  }
  const role = roleFor(email);
  const metadata = authUser.user_metadata || {};
  const usernameValue = String(metadata.username || "").trim().toLowerCase();
  const username = usernameValue || null;
  const profile = { phone:String(metadata.phone_number||"").slice(0,30), country:String(metadata.country||"").slice(0,80), address:String(metadata.address_line||"").slice(0,160), dob:String(metadata.date_of_birth||"").slice(0,32) };
  const result = await run(
    "SELECT * FROM public.users WHERE auth_user_id=$1 OR lower(email)=$2 ORDER BY CASE WHEN auth_user_id=$1 THEN 0 ELSE 1 END LIMIT 1",
    [authUser.id, email]
  );
  let user = result.rows[0];
  if (options.expectedUserId !== undefined && (!user || String(user.id) !== String(options.expectedUserId))) {
    throw new Error("The authenticated identity does not match the existing customer record.");
  }
  if (user) {
    await run(
      "UPDATE public.users SET auth_user_id=CASE WHEN $1 THEN auth_user_id ELSE $2 END,email=$3,name=$4,role=$5 WHERE id=$6",
      [preserveAuthUserId, authUser.id, email, String((authUser.user_metadata && authUser.user_metadata.full_name) || user.name || email.split("@")[0]).slice(0, 80), role, user.id]
    );
    user = (await run("SELECT * FROM public.users WHERE id=$1", [user.id])).rows[0];
  } else {
    const name = String((authUser.user_metadata && authUser.user_metadata.full_name) || email.split("@")[0]).slice(0, 80);
    const placeholder = bcrypt.hashSync(require("crypto").randomBytes(32).toString("hex"), 12);
    // Keep the identity sequence ahead of every existing customer ID. This
    // also repairs a sequence that lagged after a database restore/migration.
    if (options.client) {
      await run("SELECT pg_advisory_xact_lock(hashtextextended('dutstar:users:id-sequence', 0))");
      await run(
        "SELECT setval(pg_get_serial_sequence('public.users','id'), GREATEST((SELECT COALESCE(MAX(id),0)+1 FROM public.users), (SELECT last_value+1 FROM public.users_id_seq)), false)"
      );
    }
    user = (await run(
      "INSERT INTO public.users(name,email,password_hash,role,account_no,auth_user_id) VALUES($1,$2,$3,$4,$5,CASE WHEN $6 THEN NULL ELSE $7 END) RETURNING *",
      [name, email, placeholder, role, accountNo(), preserveAuthUserId, authUser.id]
    )).rows[0];
    await createWallets(user.id, runner);
    await run("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [user.id, "CUSTOMER_REGISTERED", "Verified " + AUTH_PROVIDER.toUpperCase() + " identity: " + email]);
  }
  await run("INSERT INTO public.customer_profiles(user_id,username,phone,date_of_birth,address_line,country,updated_at) VALUES($1,$2,$3,$4,$5,$6,now()) ON CONFLICT(user_id) DO UPDATE SET username=COALESCE(EXCLUDED.username,customer_profiles.username),phone=COALESCE(NULLIF(EXCLUDED.phone,''),customer_profiles.phone),date_of_birth=COALESCE(EXCLUDED.date_of_birth,customer_profiles.date_of_birth),address_line=COALESCE(NULLIF(EXCLUDED.address_line,''),customer_profiles.address_line),country=COALESCE(NULLIF(EXCLUDED.country,''),customer_profiles.country),updated_at=now()", [user.id,username,profile.phone,profile.dob||null,profile.address,profile.country]);
  if (user.status !== "active") throw new Error("This account is not active. Contact support.");
  return user;
}
const neonAuth = AUTH_PROVIDER === "neon"
  ? require("./lib/neon-auth-adapter").createNeonAuthAdapter({
      baseUrl: process.env.NEON_AUTH_BASE_URL,
      origin: process.env.NEON_AUTH_ORIGIN || process.env.APP_ORIGIN || ""
    })
  : null;
const neonSignupStore = AUTH_PROVIDER === "neon"
  ? require("./lib/neon-signup-store").createNeonSignupStore({ query, ttlMinutes: 5 })
  : null;
async function clearCustomerProfileForMissingAuth(localUserId) {
  const id = Number(localUserId);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  await inTransaction(async client => {
    const found = await client.query("SELECT id,role,email,auth_user_id FROM public.users WHERE id=$1 FOR UPDATE", [id]);
    const user = found.rows[0];
    if (!user || user.role !== "customer") return;
    await client.query("DELETE FROM public.customer_profiles WHERE user_id=$1", [id]);
    await client.query("UPDATE public.users SET status='restricted' WHERE id=$1", [id]);
    await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES(NULL,$1,$2)", ["CUSTOMER_PROFILE_CLEARED_MISSING_AUTH", "Cleared profile data and restricted customer #" + id + " (" + String(user.email || "").slice(0,180) + ") because its Neon Auth identity no longer exists."]);
  });
}
const neonSessionManager = AUTH_PROVIDER === "neon"
  ? require("./lib/neon-session-manager").createNeonSessionManager({ auth: neonAuth, ensureLocalUser, onMissingAuthIdentity: clearCustomerProfileForMissingAuth })
  : null;
// Keep the Neon email webhook available during the provider cutover, even while
// existing customer authentication is still using the legacy provider.
const neonAuthWebhook = process.env.NEON_AUTH_BASE_URL && process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL
  ? require("./lib/neon-auth-webhook").createNeonAuthWebhookHandler({
      neonAuthBaseUrl: process.env.NEON_AUTH_BASE_URL,
      resendApiKey: process.env.RESEND_API_KEY,
      resendFromEmail: process.env.RESEND_FROM_EMAIL,
      query
    })
  : null;

app.disable("x-powered-by");
app.disable("etag");
// Disable browser and intermediary caching for all application responses.
app.use((req, res, next) => {  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  delete req.headers["if-none-match"];
  delete req.headers["if-modified-since"];
  const parts = String(req.path || "/").split("/").filter(Boolean);
  const blocked = parts.some(part => /^\.(?:env|git|svn|hg|ht|ds_store|idea|vscode)/i.test(part));
  if (blocked) return res.status(404).type("text").send("Not found");
  next();
});
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "32mb", verify: (req,res,buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(express.urlencoded({ extended: false }));
app.post("/api/neon-auth/webhook", rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false }), (req, res) => {
  if (!neonAuthWebhook) return res.status(503).json({ error: "Neon Auth email webhook is not enabled in this environment." });
  return neonAuthWebhook(req, res);
});
app.use(session({
  name: "dutstar.neon.sid",
  store: new PgSession({
    // Keep the existing signed DUTSTAR sessions in Supabase during the database-only cutover.
    pool: sessionStorePool,
    tableName: "user_sessions",
    createTableIfMissing: true,
    schemaName: "public"
  }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  proxy: true,
  cookie: { path: "/", httpOnly: true, sameSite: "none", secure: true, maxAge: 30 * 24 * 60 * 60 * 1000 }
}));
app.use((req, res, next) => {
  if (req.path === "/api/login" || req.path === "/api/register" || req.path === "/api/verify-otp" || req.path === "/api/me") {
    const crypto = require("crypto");
    const cookieSignature = require("cookie-signature");
    const sessionTag = req.sessionID ? crypto.createHash("sha256").update(req.sessionID).digest("hex").slice(0, 10) : null;
    const rawCookies = String(req.headers.cookie || "").split(";").map(value => value.trim()).filter(value => value.startsWith("dutstar.neon.sid="));
    const signedCookie = rawCookies[0] ? decodeURIComponent(rawCookies[0].slice("dutstar.neon.sid=".length)) : "";
    const cookieSessionId = signedCookie.startsWith("s:") ? cookieSignature.unsign(signedCookie.slice(2), process.env.SESSION_SECRET || "") : false;
    const cookieSessionTag = cookieSessionId ? crypto.createHash("sha256").update(cookieSessionId).digest("hex").slice(0, 10) : null;
    res.on("finish", () => {
      const setCookie = res.getHeader("Set-Cookie");
      const setCookieList = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
      console.log("AUTH_SESSION_DIAG", JSON.stringify({
        path: req.path, method: req.method, status: res.statusCode, sessionTag, cookieSessionTag,
        cookieMatchesSession: Boolean(cookieSessionId && cookieSessionId === req.sessionID),
        sessionCookieCount: rawCookies.length,
        accessTokenPresent: Boolean(req.session && req.session.authAccessToken),
        refreshTokenPresent: Boolean(req.session && req.session.authRefreshToken),
        setCookieIssued: setCookieList.length > 0, setCookieCount: setCookieList.length
      }));
    });
  }
  next();
});
app.use("/api", rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));

app.get("/health", async (req, res) => {
  try {
    await query("SELECT 1");
    let supabaseStandby = "not_configured";
    if (legacySupabasePool) {
      try {
        await legacySupabasePool.query("SELECT 1");
        supabaseStandby = "connected";
      } catch (standbyError) {
        supabaseStandby = "unavailable";
        console.error("Supabase standby health check failed:", standbyError.message);
      }
    }
    res.status(200).json({
      status: "ok",
      database: "postgresql",
      databaseProvider: DATABASE_PROVIDER,
      authProvider: AUTH_PROVIDER,
      sessionStore: legacySupabasePool && sessionStorePool === legacySupabasePool ? "supabase" : DATABASE_PROVIDER,
      service: "dutstar-bank",
      supabaseStandby
    });
  } catch (error) {
    res.status(503).json({ status: "error", database: "unavailable" });
  }
});

async function persistAuth(req, authSession) {
  req.session.authAccessToken = authSession.access_token;
  req.session.authRefreshToken = authSession.refresh_token;
  // Commit the authenticated session to PostgreSQL before returning the response.
  // This prevents the browser's immediate /api/me request racing the session-store write.
  await new Promise((resolve, reject) => {
    req.session.save(error => error ? reject(error) : resolve());
  });
}
const authValidationCache = new Map();
const AUTH_VALIDATION_CACHE_TTL_MS = 15000;
function authCacheKey(req) {
  return crypto.createHash("sha256")
    .update(String(req.sessionID || "") + ":" + String(req.session.authAccessToken || ""))
    .digest("hex");
}
function rememberValidatedUser(key, user) {
  const now = Date.now();
  if (authValidationCache.size > 2000) {
    for (const [entryKey, entry] of authValidationCache) {
      if (entry.expiresAt <= now || authValidationCache.size > 1800) authValidationCache.delete(entryKey);
    }
  }
  authValidationCache.set(key, { user, expiresAt: now + AUTH_VALIDATION_CACHE_TTL_MS });
}
async function attachUserContext(req, user) {
  req.user = user;
  if (!req.session.authAccessToken || !req.session.authRefreshToken) return;
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error("Supabase Auth compatibility is not configured for this session.");
  const client = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    realtime: { transport: WebSocket }
  });
  const sessionResult = await client.auth.setSession({
    access_token: req.session.authAccessToken,
    refresh_token: req.session.authRefreshToken
  });
  if (sessionResult.error || !sessionResult.data.session) throw sessionResult.error || new Error("Could not initialize the authenticated Supabase session.");
  req.supabaseUser = client;
  req.session.authAccessToken = sessionResult.data.session.access_token;
  req.session.authRefreshToken = sessionResult.data.session.refresh_token;
}
async function current(req, res, next) {
  try {
    // Existing Supabase sessions remain valid during the Neon Auth transition.
    // Check their original tokens first; do not destroy or rewrite them merely
    // because the application has switched its new-login provider.
    if (req.session.authAccessToken && req.session.authRefreshToken) {
      if (!supabase) return res.status(401).json({ error: "Your previous Supabase session has expired. Please sign in again using your account credentials." });
      const initialCacheKey = authCacheKey(req);
      const cached = authValidationCache.get(initialCacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        await attachUserContext(req, cached.user);
        return next();
      }
      if (cached) authValidationCache.delete(initialCacheKey);
      let result = await supabase.auth.getUser(req.session.authAccessToken);
      if (result.error) {
        const refreshed = await supabase.auth.refreshSession({ refresh_token: req.session.authRefreshToken });
        if (refreshed.error || !refreshed.data.session) {
          return res.status(401).json({ error: "Your existing session needs a fresh sign-in. Your account and session record have not been deleted." });
        }
        await persistAuth(req, refreshed.data.session);
        result = await supabase.auth.getUser(refreshed.data.session.access_token);
      }
      if (result.error || !result.data.user) {
        return res.status(401).json({ error: "Your existing session could not be validated. Your session record has been retained." });
      }
      const localUser = await ensureLocalUser(result.data.user, { preserveAuthUserId: AUTH_PROVIDER === "neon" });
      rememberValidatedUser(authCacheKey(req), localUser);
      await attachUserContext(req, localUser);
      return next();
    }

    if (AUTH_PROVIDER === "neon") {
      if (!neonSessionManager) return res.status(503).json({ error: "Neon authentication is not configured." });
      const authenticated = await neonSessionManager.getAuthenticatedUser(req);
      if (!authenticated) return res.status(401).json({ error: "Please sign in again." });
      req.user = authenticated.localUser;
      req.neonAuthUser = authenticated.authUser;
      return next();
    }
    return res.status(401).json({ error: "Please sign in." });
  } catch (error) {
    const authMessage = String(error && (error.message || error.error && error.error.message || error.response && error.response.data && (error.response.data.message || error.response.data.error)) || error || "");
    const authStatus = Number(error && (error.status || error.statusCode || error.response && error.response.status));
    const missingNeonIdentity = AUTH_PROVIDER === "neon" && (authStatus === 404 || /user.{0,20}not.{0,20}found|identity.{0,20}not.{0,20}found|session.{0,20}not.{0,20}found|does not exist|no such user/i.test(authMessage));
    if (missingNeonIdentity) {
      // A stale Neon identity/session must never become an unexpected 500.
      // Clear only the invalid Neon cookie jar; preserve the local customer record.
      try {
        if (req.session) {
          req.session.neonAuthCookies = [];
          await new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
        }
      } catch (sessionError) {
        console.warn("Could not persist stale Neon session cleanup:", sessionError.message);
      }
      return res.status(401).json({ error: "Your administrator sign-in session is no longer valid. Sign in again, then retry customer deletion. No customer account was deleted." });
    }
    next(error);
  }
}
function admin(req, res, next) {
  if (!["super_admin", "staff_admin"].includes(req.user.role)) return res.status(403).json({ error: "Administrator access required." });
  next();
}
function superAdmin(req, res, next) {
  if (req.user.role !== "super_admin") return res.status(403).json({ error: "Super Admin access required." });
  next();
}

const adminMagicLinkLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
app.post("/api/admin/users/:id/magic-link", current, admin, adminMagicLinkLimiter, async (req, res) => {
  if ((AUTH_PROVIDER === "neon" && (!neonAuth || typeof neonAuth.signInMagicLink !== "function")) || (AUTH_PROVIDER !== "neon" && !supabaseAdmin)) {
    return res.status(503).json({ error: "Passwordless sign-in is not available in this authentication environment." });
  }
  const userId = String(req.params.id || "");
  if (!/^\d{1,18}$/.test(userId)) return res.status(400).json({ error: "Invalid customer account." });
  try {
    const result = await query("SELECT id,email,name,status,role FROM public.users WHERE id=$1 LIMIT 1", [userId]);
    const target = result.rows[0];
    if (!target || target.role !== "customer") return res.status(404).json({ error: "Customer account not found." });
    if (target.status !== "active") return res.status(409).json({ error: "Activate this customer account before sending a sign-in link." });
    if (AUTH_PROVIDER === "neon") {
      await neonAuth.signInMagicLink({ email: target.email, callbackURL: "https://dutstar.online/auth/magic-link/callback" });
    } else {
      const sent = await supabaseAdmin.auth.signInWithOtp({ email: target.email, options: { emailRedirectTo: "https://dutstar.online/", shouldCreateUser: false } });
      if (sent.error) throw sent.error;
    }
    await audit(req.user.id, "ADMIN_MAGIC_SIGNIN_LINK_SENT", "Sent a one-time sign-in link to customer account " + target.id + ".");
    return res.json({ ok: true, message: "A secure sign-in link has been sent to " + target.email + ". It expires in 5 minutes and can only be used once." });
  } catch (error) {
    console.error("Admin magic-link delivery request failed:", error.message);
    return res.status(502).json({ error: "The sign-in link could not be sent. Check the authentication email delivery and try again." });
  }
});

app.get("/auth/magic-link/callback", async (req, res) => {
  const token = String(req.query.token || "");
  if (!token || token.length > 256) return res.redirect(303, "/?authError=invalid_link");
  if (AUTH_PROVIDER !== "neon" || !neonSessionManager || typeof neonSessionManager.signInWithMagicLink !== "function") {
    return res.redirect(303, "/?authError=unavailable");
  }
  try {
    const authenticated = await neonSessionManager.signInWithMagicLink(req, { token });
    if (!authenticated.localUser || authenticated.localUser.status !== "active") {
      await neonSessionManager.clearLocalSession(req);
      return res.redirect(303, "/?authError=account_unavailable");
    }
    return res.redirect(303, "/");
  } catch (error) {
    console.warn("DUTSTAR magic-link verification failed:", error.message);
    return res.redirect(303, "/?authError=expired_link");
  }
});

const adminCreateUserLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
app.post("/api/admin/users", current, superAdmin, adminCreateUserLimiter, async (req, res) => {
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ");
  const email = String(req.body.email || "").trim().toLowerCase();
  const username = String(req.body.username || "").trim().toLowerCase();
  const country = String(req.body.country || "").trim();
  const dateOfBirth = String(req.body.dateOfBirth || "").trim();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const emailOk = email.length <= 254 && /^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i.test(email) && !email.includes("..");
  const birth = new Date(dateOfBirth + "T00:00:00Z");
  const dobOk = /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) && !Number.isNaN(birth.getTime()) && birth.toISOString().slice(0,10) === dateOfBirth && birth <= new Date();
  if (name.length < 2 || name.length > 80 || !emailOk || !/^[a-z0-9_]{6,12}$/.test(username) || !country || country.length > 80 || !dobOk || password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: "Check all fields: full name, valid email, username (6–12 letters, numbers or underscores), country, date of birth and password (at least 8 characters)." });
  }
  if (email === adminEmail || staffEmails.has(email)) return res.status(409).json({ error: "This email is reserved for an administrator account." });
  try {
    const existing = await query("SELECT id FROM public.users WHERE lower(email)=lower($1) LIMIT 1", [email]);
    if (existing.rowCount) return res.status(409).json({ error: "A DUTSTAR account already exists for this email. Active customer records are protected." });
    if (AUTH_PROVIDER === "neon" && neonSignupStore) {
      const pending = await neonSignupStore.findAny(email);
      if (pending) {
        if (!pending.auth_user_id) return res.status(409).json({ error: "An incomplete signup exists for this email, but its authentication identity cannot be safely identified for removal. No account data was deleted; contact support to release this email." });
        const adminCookies = req.session && Array.isArray(req.session.neonAuthCookies) ? req.session.neonAuthCookies : [];
        if (!adminCookies.length) return res.status(401).json({ error: "Your administrator authentication session has expired. Sign in again and retry." });
        await neonAuth.adminRemoveUser(adminCookies, { userId: String(pending.auth_user_id) });
        await neonSignupStore.consume(email);
        await audit(req.user.id, "ADMIN_RETIRED_PENDING_SIGNUP", "Removed unverified signup identity and released email " + email + " for a replacement customer account.");
      }
    } else if (AUTH_PROVIDER !== "neon") {
      await retireExpiredPendingSignups(email);
    }
    await ensureCustomerProfileUsername();
    const usernameExists = await query("SELECT user_id FROM public.customer_profiles WHERE lower(username)=lower($1) LIMIT 1", [username]);
    if (usernameExists.rowCount) return res.status(409).json({ error: "This username is already in use. Choose another username." });
    const metadata = { full_name: name, username, country, date_of_birth: dateOfBirth };
    let authUser;
    if (AUTH_PROVIDER === "neon") {
      if (!neonAuth || typeof neonAuth.adminCreateUser !== "function" ||
          typeof neonAuth.adminUpdateUser !== "function" || !neonSessionManager) {
        return res.status(503).json({ error: "Neon administrator account creation is not fully configured." });
      }
      const adminCookies = req.session && Array.isArray(req.session.neonAuthCookies) ? req.session.neonAuthCookies : [];
      if (!adminCookies.length) return res.status(401).json({ error: "Your administrator authentication session has expired. Sign in again and retry." });

      let createdUser;
      let reusedExistingIdentity = false;
      try {
        const created = await neonAuth.adminCreateUser(adminCookies, {
          email, password, name, role: "user", emailVerified: true, data: { ...metadata }
        });
        if (created && created.error) throw created.error;
        const payload = created && created.data && created.data.data ? created.data.data : created && created.data;
        createdUser = payload && (payload.user || payload);
      } catch (createError) {
        const duplicate = /already|registered|exists|duplicate/i.test(String(createError && createError.message || ""));
        if (!duplicate) throw createError;

        // A permanently deleted DUTSTAR customer may have left an orphaned
        // Neon Auth identity if the provider's removal was interrupted. Reuse
        // that identity only when no local customer is linked to it. This
        // avoids the unsupported admin/list-users endpoint and never touches
        // an identity belonging to an existing customer.
        const orphan = await query(
          'SELECT id,email,name FROM neon_auth."user" WHERE lower(email)=lower($1) LIMIT 1',
          [email]
        );
        if (!orphan.rowCount) {
          return res.status(409).json({ error: "Neon Auth reports that this email is already registered, but its identity could not be safely located. No existing account was changed; contact support to release the email." });
        }
        const linked = await query(
          "SELECT id FROM public.users WHERE auth_user_id=$1 OR lower(email)=lower($2) LIMIT 1",
          [String(orphan.rows[0].id), email]
        );
        if (linked.rowCount) {
          return res.status(409).json({ error: "This email is still linked to an existing DUTSTAR customer account. Existing accounts are protected." });
        }
        const cookies = adminCookies;
        const passwordResult = await neonAuth.adminSetUserPassword(cookies, {
          userId: String(orphan.rows[0].id),
          newPassword: password
        });
        if (passwordResult && passwordResult.error) throw passwordResult.error;
        const profileResult = await neonAuth.adminUpdateUser(cookies, {
          userId: String(orphan.rows[0].id),
          data: { name, emailVerified: true, ...metadata }
        });
        if (profileResult && profileResult.error) throw profileResult.error;
        createdUser = { id: String(orphan.rows[0].id), email, name, emailVerified: true };
        reusedExistingIdentity = true;
        await audit(req.user.id, "ADMIN_REUSED_ORPHAN_AUTH_IDENTITY", "Reused unlinked authentication identity for replacement customer account " + email);
      }

      if (!createdUser || !createdUser.id || String(createdUser.email || "").trim().toLowerCase() !== email) {
        throw Object.assign(new Error("Neon Auth did not return a matching identity. Check the Neon Auth user list before retrying."), { status: 502 });
      }

      // The Better Auth Admin API is the supported way to set verification and
      // profile fields; do not update Neon Auth's private tables with SQL.
      const verifiedUpdate = await neonAuth.adminUpdateUser(adminCookies, {
        userId: String(createdUser.id),
        data: { name, emailVerified: true, ...metadata }
      });
      if (verifiedUpdate && verifiedUpdate.error) throw verifiedUpdate.error;

      authUser = {
        ...createdUser,
        id: String(createdUser.id),
        email,
        emailVerified: true,
        email_confirmed_at: new Date().toISOString(),
        user_metadata: { ...metadata, ...(createdUser.user_metadata || {}) }
      };
    } else {
      if (!supabaseAdmin) return res.status(503).json({ error: "Admin account creation is not configured." });
      const created = await supabaseAdmin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: metadata });
      if (created.error || !created.data?.user) {
        const message = created.error?.message || "Could not create the authentication account.";
        return res.status(/already|registered|exists/i.test(message) ? 409 : 400).json({ error: message });
      }
      authUser = created.data.user;
    }
    authUser.email_confirmed_at = authUser.email_confirmed_at || new Date().toISOString();
    // Serialize the final local provisioning step per email and keep the customer,
    // profile, wallets, activation flag and audit entry in one database transaction.
    // If provisioning fails, Neon Auth remains safely unlinked and the next retry can
    // reuse the verified identity instead of creating a duplicate.
    const user = await inTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["dutstar-admin-create:" + email]);
      const existingLocal = await client.query("SELECT id,auth_user_id FROM public.users WHERE lower(email)=lower($1) OR auth_user_id=$2 LIMIT 1 FOR UPDATE", [email, String(authUser.id)]);
      if (existingLocal.rowCount) {
        const row = existingLocal.rows[0];
        if (String(row.auth_user_id || "") !== String(authUser.id)) {
          throw Object.assign(new Error("A customer account already exists for this email and is linked to a different authentication identity. No existing account was changed."), { status: 409 });
        }
        throw Object.assign(new Error("This customer account is already provisioned. Refresh the user list instead of creating it again."), { status: 409 });
      }
      const usernameUsedNow = await client.query("SELECT user_id FROM public.customer_profiles WHERE lower(username)=lower($1) LIMIT 1", [username]);
      if (usernameUsedNow.rowCount) {
        throw Object.assign(new Error("This username was just registered to another account. Choose a different username."), { status: 409 });
      }
      const createdUser = await ensureLocalUser(authUser, { client });
      await client.query("UPDATE public.users SET email_verified_by_admin=true,status='active' WHERE id=$1", [createdUser.id]);
      await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [req.user.id, "ADMIN_CUSTOMER_CREATED", "Created active customer account " + createdUser.id + " (" + email + ") with username " + username + "; email verification bypassed by administrator."]);
      return (await client.query("SELECT * FROM public.users WHERE id=$1", [createdUser.id])).rows[0];
    });
    return res.status(201).json({ ok: true, user: publicUser(user), message: "Customer account created, verified and activated. Email verification is not required. The customer can sign in on any device using the email address and password you set." });
  } catch (error) {
    console.error("Admin customer creation failed:", error.message);
    const status = Number(error.status) >= 400 && Number(error.status) < 500 ? Number(error.status) : 400;
    return res.status(status).json({ error: error.message || "Customer account could not be created." });
  }
});

// DUTSTAR-owned backend modules: independent implementation, no imported GLOBUS server code.
app.use("/api", require("./banking-backend")({ pool, current, admin, superAdmin, currencies, supabaseAdmin, neonAuth }));
app.use("/api", require("./mailbox-backend")({ pool, current, admin }));
async function getWallet(uid, currency, runner) {
  const result = await (runner || pool).query("SELECT * FROM public.wallets WHERE user_id=$1 AND currency=$2", [uid, currency]);
  return result.rows[0];
}
function validAmount(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 1000000000;
}
async function insertTransaction(runner, data) {  return runner.query(
    "INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [data.reference, data.from_user_id, data.to_user_id, data.currency, data.amount_cents, data.type, data.status, data.description, data.created_by]
  );
}

const authSignupLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { error: "Too many signup attempts. Please wait 15 minutes before trying again." } });
const authVerifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many verification attempts. Request a fresh code or try again later." } });
const authLoginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true, message: { error: "Too many sign-in attempts. Please wait 15 minutes before trying again." } });
app.post("/api/register", authSignupLimiter, async (req, res) => {
  if (!authReady(res)) return;
  const username = String(req.body.username || "").trim().toLowerCase();
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!/^[a-z0-9_]{6,12}$/.test(username)) return res.status(400).json({ error: "Username must be 6–12 characters and use only letters, numbers and underscores." });
  if (name.length < 2 || name.length > 80 || !/^.+@.+\..+$/.test(email) || password.length < 8) {
    return res.status(400).json({ error: "Enter a valid name and email. Password must be at least 8 characters." });
  }
  try {
    if (AUTH_PROVIDER === "neon") {
      await neonSignupStore.retireExpired(email);
      const pendingNeon = await neonSignupStore.find(email);
      if (pendingNeon) return res.status(409).json({ error: "A signup for this email is already awaiting verification. Check your inbox or use Recover email verification." });
    } else {
      await retireExpiredPendingSignups(email);
      const pending = await findPendingSignup(email);
      if (pending) return res.status(409).json({ error: "A signup for this email is already awaiting verification. Check your inbox or use Recover email verification. Unverified signups are retired after five minutes." });
    }
    await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
    await query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
    const usernameUsed = await query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=$1 LIMIT 1", [username]);
    if (usernameUsed.rowCount) return res.status(409).json({ error: "That username is already in use. Choose another username." });
    const metadata = { username, full_name:name, phone_number:String(req.body.phone||"").slice(0,80), country:String(req.body.country||"").slice(0,100), address_line:String(req.body.addressLine||"").slice(0,200), date_of_birth:String(req.body.dateOfBirth||"").slice(0,32) };
    if (AUTH_PROVIDER === "neon") {
      const signupResult = await neonSessionManager.signUp(req, { email, password, name });
      const signupPayload = signupResult && signupResult.data && signupResult.data.data ? signupResult.data.data : signupResult && signupResult.data;
      const signupAuthUser = signupPayload && (signupPayload.user || signupPayload);
      await neonSignupStore.save(email, metadata, signupAuthUser && signupAuthUser.id || null);
      // Managed Auth sends the signup verification OTP when send_verification_email_on_sign_up is enabled.
      return res.status(202).json({ verificationRequired: true, email, message: "Enter the verification code sent to your email." });
    }
    const result = await supabase.auth.signUp({ email, password, options: { data: metadata } });
    if (result.error) return res.status(400).json({ error: result.error.message });
    if (result.data.session) {
      const user = await ensureLocalUser(result.data.user);
      await persistAuth(req, result.data.session);
      return res.json({ verified: true, user: publicUser(user) });
    }
    if (DATABASE_PROVIDER === "neon") {
      await query("INSERT INTO public.pending_supabase_signups(email,created_at) VALUES($1,now()) ON CONFLICT(email) DO UPDATE SET created_at=now()", [email]);
    }
    return res.status(202).json({ verificationRequired: true, email, message: "Enter the verification code sent to your email." });
  } catch (error) { res.status(400).json({ error: error.message || "Signup could not be completed." }); }
});
app.post("/api/verify-otp", authVerifyLimiter, async (req, res) => {
  if (!authReady(res)) return;
  const email = String(req.body.email || "").trim().toLowerCase();
  const token = String(req.body.token || "").trim();
  if (!/^.+@.+\..+$/.test(email) || !/^\d{6,8}$/.test(token)) return res.status(400).json({ error: "Enter a valid email and the complete verification code." });
  try {
    if (AUTH_PROVIDER === "neon") {
      const pendingNeon = await neonSignupStore.find(email);
      if (!pendingNeon) return res.status(410).json({ error: "This signup has expired. Create a new account using the same email address." });
      const verified = await neonSessionManager.verifyEmailOtp(req, { email, otp: token }, pendingNeon.metadata);
      if (!verified.authenticated) return res.status(400).json({ error: "Email verification succeeded, but a verified Neon session was not established. Please sign in." });
      await neonSignupStore.consume(email);
      let user = verified.authenticated.localUser;
      const linkSignup=req.session.pendingLinkedAccountSignup;
      if(linkSignup&&linkSignup.expiresAt>Date.now()&&String(linkSignup.ownerId)!==String(user.id)){
        const owner=await query("SELECT id FROM public.users WHERE id=$1 AND role='customer' AND status='active' LIMIT 1",[linkSignup.ownerId]);
        if(!owner.rowCount)throw new Error("The account that started this linking process is no longer active. Sign in and link the new account again.");
        const newAccountCookies=req.session.neonAuthCookies||[];
        await ensureLinkedAccountsSchema();
        await inTransaction(async client=>{
          await client.query("INSERT INTO public.dutstar_linked_accounts(owner_user_id,linked_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[linkSignup.ownerId,user.id]);
          await client.query("INSERT INTO public.dutstar_linked_accounts(owner_user_id,linked_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[user.id,linkSignup.ownerId]);
        });
        req.session.linkedAccountSessions=req.session.linkedAccountSessions||{};
        req.session.linkedAccountSessions[String(linkSignup.ownerId)]=linkSignup.ownerCookies||[];
        req.session.linkedAccountSessions[String(user.id)]=newAccountCookies;
        req.session.neonAuthCookies=linkSignup.ownerCookies||[];
        delete req.session.pendingLinkedAccountSignup;
        const ownerSession=await neonSessionManager.getAuthenticatedUser(req);
        if(!ownerSession||String(ownerSession.localUser.id)!==String(linkSignup.ownerId))throw new Error("The original account session could not be restored. Please sign in again.");
        user=ownerSession.localUser;
        await audit(user.id,"CUSTOMER_ACCOUNT_LINKED","Linked newly registered and email-verified customer account "+verified.authenticated.localUser.id+".");
      }else if(linkSignup){delete req.session.pendingLinkedAccountSignup;}
      return res.json({ verified: true, user: publicUser(user), message: linkSignup?"New account verified and linked successfully. You can switch accounts from Settings.":undefined });
    }
    await retireExpiredPendingSignups(email);
    const pending = await findPendingSignup(email);
    if (!pending) return res.status(410).json({ error: "This signup has expired because the email was not verified within five minutes. Create a new account using the same email address." });
    const result = await supabase.auth.verifyOtp({ email, token, type: "email" });
    if (result.error || !result.data.session) return res.status(400).json({ error: (result.error && result.error.message) || "Verification failed. Request a new code." });
    const user = await ensureLocalUser(result.data.user);
    await persistAuth(req, result.data.session);
    if (DATABASE_PROVIDER === "neon") await query("DELETE FROM public.pending_supabase_signups WHERE lower(email)=$1", [email]);
    res.json({ verified: true, user: publicUser(user) });
  } catch (error) { res.status(400).json({ error: error.message || "Verification failed." }); }
});
const resendOtpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { error: "Too many verification emails requested. Please wait 15 minutes before trying again." } });
app.post("/api/resend-otp", resendOtpLimiter, async (req, res) => {
  if (!authReady(res)) return;
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!/^.+@.+\..+$/.test(email)) return res.status(400).json({ error: "Enter a valid email address." });
  try {
    if (AUTH_PROVIDER === "neon") {
      const pendingNeon = await neonSignupStore.find(email);
      if (!pendingNeon) return res.status(410).json({ error: "This signup has expired. Please create a new account using the same email address." });
      await neonAuth.sendVerificationOtp({ email, type: "email-verification" });
      return res.json({ ok: true, message: "A new verification code has been sent." });
    }
    await retireExpiredPendingSignups(email);
    const pending = await findPendingSignup(email);
    if (!pending) return res.status(410).json({ error: "This signup has expired. Please create a new account using the same email address." });
    const result = await supabase.auth.resend({ type: "signup", email });
    if (result.error) return res.status(400).json({ error: result.error.message });
    res.json({ ok: true, message: "A new verification code has been sent." });
  } catch (error) { res.status(400).json({ error: error.message || "Could not resend verification code." }); }
});
const passwordResetSendLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const passwordResetConfirmLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
app.post("/api/password-reset/send-code", passwordResetSendLimiter, async (req,res) => {
  if (!authReady(res)) return;
  const email=String(req.body.email||"").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({error:"Enter a valid email address."});
  if (AUTH_PROVIDER !== "neon") return res.status(503).json({error:"Password recovery is not enabled for this authentication environment."});
  try {
    await neonAuth.sendPasswordResetOtp({email});
  } catch (error) {
    // Keep the response identical whether or not an account exists.
    console.warn("Password reset OTP delivery was not confirmed:", error.status || "unknown");
  }
  res.json({ok:true,message:"If this email belongs to a DUTSTAR account, a password reset code has been sent."});
});
app.post("/api/password-reset/verify-code", passwordResetConfirmLimiter, async (req,res) => {
  if (!authReady(res)) return;
  const email=String(req.body.email||"").trim().toLowerCase();
  const otp=String(req.body.otp||"").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6,8}$/.test(otp)) {
    return res.status(400).json({error:"Enter a valid email address and the complete verification code."});
  }
  if (AUTH_PROVIDER !== "neon") return res.status(503).json({error:"Password recovery is not enabled for this authentication environment."});
  try {
    await neonAuth.checkVerificationOtp({email,otp,type:"forget-password"});
    return res.json({ok:true,verified:true,message:"Email verified. Create your new password."});
  } catch (error) {
    return res.status(400).json({error:"That verification code is invalid or expired. Request a new code and try again."});
  }
});
app.post("/api/password-reset/confirm", passwordResetConfirmLimiter, async (req,res) => {
  if (!authReady(res)) return;
  const email=String(req.body.email||"").trim().toLowerCase();
  const otp=String(req.body.otp||"").trim();
  const password=String(req.body.password||"");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6,8}$/.test(otp) || password.length<8 || password.length>72) {
    return res.status(400).json({error:"Enter a valid email, verification code and a password of 8–72 characters."});
  }
  if (AUTH_PROVIDER !== "neon") return res.status(503).json({error:"Password recovery is not enabled for this authentication environment."});
  let passwordUpdated = false;
  try {
    await neonAuth.resetPasswordWithOtp({email,otp,password});
    passwordUpdated = true;
  } catch (error) {
    console.warn("Password reset OTP was rejected:",error.status || error.code || "unknown");
    return res.status(400).json({error:"The verification code is invalid or expired. Request a fresh code and try again."});
  }
  try {
    const authenticated = await neonSessionManager.signInAfterPasswordReset(req,{email,password});
    await audit(authenticated.localUser.id,"PASSWORD_RESET","Customer reset password using verified email OTP.");
    return res.json({ok:true,passwordUpdated:true,user:publicUser(authenticated.localUser),message:"Your password has been updated. Opening your dashboard…"});
  } catch (error) {
    // The password change is already committed by Neon Auth. Do not report it as
    // an invalid OTP merely because the follow-up session could not be established.
    console.error("Password reset succeeded but automatic sign-in failed:",error.message);
    return res.json({ok:true,passwordUpdated:true,requiresSignIn:true,message:"Your password was updated successfully. Please sign in with your new password."});
  }
});
app.post("/api/login", authLoginLimiter, async (req, res) => {
  if (!authReady(res)) return;
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const emailParts = email.split("@");
  const validEmail = email.length <= 254 && emailParts.length === 2 &&
    emailParts[0].length > 0 && emailParts[0].length <= 64 &&
    /^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+$/i.test(emailParts[0]) &&
    emailParts[1].length <= 253 &&
    /^(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,63}$/i.test(emailParts[1]) &&
    !email.includes("..");
  if (!validEmail || !password || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({ error: !validEmail ? "Enter a valid email address." : "Enter your password. Passwords must be no more than 72 bytes." });
  }
  try {
    if (AUTH_PROVIDER === "neon") {
      const pendingSignup = await neonSignupStore.find(email);
      if (pendingSignup) return res.status(403).json({ error: "Verify your email using the code sent during signup before signing in." });
      const authenticated = await neonSessionManager.signIn(req, { email, password });
      const user = authenticated.localUser;
      await audit(user.id, "LOGIN", "Authenticated with email and password.");
      return res.json({ user: publicUser(user), session: { expiresIn: 3600 } });
    }
    const result = await supabase.auth.signInWithPassword({ email, password });
    if (result.error || !result.data.session || !result.data.user) return res.status(401).json({ error: "Email or password is incorrect. Check your credentials and try again." });
    if (!result.data.user.email_confirmed_at) return res.status(403).json({ error: "This account still requires email verification. Contact your administrator if it was created for you." });
    const user = await ensureLocalUser(result.data.user);
    await persistAuth(req, result.data.session);
    await audit(user.id, "LOGIN", "Authenticated with email and password.");
    return res.json({ user: publicUser(user), session: { expiresIn: result.data.session.expires_in || 3600 } });
  } catch (error) {
    console.error("Customer sign-in failed:", error.message);
    return res.status(401).json({ error: "Sign in could not be completed. Please check your credentials and try again." });
  }
});
app.post("/api/logout", async (req, res, next) => {
  try {
    if (AUTH_PROVIDER === "neon") await neonSessionManager.signOut(req);
    else await new Promise(resolve => req.session.destroy(() => resolve()));
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.get("/api/me", current, (req, res) => res.json({ user: publicUser(req.user) }));

// Existing Supabase sessions can securely enrol a Neon password without signing out.
// The verified legacy session is required, and the same Express session is upgraded
// only after Neon confirms the new password and returns a valid authenticated session.
app.get("/api/auth/migration/status", current, (req, res) => {
  const required = AUTH_PROVIDER === "neon" && Boolean(req.session.authAccessToken && req.session.authRefreshToken);
  res.json({ required, provider: AUTH_PROVIDER });
});
app.post("/api/auth/migration/send-code", current, passwordResetSendLimiter, async (req, res) => {
  if (AUTH_PROVIDER !== "neon") return res.status(503).json({ error: "Neon password enrolment is not active in this environment." });
  if (!req.session.authAccessToken || !req.session.authRefreshToken) return res.status(409).json({ error: "This session does not require migrated-password setup." });
  try {
    await neonAuth.sendPasswordResetOtp({ email: req.user.email });
    return res.json({ ok: true, message: "A one-time code was sent to your verified account email." });
  } catch (error) {
    console.warn("Neon password enrolment code delivery was not confirmed:", error.status || "unknown");
    return res.status(400).json({ error: "The verification code could not be sent. Please try again shortly." });
  }
});
app.post("/api/auth/migration/confirm", current, passwordResetConfirmLimiter, async (req, res) => {
  if (AUTH_PROVIDER !== "neon") return res.status(503).json({ error: "Neon password enrolment is not active in this environment." });
  if (!req.session.authAccessToken || !req.session.authRefreshToken) return res.status(409).json({ error: "This session does not require migrated-password setup." });
  const otp = String(req.body.otp || "").trim();
  const password = String(req.body.password || "");
  if (!/^\d{6,8}$/.test(otp) || password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Enter the complete email code and a password of 8–72 characters." });
  }
  const localUserId = req.user.id;
  try {
    await neonAuth.resetPasswordWithOtp({ email: req.user.email, otp, password });
    const authenticated = await neonSessionManager.convertLegacySession(req, { email: req.user.email, password }, localUserId);
    if (!authenticated.localUser || String(authenticated.localUser.id) !== String(localUserId)) {
      return res.status(409).json({ error: "The migrated identity could not be matched to this customer account. Contact support before signing out." });
    }
    await audit(localUserId, "NEON_PASSWORD_ENROLLED", "Customer verified email and established Neon sign-in credentials from an existing Supabase session.");
    return res.json({ ok: true, message: "Your Neon sign-in password is set. This device remains signed in." });
  } catch (error) {
    console.warn("Neon password enrolment failed:", error.message);
    return res.status(400).json({ error: "The code is invalid or expired, or the password could not be set. Request a new code and try again." });
  }
});

const DEFAULT_CUSTOMER_PREFERENCES = {
  font:"small",fontFamily:"dm-sans",fontStyle:"normal",fontWeight:"normal",theme:"teal",motion:"normal",darkMode:false,
  padding:3,margin:3,borderWidth:1,radius:14,zoom:89,walletStyle:"gradient",walletPosition:"top",balanceStyle:"prominent",
  quickColumns:2,quickActions:["transfer","bill","savings","history"],highContrast:false,reduceTransparency:false,
  underlineLinks:false,largerTargets:false,focusVisible:true,customColor:"#0f766e",baseCurrency:"USD"
};
function normalizeCustomerPreferences(raw={}) {
  const input=raw&&typeof raw==="object"&&!Array.isArray(raw)?raw:{};
  // Merge defaults underneath saved values so deployments can add new defaults without resetting customer choices. Preserve unknown keys for forward compatibility.
  const p={...DEFAULT_CUSTOMER_PREFERENCES,...input};
  const pick=(key,allowed)=>allowed.includes(input[key])?input[key]:p[key];
  const clamp=(value,min,max,fallback)=>{const n=Number(value);return Number.isFinite(n)?Math.min(max,Math.max(min,n)):fallback};
  p.font=pick("font",["small","medium","large","compact","standard"]);
  p.fontFamily=pick("fontFamily",["dm-sans","system","arial","georgia"]);
  p.fontStyle=pick("fontStyle",["normal","italic"]);
  p.fontWeight=pick("fontWeight",["normal","medium","bold"]);
  p.theme=pick("theme",["teal","blue","violet"]);
  p.motion=pick("motion",["normal","reduced"]);
  p.darkMode=input.darkMode===true;
  p.padding=clamp(input.padding,0,8,3);p.margin=clamp(input.margin,0,8,3);
  p.borderWidth=clamp(input.borderWidth,0,4,1);p.radius=clamp(input.radius,0,28,14);p.zoom=clamp(input.zoom,80,120,100);
  p.walletStyle=pick("walletStyle",["gradient","solid","minimal"]);
  p.walletPosition=pick("walletPosition",["top","bottom"]);
  p.balanceStyle=pick("balanceStyle",["prominent","compact","masked"]);
  p.quickColumns=clamp(input.quickColumns,2,4,2);
  p.quickActions=Array.isArray(input.quickActions)?[...new Set(input.quickActions.filter(x=>["transfer","bill","savings","history","wallets","profile"].includes(x)))].slice(0,6):DEFAULT_CUSTOMER_PREFERENCES.quickActions.slice();
  for(const key of ["highContrast","reduceTransparency","underlineLinks","largerTargets"])p[key]=input[key]===true;
  p.focusVisible=input.focusVisible!==false;
  p.customColor=typeof input.customColor==="string"&&/^#[0-9a-fA-F]{6}$/.test(input.customColor)?input.customColor:"#0f766e";
  p.baseCurrency=["USD","EUR","GBP"].includes(input.baseCurrency)?input.baseCurrency:"USD";  return p;
}

let profilePhotoSchemaReady;
async function ensureProfilePhotoSchema(){
 if(!profilePhotoSchemaReady){
  profilePhotoSchemaReady=(async()=>{
   await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_path text");
   await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_url text");
   await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
   await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text NOT NULL DEFAULT 'default'");
   await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_size_bytes bigint");
   await query("DO $dutstar$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='customer_profiles_photo_size_range_check' AND conrelid='public.customer_profiles'::regclass) THEN ALTER TABLE public.customer_profiles ADD CONSTRAINT customer_profiles_photo_size_range_check CHECK (profile_photo_size_bytes IS NULL OR profile_photo_size_bytes BETWEEN 10240 AND 33554432); END IF; END $dutstar$");
  })().catch(error=>{profilePhotoSchemaReady=null;throw error});
 }
 return profilePhotoSchemaReady;
}
function neonStorageConfig(){
 const endpoint=String(process.env.NEON_STORAGE_ENDPOINT||"").trim(),accessKey=String(process.env.NEON_STORAGE_ACCESS_KEY_ID||"").trim(),secretKey=String(process.env.NEON_STORAGE_SECRET_ACCESS_KEY||"").trim();
 const bucket=String(process.env.NEON_STORAGE_BUCKET||"uploads").trim(),region=String(process.env.NEON_STORAGE_REGION||"us-east-2").trim();
 if(!endpoint||!accessKey||!secretKey)throw new Error("Neon Storage is not configured.");
 return {endpoint:endpoint.replace(/\/$/,""),accessKey,secretKey,bucket,region};
}
function neonStorageHmac(key,value){return crypto.createHmac("sha256",key).update(value,"utf8").digest();}
function neonStorageHash(value){return crypto.createHash("sha256").update(value).digest("hex");}
function neonStorageEncode(value){return encodeURIComponent(value).replace(/[!'()*]/g,ch=>"%"+ch.charCodeAt(0).toString(16).toUpperCase());}
function neonStoragePath(bucket,key){return "/"+neonStorageEncode(bucket)+"/"+key.split("/").map(neonStorageEncode).join("/");}
function neonStorageSigningKey(secret,date,region){const d=neonStorageHmac("AWS4"+secret,date),r=neonStorageHmac(d,region),s=neonStorageHmac(r,"s3");return neonStorageHmac(s,"aws4_request");}
async function neonStoragePut(key,buffer,contentType){
 const cfg=neonStorageConfig(),url=new URL(cfg.endpoint),amzDate=new Date().toISOString().replace(/[:-]|\.\d{3}/g,"")+"Z",date=amzDate.slice(0,8),uri=neonStoragePath(cfg.bucket,key),payloadHash=neonStorageHash(buffer);
 const headers={"content-type":contentType,"host":url.host,"x-amz-content-sha256":payloadHash,"x-amz-date":amzDate},signed=Object.keys(headers).sort(),canonicalHeaders=signed.map(k=>k+":"+headers[k].trim()+"\n").join(""),signedHeaders=signed.join(";");
 const canonicalRequest=["PUT",uri,"",canonicalHeaders,signedHeaders,payloadHash].join("\n"),scope=date+"/"+cfg.region+"/s3/aws4_request",stringToSign=["AWS4-HMAC-SHA256",amzDate,scope,neonStorageHash(canonicalRequest)].join("\n");
 headers.authorization="AWS4-HMAC-SHA256 Credential="+cfg.accessKey+"/"+scope+", SignedHeaders="+signedHeaders+", Signature="+neonStorageHmac(neonStorageSigningKey(cfg.secretKey,date,cfg.region),stringToSign).toString("hex");
 const response=await fetch(cfg.endpoint+uri,{method:"PUT",headers,body:buffer});if(!response.ok)throw new Error("Neon Storage upload failed ("+response.status+").");
}
function neonStorageGetUrl(key,expires=604800){
 const cfg=neonStorageConfig(),url=new URL(cfg.endpoint),amzDate=new Date().toISOString().replace(/[:-]|\.\d{3}/g,"")+"Z",date=amzDate.slice(0,8),uri=neonStoragePath(cfg.bucket,key),scope=date+"/"+cfg.region+"/s3/aws4_request";
 const params={"X-Amz-Algorithm":"AWS4-HMAC-SHA256","X-Amz-Credential":cfg.accessKey+"/"+scope,"X-Amz-Date":amzDate,"X-Amz-Expires":String(expires),"X-Amz-SignedHeaders":"host"},query=Object.keys(params).sort().map(k=>neonStorageEncode(k)+"="+neonStorageEncode(params[k])).join("&");
 const canonicalRequest=["GET",uri,query,"host:"+url.host+"\n","host","UNSIGNED-PAYLOAD"].join("\n"),stringToSign=["AWS4-HMAC-SHA256",amzDate,scope,neonStorageHash(canonicalRequest)].join("\n"),signature=neonStorageHmac(neonStorageSigningKey(cfg.secretKey,date,cfg.region),stringToSign).toString("hex");
 return cfg.endpoint+uri+"?"+query+"&X-Amz-Signature="+signature;
}
let customerProfileDetailsSchemaReady;
async function ensureCustomerProfileDetailsSchema(){
 if(!customerProfileDetailsSchemaReady){
  customerProfileDetailsSchemaReady=(async()=>{
   for(const [column,type] of [["city","text"],["state","text"],["postal_code","text"],["occupation","text"],["nationality","text"],["employment_status","text"],["employer_name","text"],["industry","text"],["source_of_funds","text"],["preferred_language","text"],["statement_delivery","text"],["residential_status","text"],["tax_residence_country","text"],["account_purpose","text"],["next_of_kin_name","text"],["next_of_kin_relationship","text"],["next_of_kin_phone","text"],["preferred_contact_method","text"]]){
    await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS "+column+" "+type);
   }
  })().catch(error=>{customerProfileDetailsSchemaReady=null;throw error});
 }
 return customerProfileDetailsSchemaReady;
}
let linkedAccountsSchemaReady;
async function ensureLinkedAccountsSchema(){
 if(!linkedAccountsSchemaReady)linkedAccountsSchemaReady=(async()=>{
  await query("CREATE TABLE IF NOT EXISTS public.dutstar_linked_accounts(owner_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,linked_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner_user_id,linked_user_id),CHECK(owner_user_id<>linked_user_id))");
  await query("CREATE INDEX IF NOT EXISTS dutstar_linked_accounts_linked_idx ON public.dutstar_linked_accounts(linked_user_id)");
 })().catch(error=>{linkedAccountsSchemaReady=null;throw error});
 return linkedAccountsSchemaReady;
}

const linkedAccountSendLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:true,legacyHeaders:false});
app.get("/api/profile/linked-accounts",current,async(req,res,next)=>{
 try{
  await ensureLinkedAccountsSchema();
  const result=await query("SELECT u.id,u.name,u.email,u.account_no FROM public.users u WHERE u.id=$1 OR u.id IN (SELECT linked_user_id FROM public.dutstar_linked_accounts WHERE owner_user_id=$1) ORDER BY CASE WHEN u.id=$1 THEN 0 ELSE 1 END,u.id",[req.user.id]);
  res.setHeader("Cache-Control","private, no-store");
  res.json({currentUserId:String(req.user.id),accounts:result.rows.map(x=>({...x,id:String(x.id)}))});
 }catch(error){next(error)}
});
app.post("/api/profile/linked-accounts/link-existing",current,linkedAccountSendLimiter,async(req,res,next)=>{
 if(AUTH_PROVIDER!=="neon"||!neonAuth)return res.status(503).json({error:"Secure account linking is not available for this authentication provider yet."});
 const email=String(req.body?.email||"").trim().toLowerCase(),password=String(req.body?.password||"");
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||password.length<8||password.length>72)return res.status(400).json({error:"Enter the other account's valid email and password."});
 if(email===String(req.user.email||"").toLowerCase())return res.status(400).json({error:"This is already your current account."});
 try{
  const signed=await neonAuth.signInEmail({email,password});
  if(!signed.cookies?.length)return res.status(401).json({error:"The other account could not be authenticated."});
  const checked=await neonAuth.getSession(signed.cookies),payload=checked?.data?.data||checked?.data,target=payload?.user;
  if(!target?.id||String(target.email||"").toLowerCase()!==email||!target.emailVerified)return res.status(401).json({error:"The other account must already have a verified email address."});
  const local=await ensureLocalUser({id:String(target.id),email,name:String(target.name||email.split("@")[0]),email_confirmed_at:new Date().toISOString(),user_metadata:{full_name:target.name||email.split("@")[0]}});
  if(String(local.id)===String(req.user.id))return res.status(400).json({error:"This is already your current account."});
  if(local.role!=="customer"||local.status!=="active")return res.status(403).json({error:"Only active customer accounts can be linked."});
  await ensureLinkedAccountsSchema();
  await inTransaction(async client=>{
   await client.query("INSERT INTO public.dutstar_linked_accounts(owner_user_id,linked_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[req.user.id,local.id]);
   await client.query("INSERT INTO public.dutstar_linked_accounts(owner_user_id,linked_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[local.id,req.user.id]);
  });
  req.session.linkedAccountSessions=req.session.linkedAccountSessions||{};
  req.session.linkedAccountSessions[String(req.user.id)]=req.session.neonAuthCookies||[];
  req.session.linkedAccountSessions[String(local.id)]=signed.cookies;
  await new Promise((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
  await audit(req.user.id,"CUSTOMER_ACCOUNT_LINKED","Linked existing verified customer account "+local.id+".");
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,message:"Existing account linked successfully. You can switch to it from the linked accounts list."});
 }catch(error){console.warn("Linked existing account failed:",error.message);res.status(401).json({error:"The other account email or password is incorrect, or the account could not be linked."})}
});
app.post("/api/profile/linked-accounts/new-signup",current,async(req,res,next)=>{
 if(AUTH_PROVIDER!=="neon")return res.status(503).json({error:"New account linking is not available for this authentication provider."});
 try{
  req.session.pendingLinkedAccountSignup={ownerId:String(req.user.id),ownerCookies:req.session.neonAuthCookies||[],expiresAt:Date.now()+15*60*1000};
  await new Promise((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,redirect:"signup",message:"Continue with the standard DUTSTAR signup and email verification process. The new account will be linked after verification."});
 }catch(error){next(error)}
});
app.post("/api/profile/linked-accounts/switch",current,linkedAccountSendLimiter,async(req,res,next)=>{
 if(AUTH_PROVIDER!=="neon"||!neonSessionManager)return res.status(503).json({error:"Secure account switching is not available for this authentication provider yet."});
 const targetId=String(req.body?.userId||"");
 if(!/^\d{1,18}$/.test(targetId))return res.status(400).json({error:"Select a valid linked account."});
 try{
  await ensureLinkedAccountsSchema();
  const linked=await query("SELECT u.id FROM public.users u WHERE u.id=$1 AND u.status='active' AND u.role='customer' AND EXISTS(SELECT 1 FROM public.dutstar_linked_accounts l WHERE l.owner_user_id=$2 AND l.linked_user_id=u.id)",[targetId,req.user.id]);
  if(!linked.rowCount)return res.status(404).json({error:"That active customer account is not linked to your current account."});
  const sessions=req.session.linkedAccountSessions||{};
  const targetCookies=sessions[targetId];
  if(!Array.isArray(targetCookies)||!targetCookies.length)return res.status(409).json({error:"This account has not established a saved session on this device. Link it again using its email and password."});
  sessions[String(req.user.id)]=req.session.neonAuthCookies||[];
  req.session.linkedAccountSessions=sessions;
  req.session.neonAuthCookies=targetCookies;
  const authenticated=await neonSessionManager.getAuthenticatedUser(req);
  if(!authenticated||String(authenticated.localUser.id)!==targetId)return res.status(401).json({error:"The saved account session is no longer valid. Link the account again."});
  await new Promise((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
  await audit(authenticated.localUser.id,"LINKED_ACCOUNT_SWITCH","Customer switched to a saved linked-account session.");
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,user:publicUser(authenticated.localUser)});
 }catch(error){console.warn("Linked-account session switch failed:",error.message);res.status(401).json({error:"The saved linked account session could not be opened. Link the account again."})}
});

let accountTypeSchemaReady=null;
async function ensureAccountTypeSchema(){
 if(!accountTypeSchemaReady)accountTypeSchemaReady=(async()=>{
  await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'personal'");
  await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS account_type_status text NOT NULL DEFAULT 'active'");
  await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS account_type_requested text");
  await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS account_type_details jsonb NOT NULL DEFAULT '{}'::jsonb");
  await query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS account_type_updated_at timestamptz NOT NULL DEFAULT now()");
 })().catch(error=>{accountTypeSchemaReady=null;throw error});return accountTypeSchemaReady;
}
app.get("/api/account-type",current,async(req,res,next)=>{try{await ensureAccountTypeSchema();const r=await query("SELECT account_type,account_type_status,account_type_requested,account_type_details FROM public.customer_profiles WHERE user_id=$1",[req.user.id]);const p=r.rows[0]||{};res.setHeader("Cache-Control","private, no-store");res.json({accountType:p.account_type||"personal",status:p.account_type_status||"active",requestedType:p.account_type_requested||null,details:p.account_type_details||{}})}catch(error){next(error)}});
app.put("/api/account-type",current,async(req,res,next)=>{try{
 await ensureAccountTypeSchema();const type=String(req.body?.accountType||"").trim().toLowerCase(),d=req.body?.details||{};
 if(type==="joint"){
  await ensureJointAccountSchema();
  const membership=await query("SELECT id FROM public.joint_account_memberships WHERE status='active' AND (owner_user_id=$1 OR holder_user_id=$1) LIMIT 1",[req.user.id]);
  if(!membership.rowCount)return res.status(400).json({error:"An active joint-account membership is required before selecting Joint account. Apply, receive approval and accept the invitation first."});
  await query("INSERT INTO public.customer_profiles(user_id,account_type,account_type_status,account_type_requested,account_type_details,account_type_updated_at,updated_at) VALUES($1,'joint','active',NULL,$2::jsonb,now(),now()) ON CONFLICT(user_id) DO UPDATE SET account_type='joint',account_type_status='active',account_type_requested=NULL,account_type_details=EXCLUDED.account_type_details,account_type_updated_at=now(),updated_at=now()",[req.user.id,JSON.stringify({membershipId:membership.rows[0].id})]);
  await audit(req.user.id,"CUSTOMER_ACCOUNT_TYPE_UPDATED","Customer selected joint account classification after active membership verification.");
  return res.json({ok:true,message:"Your Joint account classification is now active."});
 }
 if(type==="personal"){await query("INSERT INTO public.customer_profiles(user_id,account_type,account_type_status,account_type_requested,account_type_details,account_type_updated_at,updated_at) VALUES($1,'personal','active',NULL,'{}'::jsonb,now(),now()) ON CONFLICT(user_id) DO UPDATE SET account_type='personal',account_type_status='active',account_type_requested=NULL,account_type_details='{}'::jsonb,account_type_updated_at=now(),updated_at=now()",[req.user.id]);await audit(req.user.id,"CUSTOMER_ACCOUNT_TYPE_UPDATED","Customer selected personal account type.");return res.json({ok:true,message:"Your account is set to Personal."})}
 if(type!=="business")return res.status(400).json({error:"Choose a valid account type."});
 const keys=["legalName","registrationNumber","entityType","industry","businessAddress","country","representativeName","representativeRole","phone"],limits={legalName:140,registrationNumber:80,entityType:40,industry:100,businessAddress:180,country:80,representativeName:120,representativeRole:80,phone:30,email:120,taxId:80,website:160},clean={};for(const [k,n] of Object.entries(limits))clean[k]=String(d[k]||"").trim().slice(0,n);
 if(keys.some(k=>!clean[k]))return res.status(400).json({error:"Complete all required business registration, address and authorised representative details."});
 if(clean.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean.email))return res.status(400).json({error:"Enter a valid business email."});
 await query("INSERT INTO public.customer_profiles(user_id,account_type_status,account_type_requested,account_type_details,updated_at) VALUES($1,'pending_review','business',$2::jsonb,now()) ON CONFLICT(user_id) DO UPDATE SET account_type_status='pending_review',account_type_requested='business',account_type_details=EXCLUDED.account_type_details,updated_at=now()",[req.user.id,JSON.stringify(clean)]);
 await audit(req.user.id,"CUSTOMER_BUSINESS_ACCOUNT_REQUESTED","Customer submitted business account details for review.");
 res.json({ok:true,message:"Business account details submitted. Your existing Personal account remains active while verification is reviewed."});
}catch(error){next(error)}});
app.get("/api/admin/account-type-requests",current,admin,async(req,res,next)=>{try{await ensureAccountTypeSchema();const r=await query("SELECT cp.user_id,u.name,u.email,u.account_no,cp.account_type_details,cp.account_type_status,cp.updated_at FROM public.customer_profiles cp JOIN public.users u ON u.id=cp.user_id WHERE cp.account_type_status='pending_review' ORDER BY cp.updated_at");res.json(r.rows)}catch(e){next(e)}});
app.post("/api/admin/account-type-requests/:userId/review",current,admin,async(req,res,next)=>{try{await ensureAccountTypeSchema();const uid=String(req.params.userId||""),decision=String(req.body?.decision||"").toLowerCase(),note=String(req.body?.note||"").trim();if(!/^\d{1,18}$/.test(uid)||!["approve","decline"].includes(decision)||note.length<5)return res.status(400).json({error:"Provide a valid decision and a review note of at least five characters."});const r=await query("UPDATE public.customer_profiles SET account_type=CASE WHEN $2='approve' THEN 'business' ELSE account_type END,account_type_status=CASE WHEN $2='approve' THEN 'active' ELSE 'declined' END,account_type_requested=NULL,account_type_updated_at=now(),updated_at=now() WHERE user_id=$1 AND account_type_requested='business' AND account_type_status='pending_review' RETURNING user_id",[uid,decision]);if(!r.rowCount)return res.status(404).json({error:"No pending business account request found."});await audit(req.user.id,"BUSINESS_ACCOUNT_REQUEST_REVIEWED","Business account request "+decision+"d. "+note);res.json({ok:true})}catch(e){next(e)}});

app.get("/api/profile",current,async(req,res,next)=>{
 try{
  await ensureProfilePhotoSchema();await ensureCustomerProfileDetailsSchema();await ensureAccountTypeSchema();
  const result=await query("SELECT u.name,u.email,u.account_no,u.status,cp.username,cp.phone,cp.date_of_birth,cp.address_line,cp.city,cp.state,cp.country,cp.postal_code,cp.occupation,cp.nationality,cp.employment_status,cp.employer_name,cp.industry,cp.source_of_funds,cp.preferred_language,cp.statement_delivery,cp.residential_status,cp.tax_residence_country,cp.account_purpose,cp.next_of_kin_name,cp.next_of_kin_relationship,cp.next_of_kin_phone,cp.preferred_contact_method,cp.profile_photo_path,cp.profile_photo_url,cp.profile_photo_data,cp.profile_avatar_key,cp.account_type,cp.account_type_status,cp.account_type_requested,cp.account_type_details FROM public.users u LEFT JOIN public.customer_profiles cp ON cp.user_id=u.id WHERE u.id=$1",[req.user.id]);
  const p=result.rows[0]||{};
  const profileEmail=String(p.email||req.user.email||"").trim().toLowerCase();
  const storedUsername=String(p.username||"").trim().toLowerCase();
  const emailLocalPart=profileEmail.split("@")[0]||"";
  const usernameIsUnclaimedPlaceholder=!!storedUsername&&!!emailLocalPart&&storedUsername===emailLocalPart;
  res.setHeader("Cache-Control","private, no-store");
  res.json({name:p.name||req.user.name,email:p.email||req.user.email,username:usernameIsUnclaimedPlaceholder?"":(p.username||""),account_no:p.account_no||"",account_status:String(p.status||req.user.status||"unknown").trim().toLowerCase(),phone:p.phone||"",date_of_birth:p.date_of_birth||null,address_line:p.address_line||"",city:p.city||"",state:p.state||"",country:p.country||"",postal_code:p.postal_code||"",occupation:p.occupation||"",nationality:p.nationality||"",employment_status:p.employment_status||"",employer_name:p.employer_name||"",industry:p.industry||"",source_of_funds:p.source_of_funds||"",preferred_language:p.preferred_language||"English",statement_delivery:p.statement_delivery||"email",residential_status:p.residential_status||"",tax_residence_country:p.tax_residence_country||"",account_purpose:p.account_purpose||"",next_of_kin_name:p.next_of_kin_name||"",next_of_kin_relationship:p.next_of_kin_relationship||"",next_of_kin_phone:p.next_of_kin_phone||"",preferred_contact_method:p.preferred_contact_method||"email",profile_photo_data:p.profile_photo_path&&String(p.profile_photo_path).startsWith("neon:")?neonStorageGetUrl(String(p.profile_photo_path).slice(5)):(p.profile_photo_data||p.profile_photo_url||null),profile_avatar_key:p.profile_avatar_key||"default",account_type:p.account_type||"personal",account_type_status:p.account_type_status||"active",account_type_requested:p.account_type_requested||null,account_type_details:p.account_type_details||{}});
 }catch(error){next(error)}
});
app.put("/api/profile",current,async(req,res,next)=>{
 try{
  await ensureCustomerProfileDetailsSchema();
  const body=req.body||{};
  const fields={
   phone:String(body.phone||"").trim().slice(0,30),
   date_of_birth:body.dateOfBirth?String(body.dateOfBirth).slice(0,10):null,
   address_line:String(body.addressLine||"").trim().slice(0,160),
   city:String(body.city||"").trim().slice(0,80),
   state:String(body.state||"").trim().slice(0,80),
   country:String(body.country||"").trim().slice(0,80),
   postal_code:String(body.postalCode||"").trim().slice(0,20),
   occupation:String(body.occupation||"").trim().slice(0,100),
   nationality:String(body.nationality||"").trim().slice(0,80),
   employment_status:String(body.employmentStatus||"").trim().slice(0,40),
   employer_name:String(body.employerName||"").trim().slice(0,120),
   industry:String(body.industry||"").trim().slice(0,80),
   source_of_funds:String(body.sourceOfFunds||"").trim().slice(0,100),
   preferred_language:String(body.preferredLanguage||"English").trim().slice(0,40),
   statement_delivery:["email","download"].includes(body.statementDelivery)?body.statementDelivery:"email",
   residential_status:String(body.residentialStatus||"").trim().slice(0,40),
   tax_residence_country:String(body.taxResidenceCountry||"").trim().slice(0,80),
   account_purpose:String(body.accountPurpose||"").trim().slice(0,120),
   next_of_kin_name:String(body.nextOfKinName||"").trim().slice(0,120),
   next_of_kin_relationship:String(body.nextOfKinRelationship||"").trim().slice(0,60),
   next_of_kin_phone:String(body.nextOfKinPhone||"").trim().slice(0,30),
   preferred_contact_method:["email","phone","in_app"].includes(body.preferredContactMethod)?body.preferredContactMethod:"email"
  };
  if(fields.date_of_birth&&!/^\d{4}-\d{2}-\d{2}$/.test(fields.date_of_birth))return res.status(400).json({error:"Enter a valid date of birth."});
  const cols=Object.keys(fields),values=cols.map(k=>fields[k]),insertCols=["user_id",...cols,"updated_at"],placeholders=["$1",...cols.map((_,i)=>"$"+(i+2)),"now()"];
  const updates=cols.map(k=>k+"=EXCLUDED."+k).concat("updated_at=now()");
  const saved=await query("INSERT INTO public.customer_profiles("+insertCols.join(",")+") VALUES("+placeholders.join(",")+") ON CONFLICT(user_id) DO UPDATE SET "+updates.join(",")+" RETURNING phone,date_of_birth,address_line,city,state,country,postal_code,occupation,nationality,employment_status,employer_name,industry,source_of_funds,preferred_language,statement_delivery,residential_status,tax_residence_country,account_purpose,next_of_kin_name,next_of_kin_relationship,next_of_kin_phone,preferred_contact_method,updated_at",[req.user.id,...values]);
  const row=saved.rows[0];
  if(!row)throw new Error("The database did not confirm the saved profile details.");
  for(const key of cols){const expected=fields[key] instanceof Date?fields[key]:fields[key];const actual=row[key];if(key==="date_of_birth"&&expected){if(String(actual).slice(0,10)!==expected)throw new Error("Profile save verification failed for date of birth.");}else if(key!=="date_of_birth"&&String(actual??"")!==String(expected??""))throw new Error("Profile save verification failed for "+key.replace(/_/g," ")+".");}
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,persisted:true,profile:row,message:"Your profile details have been saved and verified."});
 }catch(error){next(error)}
});
app.put("/api/profile/username",current,async(req,res,next)=>{
 try{
  await ensureCustomerProfileUsername();
  const username=String(req.body?.username||"").trim().toLowerCase();
  if(!/^[a-z0-9_]{6,12}$/.test(username))return res.status(400).json({error:"Username must be 6–12 letters, numbers or underscores."});
  const existing=await query("SELECT cp.username,u.email FROM public.customer_profiles cp JOIN public.users u ON u.id=cp.user_id WHERE cp.user_id=$1",[req.user.id]);
  const storedUsername=String(existing.rows[0]?.username||"").trim().toLowerCase();
  if(storedUsername===username)return res.json({ok:true,username,message:"Your username is already up to date."});
  const collision=await query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=lower($1) AND user_id<>$2 LIMIT 1",[username,req.user.id]);
  if(collision.rowCount)return res.status(409).json({error:"That username is already in use. Choose another username."});
  await query("INSERT INTO public.customer_profiles(user_id,username,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET username=EXCLUDED.username,updated_at=now()",[req.user.id,username]);
  await audit(req.user.id,req.user.role==="customer"?"CUSTOMER_USERNAME_UPDATED":"ADMIN_USERNAME_UPDATED",(req.user.role==="customer"?"Customer":"Administrator")+" changed their sign-in username.");
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,username,message:"Username updated successfully. You can use it on your next sign-in."});
 }catch(error){if(error.code==="23505")return res.status(409).json({error:"That username is already in use. Choose another username."});next(error)}
});
app.put("/api/profile/avatar",current,async(req,res,next)=>{
 try{
  await ensureProfilePhotoSchema();
  
  const suppliedAvatar=req.body?.avatar??req.body?.avatarKey??req.body?.profile_avatar_key??req.body?.key??req.body?.profileAvatarKey??"default";
  const normalizedAvatar=String(suppliedAvatar).normalize("NFKC").trim().toLowerCase();
  const santaAliases=new Set(["santa","santa-claus","santa_claus","christmas","christmas-avatar","christmas_avatar","holiday","holiday-avatar","holiday_avatar","🎅","🎄"]);
  const avatar=santaAliases.has(normalizedAvatar)||/(christmas|santa|holiday|🎅|🎄)/iu.test(normalizedAvatar)?"santa":normalizedAvatar;
  const availableAvatars=new Set(["default","person","person2","person3","professional","star","shield","globe","leaf","crown","bolt","moon","santa","heart","music","camera","book","coffee","diamond","flower","mountain","sun","planet","paw","rocket","butterfly","tree","rainbow"]);
  if(!availableAvatars.has(avatar))return res.status(400).json({error:"That avatar is not in the current gallery. Please select one of the displayed avatars.",code:"AVATAR_NOT_IN_GALLERY"});
  const saved=await query("INSERT INTO public.customer_profiles(user_id,profile_avatar_key,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET profile_avatar_key=EXCLUDED.profile_avatar_key,profile_photo_path=NULL,profile_photo_url=NULL,profile_photo_data=NULL,profile_photo_size_bytes=NULL,updated_at=now() RETURNING profile_avatar_key",[req.user.id,avatar]);
  if(String(saved.rows[0]?.profile_avatar_key||"")!==avatar)throw new Error("Avatar selection could not be confirmed after saving.");
  res.json({ok:true,profile_avatar_key:avatar,profile_photo_data:null});
 }catch(error){next(error)}
});
app.put("/api/profile/photo",current,express.raw({type:["image/jpeg","image/png","image/webp"],limit:"32mb"}),async(req,res,next)=>{
 try{
  await ensureProfilePhotoSchema();
  const buffer=Buffer.isBuffer(req.body)?req.body:Buffer.alloc(0);
  const mime=String(req.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
  if(!["image/jpeg","image/png","image/webp"].includes(mime))return res.status(415).json({error:"Upload a raw JPG, PNG or WebP image file."});
  if(buffer.length<10*1024)return res.status(400).json({error:"Profile photos must be at least 10 KB."});
  if(buffer.length>32*1024*1024)return res.status(413).json({error:"Profile photos must be 32 MB or smaller."});
  const validSignature=mime==="image/jpeg"?buffer.length>=3&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff:mime==="image/png"?buffer.length>=8&&buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):buffer.length>=12&&buffer.toString("ascii",0,4)==="RIFF"&&buffer.toString("ascii",8,12)==="WEBP";
  if(!validSignature)return res.status(400).json({error:"The uploaded file does not match its image type. Choose a valid JPG, PNG or WebP photo."});
  const ext=mime==="image/png"?"png":mime==="image/webp"?"webp":"jpg";
  const objectKey="profiles/"+String(req.user.id)+"/"+crypto.randomUUID()+"."+ext;
  await neonStoragePut(objectKey,buffer,mime);
  const saved=await query("INSERT INTO public.customer_profiles(user_id,profile_photo_data,profile_photo_path,profile_photo_url,profile_avatar_key,profile_photo_size_bytes,updated_at) VALUES($1,NULL,$2,NULL,'default',$3,now()) ON CONFLICT(user_id) DO UPDATE SET profile_photo_data=NULL,profile_photo_path=EXCLUDED.profile_photo_path,profile_photo_url=NULL,profile_avatar_key='default',profile_photo_size_bytes=EXCLUDED.profile_photo_size_bytes,updated_at=now() RETURNING profile_photo_path,profile_avatar_key,profile_photo_size_bytes",[req.user.id,"neon:"+objectKey,buffer.length]);
  if(saved.rows[0]?.profile_photo_path!=="neon:"+objectKey||saved.rows[0]?.profile_avatar_key!=="default"||Number(saved.rows[0]?.profile_photo_size_bytes)!==buffer.length)throw new Error("Profile photo save could not be confirmed.");
  res.setHeader("Cache-Control","private, no-store");
  res.json({ok:true,profile_photo_data:neonStorageGetUrl(objectKey),profile_avatar_key:"default"});
 }catch(error){if(error?.type==="entity.too.large"||error?.status===413)return res.status(413).json({error:"Profile photos must be between 10 KB and 32 MB."});next(error)}
});
app.get("/api/preferences", current, async (req,res,next) => {
  try {
    const result=await query("SELECT preferences,updated_at FROM public.customer_preferences WHERE user_id=$1",[req.user.id]);
    res.json({preferences:result.rows[0]?.preferences||null,updatedAt:result.rows[0]?.updated_at||null});
  } catch(error){next(error);}
});
app.put("/api/preferences", current, async (req,res,next) => {
  try {
    const preferences=normalizeCustomerPreferences(req.body?.preferences);
    const result=await query(
      "INSERT INTO public.customer_preferences(user_id,preferences,updated_at) VALUES($1,$2::jsonb,now()) ON CONFLICT(user_id) DO UPDATE SET preferences=EXCLUDED.preferences,updated_at=now() RETURNING updated_at",
      [req.user.id,JSON.stringify(preferences)]
    );
    res.json({ok:true,preferences,updatedAt:result.rows[0].updated_at});
  } catch(error){next(error);}
});

let budgetLoanSchemaReady=null;
async function ensureBudgetLoanSchema(){
 if(!budgetLoanSchemaReady)budgetLoanSchemaReady=(async()=>{
  await query("CREATE TABLE IF NOT EXISTS public.customer_budgets(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,currency text NOT NULL CHECK(currency IN ('USD','EUR','GBP')),budget_month date NOT NULL,total_limit_cents bigint NOT NULL CHECK(total_limit_cents>0),category_limits jsonb NOT NULL DEFAULT '{}'::jsonb,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,currency,budget_month))");
  await query("CREATE INDEX IF NOT EXISTS customer_budgets_user_month_idx ON public.customer_budgets(user_id,budget_month DESC)");
  await query("CREATE TABLE IF NOT EXISTS public.loan_applications(id bigserial PRIMARY KEY,reference text NOT NULL UNIQUE,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,currency text NOT NULL CHECK(currency IN ('USD','EUR','GBP')),requested_amount_cents bigint NOT NULL CHECK(requested_amount_cents>0),monthly_income_cents bigint NOT NULL DEFAULT 0 CHECK(monthly_income_cents>=0),purpose text NOT NULL,term_months integer NOT NULL CHECK(term_months BETWEEN 1 AND 60),employment_status text NOT NULL,notes text NOT NULL DEFAULT '',status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','under_review','approved','declined')),review_note text,reviewed_by bigint REFERENCES public.users(id),reviewed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())");
  await query("CREATE INDEX IF NOT EXISTS loan_applications_user_created_idx ON public.loan_applications(user_id,created_at DESC)");
  await query("CREATE INDEX IF NOT EXISTS loan_applications_status_created_idx ON public.loan_applications(status,created_at DESC)");
 })().catch(error=>{budgetLoanSchemaReady=null;throw error});
 return budgetLoanSchemaReady;
}


let jointAccountSchemaReady;
async function ensureJointAccountSchema(){
 if(!jointAccountSchemaReady)jointAccountSchemaReady=(async()=>{
  await query("CREATE TABLE IF NOT EXISTS public.joint_account_applications(id bigserial PRIMARY KEY,reference text NOT NULL UNIQUE,owner_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,holder_user_id bigint REFERENCES public.users(id) ON DELETE SET NULL,holder_name text NOT NULL,holder_email text NOT NULL,holder_account_no text NOT NULL,relationship text NOT NULL CHECK(relationship IN ('spouse','family','business_partner','other')),status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','under_review','approved','declined')),review_note text,reviewed_by bigint REFERENCES public.users(id) ON DELETE SET NULL,reviewed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())");
  await query("CREATE INDEX IF NOT EXISTS joint_account_applications_owner_idx ON public.joint_account_applications(owner_user_id,created_at DESC)");
  await query("CREATE TABLE IF NOT EXISTS public.joint_account_memberships(id bigserial PRIMARY KEY,application_id bigint NOT NULL UNIQUE REFERENCES public.joint_account_applications(id) ON DELETE CASCADE,owner_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,holder_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','revoked')),can_view_balances boolean NOT NULL DEFAULT true,can_view_transactions boolean NOT NULL DEFAULT true,can_transfer boolean NOT NULL DEFAULT false,accepted_at timestamptz,revoked_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())");
  await query("CREATE INDEX IF NOT EXISTS joint_account_memberships_holder_idx ON public.joint_account_memberships(holder_user_id,status)");
  await query("CREATE INDEX IF NOT EXISTS joint_account_memberships_owner_idx ON public.joint_account_memberships(owner_user_id,status)");
  await query("ALTER TABLE public.joint_account_memberships ADD COLUMN IF NOT EXISTS transfer_limits jsonb NOT NULL DEFAULT '{\"USD\":{\"perTransferCents\":0,\"dailyLimitCents\":0},\"EUR\":{\"perTransferCents\":0,\"dailyLimitCents\":0},\"GBP\":{\"perTransferCents\":0,\"dailyLimitCents\":0}}'::jsonb");
  await query("ALTER TABLE public.joint_account_applications ADD COLUMN IF NOT EXISTS request_type text NOT NULL DEFAULT 'delegated_access'");
  await query("ALTER TABLE public.joint_account_applications ADD COLUMN IF NOT EXISTS requested_permissions jsonb NOT NULL DEFAULT '{}'::jsonb");
  await query("ALTER TABLE public.joint_account_memberships ADD COLUMN IF NOT EXISTS request_type text NOT NULL DEFAULT 'delegated_access'");
  await query("CREATE TABLE IF NOT EXISTS public.joint_account_coowned_invites(id bigserial PRIMARY KEY,application_id bigint NOT NULL UNIQUE REFERENCES public.joint_account_applications(id) ON DELETE CASCADE,owner_user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,email text NOT NULL,invited_name text NOT NULL,token_hash text NOT NULL UNIQUE,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','expired','revoked')),expires_at timestamptz NOT NULL,accepted_user_id bigint REFERENCES public.users(id) ON DELETE SET NULL,accepted_at timestamptz,created_at timestamptz NOT NULL DEFAULT now())");
  await query("CREATE INDEX IF NOT EXISTS joint_account_coowned_invites_email_idx ON public.joint_account_coowned_invites(lower(email),status)");


 })().catch(error=>{jointAccountSchemaReady=null;throw error});
 return jointAccountSchemaReady;
}
app.get("/api/joint-account/applications",current,async(req,res,next)=>{
 try{await ensureJointAccountSchema();const rows=(await query("SELECT reference,holder_name,holder_email,status,review_note,created_at,request_type,requested_permissions FROM public.joint_account_applications WHERE owner_user_id=$1 ORDER BY created_at DESC LIMIT 20",[req.user.id])).rows;res.setHeader("Cache-Control","private, no-store");res.json({applications:rows.map(x=>({reference:x.reference,holderName:x.holder_name,holderEmail:x.holder_email,status:x.status,requestType:x.request_type||"delegated_access",requestedPermissions:x.requested_permissions||{},reviewNote:x.review_note,createdAt:x.created_at}))})}catch(error){next(error)}
});
app.post("/api/joint-account/applications",current,linkedAccountSendLimiter,async(req,res,next)=>{
 try{
  await ensureJointAccountSchema();
  const holderName=String(req.body?.holderName||"").trim().slice(0,80),holderEmail=String(req.body?.holderEmail||"").trim().toLowerCase(),holderAccount=String(req.body?.holderAccount||"").trim().toUpperCase(),relationship=String(req.body?.relationship||""),consent=req.body?.consent===true;
  const p=req.body?.permissions&&typeof req.body.permissions==="object"?req.body.permissions:{},limits=p.transferLimits&&typeof p.transferLimits==="object"?p.transferLimits:{};
  const canViewBalances=p.canViewBalances===true,canViewTransactions=p.canViewTransactions===true,canTransfer=p.canTransfer===true;
  let anyLimit=false;const savedLimits={};
  for(const currency of currencies){const v=limits[currency]||{},per=Number(v.perTransfer||0),daily=Number(v.dailyLimit||0);if(!Number.isFinite(per)||!Number.isFinite(daily)||per<0||daily<0||(per===0)!==(daily===0)||(per>0&&daily<per))return res.status(400).json({error:"Enter valid per-transfer and daily limits before submitting."});if(per>0)anyLimit=true;savedLimits[currency]={perTransferCents:cents(per),dailyLimitCents:cents(daily)}}
  if(holderName.length<2||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(holderEmail)||holderAccount.length<4||holderAccount.length>32||!["spouse","family","business_partner","other"].includes(relationship)||!consent)return res.status(400).json({error:"Complete the holder details and confirm their consent."});
  if(!canViewBalances&&!canViewTransactions&&!canTransfer)return res.status(400).json({error:"Enable at least one permitted access option before submitting."});
  if(canTransfer&&!anyLimit)return res.status(400).json({error:"Set a positive per-transfer and daily limit for at least one currency before enabling transfers."});
  const holder=(await query("SELECT id,name,email,account_no,status FROM public.users WHERE lower(email)=$1 AND upper(account_no)=$2 AND role='customer' LIMIT 1",[holderEmail,holderAccount])).rows[0];
  if(!holder)return res.status(404).json({error:"Delegated access is for an existing active DUTSTAR customer. Use Co-owned account to invite a new holder."});
  if(String(holder.id)===String(req.user.id)||String(holder.status||"").toLowerCase()!=="active"||holder.name.trim().toLowerCase()!==holderName.toLowerCase())return res.status(400).json({error:"The holder must be a different active customer and the name must match their account record."});
  const duplicate=await query("SELECT 1 FROM public.joint_account_applications WHERE owner_user_id=$1 AND lower(holder_email)=lower($2) AND status IN ('pending','under_review','approved') LIMIT 1",[req.user.id,holderEmail]);
  if(duplicate.rowCount)return res.status(409).json({error:"An active or pending request already exists for this holder."});
  const reference="JNT-"+crypto.randomBytes(5).toString("hex").toUpperCase(),saved={canViewBalances,canViewTransactions,canTransfer,transferLimits:savedLimits};
  await query("INSERT INTO public.joint_account_applications(reference,owner_user_id,holder_user_id,holder_name,holder_email,holder_account_no,relationship,request_type,requested_permissions) VALUES($1,$2,$3,$4,$5,$6,$7,'delegated_access',$8::jsonb)",[reference,req.user.id,holder.id,holderName,holderEmail,holderAccount,relationship,JSON.stringify(saved)]);
  await audit(req.user.id,"JOINT_DELEGATED_ACCESS_REQUEST_SUBMITTED",reference);
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Delegated access request received","Your request "+reference+" was submitted with the permissions you selected.","{}"]);
  res.status(201).json({ok:true,reference,message:"Delegated-access request submitted with the selected permissions."});
 }catch(error){next(error)}
});
app.post("/api/joint-account/co-owned/invitations",current,linkedAccountSendLimiter,async(req,res,next)=>{
 try{
  await ensureJointAccountSchema();
  if(!process.env.RESEND_API_KEY||!process.env.RESEND_FROM_EMAIL)return res.status(503).json({error:"Co-owned account invitations are unavailable because email delivery is not configured."});
  const holderName=String(req.body?.holderName||"").trim().slice(0,80),holderEmail=String(req.body?.holderEmail||"").trim().toLowerCase(),relationship=String(req.body?.relationship||""),consent=req.body?.consent===true;
  if(holderName.length<2||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(holderEmail)||!["spouse","family","business_partner","other"].includes(relationship)||!consent)return res.status(400).json({error:"Enter the co-owner's full name and email, select the relationship and confirm their consent."});
  if(holderEmail===String(req.user.email||"").toLowerCase())return res.status(400).json({error:"You cannot invite your own email as co-owner."});
  const existing=(await query("SELECT id,name,email,account_no,status FROM public.users WHERE lower(email)=$1 AND role='customer' LIMIT 1",[holderEmail])).rows[0];
  if(existing&&String(existing.status||"").toLowerCase()!=="active")return res.status(409).json({error:"The invited customer's existing account is not active."});
  if(existing&&String(existing.name||"").trim().toLowerCase()!==holderName.toLowerCase())return res.status(400).json({error:"The invited name must match the existing DUTSTAR profile."});
  const duplicate=await query("SELECT 1 FROM public.joint_account_applications WHERE owner_user_id=$1 AND lower(holder_email)=lower($2) AND status IN ('pending','under_review','approved') LIMIT 1",[req.user.id,holderEmail]);
  if(duplicate.rowCount)return res.status(409).json({error:"An active or pending joint request already exists for this email."});
  const reference="JNT-"+crypto.randomBytes(5).toString("hex").toUpperCase(),token=crypto.randomBytes(32).toString("hex"),hash=crypto.createHash("sha256").update(token).digest("hex");
  const appRow=(await query("INSERT INTO public.joint_account_applications(reference,owner_user_id,holder_user_id,holder_name,holder_email,holder_account_no,relationship,status,request_type,requested_permissions) VALUES($1,$2,$3,$4,$5,$6,$7,'pending','co_owned',$8::jsonb) RETURNING id",[reference,req.user.id,existing?.id||null,holderName,holderEmail,existing?.account_no||"PENDING-REGISTRATION",relationship,JSON.stringify({canViewBalances:true,canViewTransactions:true,canTransfer:false})])).rows[0];
  await query("INSERT INTO public.joint_account_coowned_invites(application_id,owner_user_id,email,invited_name,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '72 hours')",[appRow.id,req.user.id,holderEmail,holderName,hash]);
  const base=String(process.env.APP_URL||"https://dutstar.online").replace(/\/$/,""),url=base+"/?jointInvite="+encodeURIComponent(token);
  const escHtml=v=>String(v).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  const emailResponse=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+process.env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({from:process.env.RESEND_FROM_EMAIL,to:[holderEmail],subject:"DUTSTAR BANK co-owned account invitation",html:"<div style='font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172b45'><h2>DUTSTAR BANK · Co-owned account invitation</h2><p>Hello "+escHtml(holderName)+",</p><p>"+escHtml(req.user.name||"A DUTSTAR customer")+" has invited you to join a shared DUTSTAR BANK account as a co-owner.</p><p>Open the secure link to review the invitation and complete your registration. You will have your own sign-in and dedicated profile while sharing the joint account balance and account data.</p><p><a href='"+url+"' style='display:inline-block;padding:13px 20px;background:#123b62;color:#fff;text-decoration:none;border-radius:8px'>Review invitation & register</a></p><p>This link expires in 72 hours and is only for "+escHtml(holderEmail)+". Do not forward it.</p><p>If unexpected, ignore this email.</p><p>DUTSTAR BANK</p></div>"})});
  if(!emailResponse.ok){await query("DELETE FROM public.joint_account_applications WHERE id=$1",[appRow.id]);return res.status(502).json({error:"The invitation email could not be delivered. No co-owned request was created."})}
  await audit(req.user.id,"JOINT_COOWNED_INVITATION_SENT",reference);
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Co-owned invitation sent","An invitation was emailed to "+holderEmail+".","{}"]);
  res.status(201).json({ok:true,reference,message:"Co-owner invitation email sent. The link expires in 72 hours."});
 }catch(error){next(error)}
});
app.get("/api/joint-account/co-owned/invitations/:token",async(req,res,next)=>{
 try{await ensureJointAccountSchema();const token=String(req.params.token||"");if(!/^[a-f0-9]{64}$/i.test(token))return res.status(404).json({error:"Invitation link is invalid or expired."});const hash=crypto.createHash("sha256").update(token).digest("hex");const row=(await query("SELECT i.email,i.invited_name,i.expires_at,i.status,o.name AS owner_name,a.reference FROM public.joint_account_coowned_invites i JOIN public.users o ON o.id=i.owner_user_id JOIN public.joint_account_applications a ON a.id=i.application_id WHERE i.token_hash=$1",[hash])).rows[0];if(!row||row.status!=="pending"||new Date(row.expires_at)<new Date())return res.status(410).json({error:"This invitation is invalid, already used or expired. Ask the owner to send a new link."});res.setHeader("Cache-Control","no-store");res.json({email:row.email,invitedName:row.invited_name,ownerName:row.owner_name,reference:row.reference,expiresAt:row.expires_at})}catch(error){next(error)}
});
app.post("/api/joint-account/co-owned/complete",current,async(req,res,next)=>{
 try{
  await ensureJointAccountSchema();const token=String(req.body?.token||"");if(!/^[a-f0-9]{64}$/i.test(token))return res.status(400).json({error:"Invitation link is invalid."});const hash=crypto.createHash("sha256").update(token).digest("hex");
  const invite=(await query("SELECT i.*,a.id AS app_id,a.owner_user_id,a.reference,a.status AS application_status FROM public.joint_account_coowned_invites i JOIN public.joint_account_applications a ON a.id=i.application_id WHERE i.token_hash=$1",[hash])).rows[0];
  if(!invite||invite.status!=="pending"||invite.application_status==="declined"||new Date(invite.expires_at)<new Date())return res.status(410).json({error:"This invitation has expired, was declined or has already been used."});
  if(String(req.user.email||"").toLowerCase()!==String(invite.email).toLowerCase())return res.status(403).json({error:"Sign in or register with the exact email address the invitation was sent to."});
  if(String(req.user.name||"").trim().toLowerCase()!==String(invite.invited_name||"").trim().toLowerCase())return res.status(400).json({error:"Your registered full name must match the invited name. Ask the owner to correct the invitation if needed."});
  if(String(req.user.id)===String(invite.owner_user_id))return res.status(400).json({error:"The account owner cannot accept their own invitation."});
  const duplicate=(await query("SELECT 1 FROM public.joint_account_memberships WHERE application_id=$1",[invite.app_id])).rowCount;if(duplicate)return res.status(409).json({error:"This invitation has already been completed."});
  await query("UPDATE public.joint_account_applications SET status='approved',holder_user_id=$1,holder_name=$2,holder_account_no=(SELECT account_no FROM public.users WHERE id=$1),updated_at=now() WHERE id=$3",[req.user.id,req.user.name,invite.app_id]);
  const member=(await query("INSERT INTO public.joint_account_memberships(application_id,owner_user_id,holder_user_id,status,can_view_balances,can_view_transactions,can_transfer,request_type,accepted_at) VALUES($1,$2,$3,'active',true,true,false,'co_owned',now()) RETURNING id",[invite.app_id,invite.owner_user_id,req.user.id])).rows[0];
  await query("UPDATE public.joint_account_coowned_invites SET status='accepted',accepted_user_id=$1,accepted_at=now() WHERE id=$2 AND status='pending'",[req.user.id,invite.id]);
  const details=JSON.stringify({membershipId:String(member.id),jointAccountReference:invite.reference});
  await query("INSERT INTO public.customer_profiles(user_id,account_type,account_type_status,account_type_requested,account_type_details,account_type_updated_at,updated_at) VALUES($1,'joint','active',NULL,$2::jsonb,now(),now()) ON CONFLICT(user_id) DO UPDATE SET account_type='joint',account_type_status='active',account_type_requested=NULL,account_type_details=EXCLUDED.account_type_details,account_type_updated_at=now(),updated_at=now()",[req.user.id,details]);
  await query("INSERT INTO public.customer_profiles(user_id,account_type,account_type_status,account_type_requested,account_type_details,account_type_updated_at,updated_at) VALUES($1,'joint','active',NULL,$2::jsonb,now(),now()) ON CONFLICT(user_id) DO UPDATE SET account_type='joint',account_type_status='active',account_type_requested=NULL,account_type_details=EXCLUDED.account_type_details,account_type_updated_at=now(),updated_at=now()",[invite.owner_user_id,details]);
  await audit(req.user.id,"JOINT_COOWNED_ACCOUNT_ACCEPTED",invite.reference);await audit(invite.owner_user_id,"JOINT_COOWNED_ACCOUNT_CREATED",invite.reference);
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[invite.owner_user_id,"account","Co-owned account activated",req.user.name+" completed registration and joined your shared account.","{}"]);
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Joint account activated","Your co-owned account is now active with the inviting customer.","{}"]);
  res.json({ok:true,reference:invite.reference,message:"Registration complete. Your joint account is now active."});
 }catch(error){next(error)}
});
app.get("/api/admin/joint-account/applications",current,admin,async(req,res,next)=>{
 try{await ensureJointAccountSchema();const rows=(await query("SELECT j.*,o.name AS owner_name,o.email AS owner_email,o.account_no AS owner_account FROM public.joint_account_applications j JOIN public.users o ON o.id=j.owner_user_id WHERE j.request_type='delegated_access' ORDER BY j.created_at DESC LIMIT 250")).rows;res.json({applications:rows.map(x=>({id:x.id,reference:x.reference,ownerName:x.owner_name,ownerEmail:x.owner_email,ownerAccount:x.owner_account,holderName:x.holder_name,holderEmail:x.holder_email,holderAccount:x.holder_account_no,relationship:x.relationship,requestType:x.request_type||"delegated_access",requestedPermissions:x.requested_permissions||{},status:x.status,reviewNote:x.review_note,createdAt:x.created_at}))})}catch(error){next(error)}
});
app.post("/api/admin/joint-account/applications/:id/review",current,admin,async(req,res)=>{
 const id=Number(req.params.id),status=String(req.body?.status||""),note=String(req.body?.reviewNote||"").trim().slice(0,500);
 if(!Number.isSafeInteger(id)||id<1||!["under_review","approved","declined"].includes(status))return res.status(400).json({error:"Choose a valid review decision."});
 try{await ensureJointAccountSchema();const result=await query("UPDATE public.joint_account_applications SET status=$1,review_note=$2,reviewed_by=$3,reviewed_at=now(),updated_at=now() WHERE id=$4 AND request_type='delegated_access' AND status IN ('pending','under_review') RETURNING owner_user_id,reference",[status,note,req.user.id,id]);if(!result.rowCount)return res.status(409).json({error:"Application not found or already finalized."});await audit(req.user.id,"JOINT_ACCOUNT_APPLICATION_"+status.toUpperCase(),result.rows[0].reference);await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[result.rows[0].owner_user_id,"account","Joint account request updated","Your request "+result.rows[0].reference+" is now "+status.replaceAll("_"," ")+".","{}"]);if(status==="approved"){const appRow=(await query("SELECT id,holder_user_id,request_type,requested_permissions FROM public.joint_account_applications WHERE reference=$1",[result.rows[0].reference])).rows[0];if(appRow?.holder_user_id){const p=appRow.requested_permissions||{};await query("INSERT INTO public.joint_account_memberships(application_id,owner_user_id,holder_user_id,can_view_balances,can_view_transactions,can_transfer,transfer_limits,request_type) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT(application_id) DO UPDATE SET status=CASE WHEN public.joint_account_memberships.status='revoked' THEN 'pending' ELSE public.joint_account_memberships.status END,can_view_balances=EXCLUDED.can_view_balances,can_view_transactions=EXCLUDED.can_view_transactions,can_transfer=EXCLUDED.can_transfer,transfer_limits=EXCLUDED.transfer_limits,request_type=EXCLUDED.request_type,updated_at=now()",[appRow.id,result.rows[0].owner_user_id,appRow.holder_user_id,p.canViewBalances===true,p.canViewTransactions===true,p.canTransfer===true,JSON.stringify(p.transferLimits||{}),appRow.request_type||"delegated_access"]);await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[appRow.holder_user_id,"account","Joint account invitation","A DUTSTAR customer has invited you to become a joint holder. Review and accept or decline in Joint Account.","{}"]);}}res.json({ok:true,message:"Joint account application updated."})}catch(error){res.status(500).json({error:"Joint account application could not be updated."})}
});


app.get("/api/joint-account/invitations",current,async(req,res,next)=>{
 try{await ensureJointAccountSchema();const rows=(await query("SELECT m.id,m.owner_user_id,m.status,m.can_view_balances,m.can_view_transactions,m.can_transfer,m.request_type,m.created_at,a.reference,a.relationship,o.name AS owner_name,o.email AS owner_email,o.account_no AS owner_account FROM public.joint_account_memberships m JOIN public.joint_account_applications a ON a.id=m.application_id JOIN public.users o ON o.id=m.owner_user_id WHERE m.holder_user_id=$1 ORDER BY m.created_at DESC LIMIT 50",[req.user.id])).rows;res.setHeader("Cache-Control","private, no-store");res.json({invitations:rows.map(x=>({id:x.id,ownerId:x.owner_user_id,status:x.status,reference:x.reference,ownerName:x.owner_name,ownerEmail:x.owner_email,ownerAccount:x.owner_account,relationship:x.relationship,canViewBalances:x.can_view_balances,canViewTransactions:x.can_view_transactions,canTransfer:x.can_transfer,requestType:x.request_type||"delegated_access",createdAt:x.created_at}))})}catch(error){next(error)}
});
app.post("/api/joint-account/invitations/:id/respond",current,async(req,res,next)=>{
 const id=Number(req.params.id),decision=String(req.body?.decision||"");if(!Number.isSafeInteger(id)||id<1||!["accept","decline"].includes(decision))return res.status(400).json({error:"Choose accept or decline."});
 try{await ensureJointAccountSchema();const result=await query("UPDATE public.joint_account_memberships SET status=$1,accepted_at=CASE WHEN $1='active' THEN now() ELSE accepted_at END,revoked_at=CASE WHEN $1='revoked' THEN now() ELSE NULL END,updated_at=now() WHERE id=$2 AND holder_user_id=$3 AND status='pending' RETURNING owner_user_id,status",[decision==="accept"?"active":"revoked",id,req.user.id]);if(!result.rowCount)return res.status(409).json({error:"This invitation is no longer pending or does not belong to your account."});await audit(req.user.id,decision==="accept"?"JOINT_ACCOUNT_INVITATION_ACCEPTED":"JOINT_ACCOUNT_INVITATION_DECLINED","Membership "+id);await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[result.rows[0].owner_user_id,"account","Joint access invitation updated","The proposed joint holder has "+(decision==="accept"?"accepted":"declined")+" your invitation.","{}"]);res.json({ok:true,status:result.rows[0].status})}catch(error){next(error)}
});
app.get("/api/joint-account/members",current,async(req,res,next)=>{
 try{
  await ensureJointAccountSchema();
  const rows=(await query("SELECT m.id,m.status,m.request_type,m.can_view_balances,m.can_view_transactions,m.can_transfer,m.transfer_limits,m.accepted_at,m.created_at,u.name AS holder_name,u.email AS holder_email,u.account_no AS holder_account,a.reference FROM public.joint_account_memberships m JOIN public.users u ON u.id=m.holder_user_id JOIN public.joint_account_applications a ON a.id=m.application_id WHERE m.owner_user_id=$1 ORDER BY m.created_at DESC",[req.user.id])).rows;
  res.setHeader("Cache-Control","private, no-store");
  res.json({members:rows.map(x=>({id:x.id,status:x.status,requestType:x.request_type||"delegated_access",holderName:x.holder_name,holderEmail:x.holder_email,holderAccount:x.holder_account,reference:x.reference,canViewBalances:x.can_view_balances,canViewTransactions:x.can_view_transactions,canTransfer:x.can_transfer,transferLimits:Object.fromEntries(currencies.map(currency=>{const limit=(x.transfer_limits||{})[currency]||{};return [currency,{perTransfer:money(limit.perTransferCents||0),dailyLimit:money(limit.dailyLimitCents||0)}]})),acceptedAt:x.accepted_at,createdAt:x.created_at}))});
 }catch(error){next(error)}
});
app.patch("/api/joint-account/members/:id/permissions",current,async(req,res,next)=>{
 const id=Number(req.params.id),canViewBalances=req.body?.canViewBalances===true,canViewTransactions=req.body?.canViewTransactions===true,canTransfer=req.body?.canTransfer===true;
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid membership."});
 const input=req.body?.transferLimits&&typeof req.body.transferLimits==="object"?req.body.transferLimits:{},limits={};let enabledCurrency=false;
 for(const currency of currencies){
  const item=input[currency]||{},per=Number(item.perTransfer||0),daily=Number(item.dailyLimit||0);
  if(!Number.isFinite(per)||!Number.isFinite(daily)||per<0||daily<0||per>1000000000||daily>1000000000||(per===0)!==(daily===0)||(per>0&&daily<per))return res.status(400).json({error:"Enter valid per-transfer and daily limits for each currency. A daily limit must be at least the per-transfer limit."});
  if(per>0)enabledCurrency=true;
  limits[currency]={perTransferCents:cents(per),dailyLimitCents:cents(daily)};
 }
 if(canTransfer&&!enabledCurrency)return res.status(400).json({error:"Set at least one currency's transfer and daily limits before enabling transfers."});
 try{
  await ensureJointAccountSchema();
  const result=await query("UPDATE public.joint_account_memberships SET can_view_balances=CASE WHEN request_type='co_owned' THEN true ELSE $1 END,can_view_transactions=CASE WHEN request_type='co_owned' THEN true ELSE $2 END,can_transfer=$3,transfer_limits=$4::jsonb,updated_at=now() WHERE id=$5 AND owner_user_id=$6 AND status='active' RETURNING holder_user_id,can_transfer",[canViewBalances,canViewTransactions,canTransfer,JSON.stringify(limits),id,req.user.id]);
  if(!result.rowCount)return res.status(404).json({error:"Active joint holder not found."});
  await audit(req.user.id,"JOINT_ACCOUNT_PERMISSIONS_UPDATED","Membership "+id+"; transfers "+(canTransfer?"enabled with limits":"disabled"));
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[result.rows[0].holder_user_id,"security","Joint account permissions updated",canTransfer?"The account owner enabled limited outgoing transfers for your joint access. Per-currency limits apply.":"The account owner updated or disabled your joint account permissions.","{}"]);
  res.json({ok:true,canTransfer,transferLimits:limits});
 }catch(error){next(error)}
});
app.post("/api/joint-account/members/:id/revoke",current,async(req,res,next)=>{
 const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid membership."});
 try{await ensureJointAccountSchema();const result=await query("UPDATE public.joint_account_memberships SET status='revoked',revoked_at=now(),updated_at=now() WHERE id=$1 AND owner_user_id=$2 AND request_type='delegated_access' AND status IN ('pending','active') RETURNING holder_user_id",[id,req.user.id]);if(!result.rowCount)return res.status(404).json({error:"Joint holder not found or already revoked."});await audit(req.user.id,"JOINT_ACCOUNT_ACCESS_REVOKED","Membership "+id);await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[result.rows[0].holder_user_id,"security","Joint account access revoked","The account owner has revoked your joint account access.","{}"]);res.json({ok:true})}catch(error){next(error)}
});
app.get("/api/joint-account/shared/:ownerId/summary",current,async(req,res,next)=>{
 const ownerId=Number(req.params.ownerId);if(!Number.isSafeInteger(ownerId)||ownerId<1)return res.status(400).json({error:"Invalid account."});
 try{
  await ensureJointAccountSchema();
  const membership=(await query("SELECT can_view_balances,can_view_transactions,can_transfer,transfer_limits,request_type FROM public.joint_account_memberships WHERE owner_user_id=$1 AND holder_user_id=$2 AND status='active' LIMIT 1",[ownerId,req.user.id])).rows[0];
  if(!membership)return res.status(403).json({error:"You do not have active joint access to this account."});
  const owner=(await query("SELECT id,name,email,role,status,account_no FROM public.users WHERE id=$1 AND status='active'",[ownerId])).rows[0];
  if(!owner)return res.status(404).json({error:"Account not found."});
  const result={owner:publicUser(owner),requestType:membership.request_type||"delegated_access",canTransfer:membership.can_transfer,transferLimits:{}};
  for(const currency of currencies){const limit=(membership.transfer_limits||{})[currency]||{};result.transferLimits[currency]={perTransfer:money(limit.perTransferCents||0),dailyLimit:money(limit.dailyLimitCents||0)}}
  if(membership.can_view_balances)result.wallets=(await query("SELECT currency,balance_cents FROM public.wallets WHERE user_id=$1 ORDER BY currency",[ownerId])).rows.map(w=>({...w,balance:money(w.balance_cents)}));
  if(membership.can_view_transactions)result.transactions=(await query("SELECT id,reference,type,description,amount_cents,currency,status,created_at FROM public.transactions WHERE from_user_id=$1 OR to_user_id=$1 ORDER BY id DESC LIMIT 50",[ownerId])).rows.map(t=>({...t,amount:money(t.amount_cents)}));
  res.setHeader("Cache-Control","private, no-store");res.json(result);
 }catch(error){next(error)}
});
app.post("/api/joint-account/shared/:ownerId/transfer",current,linkedAccountSendLimiter,async(req,res)=>{
 const ownerId=Number(req.params.ownerId),account=String(req.body?.accountNo||"").trim(),currency=String(req.body?.currency||"").toUpperCase(),amount=req.body?.amount,description=String(req.body?.description||"").trim().slice(0,120);
 if(!Number.isSafeInteger(ownerId)||ownerId<1||!currencies.includes(currency)||!validAmount(amount)||!account)return res.status(400).json({error:"Enter a valid recipient account, currency and transfer amount."});
 const value=cents(amount),transactionRef=ref();let ownerName="";
 try{
  const dest=(await query("SELECT id,account_no,status FROM public.users WHERE account_no=$1 AND role='customer' LIMIT 1",[account])).rows[0];
  if(!dest||String(dest.status||"").toLowerCase()!=="active")return res.status(404).json({error:"Recipient account was not found or is inactive."});
  if(String(dest.id)===String(ownerId)||String(dest.id)===String(req.user.id))return res.status(400).json({error:"A joint holder cannot transfer to their own or the shared account."});
  await inTransaction(async client=>{
   const ownerActive=await client.query("SELECT id FROM public.users WHERE id=$1 AND status='active' AND role='customer'",[ownerId]);
   if(!ownerActive.rowCount)throw new Error("JOINT_TRANSFER_NOT_ALLOWED");
   const membership=(await client.query("SELECT can_transfer,transfer_limits FROM public.joint_account_memberships WHERE owner_user_id=$1 AND holder_user_id=$2 AND status='active' FOR UPDATE",[ownerId,req.user.id])).rows[0];
   if(!membership||!membership.can_transfer)throw new Error("JOINT_TRANSFER_NOT_ALLOWED");
   const limit=(membership.transfer_limits||{})[currency]||{},per=Number(limit.perTransferCents||0),daily=Number(limit.dailyLimitCents||0);
   if(!per||!daily||value>per)throw new Error("JOINT_TRANSFER_LIMIT");
   const spent=Number((await client.query("SELECT COALESCE(SUM(amount_cents),0)::bigint AS spent FROM public.transactions WHERE from_user_id=$1 AND created_by=$2 AND type='joint_account_transfer' AND currency=$3 AND status='completed' AND created_at>=date_trunc('day',now())",[ownerId,req.user.id,currency])).rows[0].spent||0);
   if(spent+value>daily)throw new Error("JOINT_DAILY_LIMIT");
   const source=(await client.query("SELECT * FROM public.wallets WHERE user_id=$1 AND currency=$2 FOR UPDATE",[ownerId,currency])).rows[0];
   const target=(await client.query("SELECT * FROM public.wallets WHERE user_id=$1 AND currency=$2 FOR UPDATE",[dest.id,currency])).rows[0];
   if(!source||!target||Number(source.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
   const debit=await client.query("UPDATE public.wallets SET balance_cents=balance_cents-$1 WHERE id=$2 AND balance_cents >= $1",[value,source.id]);
   if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
   await client.query("UPDATE public.wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,target.id]);
   await insertTransaction(client,{reference:transactionRef,from_user_id:ownerId,to_user_id:dest.id,currency,amount_cents:value,type:"joint_account_transfer",status:"completed",description:description||"Joint account transfer",created_by:req.user.id});
   await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)",[req.user.id,"JOINT_ACCOUNT_TRANSFER",currency+" "+money(value)+" from shared account "+ownerId+" to "+dest.account_no]);
  });
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[ownerId,"security","Joint account transfer sent",currency+" "+money(value)+" was sent from your account by an authorised joint holder. Reference: "+transactionRef,"{}"]).catch(error=>console.error("Joint transfer notification failed:",error.message));
  res.json({ok:true,reference:transactionRef,message:"Joint account transfer completed."});
 }catch(error){
  if(error.message==="JOINT_TRANSFER_NOT_ALLOWED")return res.status(403).json({error:"Outgoing transfers are not enabled for your joint access."});
  if(error.message==="JOINT_TRANSFER_LIMIT")return res.status(400).json({error:"This transfer exceeds the per-transfer limit for the selected currency."});
  if(error.message==="JOINT_DAILY_LIMIT")return res.status(400).json({error:"This transfer would exceed your daily joint-account limit for the selected currency."});
  if(error.message==="INSUFFICIENT_BALANCE")return res.status(400).json({error:"The shared account has insufficient available balance."});
  console.error("Joint account transfer failed:",error.message);res.status(500).json({error:"The joint account transfer could not be completed."});
 }
});

app.get("/api/dashboard", current, async (req, res, next) => {
  try {
    const walletRows = (await query("SELECT currency,balance_cents FROM public.wallets WHERE user_id=$1 ORDER BY currency", [req.user.id])).rows;
    const transactions = (await query(
      "SELECT t.*,fu.name AS from_name,tu.name AS to_name FROM public.transactions t LEFT JOIN public.users fu ON fu.id=t.from_user_id LEFT JOIN public.users tu ON tu.id=t.to_user_id WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 12",
      [req.user.id]
    )).rows;
    res.json({
      user: publicUser(req.user),
      wallets: walletRows.map(w => ({ ...w, balance: money(w.balance_cents) })),
      transactions: transactions.map(t => ({ ...t, amount: money(t.amount_cents) }))
    });
  } catch (error) { next(error); }
});
app.get("/api/budgets",current,async(req,res,next)=>{
 try{
  await ensureBudgetLoanSchema();
  const currency=String(req.query.currency||"USD").toUpperCase(),month=String(req.query.month||new Date().toISOString().slice(0,7));
  if(!currencies.includes(currency)||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:"Choose a valid wallet currency and budget month."});
  const start=month+"-01";
  const budget=(await query("SELECT total_limit_cents,category_limits,budget_month FROM public.customer_budgets WHERE user_id=$1 AND currency=$2 AND budget_month=$3::date",[req.user.id,currency,start])).rows[0];
  const rows=(await query("SELECT type,SUM(amount_cents) AS amount_cents FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND status='completed' AND created_at >= $3::date AND created_at < ($3::date + INTERVAL '1 month') GROUP BY type",[req.user.id,currency,start])).rows;
  const categories={};for(const row of rows){const raw=String(row.type||"").toLowerCase();let name="Other expenses";if(/bill|electric|water|internet|cable|utility/.test(raw))name="Bills & utilities";else if(/transfer|remit|send/.test(raw))name="Transfers";else if(/purchase|card|payment/.test(raw))name="Payments";else if(/fee|charge/.test(raw))name="Fees";categories[name]=(categories[name]||0)+Number(row.amount_cents||0)}
  const spent=Object.values(categories).reduce((sum,v)=>sum+v,0);
  res.json({currency,month,budget:budget?{totalLimit:money(budget.total_limit_cents),categoryLimits:Object.fromEntries(Object.entries(budget.category_limits||{}).map(([k,v])=>[k,Number(v)/100]))}:null,spent:money(spent),categories:Object.fromEntries(Object.entries(categories).map(([k,v])=>[k,money(v)]))});
 }catch(error){next(error)}
});
app.put("/api/budgets",current,async(req,res,next)=>{
 try{
  await ensureBudgetLoanSchema();
  const currency=String(req.body.currency||"").toUpperCase(),month=String(req.body.month||""),total=Number(req.body.totalLimit),limits=req.body.categoryLimits&&typeof req.body.categoryLimits==="object"?req.body.categoryLimits:{};
  if(!currencies.includes(currency)||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||!Number.isFinite(total)||total<=0||total>1000000000||Math.round(total*100)!==total*100)return res.status(400).json({error:"Enter a valid currency, month and monthly budget."});
  const allowed=["Bills & utilities","Transfers","Payments","Fees","Other expenses"],clean={};
  for(const key of allowed){if(limits[key]===undefined||limits[key]===null||limits[key]==="")continue;const value=Number(limits[key]);if(!Number.isFinite(value)||value<0||value>1000000000||Math.round(value*100)!==value*100)return res.status(400).json({error:"Enter valid category limits using up to two decimal places."});clean[key]=Math.round(value*100)}
  await query("INSERT INTO public.customer_budgets(user_id,currency,budget_month,total_limit_cents,category_limits,updated_at) VALUES($1,$2,$3::date,$4,$5::jsonb,now()) ON CONFLICT(user_id,currency,budget_month) DO UPDATE SET total_limit_cents=EXCLUDED.total_limit_cents,category_limits=EXCLUDED.category_limits,updated_at=now()",[req.user.id,currency,month+"-01",Math.round(total*100),JSON.stringify(clean)]);
  await audit(req.user.id,"CUSTOMER_BUDGET_UPDATED",currency+" "+month+" monthly budget updated.");
  res.json({ok:true,message:"Monthly budget saved."});
 }catch(error){next(error)}
});
app.get("/api/loan-applications",current,async(req,res,next)=>{
 try{await ensureBudgetLoanSchema();const rows=(await query("SELECT id,reference,currency,requested_amount_cents,monthly_income_cents,purpose,term_months,employment_status,notes,status,review_note,created_at,reviewed_at FROM public.loan_applications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",[req.user.id])).rows;res.json({applications:rows.map(x=>({id:x.id,reference:x.reference,currency:x.currency,amount:money(x.requested_amount_cents),monthlyIncome:money(x.monthly_income_cents),purpose:x.purpose,purposeLabel:String(x.purpose).replaceAll("_"," ").replace(/\b\w/g,c=>c.toUpperCase()),termMonths:x.term_months,employmentStatus:x.employment_status,notes:x.notes,status:x.status,reviewNote:x.review_note,createdAt:x.created_at,reviewedAt:x.reviewed_at}))})}catch(error){next(error)}
});
app.post("/api/loan-applications",current,async(req,res)=>{
 try{
  await ensureBudgetLoanSchema();
  const currency=String(req.body.currency||"").toUpperCase(),amount=Number(req.body.amount),income=Number(req.body.monthlyIncome),purpose=String(req.body.purpose||""),term=Number(req.body.termMonths),employment=String(req.body.employmentStatus||""),notes=String(req.body.notes||"").trim().slice(0,500);
  if(!currencies.includes(currency)||!validAmount(amount)||amount>1000000||!Number.isFinite(income)||income<0||income>100000000||Math.round(income*100)!==income*100||!["personal","education","medical","business","home","emergency","other"].includes(purpose)||!Number.isInteger(term)||term<1||term>60||!["employed","self_employed","business_owner","student","unemployed","other"].includes(employment))return res.status(400).json({error:"Review the loan amount, currency, purpose, term and income details."});
  const reference="LN-"+ref();
  const result=await query("INSERT INTO public.loan_applications(reference,user_id,currency,requested_amount_cents,monthly_income_cents,purpose,term_months,employment_status,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,reference,created_at",[reference,req.user.id,currency,cents(amount),cents(income),purpose,term,employment,notes]);
  await audit(req.user.id,"LOAN_APPLICATION_SUBMITTED",reference+" · "+currency+" "+money(cents(amount)));
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Loan application received","Your internal loan application "+reference+" has been submitted for review.","{}"]);
  res.status(201).json({ok:true,reference:result.rows[0].reference,message:"Application submitted for internal review."});
 }catch(error){if(error.code==="23505")return res.status(409).json({error:"An application with this reference already exists. Please submit again."});res.status(500).json({error:"Loan application could not be submitted."})}
});
app.get("/api/admin/loan-applications",current,admin,async(req,res,next)=>{
 try{await ensureBudgetLoanSchema();const rows=(await query("SELECT l.*,u.name AS customer_name,u.email AS customer_email,u.account_no FROM public.loan_applications l JOIN public.users u ON u.id=l.user_id ORDER BY l.created_at DESC LIMIT 250")).rows;res.json({applications:rows.map(x=>({id:x.id,reference:x.reference,customerName:x.customer_name,customerEmail:x.customer_email,accountNo:x.account_no,currency:x.currency,amount:money(x.requested_amount_cents),monthlyIncome:money(x.monthly_income_cents),purpose:x.purpose,purposeLabel:String(x.purpose).replaceAll("_"," ").replace(/\b\w/g,c=>c.toUpperCase()),termMonths:x.term_months,employmentStatus:x.employment_status,notes:x.notes,status:x.status,reviewNote:x.review_note,createdAt:x.created_at}))})}catch(error){next(error)}
});
app.post("/api/admin/loan-applications/:id/review",current,admin,async(req,res)=>{
 const id=Number(req.params.id),status=String(req.body.status||""),note=String(req.body.reviewNote||"").trim().slice(0,240);
 if(!Number.isSafeInteger(id)||id<1||!["under_review","approved","declined"].includes(status))return res.status(400).json({error:"Choose a valid application decision."});
 try{
  await ensureBudgetLoanSchema();
  const application=(await query("SELECT * FROM public.loan_applications WHERE id=$1",[id])).rows[0];
  if(!application)return res.status(404).json({error:"Loan application not found."});
  if(!["pending","under_review"].includes(application.status))return res.status(409).json({error:"This application has already received a final decision."});
  const result=await query("UPDATE public.loan_applications SET status=$1,review_note=$2,reviewed_by=$3,reviewed_at=now(),updated_at=now() WHERE id=$4 AND status IN ('pending','under_review') RETURNING user_id,reference",[status,note,req.user.id,id]);
  if(!result.rowCount)return res.status(409).json({error:"The application was updated by another administrator. Refresh and try again."});
  await audit(req.user.id,"LOAN_APPLICATION_"+status.toUpperCase(),result.rows[0].reference+" · "+note);
  await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[result.rows[0].user_id,"account","Loan application updated","Your internal loan application "+result.rows[0].reference+" status is now "+status.replaceAll("_"," ")+".",JSON.stringify({reference:result.rows[0].reference,status})]);
  res.json({ok:true,message:"Loan application decision recorded."});
 }catch(error){res.status(500).json({error:"Loan application could not be updated."})}
});

app.post("/api/transfer", current, async (req, res) => {
  const account = String(req.body.accountNo || "").trim();
  const currency = String(req.body.currency || "").toUpperCase();
  const amount = req.body.amount;
  const description = String(req.body.description || "").trim().slice(0, 120);
  if (!currencies.includes(currency) || !validAmount(amount)) return res.status(400).json({ error: "Choose a supported wallet and enter a valid amount." });
  try {
    const destResult = await query("SELECT * FROM public.users WHERE account_no=$1 AND status='active'", [account]);
    const dest = destResult.rows[0];
    if (!dest) return res.status(404).json({ error: "Recipient account was not found or is inactive." });
    if (dest.id === req.user.id) return res.status(400).json({ error: "You cannot transfer to your own account." });
    const value = cents(amount);
    const transactionRef = ref();
    await inTransaction(async client => {
      const source = await getWallet(req.user.id, currency, client);
      const target = await getWallet(dest.id, currency, client);
      if (!source || !target || source.balance_cents < value) throw new Error("INSUFFICIENT_BALANCE");
      const debit = await client.query("UPDATE public.wallets SET balance_cents=balance_cents-$1 WHERE id=$2 AND balance_cents >= $1", [value, source.id]);
      if (debit.rowCount !== 1) throw new Error("INSUFFICIENT_BALANCE");
      await client.query("UPDATE public.wallets SET balance_cents=balance_cents+$1 WHERE id=$2", [value, target.id]);
      await insertTransaction(client, {
        reference: transactionRef, from_user_id: req.user.id, to_user_id: dest.id,
        currency, amount_cents: value, type: "internal_transfer", status: "completed",
        description: description || "Internal wallet transfer", created_by: req.user.id
      });
      await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [req.user.id, "INTERNAL_TRANSFER", currency + " " + money(value) + " to " + dest.account_no]);
    });
    res.json({ ok: true, message: "Transfer recorded in your DUTSTAR account.", reference: transactionRef });
  } catch (error) {
    if (error.message === "INSUFFICIENT_BALANCE") return res.status(400).json({ error: "Insufficient available balance." });
    res.status(500).json({ error: "Transfer could not be completed." });
  }
});
app.get("/api/transactions", current, async (req, res, next) => {
  try {
    const rows = (await query(
      "SELECT t.*,fu.name AS from_name,tu.name AS to_name FROM public.transactions t LEFT JOIN public.users fu ON fu.id=t.from_user_id LEFT JOIN public.users tu ON tu.id=t.to_user_id WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 200",
      [req.user.id]
    )).rows;
    res.json(rows.map(t => ({ ...t, amount: money(t.amount_cents) })));
  } catch (error) { next(error); }
});
app.get("/api/vault", current, async (req, res, next) => {
  try {
    const wallets = (await query("SELECT currency,balance_cents FROM public.wallets WHERE user_id=$1", [req.user.id])).rows.map(w => ({ ...w, balance: money(w.balance_cents) }));
    res.json({ wallets, accountNo: req.user.account_no, security: { passwordChangeAvailable: true, transactionPinConfigured: false, transferLimit: "Not configured" }, note: "Vault settings are customer-controlled. Sensitive credentials are never shown to administrators." });
  } catch (error) { next(error); }
});
app.post("/api/security/send-code", current, async (req,res) => {
 const type=String(req.body.type||"");
 if(!["pin","password"].includes(type))return res.status(400).json({error:"Choose a valid security setting."});
 try{
  if(type==="pin"){
   const currentPin=String(req.body.currentPin||"").trim(),newPin=String(req.body.newPin||"").trim();
   if(!/^\d{4}$/.test(newPin))return res.status(400).json({error:"New transaction PIN must contain exactly four digits."});
   const stored=(await query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
   if(stored?.transaction_pin_hash){if(!/^\d{4}$/.test(currentPin)||!await bcrypt.compare(currentPin,stored.transaction_pin_hash))return res.status(400).json({error:"Current transaction PIN is incorrect."});}
   else if(currentPin)return res.status(400).json({error:"No current transaction PIN is configured. Leave the current PIN blank for first-time setup."});
  }
  if(AUTH_PROVIDER==="neon"){
   await neonAuth.sendVerificationOtp({email:req.user.email,type:type==="password"?"forget-password":"email-verification"});
   return res.json({ok:true,message:"A six-digit verification code was sent to your account email."});
  }
  const result=await req.supabaseUser.auth.reauthenticate();
  if(result.error)return res.status(400).json({error:result.error.message});
  res.json({ok:true,message:"A six-digit verification code was sent to your account email."});
 }catch(error){res.status(400).json({error:error.message||"Could not send verification code."});}
});
app.post("/api/security/change", current, async (req,res) => {
 const type=String(req.body.type||""),token=String(req.body.token||"").trim();
 const currentPassword=String(req.body.currentPassword||""),currentPin=String(req.body.currentPin||"").trim();
 const pin=String(req.body.pin||"").trim(),newPassword=String(req.body.newPassword||"");
 if(!/^\d{6,8}$/.test(token))return res.status(400).json({error:"Enter the complete email verification code."});
 if(!["pin","password"].includes(type))return res.status(400).json({error:"Invalid security update."});
 if(type==="pin"&&!/^\d{4}$/.test(pin))return res.status(400).json({error:"Transaction PIN must contain exactly four digits."});
 if(type==="password"&&(newPassword.length<8||newPassword.length>72))return res.status(400).json({error:"New password must contain 8–72 characters."});
 try{
  if(AUTH_PROVIDER==="neon"){
   const stored=(await query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
   if(type==="pin"){
    if(!/^\d{4}$/.test(pin))return res.status(400).json({error:"Transaction PIN must contain exactly four digits."});
    if(stored?.transaction_pin_hash){if(!/^\d{4}$/.test(currentPin)||!await bcrypt.compare(currentPin,stored.transaction_pin_hash))return res.status(400).json({error:"Current transaction PIN is incorrect."});}
    else if(currentPin)return res.status(400).json({error:"No current transaction PIN is configured. Leave the current PIN blank for first-time setup."});
    const checked=await neonAuth.checkVerificationOtp({email:req.user.email,otp:token,type:"email-verification"});
    if(!checked.data || checked.data.success!==true)return res.status(400).json({error:"The email verification code is invalid or expired. Request a new code."});
    const hash=await bcrypt.hash(pin,12);
    await query("INSERT INTO public.vault_credentials(user_id,transaction_pin_hash) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET transaction_pin_hash=EXCLUDED.transaction_pin_hash,updated_at=now()",[req.user.id,hash]);
    await audit(req.user.id,"TRANSACTION_PIN_UPDATED","Customer verified email and updated transaction PIN through Neon Auth.");
    await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"security","Transaction PIN changed","Your transaction PIN was successfully updated.","{}"]);
    return res.json({ok:true,message:"Transaction PIN updated successfully."});
   }
   if(!currentPassword||currentPassword.length>72)return res.status(400).json({error:"Enter your current account password."});
   try { await neonAuth.signInEmail({email:req.user.email,password:currentPassword}); }
   catch { return res.status(400).json({error:"Current account password is incorrect."}); }
   await neonAuth.resetPasswordWithOtp({email:req.user.email,otp:token,password:newPassword});
   await neonSessionManager.signInAfterPasswordReset(req,{email:req.user.email,password:newPassword});
   await audit(req.user.id,"PASSWORD_CHANGED","Customer verified email and updated account password through Neon Auth; other device sessions were retained and this session was renewed.");
   await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"security","Account password changed","Your DUTSTAR sign-in password was updated. Other active sessions on other devices remain signed in.","{}"]);
   return res.json({ok:true,message:"Account password updated successfully. Other active sessions remain signed in; this device remains signed in."});
  }  if(type==="pin"){
   const stored=(await query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
   if(stored?.transaction_pin_hash){if(!/^\d{4}$/.test(currentPin)||!await bcrypt.compare(currentPin,stored.transaction_pin_hash))return res.status(400).json({error:"Current transaction PIN is incorrect."});}
   else if(currentPin)return res.status(400).json({error:"No current transaction PIN is configured. Leave the current PIN blank for first-time setup."});
   const verified=await req.supabaseUser.auth.updateUser({data:{transaction_pin_updated_at:new Date().toISOString()},nonce:token});
   if(verified.error)return res.status(400).json({error:verified.error.message});
   const hash=await bcrypt.hash(pin,12);
   await query("INSERT INTO public.vault_credentials(user_id,transaction_pin_hash) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET transaction_pin_hash=EXCLUDED.transaction_pin_hash,updated_at=now()",[req.user.id,hash]);
   await audit(req.user.id,"TRANSACTION_PIN_UPDATED","Customer verified email and updated transaction PIN.");
   await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"security","Transaction PIN changed","Your transaction PIN was successfully updated.","{}"]);
  }else{
   if(!currentPassword||currentPassword.length>72)return res.status(400).json({error:"Enter your current account password."});
   const result=await req.supabaseUser.auth.updateUser({password:newPassword,current_password:currentPassword,nonce:token});
   if(result.error)return res.status(400).json({error:result.error.message});
   await audit(req.user.id,"PASSWORD_CHANGED","Customer verified email and updated account password.");
   await query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"security","Account password changed","Your DUTSTAR sign-in password was successfully updated.","{}"]);
  }
  res.json({ok:true,message:type==="pin"?"Transaction PIN updated successfully.":"Account password updated successfully."});
 }catch(error){res.status(400).json({error:error.message||"Security update failed."});}
});
app.post("/api/change-password", current, async (req,res) => res.status(410).json({error:"Use the email-verified security settings flow to change your password."}));

app.get("/api/admin/overview", current, admin, async (req, res, next) => {
  try {
    const users = Number((await query("SELECT COUNT(*) AS n FROM public.users WHERE role='customer'")).rows[0].n);
    const transactions = Number((await query("SELECT COUNT(*) AS n FROM public.transactions")).rows[0].n);
    const wallets = (await query("SELECT currency,SUM(balance_cents) AS total FROM public.wallets GROUP BY currency")).rows.map(w => ({ ...w, total: money(w.total || 0) }));
    const recent = (await query("SELECT t.*,fu.name AS from_name,tu.name AS to_name FROM public.transactions t LEFT JOIN public.users fu ON fu.id=t.from_user_id LEFT JOIN public.users tu ON tu.id=t.to_user_id ORDER BY t.id DESC LIMIT 20")).rows;
    res.json({ users, transactions, wallets, recent: recent.map(t => ({ ...t, amount: money(t.amount_cents) })) });
  } catch (error) { next(error); }
});
app.get("/api/admin/users", current, admin, async (req, res, next) => {
  try {
    res.json((await query("SELECT id,name,email,role,status,account_no,created_at FROM public.users ORDER BY id DESC")).rows);
  } catch (error) { next(error); }
});

const adminOperationsPinLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
async function ensureAdminOperationsPinSchema() {
  await query("CREATE TABLE IF NOT EXISTS public.admin_operations_security (security_key text PRIMARY KEY DEFAULT 'global', pin_hash text NOT NULL, updated_by bigint REFERENCES public.users(id) ON DELETE SET NULL, updated_at timestamptz NOT NULL DEFAULT now())");
}
app.put("/api/admin/operations-pin", current, superAdmin, adminOperationsPinLimiter, async (req, res) => {
  try {
    const nextPin = String(req.body.pin || "").trim();
    const currentPin = String(req.body.currentPin || "").trim();
    if (!/^\d{6,12}$/.test(nextPin)) return res.status(400).json({ error: "Operations PIN must contain 6–12 digits." });
    await ensureAdminOperationsPinSchema();
    const existing = (await query("SELECT pin_hash FROM public.admin_operations_security WHERE security_key='global'")).rows[0];
    if (existing && (!/^\d{6,12}$/.test(currentPin) || !(await bcrypt.compare(currentPin, existing.pin_hash)))) {
      return res.status(401).json({ error: "Enter the current Admin Operations PIN to change it." });
    }
    const pinHash = await bcrypt.hash(nextPin, 12);
    await query("INSERT INTO public.admin_operations_security(security_key,pin_hash,updated_by,updated_at) VALUES('global',$1,$2,now()) ON CONFLICT(security_key) DO UPDATE SET pin_hash=EXCLUDED.pin_hash,updated_by=EXCLUDED.updated_by,updated_at=now()", [pinHash, req.user.id]);
    await audit(req.user.id, existing ? "ADMIN_OPERATIONS_PIN_CHANGED" : "ADMIN_OPERATIONS_PIN_CREATED", "Super Admin configured the Admin Operations confirmation PIN.");
    return res.json({ ok: true, message: existing ? "Admin Operations PIN updated." : "Admin Operations PIN configured." });
  } catch (error) {
    console.error("Admin Operations PIN setup failed:", error.message);
    return res.status(500).json({ error: "Admin Operations PIN could not be saved." });
  }
});
const adminDeleteLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
app.delete("/api/admin/users/:id", current, superAdmin, adminDeleteLimiter, async (req, res) => {
  try {
    await ensureAdminOperationsPinSchema();
    const pin = String(req.body && req.body.operationsPin || "").trim();
    const configured = (await query("SELECT pin_hash FROM public.admin_operations_security WHERE security_key='global'")).rows[0];
    if (!configured) return res.status(428).json({ error: "Admin Operations PIN has not been configured. Set it in Admin Settings before deleting customers." });
    if (!/^\d{6,12}$/.test(pin) || !(await bcrypt.compare(pin, configured.pin_hash))) {
      await audit(req.user.id, "ADMIN_OPERATIONS_PIN_FAILED", "Failed Admin Operations PIN confirmation for a customer deletion.");
      return res.status(401).json({ error: "Incorrect Admin Operations PIN. No customer account was deleted." });
    }
  } catch (error) {
    console.error("Admin Operations PIN verification failed:", error.message);
    return res.status(500).json({ error: "Admin Operations PIN verification is unavailable. No customer account was deleted." });
  }
  const id = String(req.params.id || "");
  if (!/^\d{1,18}$/.test(id)) return res.status(400).json({ error: "Invalid customer account." });

  // No schema preflight; perform cleanup directly in the deletion transaction.
  let target;
  try {
    target = await inTransaction(async client => {
      const found = await client.query("SELECT id,name,email,role,status,auth_user_id,account_no FROM public.users WHERE id=$1 FOR UPDATE", [id]);
      const user = found.rows[0];
      // Treat an already-removed customer as a successful, idempotent deletion.
      if (!user) return null;
      if (user.role !== "customer") throw Object.assign(new Error("Only customer accounts can be permanently deleted."), { status: 403 });
      if (Number(user.id) === Number(req.user.id)) throw Object.assign(new Error("You cannot delete your own signed-in account."), { status: 409 });
      await client.query("UPDATE public.users SET status='restricted' WHERE id=$1", [id]);
      return user;
    });
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message || "Customer account could not be prepared for deletion." });
  }
  if (!target) return res.json({ ok: true, message: "Customer account and linked records are already absent.", deleted: { customer: 0, transactions: 0, wallets: 0, authenticationIdentity: 0 } });

  try {
    if (target.auth_user_id) {
      if (AUTH_PROVIDER === "neon") {
        // Attempt Auth deletion directly. A missing identity is already in the desired state.
        if (!neonAuth || typeof neonAuth.adminRemoveUser !== "function") throw Object.assign(new Error("Neon Auth account deletion is not configured."), { status: 503 });
        const cookies = req.session && Array.isArray(req.session.neonAuthCookies) ? req.session.neonAuthCookies : [];
        if (!cookies.length) throw Object.assign(new Error("Your administrator authentication session is not available. Sign in again and retry."), { status: 401 });
        try {
          await neonAuth.adminRemoveUser(cookies, { userId: String(target.auth_user_id) });
        } catch (removeError) {
          const authMessage = String(removeError && (removeError.message || removeError.error && removeError.error.message) || removeError || "");
          const authStatus = Number(removeError && (removeError.status || removeError.statusCode || removeError.response && removeError.response.status));
          const authCode = String(removeError && (removeError.code || removeError.errorCode) || "");
          const identityMissing = authStatus === 404 || /user.{0,12}not.{0,12}found|identity.{0,12}not.{0,12}found|does not exist|no such user/i.test(authMessage + " " + authCode);
          if (!identityMissing) throw removeError;
          console.warn("Neon Auth identity already absent; continuing database cleanup:", target.auth_user_id);
        }
      } else {
        if (!supabaseAdmin) throw Object.assign(new Error("Authentication account deletion is not configured."), { status: 503 });
        const removed = await supabaseAdmin.auth.admin.deleteUser(String(target.auth_user_id));
        if (removed.error) throw removed.error;
      }
    }
  } catch (error) {
    await query("UPDATE public.users SET status=$1 WHERE id=$2 AND status='restricted'", [target.status, id]).catch(() => {});
    const status = Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 502;
    console.error("Customer authentication deletion failed:", error.message);
    return res.status(status).json({ error: error.message || "The customer's sign-in identity could not be deleted. The customer record was preserved." });
  }

  try {
    const deleted = await inTransaction(async client => {
      const locked = await client.query("SELECT id,email,role,auth_user_id FROM public.users WHERE id=$1 FOR UPDATE", [id]);
      const user = locked.rows[0];
      if (!user || user.role !== "customer" || String(user.auth_user_id || "") !== String(target.auth_user_id || "")) {
        throw new Error("Customer record changed during deletion. Review the account before retrying.");
      }

      const walletRows = await client.query("SELECT id FROM public.wallets WHERE user_id=$1", [id]);
      const walletIds = walletRows.rows.map(row => row.id);
      const transactionRows = await client.query(
        "SELECT id FROM public.transactions WHERE from_user_id=$1 OR to_user_id=$1",
        [id]
      );
      const transactionIds = transactionRows.rows.map(row => row.id);

      await client.query("UPDATE public.admin_mailbox_messages SET created_by=NULL WHERE created_by=$1", [id]);
      await client.query("DELETE FROM public.admin_restrictions WHERE created_by=$1 OR user_id=$1", [id]);
      await client.query("UPDATE public.admin_restrictions SET removed_by=NULL WHERE removed_by=$1", [id]);
      await client.query("UPDATE public.admin_settings SET updated_by=NULL WHERE updated_by=$1", [id]);
      // Clear optional administrator attribution before removing a customer identity.
      await client.query("UPDATE public.admin_app_settings SET updated_by=NULL WHERE updated_by=$1", [id]).catch(error => {
        if (error.code !== "42P01" && error.code !== "42703") throw error;
      });
      // Permanently erase audit events attributed to the deleted customer. The separate deletion event below remains attributed to the administrator who performed the action.
      await client.query("DELETE FROM public.audit_logs WHERE actor_id=$1", [id]);
      await client.query("UPDATE public.international_transfer_requests SET reviewed_by=NULL WHERE reviewed_by=$1", [id]);
      await client.query("UPDATE public.ledger_requests SET reviewed_by=NULL WHERE reviewed_by=$1", [id]);
      await client.query("UPDATE public.loan_applications SET reviewed_by=NULL WHERE reviewed_by=$1", [id]);
      await client.query("UPDATE public.loan_applications SET reviewed_by=NULL WHERE reviewed_by=$1", [id]);
      await client.query("UPDATE public.support_conversations SET assigned_to=NULL WHERE assigned_to=$1", [id]);
      await client.query("UPDATE public.support_messages SET sender_id=NULL WHERE sender_id=$1", [id]);
      await client.query("UPDATE public.transaction_status_history SET changed_by=NULL WHERE changed_by=$1", [id]);
      await client.query("UPDATE public.transactions SET created_by=NULL WHERE created_by=$1 AND from_user_id IS DISTINCT FROM $1 AND to_user_id IS DISTINCT FROM $1", [id]);
      await client.query("DELETE FROM public.vault_access_grants WHERE granted_by=$1 OR user_id=$1", [id]);
      await client.query("UPDATE public.vault_mode_subscriptions SET granted_by=NULL WHERE granted_by=$1", [id]);
      await client.query("UPDATE public.wallet_controls SET updated_by=NULL WHERE updated_by=$1", [id]);

      if (transactionIds.length) {
        await client.query("DELETE FROM public.ledger_postings WHERE transaction_id = ANY($1::bigint[])", [transactionIds]);
        await client.query("DELETE FROM public.transaction_notes WHERE transaction_id = ANY($1::bigint[])", [transactionIds]);
        await client.query("DELETE FROM public.transaction_status_history WHERE transaction_id = ANY($1::bigint[])", [transactionIds]);
        await client.query("DELETE FROM public.ledger_requests WHERE transaction_id = ANY($1::bigint[])", [transactionIds]);
        await client.query("DELETE FROM public.transactions WHERE id = ANY($1::bigint[])", [transactionIds]);
      }
      if (walletIds.length) {
        await client.query("DELETE FROM public.finance_entries WHERE wallet_id = ANY($1::bigint[])", [walletIds]);
        await client.query("DELETE FROM public.ledger_postings WHERE wallet_id = ANY($1::bigint[])", [walletIds]);
        await client.query("DELETE FROM public.wallet_controls WHERE wallet_id = ANY($1::bigint[])", [walletIds]);
      }

      await client.query("DELETE FROM public.international_transfer_requests WHERE user_id=$1", [id]);
      await client.query("DELETE FROM public.ledger_requests WHERE user_id=$1", [id]);
      // Remove account-linked entries too, including any legacy rows whose user_id is stale.
      await client.query("DELETE FROM public.finance_entries WHERE user_id=$1 OR account_id IN (SELECT id FROM public.finance_accounts WHERE user_id=$1)", [id]);
      await client.query("DELETE FROM public.finance_accounts WHERE user_id=$1", [id]);
      // Explicitly remove profile data; remaining customer-owned tables are protected by their FK cascades.
      await client.query("DELETE FROM public.customer_profiles WHERE user_id=$1", [id]);
      await client.query("DELETE FROM public.wallets WHERE user_id=$1 OR account_no=$2", [id, target.account_no]);
      await client.query("DELETE FROM public.users WHERE id=$1", [id]);

      // No post-delete existence scan; transactional deletes and FK constraints enforce cleanup.

      await client.query(
        "INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)",
        [req.user.id, "CUSTOMER_PERMANENTLY_DELETED", "Permanently deleted customer #" + id + " (" + String(target.email).slice(0, 180) + "), including linked transaction and ledger records."]
      );
      return { transactionCount: transactionIds.length, walletCount: walletIds.length };
    });
    authValidationCache.clear();
    return res.json({
      ok: true,
      message: "Customer account, DUTSTAR customer ID, and linked financial records were permanently deleted.",
      deleted: { customer: 1, dutstarCustomerId: target.account_no, transactions: deleted.transactionCount, wallets: deleted.walletCount, authenticationIdentity: target.auth_user_id ? 1 : 0 }
    });
  } catch (error) {
    console.error("Customer database deletion failed after authentication identity removal:", {
      message: error.message, code: error.code, constraint: error.constraint,
      table: error.table, column: error.column, detail: error.detail, stack: error.stack
    });
    const diagnostic = [error.message, error.constraint && ("constraint=" + error.constraint), error.table && ("table=" + error.table)].filter(Boolean).join(" · ").slice(0, 700);
    return res.status(500).json({ error: "The sign-in identity was removed, but customer data cleanup did not complete. The account remains restricted. Server detail: " + diagnostic });
  }
});
app.post("/api/admin/users/:id/status", current, admin, async (req, res) => {
  const id = Number(req.params.id);
  const status = req.body.status;
  if (!["active", "suspended", "restricted"].includes(status)) return res.status(400).json({ error: "Invalid account status." });
  const target = (await query("SELECT * FROM public.users WHERE id=$1", [id])).rows[0];
  if (!target || target.role === "super_admin") return res.status(400).json({ error: "This account cannot be changed." });
  await query("UPDATE public.users SET status=$1 WHERE id=$2", [status, id]);
  await audit(req.user.id, "USER_STATUS_CHANGED", id + ":" + status);
  res.json({ ok: true });
});
app.post("/api/admin/users/:id/role", current, superAdmin, async (req, res) => {
  const role = req.body.role;
  if (!["customer", "staff_admin"].includes(role)) return res.status(400).json({ error: "Invalid role." });
  const target = (await query("SELECT * FROM public.users WHERE id=$1", [Number(req.params.id)])).rows[0];
  if (!target || target.role === "super_admin") return res.status(400).json({ error: "User not found or protected." });
  await query("UPDATE public.users SET role=$1 WHERE id=$2", [role, target.id]);
  await audit(req.user.id, "USER_ROLE_CHANGED", target.id + ":" + role);
  res.json({ ok: true });
});
app.post("/api/admin/adjustment", current, admin, async (req, res) => {
  const account = String(req.body.accountNo || "");
  const currency = String(req.body.currency || "").toUpperCase();
  const amount = Number(req.body.amount);
  const direction = req.body.direction;
  if (!currencies.includes(currency) || !validAmount(amount) || !["credit", "debit"].includes(direction)) return res.status(400).json({ error: "Invalid adjustment details." });
  const target = (await query("SELECT * FROM public.users WHERE account_no=$1 AND role='customer' AND status='active'", [account])).rows[0];
  if (!target) return res.status(404).json({ error: "Active customer not found." });
  const value = cents(amount);
  try {
    await inTransaction(async client => {
      const wallet = await getWallet(target.id, currency, client);
      if (!wallet) throw new Error("WALLET_NOT_FOUND");
      if (direction === "debit") {
        const debit = await client.query("UPDATE public.wallets SET balance_cents=balance_cents-$1 WHERE id=$2 AND balance_cents >= $1", [value, wallet.id]);
        if (debit.rowCount !== 1) throw new Error("INSUFFICIENT_BALANCE");
      } else {
        await client.query("UPDATE public.wallets SET balance_cents=balance_cents+$1 WHERE id=$2", [value, wallet.id]);
      }
      await insertTransaction(client, {
        reference: ref(), from_user_id: direction === "debit" ? target.id : null,
        to_user_id: direction === "credit" ? target.id : null, currency,
        amount_cents: value, type: "admin_" + direction, status: "completed",
        description: "Administrator ledger adjustment", created_by: req.user.id
      });
      await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [req.user.id, "LEDGER_ADJUSTMENT", direction + " " + currency + " " + money(value) + " for " + account]);
    });
    res.json({ ok: true, message: "Ledger adjustment posted." });
  } catch (error) {
    if (error.message === "INSUFFICIENT_BALANCE") return res.status(400).json({ error: "Insufficient wallet balance." });
    res.status(500).json({ error: "Ledger adjustment could not be completed." });
  }
});
app.get("/api/admin/audit", current, admin, async (req, res, next) => {
  try {
    res.json((await query("SELECT a.*,u.name AS actor_name,u.email AS actor_email FROM public.audit_logs a LEFT JOIN public.users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 250")).rows);
  } catch (error) { next(error); }
});
app.get("/api/admin/transactions", current, admin, async (req, res, next) => {
  try {
    const rows = (await query("SELECT t.*,fu.name AS from_name,tu.name AS to_name FROM public.transactions t LEFT JOIN public.users fu ON fu.id=t.from_user_id LEFT JOIN public.users tu ON tu.id=t.to_user_id ORDER BY t.id DESC LIMIT 250")).rows;
    res.json(rows.map(t => ({ ...t, amount: money(t.amount_cents) })));
  } catch (error) { next(error); }
});

// Serve the installable app shell and brand assets explicitly. Unknown static paths remain 404.
const publicAsset = (url, file, type) => app.get(url, (req, res) => {
  res.type(type).setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.sendFile(path.join(__dirname, file), { cacheControl: false, lastModified: false });
});
publicAsset("/dutstar-logo.svg", "dutstar-logo.svg", "image/svg+xml");
publicAsset("/dutstar-mark.svg", "dutstar-mark.svg", "image/svg+xml");
publicAsset("/dutstar-hero.svg", "dutstar-hero.svg", "image/svg+xml");
publicAsset("/pwa-icon.svg", "pwa-icon.svg", "image/svg+xml");
publicAsset("/manifest.json", "manifest.json", "application/manifest+json");
publicAsset("/sw.js", "sw.js", "application/javascript");
app.get("/support", (req,res) => { res.setHeader("Cache-Control","no-store, no-cache, must-revalidate"); res.sendFile(path.join(__dirname,"support.html"), { cacheControl:false, lastModified:false }); });
app.get("/app-version", (req,res) => { try { const file=fs.readFileSync(path.join(__dirname,"app.js")); const version=crypto.createHash("sha256").update(file).digest("hex").slice(0,16); res.setHeader("Cache-Control","no-store, no-cache, must-revalidate"); res.json({version}); } catch { res.status(503).json({error:"Version unavailable"}); } });
app.get("/style.css", (req, res) => res.sendFile(path.join(__dirname, "Style.css"), { cacheControl: false, lastModified: false }));
app.get("/app.js", (req, res) => res.type("application/javascript").sendFile(path.join(__dirname, "app.js"), { cacheControl: false, lastModified: false }));
app.get("*", (req, res) => {
  // Unknown API endpoints and missing assets must not receive the SPA HTML shell.
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "API endpoint not found." });
  if (path.extname(req.path) || !req.accepts("html")) return res.status(404).type("text").send("Not found");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.sendFile(path.join(__dirname, "index.html"), { cacheControl: false, lastModified: false });
});

app.use((error, req, res, next) => {
  console.error("Request failed:", error.message);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "An unexpected server error occurred." });
});
const server = app.listen(PORT, () => console.log("DUTSTAR BANK listening on " + PORT + " with PostgreSQL"));
const pendingSignupCleanup = setInterval(() => {
  const cleanup = AUTH_PROVIDER === "neon" ? neonSignupStore.retireExpired() : retireExpiredPendingSignups();
  cleanup.catch(error => console.error("Pending signup cleanup failed:", error.message));
}, 30 * 1000);
if (typeof pendingSignupCleanup.unref === "function") pendingSignupCleanup.unref();
(AUTH_PROVIDER === "neon" ? neonSignupStore.retireExpired() : retireExpiredPendingSignups()).catch(error => console.error("Initial pending signup cleanup failed:", error.message));
async function shutdown() {
  clearInterval(pendingSignupCleanup);
  server.close(() => {
    Promise.all([pool.end(), legacySupabasePool ? legacySupabasePool.end() : Promise.resolve()])
      .then(() => process.exit(0)).catch(() => process.exit(1));
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);