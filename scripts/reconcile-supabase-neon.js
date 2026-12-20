"use strict";

// Secure, server-to-server reconciliation for the already-imported DUTSTAR
// production snapshot. It copies only missing audit rows and the two profile
// metadata fields that changed after the snapshot. It never copies auth hashes,
// Supabase sessions, or customer rows through logs or chat.

const { Pool, types } = require("pg");
const preserveTimestampText = {
  getTypeParser(oid, format) {
    if (oid === 1114 || oid === 1184) return value => value;
    return types.getTypeParser(oid, format);
  }
};

const SOURCE_DATABASE_URL = process.env.SOURCE_DATABASE_URL;
const TARGET_DATABASE_URL = process.env.TARGET_DATABASE_URL;
const SOURCE_ENV = String(process.env.SOURCE_ENV || "");
const TARGET_BRANCH_ID = String(process.env.TARGET_BRANCH_ID || "");
const SUPABASE_SSL_CA = process.env.SUPABASE_SSL_CA || "";
const APPLY = process.argv.includes("--apply");
const ALLOW_PRODUCTION = process.argv.includes("--allow-production");
const EXPECTED_TARGET_BRANCH = "br-withered-base-bd8ooo3f";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function qi(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}
function qualified(schema, table) {
  return qi(schema) + "." + qi(table);
}
function checksumSql(table, excluded = []) {
  const json = excluded.length
    ? "(to_jsonb(t) - ARRAY[" + excluded.map(value => "'" + value.replace(/'/g, "''") + "'").join(",") + "]::text[])"
    : "to_jsonb(t)";
  return "select md5(coalesce(string_agg(" + json + "::text,E'\\n' order by " + json + "::text),'')) as checksum from " + qualified("public", table) + " t";
}
async function checksum(client, table, excluded = []) {
  return (await client.query(checksumSql(table, excluded))).rows[0].checksum;
}
async function tableCount(client, table) {
  return Number((await client.query("select count(*)::bigint as count from " + qualified("public", table))).rows[0].count);
}
async function insertRows(client, table, rows) {
  if (!rows.length) return 0;
  const columns = Object.keys(rows[0]);
  let inserted = 0;
  for (const row of rows) {
    const values = columns.map(column => row[column]);
    const placeholders = values.map((_, index) => "$" + (index + 1));
    await client.query(
      "insert into " + qualified("public", table) + " (" + columns.map(qi).join(",") + ") values (" + placeholders.join(",") + ")",
      values
    );
    inserted++;
  }
  return inserted;
}

