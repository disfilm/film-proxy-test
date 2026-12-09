// Durable, at-least-once admin task queue backed by the active application database (D1 during the temporary dual mode).
import { handleMovieDetails } from "./research.js";
import { bulkRemoveListRows } from "./users.js";
import { enrichClassic } from "./enrich.js";
import { getProfileRow, putProfileRow, putFieldRows } from "./db.js";
import SETTINGS from "./settings.js";

const now = () => Math.floor(Date.now() / 1000);
function getGlobalArchiveDB(env) {
  const dualMode = String(env?.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual";
  const db = dualMode ? env?.TURSO_DB : (env?.TURSO_DB || env?.DB);
  if (!db) throw new Error("Global film arşivi için salt okunur Turso bağlantısı kullanılamıyor.");
  return db;
}

function csvValuePresent(value) {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
}
export function csvImportedProfileFields(data) {
  const out = {};
  for (const key of ["original_language", "spoken_languages", "overview", "keywords", "production_companies", "budget", "revenue", "adult", "poster_path", "backdrop_path", "vote_average", "vote_count"]) {
    if (csvValuePresent(data?.[key])) out[key] = data[key];
  }
  if (Array.isArray(data?.writers) && data.writers.length) out.writers = data.writers.map(name => ({ name: String(name).trim(), profile_path: null })).filter(person => person.name);
  if (Array.isArray(data?.cast_names) && data.cast_names.length) out.cast = data.cast_names.map(name => ({ name: String(name).trim(), profile_path: null })).filter(person => person.name);
  return out;
}
async function applyGlobalCsvFieldsToProfile(env, tmdbId) {
  const archiveDB = getGlobalArchiveDB(env);
  const row = await archiveDB.prepare(`SELECT data_json FROM global_movies WHERE tmdb_id=? ORDER BY updated_at DESC LIMIT 1`).bind(Number(tmdbId)).first();
  if (!row) return { applied: [], skipped: 0 };
  let data = {};
  try { data = JSON.parse(row.data_json || "{}"); } catch {}
  const incoming = csvImportedProfileFields(data);
  if (!Object.keys(incoming).length) return { applied: [], skipped: 0 };
  const existing = await getProfileRow(env, String(tmdbId));
  if (!existing?.data) return { applied: [], skipped: Object.keys(incoming).length };
  const profile = { ...existing.data };
  const applied = [];
  for (const [field, value] of Object.entries(incoming)) {
    if (csvValuePresent(profile[field])) continue; // güvenilir mevcut kaynak verisi ezilmez
    profile[field] = value;
    applied.push(field);
  }
  if (applied.length) {
    await putProfileRow(env, String(tmdbId), existing.data.title, existing.data.year, profile, false);
    await putFieldRows(env, String(tmdbId), applied, Object.fromEntries(applied.map(field => [field, "csv"])));
  }
  return { applied, skipped: Object.keys(incoming).length - applied.length };
}


async function seedGlobalArchiveTaskPage(env, task, payload) {
  const archiveDB = getGlobalArchiveDB(env);
  const cursor = String(payload.cursor || "");
  const page = await archiveDB.prepare(`
    SELECT CAST(tmdb_id AS TEXT) AS movie_id
    FROM global_movies
    WHERE tmdb_id IS NOT NULL AND CAST(tmdb_id AS TEXT) > ?
    GROUP BY CAST(tmdb_id AS TEXT)
    ORDER BY CAST(tmdb_id AS TEXT)
    LIMIT 500
  `).bind(cursor).all();
  const rows = page.results || [];
  const ids = [...new Set(rows.map(row => String(row.movie_id || "")).filter(Boolean))];
  const existing = new Set();
  for (let offset = 0; offset < ids.length; offset += 400) {
    const part = ids.slice(offset, offset + 400);
    if (!part.length) continue;
    const placeholders = part.map(() => "?").join(",");
    const found = await env.DB.prepare(
      `SELECT CAST(movie_id AS TEXT) AS movie_id FROM movie_profiles WHERE CAST(movie_id AS TEXT) IN (${placeholders})`
    ).bind(...part).all();
    for (const row of found.results || []) existing.add(String(row.movie_id));
  }
  const missing = ids.filter(id => !existing.has(id));
  const ts = now();
  let insertedMovieItems = 0;
  for (let offset = 0; offset < missing.length; offset += 50) {
    const part = missing.slice(offset, offset + 50);
    const results = await env.DB.batch(part.map(movieId => env.DB.prepare(`
      INSERT OR IGNORE INTO admin_task_items
        (id, task_id, item_key, payload_json, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
    `).bind(crypto.randomUUID(), task.id, `global:${movieId}`, JSON.stringify({ movieId }), ts, ts)));
    insertedMovieItems += (results || []).reduce((sum, result) => sum + Number(result?.meta?.changes || 0), 0);
  }
  const hasMore = rows.length === 500;
  const nextCursor = rows.length ? String(rows[rows.length - 1].movie_id) : cursor;
  let insertedNextSeed = 0;
  if (hasMore) {
    const result = await env.DB.prepare(`
      INSERT OR IGNORE INTO admin_task_items
        (id, task_id, item_key, payload_json, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
    `).bind(
      crypto.randomUUID(), task.id, `__global_seed__:${nextCursor}`,
      JSON.stringify({ seedGlobalArchive: true, cursor: nextCursor }), ts, ts
    ).run();
    insertedNextSeed = Number(result?.meta?.changes || 0);
  }
  // Recompute from durable queue rows rather than incrementing: if an invocation
  // dies after inserting rows but before updating the summary, a retry stays exact.
  await env.DB.prepare(`UPDATE admin_tasks
    SET total=(SELECT COUNT(*) FROM admin_task_items WHERE task_id=?), updated_at=?
    WHERE id=?`).bind(task.id, ts, task.id).run();
  return { scanned: rows.length, queued: insertedMovieItems, hasMore, nextSeedQueued: insertedNextSeed > 0 };
}

async function taskPermissionStillValid(env, task) {
  const permissionByType = {
    refresh_cards: "db_cards_bulk_refresh",
    create_cards: "db_cards_bulk_open",
    delete_cards: "db_cards_bulk_delete",
    create_csv_cards: "csv_cards_bulk_open",
    refresh_csv_cards: "csv_cards_bulk_refresh",
    remove_csv_cards: "csv_cards_bulk_remove",
    delete_csv_cards: "csv_cards_bulk_delete",
    remove_external_import: "external_import_bulk_remove",
    delete_external_import: "external_import_bulk_delete",
    delete_list: null,
    mdblist_enrich: "db_cards_bulk_refresh"
  };
  let permission = permissionByType[task.task_type] || null;
  if (task.task_type === "delete_list") {
    let target = {};
    try { target = JSON.parse(task.target || "{}"); } catch {}
    permission = Array.isArray(target.movieIds) ? "lists_bulk_remove" : "lists_bulk_clear";
  }
  if (!permission) return false;
  const user = await env.DB.prepare(
    "SELECT is_admin FROM users WHERE id = ?"
  ).bind(task.admin_user_id).first();
  if (Number(user?.is_admin || 0) === 1) return true;
  const row = await env.DB.prepare(
    "SELECT 1 FROM user_permissions WHERE user_id = ? AND permission = ? LIMIT 1"
  ).bind(task.admin_user_id, permission).first();
  return !!row;
}

async function refreshTaskSummary(env, taskId) {
  const ts = now();
  await env.DB.prepare(`
    UPDATE admin_tasks
    SET done = (SELECT COUNT(*) FROM admin_task_items WHERE task_id = ? AND status = 'completed'),
        failed = (SELECT COUNT(*) FROM admin_task_items WHERE task_id = ? AND status = 'failed'),
        status = CASE
          WHEN status = 'cancelled' THEN 'cancelled'
          WHEN EXISTS (SELECT 1 FROM admin_task_items WHERE task_id = ? AND status = 'failed') THEN 'failed'
          WHEN EXISTS (SELECT 1 FROM admin_task_items WHERE task_id = ? AND status IN ('pending','running')) THEN 'running'
          ELSE 'completed'
        END,
        updated_at = ?,
        finished_at = CASE
          WHEN NOT EXISTS (SELECT 1 FROM admin_task_items WHERE task_id = ? AND status IN ('pending','running'))
          THEN COALESCE(finished_at, ?)
          ELSE NULL
        END
    WHERE id = ?
  `).bind(taskId, taskId, taskId, taskId, ts, taskId, ts, taskId).run();
}

async function processOne(env, onlyTaskId = null, accountNo = null) {
  const ts = now();
  // Atomic claim: one invocation owns one item. Expired leases are reclaimed.
  const item = await env.DB.prepare(`
    UPDATE admin_task_items
    SET status = 'running',
        payload_json = CASE WHEN ? IS NOT NULL AND json_extract(payload_json, '$.accountNo') IS NULL THEN json_set(payload_json, '$.accountNo', ?) ELSE payload_json END,
        attempts = attempts + 1,
        lease_until = ?,
        started_at = COALESCE(started_at, ?),
        updated_at = ?
    WHERE id = (
      SELECT i.id
      FROM admin_task_items i
      JOIN admin_tasks t ON t.id = i.task_id
      WHERE t.status = 'running'
        AND (? IS NULL OR t.id = ?)
        AND ((? IS NULL AND t.task_type != 'mdblist_enrich') OR (? IS NOT NULL AND t.task_type = 'mdblist_enrich' AND (json_extract(i.payload_json, '$.accountNo') IS NULL OR CAST(json_extract(i.payload_json, '$.accountNo') AS INTEGER) = ?)))
        AND (i.status = 'pending' OR (i.status = 'running' AND i.lease_until < ?))
        AND (
          COALESCE(json_extract(i.payload_json, '$.finalize'), 0) != 1
          OR NOT EXISTS (
            SELECT 1
            FROM admin_task_items prior
            WHERE prior.task_id = i.task_id
              AND prior.item_key != i.item_key
              AND prior.status != 'completed'
          )
        )
      ORDER BY t.created_at ASC, i.id ASC
      LIMIT 1
    )
    RETURNING *
  `).bind(accountNo, accountNo, ts + 600, ts, ts, onlyTaskId, onlyTaskId, accountNo, accountNo, accountNo, ts).first();

  if (!item) return false;

  const task = await env.DB.prepare(
    "SELECT * FROM admin_tasks WHERE id = ?"
  ).bind(item.task_id).first();

  if (!task || task.status === "cancelled") {
    await env.DB.prepare(
      "UPDATE admin_task_items SET status='cancelled', lease_until=NULL, updated_at=? WHERE id=?"
    ).bind(now(), item.id).run();
    if (task) await refreshTaskSummary(env, task.id);
    return true;
  }

  let accountPoolBlocked = false;
  try {
    if (!(await taskPermissionStillValid(env, task))) {
      throw new Error("Görev sahibinin ilgili işlem yetkisi kaldırılmış.");
    }

    const payload = JSON.parse(item.payload_json || "{}");
    const movieId = String(payload.movieId || "");

    if (task.task_type === "mdblist_enrich") {
      if (!movieId) throw new Error("MDBList görevi için movieId bulunamadı.");
      const existing = await getProfileRow(env, movieId);
      if (!existing?.data) throw new Error("Film profili bulunamadı; önce film kartı oluşturulmalı.");
      const numericId = Number(String(movieId).replace(/^tmdb:/, ""));
      if (!Number.isFinite(numericId) || numericId <= 0) throw new Error("MDBList görevi yalnızca TMDB kimlikli film profillerini destekler.");
      const movie = { ...existing.data, id: numericId, _mdblistAccountNo: Number(payload.accountNo) };
      const result = await enrichClassic(env, movie, ["mdblist", "actor_count"], null);
      if (!result.updates?.mdblist) {
        const detail = (result.errors || []).map(x => x.error).filter(Boolean).join("; ");
        throw new Error(detail || "MDBList yanıtında film verisi alınamadı.");
      }
      const merged = { ...existing.data, ...result.updates };
      if (movie.imdb_id && !merged.imdb_id) merged.imdb_id = movie.imdb_id;
      await putProfileRow(env, movieId, existing.data.title, existing.data.year, merged, false);
      const fields = ["mdblist"];
      const sourceLookup = { mdblist: "mdblist" };
      if (result.updates.actor_count != null) { fields.push("actor_count"); sourceLookup.actor_count = result.updates.actor_count_source || "tmdb"; }
      await putFieldRows(env, movieId, fields, sourceLookup);
    } else if (task.task_type === "delete_cards" || task.task_type === "delete_csv_cards") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM movie_profile_fields WHERE movie_id = ?").bind(movieId),
        env.DB.prepare("DELETE FROM movie_profiles WHERE movie_id = ?").bind(movieId),
        env.DB.prepare("UPDATE user_movies SET tmdb_id = NULL, updated_at = ? WHERE tmdb_id = ?")
          .bind(now(), Number(movieId) || movieId)
      ]);
    } else if (task.task_type === "delete_list" || task.task_type === "remove_csv_cards") {
      if (payload.clearAll === true) {
        const { results: currentRows } = await env.DB.prepare(`
          SELECT movie_id FROM user_movies WHERE user_id=? AND list_type=?
        `).bind(Number(payload.userId), String(payload.listType)).all();
        if (Number(payload.expectedCount) !== (currentRows || []).length) {
          throw new Error("Liste görev kuyruğuna alındıktan sonra değişmiş; güvenlik için sıfırlama durduruldu.");
        }
      }
      await bulkRemoveListRows(
        env,
        Number(payload.userId),
        String(payload.listType),
        payload.clearAll === true ? null : [movieId]
      );
    } else if (task.task_type === "create_csv_cards") {
      const { refreshCardForImdb } = await import("./users.js");
      const result = await refreshCardForImdb(env, payload.imdbId, null, payload);
      await env.DB.prepare(`
        UPDATE user_movies SET tmdb_id=?, updated_at=?
        WHERE user_id=? AND list_type=? AND movie_id=? AND source='csv'
      `).bind(result.tmdbId, now(), payload.userId, payload.listType, payload.movieId).run();
    } else if (
      task.task_type === "refresh_cards" ||
      task.task_type === "create_cards" ||
      task.task_type === "refresh_csv_cards"
    ) {
      if (payload.seedGlobalArchive === true) {
        await seedGlobalArchiveTaskPage(env, task, payload);
      } else {
        if (!movieId) throw new Error("Görev öğesinde movieId bulunamadı.");
        await handleMovieDetails(
        env,
        { movie: { id: Number(movieId) || movieId }, forceAll: true },
        null
      );
        if (task.task_type === "create_cards") {
          await applyGlobalCsvFieldsToProfile(env, movieId);
        }
      }
    } else if (task.task_type === "remove_external_import" || task.task_type === "delete_external_import") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        throw new Error("Turso global film arşivi geçici çift veritabanı modunda salt okunur; harici arşiv silme görevi engellendi.");
      }
      if (payload.finalize) {
        await env.DB.prepare(
          "DELETE FROM import_jobs WHERE source_dataset = ?"
        ).bind(payload.sourceDataset).run();
      } else {
        await env.DB.prepare(
          "DELETE FROM global_movies WHERE movie_id = ? AND source_dataset = ?"
        ).bind(movieId, payload.sourceDataset).run();
      }
    } else {
      throw new Error(`Desteklenmeyen görev türü: ${task.task_type}`);
    }

    await env.DB.prepare(`
      UPDATE admin_task_items
      SET status='completed', lease_until=NULL, last_error=NULL,
          finished_at=?, updated_at=?
      WHERE id=? AND status='running'
    `).bind(now(), now(), item.id).run();
  } catch (error) {
    const message = String(error?.message || error).slice(0, 1000);
    accountPoolBlocked = task.task_type === "mdblist_enrich" && /quota|kota|beklemede|cooldown|429|yetkisiz/i.test(message);
    const terminal = !accountPoolBlocked && (Number(item.attempts || 0) >= Number(SETTINGS.mdblist?.taskMaxAttempts || 4) || error?.code === "ambiguous");
    await env.DB.prepare(`
      UPDATE admin_task_items
      SET status=?, lease_until=NULL, last_error=?, updated_at=?,
          payload_json=CASE WHEN ?=1 THEN json_remove(payload_json,'$.accountNo') ELSE payload_json END,
          finished_at=CASE WHEN ? = 1 THEN ? ELSE NULL END
      WHERE id=? AND status='running'
    `).bind(
      terminal ? "failed" : "pending",
      message,
      now(),
      accountPoolBlocked ? 1 : 0,
      terminal ? 1 : 0,
      now(),
      item.id
    ).run();
    console.error("[admin-task-item]", task.id, item.item_key, message);
  }

  await refreshTaskSummary(env, task.id);
  return !accountPoolBlocked;
}

