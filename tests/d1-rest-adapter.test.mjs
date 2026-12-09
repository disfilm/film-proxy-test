import test from "node:test";
import assert from "node:assert/strict";
import { createD1RestAdapter } from "../d1-rest-adapter.js";
import { createTursoAdapterWithClient } from "../turso-adapter-core.js";

test("D1 REST adapter serializes REST parameters and normalizes query results", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      success: true,
      result: [{ success: true, results: [{ id: 7 }], meta: { changes: 0, duration: 1 } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const db = createD1RestAdapter({
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_D1_DATABASE_ID: "database",
      CLOUDFLARE_D1_API_TOKEN: "secret"
    });
    const row = await db.prepare("SELECT '?' AS literal, ? AS id, ? AS optional -- ? ignored").bind(7, null).first();
    assert.deepEqual(row, { id: 7 });
    assert.equal(requestBody.sql, "SELECT '?' AS literal, ? AS id, NULL AS optional -- ? ignored");
    assert.deepEqual(requestBody.params, ["7"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("D1 REST adapter rejects global archive writes before network access", () => {
  const db = createD1RestAdapter({
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_D1_DATABASE_ID: "database",
    CLOUDFLARE_D1_API_TOKEN: "secret"
  });
  assert.throws(
    () => db.prepare("INSERT INTO global_movies(movie_id) VALUES (?)"),
    /global_movies.*yasaktır/
  );
  assert.throws(
    () => db.prepare("DELETE FROM global_movies WHERE movie_id=?"),
    /global_movies.*yasaktır/
  );
});

test("read-only Turso adapter permits SELECT but blocks writes in prepare, batch and exec", async () => {
  const calls = [];
  const client = {
    async execute(query) {
      calls.push(["execute", query]);
      return { rows: [{ ok: 1 }], rowsAffected: 0 };
    },
    async batch(queries, mode) {
      calls.push(["batch", mode, queries]);
      return queries.map(() => ({ rows: [], rowsAffected: 0 }));
    }
  };
  const db = createTursoAdapterWithClient(
    { TEST_TURSO_DATABASE_URL: "libsql://archive", TEST_TURSO_AUTH_TOKEN: "token" },
    true,
    () => client,
    { readOnly: true }
  );
  assert.equal((await db.prepare("SELECT 1 AS ok").first()).ok, 1);
  await db.batch(["SELECT 1"]);
  assert.equal(calls.find(call => call[0] === "batch")[1], "read");
  assert.throws(() => db.prepare("UPDATE global_movies SET title_original='x'"), /salt okunur/);
  await assert.rejects(db.exec("DELETE FROM global_movies"), /salt okunur/);
  await assert.rejects(db.batch(["DELETE FROM global_movies"]), /salt okunur/);
  assert.equal(calls.filter(call => call[0] === "execute").length, 1);
});

test("D1 REST adapter retries a 429 once using Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ success: false, errors: [{ message: "rate limited" }] }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "0.001" }
    });
    return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ ok: 1 }], meta: {} }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const db = createD1RestAdapter({ CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_D1_DATABASE_ID: "database", CLOUDFLARE_D1_API_TOKEN: "secret" });
    assert.deepEqual(await db.prepare("SELECT 1 AS ok").first(), { ok: 1 });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("D1 REST adapter accumulates per-request rows_written without a database counter write", async () => {
  const originalFetch = globalThis.fetch;
  const metrics = { rowsWritten: 0, exactRowsWritten: 0, estimatedRowsWritten: 0, writeStatements: 0, apiRequests: 0, byOperation: { insert: 0, update: 0, delete: 0, other: 0 } };
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.batch.length, 3);
    return new Response(JSON.stringify({
      success: true,
      result: [
        { success: true, results: [], meta: { rows_written: 2, changes: 2 } },
        { success: true, results: [], meta: { rows_written: 3, changes: 3 } },
        { success: true, results: [], meta: { rows_written: 0, changes: 0 } }
      ]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const db = createD1RestAdapter({
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_D1_DATABASE_ID: "database",
      CLOUDFLARE_D1_API_TOKEN: "secret",
      D1_WRITE_METRICS: metrics
    });
    await db.batch([
      { sql: "INSERT INTO movie_profiles(movie_id) VALUES (?)", args: ["1"] },
      { sql: "UPDATE movie_profiles SET title=? WHERE movie_id=?", args: ["x", "1"] },
      { sql: "DELETE FROM movie_profiles WHERE movie_id=?", args: ["missing"] }
    ]);
    assert.equal(metrics.rowsWritten, 5);
    assert.equal(metrics.exactRowsWritten, 5);
    assert.equal(metrics.estimatedRowsWritten, 0);
    assert.equal(metrics.writeStatements, 2);
    assert.equal(metrics.apiRequests, 1);
    assert.deepEqual(metrics.byOperation, { insert: 2, update: 3, delete: 0, other: 0 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