async function main() {
  assert(SOURCE_DATABASE_URL && TARGET_DATABASE_URL, "Both protected database URLs are required.");
  assert(SUPABASE_SSL_CA.trim(), "The Supabase source CA certificate is required.");
  assert(SOURCE_ENV === "production", "This reconciliation runner is restricted to the production source.");
  assert(TARGET_BRANCH_ID === EXPECTED_TARGET_BRANCH, "The target branch does not match the approved DUTSTAR production migration branch.");
  assert(!APPLY || ALLOW_PRODUCTION, "Production writes require --allow-production.");
  assert(/(?:supabase\.co|pooler\.supabase\.com)$/i.test(new URL(SOURCE_DATABASE_URL).hostname), "The source is not a Supabase PostgreSQL endpoint.");
  assert(/neon\.tech$/i.test(new URL(TARGET_DATABASE_URL).hostname), "The target is not a Neon PostgreSQL endpoint.");

  const source = new Pool({
    connectionString: SOURCE_DATABASE_URL,
    types: preserveTimestampText,
    ssl: { rejectUnauthorized: true, ca: SUPABASE_SSL_CA.replace(/\\n/g, "\n") },
    max: 2,
    connectionTimeoutMillis: 15000,
    application_name: "dutstar-production-neon-reconcile-source"
  });
  const target = new Pool({
    connectionString: TARGET_DATABASE_URL,
    types: preserveTimestampText,
    ssl: { rejectUnauthorized: true },
    max: 2,
    connectionTimeoutMillis: 15000,
    application_name: "dutstar-production-neon-reconcile-target"
  });
  const sourceClient = await source.connect();
  const targetClient = await target.connect();

  try {
    const [sourceAuth, targetAuth] = await Promise.all([
      sourceClient.query("select lower(email) as email from auth.users where email is not null and deleted_at is null order by 1"),
      targetClient.query('select lower(email) as email from neon_auth."user" where email is not null order by 1')
    ]);
    const sourceEmails = sourceAuth.rows.map(row => row.email);
    const targetEmails = targetAuth.rows.map(row => row.email);
    console.log(JSON.stringify({
      event: "auth_identity_preflight",
      sourceHost: new URL(SOURCE_DATABASE_URL).hostname,
      targetHost: new URL(TARGET_DATABASE_URL).hostname,
      sourceIdentityCount: sourceEmails.length,
      targetIdentityCount: targetEmails.length
    }));
    assert(sourceEmails.length === targetEmails.length, "Supabase and Neon Auth identity counts differ.");
    assert(sourceEmails.every((email, index) => email === targetEmails[index]), "Supabase and Neon Auth identity emails do not match exactly.");

    const mapping = await targetClient.query(
      'select count(*)::int as total,count(*) filter(where n.id is not null)::int as mapped,count(*) filter(where u.auth_user_id=n.id::text)::int as id_matches from public.users u left join neon_auth."user" n on lower(n.email)=lower(u.email)'
    );
    assert(Number(mapping.rows[0].total) === Number(mapping.rows[0].mapped), "One or more DUTSTAR users do not have a matching Neon identity.");
    assert(Number(mapping.rows[0].total) === Number(mapping.rows[0].id_matches), "One or more DUTSTAR user identity IDs are not reconciled to Neon.");

    const sourceTables = (await sourceClient.query(
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name"
    )).rows.map(row => row.table_name).filter(table => table !== "user_sessions");
    const targetTables = new Set((await targetClient.query(
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name"
    )).rows.map(row => row.table_name));

    const summary = [];
    let missingAuditIds = [];
    let profileRows = [];
    for (const table of sourceTables) {
      assert(targetTables.has(table), "Neon is missing public." + table + ".");
      const [sourceColumns, targetColumns, sourceRows, targetRows] = await Promise.all([
        sourceClient.query("select column_name,is_generated from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position", [table]),
        targetClient.query("select column_name,is_generated from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position", [table]),
        tableCount(sourceClient, table),
        tableCount(targetClient, table)
      ]);
      const sourceNames = sourceColumns.rows.map(row => row.column_name);
      const targetNames = targetColumns.rows.map(row => row.column_name);
      assert(sourceNames.length === targetNames.length && sourceNames.every((name, index) => name === targetNames[index]), "Column definitions differ for public." + table + ".");
      const excluded = table === "users" ? ["auth_user_id"] : table === "customer_profiles" ? ["profile_avatar_key", "updated_at"] : [];
      const [sourceHash, targetHash] = await Promise.all([
        checksum(sourceClient, table, excluded),
        checksum(targetClient, table, excluded)
      ]);
      if (table === "audit_logs") {
        const [sourceIds, targetIds] = await Promise.all([
          sourceClient.query("select id,md5(to_jsonb(t)::text) as hash from public.audit_logs t order by id"),
          targetClient.query("select id,md5(to_jsonb(t)::text) as hash from public.audit_logs t order by id")
        ]);
        const targetById = new Map(targetIds.rows.map(row => [String(row.id), row.hash]));
        const sourceById = new Map(sourceIds.rows.map(row => [String(row.id), row.hash]));
        for (const [id, hash] of targetById) {
          assert(sourceById.has(id), "Neon contains an audit row not present in the Supabase source.");
          assert(sourceById.get(id) === hash, "An existing audit row differs between Supabase and Neon.");
        }
        missingAuditIds = sourceIds.rows.filter(row => !targetById.has(String(row.id))).map(row => row.id);
        assert(Number(targetRows) + missingAuditIds.length === Number(sourceRows), "Audit row counts cannot be reconciled safely.");
        summary.push({ table, sourceRows, targetRows, missingRows: missingAuditIds.length, contentMatches: true });
      } else if (table === "customer_profiles") {
        assert(sourceRows === targetRows && sourceHash === targetHash, "Customer profile data differs beyond the allowed avatar metadata fields.");
        profileRows = (await sourceClient.query("select user_id,profile_avatar_key,updated_at from public.customer_profiles order by user_id")).rows;
        summary.push({ table, sourceRows, targetRows, metadataRowsToSync: profileRows.length, contentMatches: true });
      } else {
        assert(sourceRows === targetRows && sourceHash === targetHash, "Data reconciliation failed for public." + table + ".");
        summary.push({ table, sourceRows, targetRows, contentMatches: true });
      }
    }

    const planned = {
      event: APPLY ? "reconciliation_apply_started" : "reconciliation_dry_run",
      sourceEnvironment: SOURCE_ENV,
      targetBranchId: TARGET_BRANCH_ID,
      matchedAuthIdentities: sourceEmails.length,
      mappedLocalUsers: Number(mapping.rows[0].mapped),
      publicTablesChecked: sourceTables.length,
      skippedTables: ["public.user_sessions", "auth.*"],
      missingAuditRows: missingAuditIds.length,
      profileMetadataRowsToSync: profileRows.length,
      tables: summary
    };
    console.log(JSON.stringify(planned));
    if (!APPLY) {
      console.log("Dry run complete. No data was changed.");
      return;
    }

    await targetClient.query("begin");
    try {
      const missingRows = missingAuditIds.length
        ? (await sourceClient.query("select * from public.audit_logs where id=any($1::bigint[]) order by id", [missingAuditIds])).rows
        : [];
      const inserted = await insertRows(targetClient, "audit_logs", missingRows);
      for (const row of profileRows) {
        await targetClient.query(
          "update public.customer_profiles set profile_avatar_key=$2,updated_at=$3 where user_id=$1",
          [row.user_id, row.profile_avatar_key, row.updated_at]
        );
      }
      await targetClient.query(
        "select setval(pg_get_serial_sequence('public.audit_logs','id')::regclass,coalesce((select max(id) from public.audit_logs),1),exists(select 1 from public.audit_logs))"
      );
      await targetClient.query("commit");

      const postAudit = await checksum(targetClient, "audit_logs");
      const sourceAudit = await checksum(sourceClient, "audit_logs");
      const postProfiles = await checksum(targetClient, "customer_profiles");
      const sourceProfiles = await checksum(sourceClient, "customer_profiles");
      assert(postAudit === sourceAudit, "Audit history checksum still differs after reconciliation.");
      assert(postProfiles === sourceProfiles, "Customer profile checksum still differs after reconciliation.");

      console.log(JSON.stringify({
        event: "reconciliation_completed",
        insertedAuditRows: inserted,
        synchronizedProfileMetadataRows: profileRows.length,
        authIdentitiesMatched: sourceEmails.length,
        userIdentityMappingsMatched: Number(mapping.rows[0].id_matches),
        sessionsMigrated: false,
        passwordsMigrated: false
      }));
    } catch (error) {
      await targetClient.query("rollback");
      throw error;
    }
  } finally {
    sourceClient.release();
    targetClient.release();
    await Promise.all([source.end(), target.end()]);
  }
}

main().catch(error => {
  console.error("DUTSTAR Neon reconciliation failed:", error.message);
  process.exitCode = 1;
});