async function acquireMDBListWorkerLease(env, accountNo) {
  const ts = now();
  const workerId = `mdbl-${accountNo}-${crypto.randomUUID()}`;
  const leaseSeconds = Number(SETTINGS.mdblist?.workerLeaseSeconds || 900);
  await env.DB.prepare("DELETE FROM mdblist_worker_leases WHERE lease_until < ?").bind(ts).run();
  const result = await env.DB.prepare(`
    INSERT INTO mdblist_worker_leases(worker_id,account_no,lease_until,created_at)
    SELECT ?,?,?,?
    WHERE (SELECT COUNT(*) FROM mdblist_worker_leases WHERE account_no=? AND lease_until>=?) < ?
  `).bind(workerId, accountNo, ts + leaseSeconds, ts, accountNo, ts, Number(SETTINGS.mdblist?.workerConcurrencyPerAccount || 1)).run();
  return Number(result?.meta?.changes || 0) > 0 ? workerId : null;
}

async function runMDBListAccountPool(env, accountNo, maxItems, onlyTaskId) {
  const key = String(env[`MDBL_API_KEY_${accountNo}`] || "").trim();
  if (!key) return 0;
  const concurrency = Math.max(1, Math.min(5, Number(SETTINGS.mdblist?.workerConcurrencyPerAccount || 1)));
  const itemLimit = Math.max(1, Math.min(maxItems, Number(SETTINGS.mdblist?.workerItemsPerInvocation || 3)));
  const workers = Array.from({ length: concurrency }, async () => {
    const leaseId = await acquireMDBListWorkerLease(env, accountNo);
    if (!leaseId) return 0;
    let processed = 0;
    try {
      for (let i = 0; i < itemLimit; i++) {
        const didWork = await processOne(env, onlyTaskId, accountNo);
        if (!didWork) break;
        processed++;
      }
      return processed;
    } finally {
      await env.DB.prepare("DELETE FROM mdblist_worker_leases WHERE worker_id=?").bind(leaseId).run().catch(() => {});
    }
  });
  return (await Promise.all(workers)).reduce((sum, value) => sum + value, 0);
}

