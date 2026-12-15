"use strict";

/**
 * DUTSTAR-owned pending signup metadata for Neon Auth.
 * Never stores passwords, OTPs, auth cookies, or credential hashes.
 */
function createNeonSignupStore({ query, ttlMinutes = 5 }) {
  if (typeof query !== "function") throw new Error("A parameterized query function is required.");
  const ttl = Math.max(1, Math.min(30, Number(ttlMinutes) || 5));
  let schemaPromise;

  async function ensureSchema() {
    if (!schemaPromise) {
      schemaPromise = query(`
        CREATE TABLE IF NOT EXISTS public.neon_signup_intents (
          email text PRIMARY KEY,
          metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL
        )
      `).catch(error => { schemaPromise = null; throw error; });
    }
    return schemaPromise;
  }

  async function retireExpired(email) {
    await ensureSchema();
    const params = email ? [String(email).trim().toLowerCase()] : [];
    const filter = email ? " AND lower(email)=$1" : "";
    const result = await query(
      "DELETE FROM public.neon_signup_intents WHERE expires_at <= now()" + filter,
      params
    );
    return result.rowCount || 0;
  }

  async function find(email) {
    await ensureSchema();
    await retireExpired(email);
    const result = await query(
      "SELECT email,metadata,created_at,expires_at FROM public.neon_signup_intents WHERE lower(email)=$1 LIMIT 1",
      [String(email).trim().toLowerCase()]
    );
    return result.rows[0] || null;
  }

  async function save(email, metadata) {
    await ensureSchema();
    const normalized = String(email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error("A valid email is required.");
    const input = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
    const allowed = ["username", "full_name", "phone_number", "country", "address_line", "date_of_birth"];
    const safeMetadata = Object.fromEntries(allowed
      .filter(key => input[key] !== undefined && input[key] !== null)
      .map(key => [key, String(input[key]).slice(0, key === "full_name" ? 80 : key === "address_line" ? 160 : 100)]));
    const result = await query(
      "INSERT INTO public.neon_signup_intents(email,metadata,expires_at) VALUES($1,$2::jsonb,now()+($3::text || ' minutes')::interval) ON CONFLICT(email) DO UPDATE SET metadata=EXCLUDED.metadata,created_at=now(),expires_at=EXCLUDED.expires_at RETURNING email,metadata,created_at,expires_at",
      [normalized, JSON.stringify(safeMetadata), ttl]
    );
    return result.rows[0];
  }

  async function consume(email) {
    await ensureSchema();
    const result = await query(
      "DELETE FROM public.neon_signup_intents WHERE lower(email)=$1 AND expires_at>now() RETURNING email,metadata,created_at",
      [String(email).trim().toLowerCase()]
    );
    return result.rows[0] || null;
  }

  return Object.freeze({ ensureSchema, retireExpired, find, save, consume });
}

module.exports = { createNeonSignupStore };
