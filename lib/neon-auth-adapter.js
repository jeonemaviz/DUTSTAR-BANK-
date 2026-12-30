"use strict";

/**
 * Minimal server-side bridge for Neon Managed Better Auth.
 *
 * The browser never receives the Managed Auth session token. This Express
 * server stores the upstream Set-Cookie name/value pairs inside its own
 * PostgreSQL-backed express-session and forwards them to Managed Auth for
 * session validation. The browser only receives the DUTSTAR session cookie.
 *
 * Requires Node 22+ (global fetch and Headers.getSetCookie()).
 */
function createNeonAuthAdapter(options = {}) {
  const baseUrl = String(options.baseUrl || "").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const origin = String(options.origin || "").trim();

  if (!baseUrl) throw new Error("NEON_AUTH_BASE_URL is required.");
  if (typeof fetchImpl !== "function") throw new Error("A Fetch-compatible implementation is required.");

  function normalizeCookieJar(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter(item => typeof item === "string" && /^[^=;\s]+=[^;]*$/.test(item))
      .slice(0, 10);
  }

  function readSetCookies(headers) {
    if (headers && typeof headers.getSetCookie === "function") {
      return headers.getSetCookie()
        .map(value => String(value).split(";", 1)[0].trim())
        .filter(value => /^[^=;\s]+=[^;]*$/.test(value));
    }
    const single = headers && headers.get ? headers.get("set-cookie") : null;
    if (!single) return [];
    // Fallback for runtimes that combine Set-Cookie headers. Do not split on
    // commas inside Expires attributes; only split at a cookie-name boundary.
    return String(single)
      .split(/,(?=\s*[^;,=\s]+=[^;,]*)/g)
      .map(value => value.split(";", 1)[0].trim())
      .filter(value => /^[^=;\s]+=[^;]*$/.test(value));
  }

  async function request(path, config = {}) {
    const method = String(config.method || "GET").toUpperCase();
    const headers = { accept: "application/json" };
    if (origin) headers.origin = origin;
    const cookieJar = normalizeCookieJar(config.cookies);
    if (cookieJar.length) headers.cookie = cookieJar.join("; ");
    let body;
    if (config.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(config.body);
    }

    const response = await fetchImpl(baseUrl + "/" + String(path).replace(/^\/+/, ""), {
      method,
      headers,
      body,
      redirect: "manual"
    });
    const raw = await response.text();
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { data = { message: "Authentication service returned an unreadable response." }; }
    }
    const setCookies = readSetCookies(response.headers);
    if (!response.ok) {
      const nestedError = data && data.error && typeof data.error === "object" ? data.error : null;
      const message = data && (data.message || (typeof data.error === "string" ? data.error : "") || (nestedError && (nestedError.message || nestedError.error)) || data.detail || data.description) || ("Authentication request failed (HTTP " + response.status + ").");
      const error = new Error(String(message).slice(0, 240));
      error.status = response.status;
      error.code = String((data && (data.code || (nestedError && nestedError.code))) || ("AUTH_HTTP_" + response.status)).slice(0, 80);
      throw error;
    }
    return { data, cookies: setCookies };
  }

  return Object.freeze({
    async signInEmail({ email, password }) {
      return request("sign-in/email", { method: "POST", body: { email, password } });
    },
    async signInMagicLink({ email, callbackURL }) {
      return request("sign-in/magic-link", { method: "POST", body: { email, callbackURL } });
    },
    async verifyMagicLink({ token }) {
      const value = encodeURIComponent(String(token || ""));
      return request("magic-link/verify?token=" + value, { method: "GET" });
    },
    async signUpEmail({ email, password, name }) {
      return request("sign-up/email", { method: "POST", body: { email, password, name } });
    },
    async sendVerificationOtp({ email, type = "email-verification" }) {
      return request("email-otp/send-verification-otp", {
        method: "POST",
        body: { email, type }
      });
    },
    async verifyEmailOtp({ email, otp }) {
      return request("email-otp/verify-email", {
        method: "POST",
        body: { email, otp }
      });
    },
    async sendPasswordResetOtp({ email }) {
      return request("email-otp/send-verification-otp", {
        method: "POST",
        body: { email, type: "forget-password" }
      });
    },
    async checkVerificationOtp({ email, otp, type }) {
      return request("email-otp/check-verification-otp", {
        method: "POST",
        body: { email, otp, type }
      });
    },
    async resetPasswordWithOtp({ email, otp, password }) {
      return request("email-otp/reset-password", {
        method: "POST",
        body: { email, otp, password }
      });
    },
    async getSession(cookies) {
      return request("get-session", { method: "GET", cookies });
    },
    async adminCreateUser(cookies, body) {
      return request("admin/create-user", { method: "POST", cookies, body });
    },
    async adminListUsers(cookies, body) {
      return request("admin/list-users", { method: "POST", cookies, body });
    },
    async adminUpdateUser(cookies, body) {
      return request("admin/update-user", { method: "POST", cookies, body });
    },
    async adminSetUserPassword(cookies, body) {
      return request("admin/set-user-password", { method: "POST", cookies, body });
    },
    async adminSetUserRole(cookies, body) {
      return request("admin/set-role", { method: "POST", cookies, body });
    },
    async adminRemoveUser(cookies, body) {
      return request("admin/remove-user", { method: "POST", cookies, body });
    },
    async adminBanUser(cookies, body) {
      return request("admin/ban-user", { method: "POST", cookies, body });
    },
    async adminUnbanUser(cookies, body) {
      return request("admin/unban-user", { method: "POST", cookies, body });
    },
    async signOut(cookies) {
      return request("sign-out", { method: "POST", cookies, body: {} });
    },
    async requestPasswordReset({ email, redirectTo }) {
      return request("request-password-reset", {
        method: "POST",
        body: { email, redirectTo }
      });
    },
    async resetPassword({ token, newPassword }) {
      return request("reset-password", {
        method: "POST",
        body: { token, newPassword }
      });
    }
  });
}

module.exports = { createNeonAuthAdapter };
