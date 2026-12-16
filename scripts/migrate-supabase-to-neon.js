"use strict";

// One-shot, server-to-server Supabase PostgreSQL -> Neon data migration.
// Run in dry-run mode by default. Add --apply only after the dry-run is reviewed.
// Auth identities are provisioned separately in Neon Auth; passwords and sessions
// are deliberately not copied. public.user_sessions is intentionally excluded.

const { Pool, types } = require("pg");

// Preserve PostgreSQL timestamp text verbatim; JS Date conversion can shift wall-clock values.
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function qi(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}
function qualified(schema, table) {
  return qi(schema) + "." + qi(table);
}
function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

async function main() {
  assert(SOURCE_DATABASE_URL, "SOURCE_DATABASE_URL is required.");
  assert(TARGET_DATABASE_URL, "TARGET_DATABASE_URL is required.");
  assert(SUPABASE_SSL_CA.trim(), "SUPABASE_SSL_CA is required to verify the Supabase source certificate.");
  assert(TARGET_BRANCH_ID, "TARGET_BRANCH_ID is required.");
  assert(["development-preview", "production"].includes(SOURCE_ENV), "SOURCE_ENV must be development-preview or production.");
  assert(SOURCE_ENV !== "production" || ALLOW_PRODUCTION, "Production source is blocked unless --allow-production is explicitly supplied.");
  assert(/(?:supabase\.co|pooler\.supabase\.com)/i.test(new URL(SOURCE_DATABASE_URL).hostname), "Source URL is not a recognized Supabase PostgreSQL host.");
  assert(/neon\.tech$/i.test(new URL(TARGET_DATABASE_URL).hostname), "Target URL is not a Neon PostgreSQL host.");

  const source = new Pool({
    connectionString: SOURCE_DATABASE_URL,
    types: preserveTimestampText,
    ssl: { rejectUnauthorized: true, ca: SUPABASE_SSL_CA.replace(/\\n/g, "\n") },
    max: 2,
    connectionTimeoutMillis: 15000,
    application_name: "dutstar-supabase-neon-migration-source"
  });
  const target = new Pool({
    connectionString: TARGET_DATABASE_URL,
    types: preserveTimestampText,
    ssl: { rejectUnauthorized: true },
    max: 2,
    connectionTimeoutMillis: 15000,
    application_name: "dutstar-supabase-neon-migration-target"
  });

  const sourceClient = await source.connect();
  const targetClient = await target.connect();

  try {
    const [sourceInfo, targetInfo] = await Promise.all([
      sourceClient.query("select current_database() as database_name, current_user as role_name"),
      targetClient.query("select current_database() as database_name, current_user as role_name")
    ]);
    console.log(JSON.stringify({
      event: "migration_started",
      mode: APPLY ? "apply" : "dry-run",
      sourceEnvironment: SOURCE_ENV,
      targetBranchId: TARGET_BRANCH_ID,
      sourceDatabase: sourceInfo.rows[0].database_name,
      targetDatabase: targetInfo.rows[0].database_name
    }));

    // Match every source Supabase Auth identity to a pre-provisioned Neon Auth user.
    const sourceAuth = await sourceClient.query(
      "select lower(email) as email from auth.users where email is not null and deleted_at is null order by 1"
    );
    const targetAuth = await targetClient.query(
      'select lower(email) as email from neon_auth."user" where email is not null order by 1'
    );
    const sourceEmails = sourceAuth.rows.map(row => normalizeEmail(row.email));
    const targetEmails = targetAuth.rows.map(row => normalizeEmail(row.email));
    assert(sourceEmails.length === targetEmails.length, "Supabase and Neon Auth account counts differ. Provision/match identities before importing app data.");
    assert(sourceEmails.every((email, index) => email === targetEmails[index]), "Supabase and Neon Auth email identities do not match exactly. No app data was imported.");

    const sourceTablesResult = await sourceClient.query(
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name"
    );
    const sourceTables = sourceTablesResult.rows.map(row => row.table_name).filter(name => name !== "user_sessions");
    const targetTablesResult = await targetClient.query(
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name"
    );
    const targetTables = new Set(targetTablesResult.rows.map(row => row.table_name));

    const tablePlans = [];
    for (const table of sourceTables) {
      assert(targetTables.has(table), "Target schema is missing public." + table + ".");
      const [sourceColumns, targetColumns, sourceCount, targetCount] = await Promise.all([
        sourceClient.query(
          "select column_name, ordinal_position, is_generated from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position",
          [table]
        ),
        targetClient.query(
          "select column_name, ordinal_position, is_generated from information_schema.columns where table_schema='public' and table_name=$1 order by ordinal_position",
          [table]
        ),
        sourceClient.query("select count(*)::bigint as count from " + qualified("public", table)),
        targetClient.query("select count(*)::bigint as count from " + qualified("public", table))
      ]);

      const targetColumnNames = new Set(targetColumns.rows.map(row => row.column_name));
      const insertColumns = sourceColumns.rows
        .filter(row => row.is_generated === "NEVER")
        .map(row => row.column_name);
      assert(insertColumns.every(name => targetColumnNames.has(name)), "Target columns differ for public." + table + ".");
      assert(sourceColumns.rows.length === targetColumns.rows.length, "Column count differs for public." + table + ".");
      assert(Number(targetCount.rows[0].count) === 0, "Target public." + table + " is not empty. Refusing to overwrite or merge data.");
      tablePlans.push({
        table,
        columns: insertColumns,
        sourceCount: Number(sourceCount.rows[0].count),
        targetCount: Number(targetCount.rows[0].count)
      });
    }

    // Sessions contain Supabase-specific auth tokens and are intentionally not portable.
    const sessionCount = await targetClient.query("select count(*)::int as count from public.user_sessions");
    assert(Number(sessionCount.rows[0].count) === 0, "Target public.user_sessions is not empty; clear only this preview branch before retrying.");

    const fkResult = await sourceClient.query(
      "select tc.table_name, ccu.table_name as referenced_table " +
      "from information_schema.table_constraints tc " +
      "join information_schema.constraint_column_usage ccu " +
      "on tc.constraint_name=ccu.constraint_name and tc.constraint_schema=ccu.constraint_schema " +
      "where tc.constraint_type='FOREIGN KEY' and tc.table_schema='public'"
    );
    const dependencies = new Map(sourceTables.map(table => [table, new Set()]));
    for (const row of fkResult.rows) {
      if (dependencies.has(row.table_name) && dependencies.has(row.referenced_table) && row.table_name !== row.referenced_table) {
        dependencies.get(row.table_name).add(row.referenced_table);
      }
    }

    const ordered = [];
    const pending = new Set(sourceTables);
    while (pending.size) {
      const ready = [...pending].filter(table =>
        [...dependencies.get(table)].every(parent => !pending.has(parent))
      ).sort();
      assert(ready.length > 0, "Foreign-key dependency cycle detected; refusing an unsafe import.");
      for (const table of ready) {
        ordered.push(table);
        pending.delete(table);
      }
    }

    const planByName = new Map(tablePlans.map(plan => [plan.table, plan]));
    const plan = ordered.map(table => planByName.get(table));
    const totalRows = plan.reduce((sum, item) => sum + item.sourceCount, 0);
    console.log(JSON.stringify({
      event: "migration_plan",
      sourceEnvironment: SOURCE_ENV,
      targetBranchId: TARGET_BRANCH_ID,
      authIdentitiesMatched: sourceEmails.length,
      publicTables: plan.length,
      publicRowsToCopy: totalRows,
      skippedTables: ["public.user_sessions", "auth.*"],
      tables: plan.map(item => ({ table: item.table, rows: item.sourceCount }))
    }));

    if (!APPLY) {
      console.log("Dry run complete. No database rows were changed. Re-run with --apply to import this reviewed plan.");
      return;
    }

    await targetClient.query("BEGIN");
    try {
      // Suppress application triggers while copying historical rows; FK constraints remain active.
      for (const item of plan) {
        await targetClient.query("ALTER TABLE " + qualified("public", item.table) + " DISABLE TRIGGER USER");
      }

      const copied = {};
      for (const item of plan) {
        if (!item.sourceCount) {
          copied[item.table] = 0;
          continue;
        }
        const result = await sourceClient.query("select " + item.columns.map(qi).join(",") + " from " + qualified("public", item.table));
        const batchSize = 50;
        const columnSql = item.columns.map(qi).join(",");
        let inserted = 0;

        for (let offset = 0; offset < result.rows.length; offset += batchSize) {
          const batch = result.rows.slice(offset, offset + batchSize);
          const values = [];
          const tuples = batch.map((row, rowIndex) => {
            const placeholders = item.columns.map((column, columnIndex) => {
              values.push(row[column]);
              return "$" + (rowIndex * item.columns.length + columnIndex + 1);
            });
            return "(" + placeholders.join(",") + ")";
          });
          await targetClient.query(
            "insert into " + qualified("public", item.table) +
            " (" + columnSql + ") values " + tuples.join(","),
            values
          );
          inserted += batch.length;
        }
        copied[item.table] = inserted;
      }

      // Remap the local application user rows to the new Neon Auth identities by email.
      await targetClient.query(
        'update public.users u set auth_user_id=n.id from neon_auth."user" n where lower(u.email)=lower(n.email)'
      );
      const unmapped = await targetClient.query(
        'select count(*)::int as count from public.users u left join neon_auth."user" n on lower(u.email)=lower(n.email) where n.id is null'
      );
      assert(Number(unmapped.rows[0].count) === 0, "One or more imported application users do not map to a Neon Auth identity.");

      // Restore identity/serial sequences to the imported maximum values.
      const sequenceColumns = await targetClient.query(
        "select table_name,column_name from information_schema.columns " +
        "where table_schema='public' and (is_identity='YES' or column_default like 'nextval(%')"
      );
      for (const row of sequenceColumns.rows) {
        const sequence = await targetClient.query(
          "select pg_get_serial_sequence($1,$2) as sequence_name",
          ["public." + row.table_name, row.column_name]
        );
        const sequenceName = sequence.rows[0].sequence_name;
        if (!sequenceName) continue;
        await targetClient.query(
          "select setval($1::regclass, coalesce((select max(" + qi(row.column_name) + ") from " +
          qualified("public", row.table_name) + "),1), exists(select 1 from " +
          qualified("public", row.table_name) + "))",
          [sequenceName]
        );
      }

      for (const item of plan) {
        await targetClient.query("ALTER TABLE " + qualified("public", item.table) + " ENABLE TRIGGER USER");
      }

      for (const item of plan) {
        const actual = await targetClient.query("select count(*)::bigint as count from " + qualified("public", item.table));
        assert(Number(actual.rows[0].count) === item.sourceCount, "Post-import row count mismatch for public." + item.table + ".");
      }

      await targetClient.query("COMMIT");
      console.log(JSON.stringify({
        event: "migration_completed",
        sourceEnvironment: SOURCE_ENV,
        targetBranchId: TARGET_BRANCH_ID,
        authIdentitiesMatched: sourceEmails.length,
        copiedRows: copied,
        totalRows: Object.values(copied).reduce((sum, count) => sum + count, 0),
        sessionsMigrated: false,
        passwordsMigrated: false
      }));
    } catch (error) {
      await targetClient.query("ROLLBACK");
      throw error;
    }
  } finally {
    sourceClient.release();
    targetClient.release();
    await Promise.all([source.end(), target.end()]);
  }
}

main().catch(error => {
  console.error("DUTSTAR migration failed:", error.message);
  process.exitCode = 1;
});
