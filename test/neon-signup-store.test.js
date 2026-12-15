"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createNeonSignupStore } = require("../lib/neon-signup-store");

function makeDb() {
  const rows = new Map();
  const calls = [];
  async function query(sql, params = []) {
    calls.push({ sql, params });
    if (/CREATE TABLE/i.test(sql)) return { rowCount: 0, rows: [] };
    if (/INSERT INTO public\.neon_signup_intents/i.test(sql)) {
      const row = { email: params[0], metadata: JSON.parse(params[1]), created_at: new Date(), expires_at: new Date(Date.now() + Number(params[2]) * 60000) };
      rows.set(row.email, row);
      return { rowCount: 1, rows: [row] };
    }
    if (/SELECT email,metadata/i.test(sql)) {
      const row = rows.get(params[0]);
      return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
    }
    if (/DELETE FROM public\.neon_signup_intents/i.test(sql)) {
      if (/RETURNING email,metadata/i.test(sql)) {
        const row = rows.get(params[0]);
        rows.delete(params[0]);
        return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
      }
      const row = rows.get(params[0]);
      if (row) rows.delete(params[0]);
      return { rowCount: row ? 1 : 0, rows: [] };
    }
    throw new Error("Unexpected SQL in test: " + sql);
  }
  return { query, rows, calls };
}

test("stores only signup metadata and normalizes email", async () => {
  const db = makeDb();
  const store = createNeonSignupStore({ query: db.query });
  const saved = await store.save(" USER@example.test ", { username: "preview1", full_name: "Preview User" });
  assert.equal(saved.email, "user@example.test");
  assert.deepEqual(saved.metadata, { username: "preview1", full_name: "Preview User" });
  assert.equal(db.calls.some(call => /password|otp|token|cookie/i.test(call.sql)), false);
});

test("find and consume returns pending metadata once", async () => {
  const db = makeDb();
  const store = createNeonSignupStore({ query: db.query });
  await store.save("user@example.test", { username: "preview1" });
  assert.equal((await store.find("USER@example.test")).metadata.username, "preview1");
  assert.equal((await store.consume("user@example.test")).metadata.username, "preview1");
  assert.equal(await store.consume("user@example.test"), null);
});

test("rejects invalid email and requires a query function", async () => {
  assert.throws(() => createNeonSignupStore({}), /query function/);
  const store = createNeonSignupStore({ query: async () => ({ rowCount: 0, rows: [] }) });
  await assert.rejects(store.save("not-an-email", {}), /valid email/);
});