/** Eski MDBList kaynak snapshot kayıtlarını merkezi mdblist retention süresine göre temizler. */
export async function cleanupMDBListSourceSnapshots(env) {
  if (!env?.DB) return { deleted: 0, skipped: true };
  const retentionDays = Math.max(1, Number(SETTINGS.retention?.fieldDays?.mdblist || 30));
  const batchSize = Math.max(1, Math.min(5000, Number(SETTINGS.retention?.mdblistSnapshotCleanupBatchSize || 1000)));
  const cutoff = now() - retentionDays * 86400;
  const result = await env.DB.prepare(`
    DELETE FROM mdblist_source_snapshots
    WHERE rowid IN (
      SELECT rowid FROM mdblist_source_snapshots
      WHERE fetched_at < ? ORDER BY fetched_at ASC LIMIT ?
    )
  `).bind(cutoff, batchSize).run();
  return { deleted: Number(result?.meta?.changes || 0), retentionDays, batchSize };
}

export async function processAdminTaskQueue(env, maxItems = 1, onlyTaskId = null) {
  if (!env?.DB) throw new Error("D1 uygulama veritabanı bağlantısı gerekli.");
  const limit = Math.max(1, Math.min(5, Number(maxItems) || 1));
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const didWork = await processOne(env, onlyTaskId, null);
    if (!didWork) break;
    processed++;
  }
  for (let accountNo = 1; accountNo <= 3; accountNo++) {
    if (String(env[`MDBL_API_KEY_${accountNo}`] || "").trim()) continue;
    await env.DB.prepare(`
      UPDATE admin_task_items SET payload_json=json_remove(payload_json,'$.accountNo'),updated_at=?
      WHERE status='pending' AND CAST(json_extract(payload_json,'$.accountNo') AS INTEGER)=?
        AND task_id IN (SELECT id FROM admin_tasks WHERE task_type='mdblist_enrich' AND status='running')
    `).bind(now(), accountNo).run();
  }
  const pendingMDBList = await env.DB.prepare(`SELECT 1 FROM admin_tasks WHERE task_type='mdblist_enrich' AND status='running' AND (? IS NULL OR id=?) LIMIT 1`).bind(onlyTaskId, onlyTaskId).first();
  const accountResults = pendingMDBList
    ? await Promise.all([1, 2, 3].map(accountNo => runMDBListAccountPool(env, accountNo, limit, onlyTaskId)))
    : [0, 0, 0];
  // Retention cleanup shares the existing scheduled admin-task invocation; no new scheduler/queue is introduced.
  let snapshotCleanup = { deleted: 0 };
  try { snapshotCleanup = await cleanupMDBListSourceSnapshots(env); }
  catch (error) { console.warn("[mdblist-snapshot-retention]", error?.message || error); }
  return { processed: processed + accountResults.reduce((sum, value) => sum + value, 0), regularProcessed: processed, mdblistProcessed: accountResults.reduce((sum, value) => sum + value, 0), mdblistByAccount: accountResults.map((count, index) => ({ account: index + 1, processed: count })), mdblistSnapshotCleanup: snapshotCleanup };
}
