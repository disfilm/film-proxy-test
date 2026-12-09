import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../scripts/d1-migrate.mjs", import.meta.url), "utf8");
const workflow = await readFile(new URL("../.github/workflows/d1-migrate.yml", import.meta.url), "utf8");
const worker = await readFile(new URL("../api/worker.js", import.meta.url), "utf8");
const adapter = await readFile(new URL("../d1-rest-adapter.js", import.meta.url), "utf8");

test("D1 migrations are staged: 43–44, 45–61, then 62+", () => {
  assert.match(migration, /core:\s*\{\s*from:\s*43,\s*to:\s*44,\s*requiresThrough:\s*42/);
  assert.match(migration, /schema:\s*\{\s*from:\s*45,\s*to:\s*61,\s*requiresThrough:\s*44/);
  assert.match(migration, /features:\s*\{\s*from:\s*62,\s*to:\s*null,\s*requiresThrough:\s*61/);
  assert.match(migration, /D1_MIGRATION_PHASE yalnızca core, schema veya features olabilir/);
  assert.match(migration, /d1_migrations/);
  assert.match(migration, /for \(let version = 1; version <= maxApplied; version\+\+\)/);
  assert.match(workflow, /- core\s+- schema\s+- features/);
});

test("Vercel passes D1 secrets to the backend adapter without hardcoding credentials", () => {
  assert.match(worker, /\.\.\.process\.env/);
  assert.match(worker, /createD1RestAdapter\(env\)/);
  assert.match(adapter, /env\.CLOUDFLARE_ACCOUNT_ID/);
  assert.match(adapter, /env\.CLOUDFLARE_D1_DATABASE_ID/);
  assert.match(adapter, /env\.CLOUDFLARE_D1_API_TOKEN/);
  assert.doesNotMatch(adapter, /Bearer\s+[A-Za-z0-9_-]{20,}/);
});
