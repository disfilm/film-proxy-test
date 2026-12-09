import test from "node:test";
import assert from "node:assert/strict";
import { collectRuntimeDiagnostics } from "../runtime-diagnostics.js";

function makeDb({ missing = [], migration = "0065" } = {}) {
  const tables = ["d1_migrations", "users", "user_movies", "movie_profiles", "global_movies", "csv_import_sessions", "csv_import_session_chunks", "remote_csv_import_jobs", "admin_tasks", "admin_task_items", "mdblist_account_state", "mdblist_worker_leases", "mdblist_source_snapshots", "provider_key_usage", "provider_key_rotation", "cloudflare_ai_daily_usage", "groq_model_usage"].filter(name => !missing.includes(name));
  return {
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) { params = values; return statement; },
        async first() {
          if (sql.includes("SELECT 1 AS ok")) return { ok: 1 };
          if (sql.includes("MAX(version)")) return { version: migration };
          if (sql.includes("COUNT(*) AS count FROM mdblist_worker_leases")) return { count: 0 };
          if (sql.includes("COUNT(*) AS count FROM mdblist_source_snapshots")) return { count: 0 };
          if (sql.includes("FROM mdblist_account_state")) return null;
          if (sql.includes("provider_key_usage")) return null;
          return { count: 0 };
        },
        async all() {
          if (sql.includes("sqlite_master")) return { results: tables.map(name => ({ name })) };
          if (sql.includes("FROM d1_migrations")) return { results: [{ name: `${migration}_test.sql` }] };
          if (sql.includes("GROUP BY status")) return { results: [] };
          if (sql.includes("provider_key_usage")) return { results: [] };
          return { results: [] };
        }
      };
      return statement;
    }
  };
}

test("runtime diagnostics report missing database without leaking details", async () => {
  const result = await collectRuntimeDiagnostics({});
  assert.equal(result.ok, false);
  assert.equal(result.checks.find(item => item.id === "d1").status, "error");
  assert.equal(result.checks.find(item => item.id === "turso-archive").status, "error");
});

test("runtime diagnostics verify schema, existing queue and configured key pools", async () => {
  const env = {
    DB: makeDb(),
    TURSO_DB: makeDb(),
    MDBL_API_KEY_1: "secret-one", MDBL_API_KEY_2: "secret-two", MDBL_API_KEY_3: "secret-three",
    TMDB_API_KEY: "tmdb-one", TMDB_API_KEY_2: "tmdb-two", TMDB_API_KEY_3: "tmdb-three",
    OMDB_API_KEY: "omdb-one", OMDB_API_KEY_2: "omdb-two", OMDB_API_KEY_3: "omdb-three",
    GEMINI_API_KEY_1: "gemini-one", GEMINI_API_KEY_2: "gemini-two", GEMINI_API_KEY_3: "gemini-three", GEMINI_API_KEY_4: "gemini-four",
    CFWAI_API_KEY_1: "cloudflare-ai", CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "gateway",
    CLOUDFLARE_D1_DATABASE_ID: "database", CLOUDFLARE_D1_API_TOKEN: "d1-token",
    GROQ_API_KEY_1: "groq-one", GROQ_API_KEY_2: "groq-two", GROQ_API_KEY_3: "groq-three",
    TAVILY_API_KEY: "tavily-one", TAVILY_API_KEY_2: "tavily-two", TAVILY_API_KEY_3: "tavily-three"
  };
  const result = await collectRuntimeDiagnostics(env);
  assert.equal(result.checks.find(item => item.id === "d1").status, "ok");
  assert.equal(result.checks.find(item => item.id === "turso-archive").status, "ok");
  assert.equal(result.checks.find(item => item.id === "schema-tables").status, "ok");
  assert.equal(result.checks.find(item => item.id === "task-queue").status, "ok");
  const mdblistCheck = result.checks.find(item => item.id === "mdblist-accounts");
  assert.equal(mdblistCheck.accounts.length, 3);
  assert.equal(mdblistCheck.accounts.filter(account => account.configured).length, 3);
  assert.match(JSON.stringify(result), /3\/3 API anahtarı yapılandırılmış/);
  assert.equal(JSON.stringify(result).includes("secret-one"), false);
});

test("runtime diagnostics flag missing queue tables and outdated migration", async () => {
  const db = makeDb({ missing: ["admin_task_items"], migration: "0055" });
  const result = await collectRuntimeDiagnostics({ DB: db, TURSO_DB: db });
  assert.equal(result.checks.find(item => item.id === "schema-tables").status, "error");
  assert.equal(result.checks.find(item => item.id === "migration-version").status, "warning");
  assert.equal(result.checks.find(item => item.id === "task-queue").status, "error");
});
