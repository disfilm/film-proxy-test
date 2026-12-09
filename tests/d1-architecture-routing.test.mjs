import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const frontendRoot = resolve(process.env.DISFILM_FRONTEND_DIR || "../../disfilm.github.io-main");

test("dual mode keeps global archive reads on Turso and app writes on D1", async () => {
  const api = await readFile(new URL("../api/worker.js", import.meta.url), "utf8");
  const admin = await readFile(new URL("../admin.js", import.meta.url), "utf8");
  const users = await readFile(new URL("../users.js", import.meta.url), "utf8");
  assert.match(api, /env\.DB = createD1RestAdapter\(env\)/);
  assert.match(api, /createTursoAdapter\(env, true, \{ readOnly: true \}\)/);
  assert.match(admin, /const db = dualMode \? env\?\.TURSO_DB/);
  assert.match(users, /const archiveDB = dualMode \? env\.TURSO_DB/);
  assert.match(admin, /Global film arşivi geçici çift veritabanı modunda salt okunur/);
});

test("dual mode pauses every global archive CSV write path without disabling archive reads", async () => {
  const admin = await readFile(new URL("../admin.js", import.meta.url), "utf8");
  const ui = await readFile(resolve(frontendRoot, "user-ui3.js"), "utf8");
  assert.match(admin, /path === "\/hf-import\/file\/start"/);
  assert.match(admin, /path === "\/hf-import\/remote\/import\/start"/);
  assert.match(admin, /jsonErr\("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı[^\"]*", 423\)/);
  assert.match(admin, /Global film arşivi geçici çift veritabanı modunda salt okunur/);
  assert.match(ui, /let archiveImportEnabled = false/);
  assert.match(ui, /archiveImportEnabled = result\.writeEnabled === true/);
  assert.match(ui, /if \(!archiveImportEnabled\) \{ event\.target\.value = ""; return; \}/);
});

test("global catalogue search distinguishes timeout/errors from an empty result", async () => {
  const frontend = await readFile(resolve(frontendRoot, "app-2.js"), "utf8");
  assert.match(frontend, /setTimeout\(\(\) => controller\.abort\(\), 15000\)/);
  assert.match(frontend, /if \(!res\.ok\) throw new Error\(`Global katalog HTTP/);
  assert.match(frontend, /Global katalog isteği zaman aşımına uğradı/);
  assert.match(frontend, /Global katalogda eşleşme bulunamadı/);
});
