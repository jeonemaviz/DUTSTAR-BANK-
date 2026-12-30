"use strict";

const SESSION_COOKIE_FIELD = "neonAuthCookies";

function mergeCookiePairs(existing, incoming) {
  const byName = new Map();
  for (const pair of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (typeof pair !== "string") continue;
    const clean = pair.trim();
    const splitAt = clean.indexOf("=");
    if (splitAt <= 0 || clean.includes(";")) continue;
    const name = clean.slice(0, splitAt);
    if (!/^[^\s=]+$/.test(name)) continue;
    byName.set(name, clean);
  }
  return Array.from(byName.values()).slice(-10);
}

function saveExpressSession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.save !== "function") {
      return reject(new Error("Express session middleware is not available."));
    }
    req.session.save(error => error ? reject(error) : resolve());
  });
}

function regenerateExpressSession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.regenerate !== "function") {
      return reject(new Error("Express session middleware is not available."));
    }
    req.session.regenerate(error => error ? reject(error) : resolve());
  });
}

function destroyExpressSession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.destroy !== "function") return resolve();
    req.session.destroy(error => error ? reject(error) : resolve());
  });
}

function mapNeonUser(user) {
  if (!user || !user.id || !user.email) return null;
  return {
    id: String(user.id),
    email: String(user.email).trim().toLowerCase(),
    email_confirmed_at: user.emailVerified ? new Date().toISOString() : null,
    user_metadata: {
      full_name: String(user.name || "").slice(0, 80),
      username: user.username || null,
      phone_number: user.phoneNumber || "",
      country: user.country || "",
      address_line: user.addressLine || "",
      date_of_birth: user.dateOfBirth || ""
    }
  };
}

function createNeonSessionManager({ auth, ensureLocalUser, onMissingAuthIdentity }) {
  if (!auth || typeof auth.getSession !== "function") throw new Error("A Neon Managed Auth adapter is required.");
  if (typeof ensureLocalUser !== "function") throw new Error("ensureLocalUser is required.");

  async function persistCookies(req, incoming) {
    req.session[SESSION_COOKIE_FIELD] = mergeCookiePairs(req.session[SESSION_COOKIE_FIELD], incoming);
    await saveExpressSession(req);
  }

  async function getAuthenticatedUser(req, metadataOverrides = {}) {
    const cookies = mergeCookiePairs(req.session && req.session[SESSION_COOKIE_FIELD], []);
    if (!cookies.length) return null;
    let result;
    try {
      result = await auth.getSession(cookies);
    } catch (error) {
      const message = String(error && error.message || error || "");
      const status = Number(error && (error.status || error.statusCode || error.response && error.response.status));
      const code = String(error && (error.code || error.errorCode) || "");
      // An expired cookie can outlive the Neon Auth user/session it referenced.
      // Treat an explicit missing identity as an invalid session, not an unhandled 500.
      const missingUser = status === 404 && /user.{0,12}not.{0,12}found|identity.{0,12}not.{0,12}found|no such user/i.test(message + " " + code);
      const missingSession = status === 404 && /session.{0,12}not.{0,12}found/i.test(message + " " + code);
      if (missingUser || missingSession || /does not exist/i.test(message + " " + code)) {
        const localUserId = req.session && req.session.dutstarLocalUserId;
        req.session[SESSION_COOKIE_FIELD] = [];
        delete req.session.dutstarLocalUserId;
        await saveExpressSession(req);
        if (missingUser && typeof onMissingAuthIdentity === "function" && localUserId) {
          try { await onMissingAuthIdentity(localUserId); }
          catch (cleanupError) { console.error("Could not clear DUTSTAR profile for missing Neon Auth identity:", cleanupError.message); }
        }
        return null;
      }
      throw error;
    }
    const payload = result && result.data && result.data.data ? result.data.data : result && result.data;
    const authUser = mapNeonUser(payload && payload.user);
    if (!authUser) return null;
    authUser.user_metadata = { ...authUser.user_metadata, ...(metadataOverrides && typeof metadataOverrides === "object" ? metadataOverrides : {}) };
    if (result.cookies && result.cookies.length) await persistCookies(req, result.cookies);
    const localUser = await ensureLocalUser(authUser);
    req.session.dutstarLocalUserId = localUser.id;
    await saveExpressSession(req);
    return { authUser, localUser, session: payload.session || null };
  }

  async function signUp(req, credentials) {
    const result = await auth.signUpEmail(credentials);
    if (result.cookies && result.cookies.length) await persistCookies(req, result.cookies);
    return result;
  }

  async function signIn(req, credentials) {
    const result = await auth.signInEmail(credentials);
    if (!result.cookies || !result.cookies.length) {
      throw new Error("Neon Auth did not return a session cookie. Check the Managed Auth response and verification settings.");
    }
    // Rotate the browser-facing session identifier on every successful login.
    // This prevents a stale/anonymous cookie from shadowing the newly authenticated
    // Neon cookie jar and provides session-fixation protection.
    await regenerateExpressSession(req);
    await persistCookies(req, result.cookies);
    let authenticated;
    try {
      authenticated = await getAuthenticatedUser(req);
    } catch (error) {
      await destroyExpressSession(req);
      throw error;
    }
    if (!authenticated) {
      await destroyExpressSession(req);
      throw new Error("The Neon session could not be verified. Confirm the email address and try again.");
    }
    return authenticated;
  }

  async function signInWithMagicLink(req, credentials) {
    if (!credentials || !credentials.token || typeof auth.verifyMagicLink !== "function") {
      throw new Error("Magic-link verification is not available.");
    }
    const result = await auth.verifyMagicLink({ token: credentials.token });
    if (!result.cookies || !result.cookies.length) {
      throw new Error("Neon Auth did not return a verified magic-link session.");
    }
    await regenerateExpressSession(req);
    await persistCookies(req, result.cookies);
    const authenticated = await getAuthenticatedUser(req);
    if (!authenticated) {
      await destroyExpressSession(req);
      throw new Error("The magic-link session could not be verified.");
    }
    return authenticated;
  }

  async function verifyEmailOtp(req, credentials, metadataOverrides = {}) {
    if (typeof auth.verifyEmailOtp !== "function") throw new Error("Email OTP verification is not available.");
    const result = await auth.verifyEmailOtp(credentials);
    if (result.cookies && result.cookies.length) await persistCookies(req, result.cookies);
    const authenticated = await getAuthenticatedUser(req, metadataOverrides);
    return { verified: true, authenticated };
  }

  async function clearLocalSession(req) {
    await destroyExpressSession(req);
  }

  async function signInAfterPasswordReset(req, credentials) {
    if (!req.session) throw new Error("Express session middleware is not available.");
    delete req.session.authAccessToken;
    delete req.session.authRefreshToken;
    req.supabaseUser = null;
    req.session[SESSION_COOKIE_FIELD] = [];
    await saveExpressSession(req);
    return signIn(req, credentials);
  }

  async function convertLegacySession(req, credentials, expectedLocalUserId) {
    if (!req.session) throw new Error("Express session middleware is not available.");
    if (!req.session.authAccessToken || !req.session.authRefreshToken) {
      throw new Error("A verified legacy Supabase session is required.");
    }
    const signedIn = await auth.signInEmail(credentials);
    if (!signedIn.cookies || !signedIn.cookies.length) {
      throw new Error("Neon Auth did not return a session cookie.");
    }
    const checked = await auth.getSession(signedIn.cookies);
    const payload = checked && checked.data && checked.data.data ? checked.data.data : checked && checked.data;
    const authUser = mapNeonUser(payload && payload.user);
    if (!authUser || !authUser.email_confirmed_at) {
      throw new Error("The new Neon session could not be verified.");
    }
    if (authUser.email !== String(credentials.email || "").trim().toLowerCase()) {
      throw new Error("The verified Neon identity does not match this account email.");
    }
    const localUser = await ensureLocalUser(authUser, expectedLocalUserId === undefined ? {} : { expectedUserId: expectedLocalUserId });
    req.session[SESSION_COOKIE_FIELD] = mergeCookiePairs(signedIn.cookies, checked.cookies);
    delete req.session.authAccessToken;
    delete req.session.authRefreshToken;
    req.supabaseUser = null;
    await saveExpressSession(req);
    return { authUser, localUser, session: payload.session || null };
  }

  async function signOut(req) {
    const cookies = mergeCookiePairs(req.session && req.session[SESSION_COOKIE_FIELD], []);
    try {
      if (cookies.length && typeof auth.signOut === "function") await auth.signOut(cookies);
    } finally {
      await clearLocalSession(req);
    }
  }

  return Object.freeze({ signUp, signIn, signInWithMagicLink, signInAfterPasswordReset, convertLegacySession, verifyEmailOtp, getAuthenticatedUser, signOut, clearLocalSession, persistCookies });
}

module.exports = { createNeonSessionManager, mapNeonUser, mergeCookiePairs };
