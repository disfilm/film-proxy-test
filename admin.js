// admin.js — /admin/users listesinde rating_visibility döndürüldü
// Faz 3: CORS temizlendi (yerel "*" + credentials çelişkisi giderildi; index.js corsHeaders(request) ekler)
import { getCurrentUserWithAdminBridge } from "./auth.js";
import { processAdminTaskQueue } from "./admin-task-queue.js";
import SETTINGS from "./settings.js";
import { inspectRemoteCsv, fetchRemoteCsvRangeBytes, inspectRemoteCsvHeaders, splitRemoteCsvRecords } from "./remote-csv.js";
import { createHash } from "node:crypto";

// === CORS: sadece method + header. Origin ve Credentials index.js son katmanı tarafından eklenir. ===
const CORS = { "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
function jsonRes(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }); }
function jsonErr(msg, status = 500) { return jsonRes({ error: String(msg) }, status); }
function safeJSON(t, fb = null) { try { return JSON.parse(t); } catch { return fb; } }
function getGlobalArchiveDB(env) {
  const dualMode = String(env?.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual";
  const db = dualMode ? env?.TURSO_DB : (env?.TURSO_DB || env?.DB);
  if (!db) throw new Error("Global film arşivi için salt okunur Turso bağlantısı kullanılamıyor.");
  return db;
}
function stableJSON(value) {
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

async function requireAdmin(env, request) {
  const sess = await getCurrentUserWithAdminBridge(env, request);
  if (!sess || sess.is_suspended) {
    throw Object.assign(new Error("Giriş gerekli"), { status: 401 });
  }

  const path = new URL(request.url).pathname.replace(/^\/admin/, "");
  const isBulkRoute = path.startsWith("/bulk/");
  const isExternalReadRoute =
    path === "/hf-import/datasets" ||
    path === "/hf-import/dataset-rows";

  if (!sess.is_admin && !isBulkRoute && !isExternalReadRoute) {
    throw Object.assign(new Error("Admin yetkisi gerekli"), { status: 403 });
  }
  return sess;
}

const MANAGEMENT_PERMISSIONS = [
  "user_lists_view",
  "lists_bulk_remove",
  "lists_bulk_clear",
  "db_cards_view",
  "db_cards_bulk_open",
  "db_cards_bulk_refresh",
  "db_cards_bulk_delete",
  "csv_cards_view",
  "csv_cards_bulk_open",
  "csv_cards_bulk_refresh",
  "csv_cards_bulk_remove",
  "csv_cards_bulk_delete",
  "external_import_view",
  "external_import_bulk_remove",
  "external_import_bulk_delete"
];

const ALLOWED_PERMS = new Set([
  "refresh_movie",
  "edit_suggestions_approve",
  "comment_approve",
  "user_manage",
  "field_unlock",
  "csv_import_cards",
  "view_private",
  ...MANAGEMENT_PERMISSIONS
]);

const BULK_TASK_PERMISSIONS = {
  refresh_cards: "db_cards_bulk_refresh",
  create_cards: "db_cards_bulk_open",
  delete_cards: "db_cards_bulk_delete",
  create_csv_cards: "csv_cards_bulk_open",
  refresh_csv_cards: "csv_cards_bulk_refresh",
  remove_csv_cards: "csv_cards_bulk_remove",
  delete_csv_cards: "csv_cards_bulk_delete",
  remove_external_import: "external_import_bulk_remove",
  delete_external_import: "external_import_bulk_delete",
  mdblist_enrich: "db_cards_bulk_refresh"
};

function hashListSnapshot(rows) {
  let hash = 2166136261;
  for (const row of rows || []) {
    const value = `${String(row.movie_id || "")}\u0000${row.user_rating == null ? "" : String(row.user_rating)}\u0001`;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function triggerAdminTaskRunner(request, env, ctx) {
  const secret = String(env.TASK_RUNNER_SECRET || "");
  if (!secret || typeof ctx?.waitUntil !== "function") return;
  const target = new URL("/internal/run-admin-tasks", request.url);
  const kickoff = fetch(target, {
    method: "POST",
    headers: { "Authorization": `Bearer ${secret}` }
  }).then(response => {
    if (!response.ok) throw new Error(`Görev başlatma HTTP ${response.status}`);
  }).catch(error => console.error("[admin-task-kickoff]", error?.stack || error));
  ctx.waitUntil(kickoff);
}

function permissionForTask(task) {
  if (task?.task_type === "delete_list") {
    try {
      const parsed = JSON.parse(task.target || "null");
      if (parsed && Array.isArray(parsed.movieIds)) return "lists_bulk_remove";
    } catch {}
    return "lists_bulk_clear";
  }
  return BULK_TASK_PERMISSIONS[task?.task_type] || null;
}

async function hasExactPermission(env, sess, permission) {
  if (sess?.is_admin) return true;
  if (!sess || !permission) return false;
  try {
    const row = await env.DB.prepare(
      "SELECT 1 FROM user_permissions WHERE user_id = ? AND permission = ? LIMIT 1"
    ).bind(sess.user_id, permission).first();
    return !!row;
  } catch {
    return false;
  }
}

async function hasAnyBulkPermission(env, sess) {
  if (sess?.is_admin) return true;
  const permissions = [...Object.values(BULK_TASK_PERMISSIONS), "lists_bulk_remove", "lists_bulk_clear"];
  try {
    const placeholders = permissions.map(() => "?").join(",");
    const row = await env.DB.prepare(
      `SELECT 1 FROM user_permissions WHERE user_id = ? AND permission IN (${placeholders}) LIMIT 1`
    ).bind(sess.user_id, ...permissions).first();
    return !!row;
  } catch {
    return false;
  }
}

function _globalRowHash(s) {
  let h = 0;
  const str = String(s || "");
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return h.toString(36);
}
function _cleanImdb(v) { return String(v || "").replace(/^tt/i, "").trim(); }
function _globalMovieId(row) {
  const imdb = _cleanImdb(row.imdb_id || row.Const || row.imdbId);
  if (imdb) return "imdb:" + imdb;
  const tmdb = parseInt(row.tmdb_id || row.tmdbId);
  if (Number.isFinite(tmdb)) return "tmdb:" + tmdb;
  return "row:" + _globalRowHash(String(row.title_original || row.title || "") + "|" + String(row.year || ""));
}
function _csvNonEmpty(value) {
  if (value == null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return true;
}
function _csvConvert(value, type) {
  if (!_csvNonEmpty(value)) return { present: false };
  if (type === "text") return { present: true, value: String(value).trim() };
  if (type === "list") {
    const values = Array.isArray(value) ? value : String(value).split(",");
    const list = values.map(v => String(v ?? "").trim()).filter(Boolean);
    return list.length ? { present: true, value: list } : { present: false };
  }
  if (type === "image_path") {
    const normalized = String(value).trim();
    if (!normalized) return { present: false };
    if (/^https:\/\//i.test(normalized)) {
      try { const parsed = new URL(normalized); if (parsed.username || parsed.password) return { present: false }; return { present: true, value: parsed.href }; } catch { return { present: false }; }
    }
    if (!normalized.startsWith("/") || normalized.startsWith("//") || normalized.includes("\\") || normalized.split("/").includes("..")) return { present: false };
    return { present: true, value: normalized };
  }
  if (type === "boolean") {
    if (typeof value === "boolean") return { present: true, value };
    const normalized = String(value).trim().toLowerCase();
    if (["true", "1", "yes", "y", "evet"].includes(normalized)) return { present: true, value: true };
    if (["false", "0", "no", "n", "hayır", "hayir"].includes(normalized)) return { present: true, value: false };
    return { present: false };
  }
  if (type === "integer" || type === "number") {
    const normalized = typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
    if (!Number.isFinite(normalized) || (type === "integer" && !Number.isSafeInteger(normalized))) return { present: false };
    return { present: true, value: normalized };
  }
  return { present: false };
}
export function normalizeAdminCsvRow(input) {
  const row = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const raw = row._raw_csv && typeof row._raw_csv === "object" ? row._raw_csv : row;
  const config = SETTINGS.csvImport?.admin;
  const normalized = {};
  const cleanRaw = {};
  const csvErrors = [];
  for (const field of config?.fields || []) {
    let value;
    let sourceHeader = null;
    let blankHeader = null;
    let found = false;
    for (const header of field.headers || []) {
      if (!Object.prototype.hasOwnProperty.call(raw, header)) continue;
      if (_csvNonEmpty(raw[header])) { value = raw[header]; sourceHeader = header; found = true; break; }
      if (blankHeader == null) blankHeader = header;
    }
    if (!found && blankHeader != null) { value = raw[blankHeader]; sourceHeader = blankHeader; found = true; }
    if (!found && Object.prototype.hasOwnProperty.call(row, field.key)) { value = row[field.key]; found = true; }
    if (!found) continue;
    if (!_csvNonEmpty(value)) {
      if (field.emptyPolicy === "clear") normalized[field.key] = null;
      continue;
    }
    const converted = _csvConvert(value, field.converter || field.type);
    if (converted.present) {
      normalized[field.key] = converted.value;
      if (sourceHeader) cleanRaw[sourceHeader] = raw[sourceHeader];
    } else {
      const action = field.invalidPolicy === "clear" ? "cleared" : "preserved_existing";
      if (action === "cleared") normalized[field.key] = null;
      const safeValue = String(value ?? "").replace(/[\r\n\t]+/g, " ").slice(0, 120);
      csvErrors.push({
        field: field.key,
        header: sourceHeader || field.key,
        reason: "invalid_value",
        expectedType: field.converter || field.type || "text",
        safeValue,
        action
      });
    }
  }
  return { ...normalized, _raw_csv: cleanRaw, _csv_errors: csvErrors };
}
export function getAdminCsvHeaderReview(headers = []) {
  const fields = SETTINGS.csvImport?.admin?.fields || [];
  const accepted = new Set(fields.flatMap(field => field.headers || []));
  const incoming = [...new Set((headers || []).map(value => String(value)))];
  const matching = incoming.filter(header => accepted.has(header));
  const unknown = incoming.filter(header => !accepted.has(header));
  const missing = fields.filter(field => !(field.headers || []).some(header => incoming.includes(header))).map(field => ({ key: field.key, description: field.description, headers: field.headers }));
  return { matching, missing, unknown, fields: fields.map(({ key, target, source, headers: names, type, converter, description, required, emptyPolicy, invalidPolicy }) => ({ key, target: target || key, source: source || "catalog", headers: names, type, converter: converter || type, description, required: !!required, emptyPolicy: emptyPolicy || "preserve_existing", invalidPolicy: invalidPolicy || "preserve_existing" })) };
}

async function _upsertGlobalRows(env, rows, dataset, revision, atomicTail = null) {
  if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
    throw new Error("Global film arşivi geçici çift veritabanı modunda salt okunur. Turso yazma kotası açılana kadar CSV arşiv aktarımı duraklatıldı.");
  }
  const now = Math.floor(Date.now() / 1000);
  const stmts = [];
  let skipped = 0;
  let invalidFields = 0;
  const fieldErrors = [];
  for (let rowOffset = 0; rowOffset < rows.length; rowOffset++) {
    const row = rows[rowOffset];
    const imdb = _cleanImdb(row.imdb_id || row.Const || row.imdbId);
    const tmdb = parseInt(row.tmdb_id || row.tmdbId);
    const movieId = _globalMovieId(row);
    const titleOriginal = String(row.title_original || row.original_title || row.title || "").trim();
    if (!imdb && !Number.isFinite(tmdb) && !titleOriginal) { skipped++; continue; }
    const titleTr = String(row.title_tr || row.title || "").trim();
    const year = parseInt(row.year) || null;
    const runtime = parseInt(row.runtime) || null;
    const imdbRating = row.imdb_rating != null ? Number(row.imdb_rating) : (row.imdbRating != null ? Number(row.imdbRating) : null);
    const imdbVotes = parseInt(String(row.imdb_votes || row.imdbVotes || "").replace(/[^\d]/g, "")) || null;
    const genres = Array.isArray(row.genres) ? row.genres.join(", ") : String(row.genres || "");
    const directors = Array.isArray(row.directors) ? row.directors.join(", ") : String(row.directors || "");
    const normalizedRow = normalizeAdminCsvRow(row);
    const rowErrors = normalizedRow._csv_errors || [];
    invalidFields += rowErrors.length;
    for (const error of rowErrors) {
      if (fieldErrors.length >= 200) break;
      fieldErrors.push({ ...error, rowOffset });
    }
    const cleanNormalized = Object.fromEntries(Object.entries(normalizedRow).filter(([key]) => key !== "_csv_errors"));
    const dataJson = JSON.stringify(cleanNormalized);
    const rowHash = _globalRowHash(`${imdb}|${titleOriginal}|${year}|${dataset}|${revision || ""}`);
    stmts.push(env.DB.prepare(
      `INSERT INTO global_movies (movie_id, imdb_id, tmdb_id, title_original, title_tr, year, runtime, imdb_rating, imdb_votes, genres, directors, source_dataset, source_revision, source_row_hash, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(movie_id) DO UPDATE SET
         imdb_id = COALESCE(excluded.imdb_id, global_movies.imdb_id),
         tmdb_id = COALESCE(excluded.tmdb_id, global_movies.tmdb_id),
         title_original = COALESCE(excluded.title_original, global_movies.title_original),
         title_tr = COALESCE(excluded.title_tr, global_movies.title_tr),
         year = COALESCE(excluded.year, global_movies.year),
         runtime = COALESCE(excluded.runtime, global_movies.runtime),
         imdb_rating = COALESCE(excluded.imdb_rating, global_movies.imdb_rating),
         imdb_votes = COALESCE(excluded.imdb_votes, global_movies.imdb_votes),
         genres = COALESCE(excluded.genres, global_movies.genres),
         directors = COALESCE(excluded.directors, global_movies.directors),
         source_dataset = excluded.source_dataset,
         source_revision = excluded.source_revision,
         source_row_hash = excluded.source_row_hash,
         data_json = json_patch(COALESCE(global_movies.data_json, '{}'), excluded.data_json),
         updated_at = excluded.updated_at`
    ).bind(movieId, imdb || null, Number.isFinite(tmdb) ? tmdb : null, titleOriginal || null, titleTr || null, year, runtime, imdbRating, imdbVotes, genres || null, directors || null, dataset, revision || null, rowHash, dataJson, now, now));
  }
  if (atomicTail) {
    const tail = typeof atomicTail === "function" ? atomicTail({ inserted: stmts.length, updated: 0, skipped, invalidFields, fieldErrors }) : atomicTail;
    await env.DB.batch([...stmts, ...tail]);
  } else {
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  }
  return { inserted: stmts.length, updated: 0, skipped, invalidFields, fieldErrors };
}

export { _upsertGlobalRows };

function decodeRemoteUtf8(bytes, previousTail = "") {
  const prior = previousTail ? Buffer.from(previousTail, "base64") : Buffer.alloc(0);
  const combined = Buffer.concat([prior, Buffer.from(bytes)]);
  for (let trim = 0; trim <= 3; trim++) {
    const cut = combined.length - trim;
    if (cut < 0) continue;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(combined.subarray(0, cut));
      return { text, tail: trim ? combined.subarray(cut).toString("base64") : "" };
    } catch {}
  }
  throw new Error("Uzak CSV UTF-8 kodlaması geçersiz.");
}

function remoteCsvRows(records, headers) {
  return records.map(cells => {
    const raw = Object.fromEntries(headers.map((header, index) => [header, String(cells[index] ?? "").trim()]));
    return { ...normalizeAdminCsvRow({ _raw_csv: raw }), _raw_csv: raw };
  });
}

async function upsertRemoteImportBatch(env, session, rows, dataset, revision, chunkIndex, batchIndex) {
  const startRow = Number(session.next_row || 0);
  const chunkHash = createHash("sha256").update(stableJSON({ chunkIndex, rows })).digest("hex");
  const loadPrior = async () => env.DB.prepare("SELECT result_json FROM csv_import_session_chunks WHERE session_id=? AND (chunk_index=? OR start_row=?) ORDER BY CASE WHEN chunk_index=? THEN 0 ELSE 1 END LIMIT 1")
    .bind(session.id, chunkIndex, startRow, chunkIndex).first();
  const returnDuplicate = async prior => {
    let recorded = {};
    try { recorded = JSON.parse(prior?.result_json || "{}"); } catch {}
    if (recorded.chunkHash && recorded.chunkHash !== chunkHash) {
      const error = new Error("Aynı CSV parça numarası farklı içerikle yeniden gönderildi; oturum güvenlik için durduruldu.");
      error.status = 409;
      throw error;
    }
    if (!recorded.chunkHash) {
      const error = new Error("Önceden kaydedilmiş CSV parçasının özeti doğrulanamadı; otomatik tekrar güvenli değil.");
      error.status = 409;
      throw error;
    }
    return { session: await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(session.id).first(), duplicate: true };
  };
  const prior = await loadPrior();
  if (prior) return returnDuplicate(prior);
  const endRow = startRow + rows.length;
  const nowTs = Math.floor(Date.now() / 1000);
  try {
    const result = await _upsertGlobalRows(env, rows, dataset, revision, counts => [
      env.DB.prepare(`INSERT INTO csv_import_session_chunks (session_id, chunk_index, start_row, end_row, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(session.id, chunkIndex, startRow, endRow, JSON.stringify({ ...counts, chunkHash, batchIndex }), nowTs),
      env.DB.prepare(`UPDATE csv_import_sessions SET next_row=?, inserted_rows=inserted_rows+?, skipped_rows=skipped_rows+?, invalid_fields=invalid_fields+?, error_log=NULL, status='running', updated_at=? WHERE id=? AND status='running' AND next_row=?`)
        .bind(endRow, counts.inserted, counts.skipped, counts.invalidFields, nowTs, session.id, startRow)
    ]);
    return { ...result, session: await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(session.id).first(), duplicate: false };
  } catch (error) {
    const raced = await loadPrior().catch(() => null);
    if (raced) return returnDuplicate(raced);
    if (/csv import chunk out of sequence/i.test(String(error?.message || error))) {
      error.status = 409;
      error.message = "CSV parçası başka bir istek tarafından işlendi; oturumun son kayıtlı parçasından devam edin.";
    }
    throw error;
  }
}

async function getMissingGlobalMovieRows(env, targetCount) {
  const archiveDB = getGlobalArchiveDB(env);
  const wanted = Math.max(1, Number(targetCount) || 1);
  const out = [];
  let offset = 0;
  const pageSize = 500;
  while (out.length < wanted && offset < 1000000) {
    const page = await archiveDB.prepare(`
      SELECT CAST(tmdb_id AS TEXT) AS movie_id
      FROM global_movies
      WHERE tmdb_id IS NOT NULL
      GROUP BY CAST(tmdb_id AS TEXT)
      ORDER BY MAX(updated_at) DESC, CAST(tmdb_id AS TEXT)
      LIMIT ? OFFSET ?
    `).bind(pageSize, offset).all();
    const rows = page.results || [];
    if (!rows.length) break;
    const ids = [...new Set(rows.map(row => String(row.movie_id)).filter(Boolean))];
    const existing = new Set();
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      if (!part.length) continue;
      const placeholders = part.map(() => "?").join(",");
      const found = await env.DB.prepare(`SELECT CAST(movie_id AS TEXT) AS movie_id FROM movie_profiles WHERE CAST(movie_id AS TEXT) IN (${placeholders})`).bind(...part).all();
      for (const row of found.results || []) existing.add(String(row.movie_id));
    }
    for (const row of rows) {
      const id = String(row.movie_id);
      if (!existing.has(id) && !out.some(item => item.movie_id === id)) out.push({ movie_id: id });
      if (out.length >= wanted) break;
    }
    offset += rows.length;
    if (rows.length < pageSize) break;
  }
  return out;
}

export async function handleAdmin(request, env, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/admin/, "");
  const now = () => Math.floor(Date.now() / 1000);
  const timestampForMDBListFreshness = () => now() - Math.max(1, Number(SETTINGS.mdblist?.fieldsTtlDays || 30)) * 86400;
  try {
    const sess = await requireAdmin(env, request);

    if (path === "/ping" && request.method === "GET") {
      return jsonRes({
        ok: true,
        user_id: sess.user_id,
        username: sess.username,
        is_admin: !!sess.is_admin
      });
    }

    if (path === "/users" && request.method === "GET") {
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const requestedPageSize = parseInt(url.searchParams.get("pageSize") || "10", 10);
      const pageSize = Number.isFinite(requestedPageSize)
        ? Math.min(100, Math.max(10, Math.floor(requestedPageSize / 10) * 10))
        : 10;
      const offset = (page - 1) * pageSize;
      const { results } = await env.DB.prepare(
        `SELECT id, register_number, username, email, is_email_verified, is_admin, is_approved, is_public, is_suspended, rating_visibility, created_at, suspended_at
         FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT ? OFFSET ?`
      ).bind(pageSize, offset).all();
      const { results: countRows } = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE deleted_at IS NULL").all();
      const permsRows = await env.DB.prepare("SELECT user_id, permission FROM user_permissions").all();
      const permsByUser = new Map();
      for (const r of permsRows.results || []) {
        if (!permsByUser.has(r.user_id)) permsByUser.set(r.user_id, []);
        permsByUser.get(r.user_id).push(r.permission);
      }
      const users = (results || []).map(u => ({ ...u, permissions: permsByUser.get(u.id) || [] }));
      return jsonRes({ users, total: countRows[0]?.c || 0, page, pageSize });
    }

    if (path === "/hf-import/datasets" && request.method === "GET") {
      if (!(await hasExactPermission(env, sess, "external_import_view"))) {
        return jsonErr("Harici veri kümelerini görüntüleme yetkiniz yok.", 403);
      }
      const archiveDB = getGlobalArchiveDB(env);
      const { results } = await archiveDB.prepare(`
        SELECT source_dataset, COUNT(*) AS row_count,
               MAX(updated_at) AS updated_at,
               MAX(source_revision) AS source_revision
        FROM global_movies
        WHERE source_dataset IS NOT NULL AND source_dataset <> ''
        GROUP BY source_dataset
        ORDER BY MAX(updated_at) DESC
        LIMIT 500
      `).all();
      return jsonRes({ datasets: results || [] });
    }

    if (path === "/hf-import/dataset-rows" && request.method === "GET") {
      if (!(await hasExactPermission(env, sess, "external_import_view"))) {
        return jsonErr("Harici veri kayıtlarını görüntüleme yetkiniz yok.", 403);
      }
      const dataset = String(url.searchParams.get("dataset") || "").trim();
      if (!dataset || dataset.length > 255) return jsonErr("Geçerli source_dataset gerekli.", 400);
      const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const requestedSize = parseInt(url.searchParams.get("pageSize") || "20", 10);
      const pageSize = Number.isFinite(requestedSize)
        ? Math.min(100, Math.max(10, Math.floor(requestedSize / 10) * 10))
        : 20;
      const offset = (page - 1) * pageSize;
      const archiveDB = getGlobalArchiveDB(env);
      const { results } = await archiveDB.prepare(`
        SELECT movie_id, imdb_id, tmdb_id, title_original, year, source_revision, updated_at
        FROM global_movies
        WHERE source_dataset = ?
        ORDER BY updated_at DESC, movie_id
        LIMIT ? OFFSET ?
      `).bind(dataset, pageSize, offset).all();
      const count = await archiveDB.prepare(
        "SELECT COUNT(*) AS total FROM global_movies WHERE source_dataset=?"
      ).bind(dataset).first();
      return jsonRes({
        rows: results || [],
        total: Number(count?.total || 0),
        page,
        pageSize
      });
    }

    // Admin: kullanıcıya mevcut uygulama içi mesaj sistemi üzerinden özel mesaj gönder.
    const userMessageMatch = path.match(/^\/users\/(\d+)\/message$/);
    if (userMessageMatch && request.method === "POST") {
      const userId = Number(userMessageMatch[1]);
      let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const content = String(body.content || "").trim();
      if (content.length < 1 || content.length > 5000) return jsonErr("Mesaj 1-5000 karakter olmalı", 400);
      const target = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND deleted_at IS NULL").bind(userId).first();
      if (!target) return jsonErr("Kullanıcı bulunamadı", 404);
      if (Number(sess.user_id) === userId) return jsonErr("Kendinize mesaj gönderemezsiniz", 400);
      await env.DB.prepare("INSERT INTO messages (from_user_id, to_user_id, content, created_at) VALUES (?, ?, ?, ?)").bind(sess.user_id, userId, content, now()).run();
      return jsonRes({ ok: true, message: "Özel mesaj gönderildi." });
    }

    if (path.startsWith("/users/") && request.method === "PUT") {
      const id = parseInt(path.replace("/users/", "").split("/")[0]);
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const updates = [], params = [];
      if (typeof body.isApproved === "boolean") {
        updates.push("is_approved = ?");
        params.push(body.isApproved ? 1 : 0);
      }
      if (typeof body.isSuspended === "boolean") {
        updates.push("is_suspended = ?");
        params.push(body.isSuspended ? 1 : 0);
        updates.push("suspended_at = ?");
        params.push(body.isSuspended ? now() : null);
      }
      if (typeof body.isAdmin === "boolean") {
        updates.push("is_admin = ?");
        params.push(body.isAdmin ? 1 : 0);
      }
      if (typeof body.username === "string" && body.username.trim()) {
        const newName = body.username.trim();
        if (!/^[A-Za-z0-9_.-]{3,32}$/.test(newName)) return jsonErr("Geçersiz kullanıcı adı", 400);
        const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ? AND deleted_at IS NULL").bind(newName, id).first();
        if (existing) return jsonErr("Kullanıcı adı zaten alınmış", 409);
        updates.push("username = ?");
        params.push(newName);
      }
      if (body.deleted === true) {
        updates.push("deleted_at = ?");
        params.push(now());
      }
      if (updates.length) {
        updates.push("updated_at = ?");
        params.push(now(), id);
        await env.DB.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).bind(...params).run();
      }
      return jsonRes({ ok: true });
    }

    if (path.match(/^\/users\/\d+\/permissions$/) && request.method === "PUT") {
      const id = parseInt(path.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const perm = String(body.permission || "");
      if (!ALLOWED_PERMS.has(perm)) return jsonErr("Geçersiz izin", 400);
      if (body.grant) {
        await env.DB.prepare(`INSERT INTO user_permissions (user_id, permission, granted_by, granted_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, permission) DO UPDATE SET granted_by = excluded.granted_by, granted_at = excluded.granted_at`).bind(id, perm, sess.user_id, now()).run();
      } else {
        await env.DB.prepare("DELETE FROM user_permissions WHERE user_id = ? AND permission = ?").bind(id, perm).run();
      }
      return jsonRes({ ok: true });
    }

    if (path === "/unlock-ip" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const ip = String(body.ip || "").trim();
      if (!ip) return jsonErr("ip gerekli", 400);
      await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
      return jsonRes({ ok: true });
    }

    if (path === "/unlock-user" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const userId = parseInt(body.userId);
      if (!userId) return jsonErr("userId gerekli", 400);
      await env.DB.prepare("DELETE FROM user_lockouts WHERE user_id = ?").bind(userId).run();
      return jsonRes({ ok: true });
    }

    if (path === "/locked-accounts" && request.method === "GET") {
      const nowTs = Math.floor(Date.now() / 1000);
      const { results: ipLocks } = await env.DB.prepare("SELECT ip, attempts, last_attempt_ts, locked_until_ts FROM login_attempts WHERE locked_until_ts > ?").bind(nowTs).all();
      const { results: userLocks } = await env.DB.prepare(`SELECT l.user_id, l.failed_attempts, l.locked_until_ts, u.username FROM user_lockouts l JOIN users u ON u.id = l.user_id WHERE l.locked_until_ts > ?`).bind(nowTs).all();
      return jsonRes({ ipLocks: ipLocks || [], userLocks: userLocks || [] });
    }

    if (path === "/messages" && request.method === "GET") {
      const { results } = await env.DB.prepare("SELECT id, email, subject, content, ip, created_at, read_at FROM admin_messages ORDER BY created_at DESC LIMIT 200").all();
      return jsonRes({ messages: results || [] });
    }

    if (path.match(/^\/messages\/\d+\/read$/) && request.method === "PUT") {
      const id = parseInt(path.split("/")[2]);
      await env.DB.prepare("UPDATE admin_messages SET read_at = ? WHERE id = ? AND read_at IS NULL").bind(now(), id).run();
      return jsonRes({ ok: true });
    }

    if (path === "/comments" && request.method === "GET") {
      const status = url.searchParams.get("status") || "pending";
      const { results } = await env.DB.prepare(`SELECT c.id, c.movie_id, c.content, c.status, c.created_at, u.username, u.id AS user_id FROM comments c JOIN users u ON u.id = c.user_id WHERE c.status = ? ORDER BY c.created_at ASC LIMIT 100`).bind(status).all();
      return jsonRes({ comments: results || [] });
    }

    if (path.match(/^\/comments\/\d+$/) && request.method === "PUT") {
      const id = parseInt(path.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const newStatus = String(body.status || "");
      if (!["approved", "rejected", "edited"].includes(newStatus)) return jsonErr("Geçersiz durum", 400);
      const content = body.content ? String(body.content).trim() : null;
      if (content) {
        await env.DB.prepare("UPDATE comments SET content = ?, status = ?, edited_by = ?, edited_at = ?, updated_at = ? WHERE id = ?").bind(content, newStatus, sess.user_id, now(), now(), id).run();
      } else {
        await env.DB.prepare("UPDATE comments SET status = ?, updated_at = ? WHERE id = ?").bind(newStatus, now(), id).run();
      }
      return jsonRes({ ok: true });
    }

    if (path.match(/^\/locks\/[^/]+\/[^/]+$/) && request.method === "POST") {
      const parts = path.split("/");
      await env.DB.prepare(`INSERT INTO movie_field_locks (movie_id, field, locked_by, locked_at) VALUES (?, ?, ?, ?) ON CONFLICT(movie_id, field) DO UPDATE SET locked_by = excluded.locked_by, locked_at = excluded.locked_at`).bind(decodeURIComponent(parts[2]), decodeURIComponent(parts[3]), sess.user_id, now()).run();
      return jsonRes({ ok: true });
    }

    if (path.match(/^\/locks\/[^/]+\/[^/]+$/) && request.method === "DELETE") {
      const parts = path.split("/");
      await env.DB.prepare("DELETE FROM movie_field_locks WHERE movie_id = ? AND field = ?").bind(decodeURIComponent(parts[2]), decodeURIComponent(parts[3])).run();
      return jsonRes({ ok: true });
    }

    if (path.startsWith("/locks/") && request.method === "GET") {
      const movieId = decodeURIComponent(path.replace("/locks/", ""));
      const { results } = await env.DB.prepare("SELECT field, locked_by, locked_at FROM movie_field_locks WHERE movie_id = ?").bind(movieId).all();
      return jsonRes({ movieId, locks: results || [] });
    }

    if (path === "/suggestions" && request.method === "GET") {
      const status = url.searchParams.get("status") || "pending";
      const { results } = await env.DB.prepare(`SELECT s.id, s.movie_id, s.field, s.suggested_value_json, s.status, s.created_at, u.username FROM edit_suggestions s JOIN users u ON u.id = s.user_id WHERE s.status = ? ORDER BY s.created_at ASC LIMIT 100`).bind(status).all();
      return jsonRes({ suggestions: (results || []).map(r => ({ ...r, value: safeJSON(r.suggested_value_json, null) })) });
    }

    if (path.match(/^\/suggestions\/\d+$/) && request.method === "PUT") {
      const id = parseInt(path.split("/")[2]);
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const newStatus = String(body.status || "");
      if (!["approved", "rejected"].includes(newStatus)) return jsonErr("Geçersiz durum", 400);
      const sug = await env.DB.prepare("SELECT * FROM edit_suggestions WHERE id = ?").bind(id).first();
      if (!sug) return jsonErr("Öneri bulunamadı", 404);
      if (newStatus === "approved") {
        const movie = await env.DB.prepare("SELECT data_json FROM movie_profiles WHERE movie_id = ?").bind(sug.movie_id).first();
        if (movie) {
          const profile = safeJSON(movie.data_json, {}) || {};
          profile[sug.field] = safeJSON(sug.suggested_value_json, null);
          await env.DB.prepare("UPDATE movie_profiles SET data_json = ?, updated_at = ? WHERE movie_id = ?").bind(JSON.stringify(profile), now(), sug.movie_id).run();
        }
      }
      await env.DB.prepare("UPDATE edit_suggestions SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?").bind(newStatus, sess.user_id, now(), id).run();
      return jsonRes({ ok: true });
                                                             }
        // ============================================================
    // TURSO: ADMIN TOPLU GÖREVLERİ
    // ============================================================

    if (path === "/bulk/task" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const taskType = String(body.taskType || "").trim();
      const target = String(body.target || "").trim();
      const listType = String(body.listType || "").trim();

      const allowed = [
        "refresh_cards",
        "delete_cards",
        "create_cards",
        "delete_list",
        "create_csv_cards",
        "refresh_csv_cards",
        "remove_csv_cards",
        "delete_csv_cards",
        "remove_external_import",
        "delete_external_import",
        "mdblist_enrich"
      ];

      if (!allowed.includes(taskType)) {
        return jsonErr("Geçersiz taskType", 400);
      }
      if (["remove_external_import", "delete_external_import"].includes(taskType) && String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Turso global film arşivi geçici olarak salt okunur; harici arşiv silme işlemleri Turso'ya dönüşe kadar duraklatıldı.", 423);
      }

      const selectedListIds = taskType === "delete_list" && body.movieIds != null
        ? body.movieIds
        : null;

      // Seçili film ID'lerini yetki kontrolünden önce doğrula.
      if (selectedListIds !== null) {
        if (
          !Array.isArray(selectedListIds) ||
          selectedListIds.length < 1 ||
          selectedListIds.length > 100 ||
          selectedListIds.some(id =>
            typeof id !== "string" ||
            !id.trim() ||
            id.length > 200
          )
        ) {
          return jsonErr("Seçili film ID listesi 1–100 geçerli kayıt içermeli", 400);
        }
      }

      const requiredPermission = taskType === "delete_list"
        ? (selectedListIds !== null ? "lists_bulk_remove" : "lists_bulk_clear")
        : BULK_TASK_PERMISSIONS[taskType];

      if (!(await hasExactPermission(env, sess, requiredPermission))) {
        return jsonErr("Bu toplu işlem için özel yetkiniz yok", 403);
      }

      if (taskType === "mdblist_enrich") {
        const rawIds = body.movieIds;
        let movies = [];
        if (rawIds != null) {
          if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 5000 || rawIds.some(id => !/^(?:tmdb:)?\d{1,12}$/.test(String(id)))) {
            return jsonErr("movieIds 1–5000 geçerli TMDB film kimliği içermeli", 400);
          }
          const ids = [...new Set(rawIds.map(id => String(id).replace(/^tmdb:/, "")))];
          const cutoff = timestampForMDBListFreshness();
          for (let offset = 0; offset < ids.length; offset += 400) {
            const chunk = ids.slice(offset, offset + 400);
            const placeholders = chunk.map(() => "?").join(",");
            const result = await env.DB.prepare(`
              SELECT p.movie_id,p.title,p.year FROM movie_profiles p
              WHERE p.movie_id IN (${placeholders}) AND p.movie_id NOT GLOB '*[^0-9]*'
                AND (?=1 OR NOT EXISTS (SELECT 1 FROM movie_profile_fields f WHERE f.movie_id=p.movie_id AND f.field='mdblist' AND f.fetched_at>=?))
                AND NOT EXISTS (SELECT 1 FROM admin_task_items i JOIN admin_tasks t ON t.id=i.task_id WHERE t.task_type='mdblist_enrich' AND t.status IN ('pending','running') AND i.item_key=p.movie_id AND i.status IN ('pending','running'))
            `).bind(...chunk, body.force === true ? 1 : 0, cutoff).all();
            movies.push(...(result.results || []));
          }
        } else {
          const limit = Math.max(1, Math.min(50000, Number(body.limit || 5000)));
          const cutoff = timestampForMDBListFreshness();
          const result = await env.DB.prepare(`
            SELECT p.movie_id,p.title,p.year FROM movie_profiles p
            WHERE p.movie_id NOT GLOB '*[^0-9]*'
              AND (?=1 OR NOT EXISTS (SELECT 1 FROM movie_profile_fields f WHERE f.movie_id=p.movie_id AND f.field='mdblist' AND f.fetched_at>=?))
              AND NOT EXISTS (SELECT 1 FROM admin_task_items i JOIN admin_tasks t ON t.id=i.task_id WHERE t.task_type='mdblist_enrich' AND t.status IN ('pending','running') AND i.item_key=p.movie_id AND i.status IN ('pending','running'))
            ORDER BY p.updated_at ASC LIMIT ?
          `).bind(body.force === true ? 1 : 0, cutoff, limit).all();
          movies = result.results || [];
        }
        if (!movies.length) return jsonRes({ ok: true, total: 0, skipped: true, reason: "Tüm uygun filmler güncel veya zaten kuyrukta." });
        const timestamp = now();
        const taskId = "task_mdblist_" + timestamp + "_" + Math.random().toString(36).slice(2, 8);
        await env.DB.prepare(`INSERT INTO admin_tasks (id,admin_user_id,task_type,target,list_type,status,total,done,failed,created_at,updated_at) VALUES (?,?,?,NULL,NULL,'running',?,0,0,?,?)`)
          .bind(taskId, sess.user_id, taskType, movies.length, timestamp, timestamp).run();
        try {
          for (let offset = 0; offset < movies.length; offset += 50) {
            const batch = movies.slice(offset, offset + 50);
            await env.DB.batch(batch.map((row, index) => env.DB.prepare(`INSERT INTO admin_task_items (id,task_id,item_key,payload_json,status,attempts,created_at,updated_at) VALUES (?,?,?,?,'pending',0,?,?)`)
              .bind(`${taskId}:${offset + index}`, taskId, String(row.movie_id), JSON.stringify({ movieId: String(row.movie_id), title: row.title || null, year: row.year || null }), timestamp, timestamp)));
          }
        } catch (error) {
          await env.DB.prepare("UPDATE admin_tasks SET status='failed',error_log=?,finished_at=?,updated_at=? WHERE id=?")
            .bind(String(error?.message || error).slice(0, 1000), now(), now(), taskId).run();
          return jsonErr("MDBList toplu görevi kuyruğa yazılamadı.", 500);
        }
        triggerAdminTaskRunner(request, env, ctx);
        return jsonRes({ ok: true, taskId, taskType, total: movies.length, status: "pending", queue: "admin_tasks/admin_task_items" }, 202);
      }

      let taskTarget = target || null;

      if (taskType === "delete_list") {
        const targetUserId = Number(body.userId ?? target);

        if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
          return jsonErr("Liste işlemi için geçerli user_id gereklidir", 400);
        }

        if (!["watched", "want", "wont"].includes(listType)) {
          return jsonErr("Geçersiz listType", 400);
        }

        if (selectedListIds !== null) {
          taskTarget = JSON.stringify({
            userId: targetUserId,
            movieIds: [...new Set(selectedListIds)]
          });
        } else {
          taskTarget = String(targetUserId);
        }

        const action = String(body.action || "");

        if (action === "preview" || action === "confirm") {
          const selectedClause = selectedListIds !== null
            ? ` AND movie_id IN (${[...new Set(selectedListIds)].map(() => "?").join(",")})`
            : "";

          const selectedArgs = selectedListIds !== null
            ? [...new Set(selectedListIds)]
            : [];

          const { results: snapshotRows } = await env.DB.prepare(`
            SELECT movie_id, user_rating
            FROM user_movies
            WHERE user_id = ? AND list_type = ?${selectedClause}
            ORDER BY movie_id
          `).bind(targetUserId, listType, ...selectedArgs).all();

          const previewTotal = (snapshotRows || []).length;
          const ratedCount = (snapshotRows || []).filter(row => row.user_rating != null).length;
          const snapshotHash = hashListSnapshot(snapshotRows || []);

          if (action === "preview") {
            return jsonRes({
              ok: true,
              preview: true,
              total: previewTotal,
              ratedCount,
              snapshotHash
            });
          }

          const expectedCount = Number(body.expectedCount);
          const expectedHash = String(body.snapshotHash || "");

          if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || !expectedHash) {
            return jsonErr("Önizlemeden dönen expectedCount ve snapshotHash gerekli", 400);
          }

          if (expectedCount !== previewTotal || expectedHash !== snapshotHash) {
            return jsonRes({
              ok: false,
              error: "Liste önizlemeden sonra değişmiş. Yeniden önizleme yapın.",
              total: previewTotal,
              ratedCount,
              snapshotHash
            }, 409);
          }

          const targetPayload = {
            userId: targetUserId,
            expectedCount,
            snapshotHash
          };

          if (selectedListIds !== null) {
            targetPayload.movieIds = [...new Set(selectedListIds)];
          }

          taskTarget = JSON.stringify(targetPayload);
        } else {
          return jsonErr("Liste silme için önce preview, ardından confirm gönderilmelidir", 400);
        }
      }

      if (taskType === "delete_cards") {
        let ids;
        try {
          ids = JSON.parse(target || "[]");
        } catch {
          return jsonErr("delete_cards target geçerli JSON dizisi olmalı", 400);
        }

        if (!Array.isArray(ids) || !ids.length) {
          return jsonErr("Silinecek film ID listesi boş", 400);
        }
      }

      const timestamp = Math.floor(Date.now() / 1000);
      let itemPayloads = [];
      let directSeedSpec = null;
      let globalSeedSpec = null;

      if (taskType === "delete_list") {
        let parsed = {};
        try {
          parsed = JSON.parse(taskTarget || "{}");
        } catch {}

        const targetUserId = Number(parsed.userId || body.userId || target);
        const selectedIds = Array.isArray(parsed.movieIds)
          ? [...new Set(parsed.movieIds)]
          : null;

        const selectedClause = selectedIds
          ? ` AND movie_id IN (${selectedIds.map(() => "?").join(",")})`
          : "";

        const { results: rows } = await env.DB.prepare(`
          SELECT movie_id, user_rating
          FROM user_movies
          WHERE user_id = ? AND list_type = ?${selectedClause}
          ORDER BY movie_id
        `).bind(targetUserId, listType, ...(selectedIds || [])).all();

        if (
          Number.isSafeInteger(parsed.expectedCount) &&
          (rows || []).length !== parsed.expectedCount
        ) {
          return jsonErr("Liste onaydan sonra değişmiş; yeniden önizleme yapın.", 409);
        }

        if (
          parsed.snapshotHash &&
          hashListSnapshot(rows || []) !== String(parsed.snapshotHash)
        ) {
          return jsonErr("Liste onaydan sonra değişmiş; yeniden önizleme yapın.", 409);
        }

        if (selectedIds === null) {
          itemPayloads = rows.length ? [{
            key: "__clear_all__",
            payload: {
              userId: targetUserId,
              listType,
              clearAll: true,
              expectedCount: rows.length
            }
          }] : [];

          taskTarget = JSON.stringify({
            userId: targetUserId,
            clearAll: true,
            expectedCount: rows.length,
            snapshotHash: parsed.snapshotHash || null
          });
        } else {
          itemPayloads = (rows || []).map(row => ({
            key: String(row.movie_id),
            payload: {
              userId: targetUserId,
              listType,
              movieId: String(row.movie_id)
            }
          }));
        }
      } else if (taskType === "delete_cards") {
        const ids = JSON.parse(target || "[]");

        if (!Array.isArray(ids) || !ids.length || ids.length > 10000) {
          return jsonErr("Silinecek film ID listesi 1–10.000 kayıt içermeli.", 400);
        }

        itemPayloads = [...new Set(ids.map(String))].map(id => ({
          key: id,
          payload: { movieId: id }
        }));
      } else if (
        taskType === "remove_external_import" ||
        taskType === "delete_external_import"
      ) {
        const dataset = String(body.sourceDataset || "").trim();

        if (!dataset || dataset.length > 255) {
          return jsonErr("Geçerli sourceDataset gerekli.", 400);
        }

        let rows;

        if (taskType === "remove_external_import") {
          const ids = body.movieIds;

          if (!Array.isArray(ids) || !ids.length || ids.length > 1000) {
            return jsonErr("Harici listeden kaldırmak için 1–1.000 film ID seçin.", 400);
          }

          const uniqueIds = [...new Set(ids.map(String))];
          const placeholders = uniqueIds.map(() => "?").join(",");

          const archiveDB = getGlobalArchiveDB(env);
          const result = await archiveDB.prepare(`
            SELECT movie_id FROM global_movies
            WHERE source_dataset=? AND movie_id IN (${placeholders})
          `).bind(dataset, ...uniqueIds).all();

          rows = result.results || [];
        } else {
          const archiveDB = getGlobalArchiveDB(env);
          const result = await archiveDB.prepare(
            "SELECT movie_id FROM global_movies WHERE source_dataset=? ORDER BY movie_id"
          ).bind(dataset).all();

          rows = result.results || [];

          if (
            body.expectedCount != null &&
            (
              !Number.isSafeInteger(Number(body.expectedCount)) ||
              Number(body.expectedCount) !== rows.length
            )
          ) {
            return jsonErr("Veri kümesi önizlemeden sonra değişmiş; listeyi yenileyip tekrar onaylayın.", 409);
          }
        }

        if (
          taskType === "remove_external_import" &&
          rows.length !== new Set(body.movieIds.map(String)).size
        ) {
          return jsonErr("Seçilen kayıtların bir kısmı veri kümesinde bulunamadı; listeyi yenileyin.", 409);
        }

        itemPayloads = rows.map(row => ({
          key: String(row.movie_id),
          payload: {
            movieId: String(row.movie_id),
            sourceDataset: dataset
          }
        }));

        if (taskType === "delete_external_import") {
          itemPayloads.push({
            key: "__finalize__",
            payload: {
              finalize: true,
              sourceDataset: dataset
            }
          });
        }

        taskTarget = JSON.stringify({ sourceDataset: dataset });
      } else if (
        ["create_csv_cards", "refresh_csv_cards", "remove_csv_cards", "delete_csv_cards"].includes(taskType)
      ) {
        const selectedRows = body.rows;

        if (!Array.isArray(selectedRows) || !selectedRows.length || selectedRows.length > 1000) {
          return jsonErr("CSV işlemi için 1–1.000 seçili kayıt gerekli.", 400);
        }

        const seenRows = new Set();

        for (const selected of selectedRows) {
          const userId = Number(selected?.userId);
          const rowListType = String(selected?.listType || "");
          const movieId = String(selected?.movieId || "");

          if (
            !Number.isSafeInteger(userId) ||
            userId <= 0 ||
            !["watched", "want", "wont"].includes(rowListType) ||
            !movieId ||
            movieId.length > 200
          ) {
            return jsonErr("CSV seçimi geçersiz.", 400);
          }

          const key = `${userId}|${rowListType}|${movieId}`;
          if (seenRows.has(key)) continue;
          seenRows.add(key);

          const row = await env.DB.prepare(`
            SELECT user_id, list_type, movie_id, tmdb_id, imdb_id,
                   title_original, title_tr, year, directors
            FROM user_movies
            WHERE source='csv' AND user_id=? AND list_type=? AND movie_id=?
          `).bind(userId, rowListType, movieId).first();

          if (!row) continue;

          if (taskType === "remove_csv_cards") {
            itemPayloads.push({
              key,
              payload: { userId, listType: rowListType, movieId }
            });
          } else if (taskType === "delete_csv_cards" && row.tmdb_id) {
            const id = String(row.tmdb_id);
            itemPayloads.push({
              key: `tmdb:${id}`,
              payload: { movieId: id }
            });
          } else if (taskType === "refresh_csv_cards" && row.tmdb_id) {
            const id = String(row.tmdb_id);
            itemPayloads.push({
              key: `tmdb:${id}`,
              payload: { movieId: id }
            });
          } else if (taskType === "create_csv_cards" && !row.tmdb_id && row.imdb_id) {
            itemPayloads.push({
              key,
              payload: {
                userId,
                listType: rowListType,
                movieId,
                imdbId: String(row.imdb_id).replace(/^tt/i, ""),
                title_original: row.title_original,
                title_tr: row.title_tr,
                year: row.year,
                directors: row.directors
              }
            });
          }
        }
      } else if (taskType === "refresh_cards" || taskType === "create_cards") {
        const rawTargetCount = body.targetCount ?? body.limit ?? 250;
        const targetCount = String(rawTargetCount).toLowerCase() === "all"
          ? "all"
          : Number(rawTargetCount);

        if (targetCount !== "all" && ![250, 2000].includes(targetCount)) {
          return jsonErr("targetCount yalnızca 250, 2000 veya 'all' olabilir.", 400);
        }

        let rows;

        if (taskType === "refresh_cards" && body.movieIds != null) {
          if (!Array.isArray(body.movieIds)) {
            return jsonErr("Seçili kart listesi dizi olmalı.", 400);
          }

          const selectedIds = [...new Set(body.movieIds.map(String))];

          if (
            !selectedIds.length ||
            selectedIds.length > 1000 ||
            selectedIds.some(id => !id.trim() || id.length > 200)
          ) {
            return jsonErr("Seçili kart listesi 1–1.000 geçerli ID içermeli.", 400);
          }

          const placeholders = selectedIds.map(() => "?").join(",");
          const result = await env.DB.prepare(
            `SELECT movie_id FROM movie_profiles WHERE movie_id IN (${placeholders})`
          ).bind(...selectedIds).all();

          rows = result.results || [];
        } else if (taskType === "refresh_cards" && targetCount === "all") {
          const countRow = await env.DB.prepare(
            "SELECT COUNT(*) AS total FROM movie_profiles"
          ).first();

          directSeedSpec = {
            count: Number(countRow?.total || 0),
            selectSql: `
              SELECT CAST(movie_id AS TEXT) AS movie_id
              FROM movie_profiles
            `,
            orderSql: "CAST(movie_id AS TEXT)"
          };
        } else if (taskType === "refresh_cards") {
          const result = await env.DB.prepare(
            "SELECT movie_id FROM movie_profiles ORDER BY updated_at DESC LIMIT ?"
          ).bind(targetCount).all();

          rows = result.results || [];
        } else if (taskType === "create_cards" && targetCount === "all") {
          // global_movies Turso'dan okunur; movie_profiles D1'de olduğundan
          // iki veritabanı arasında SQL JOIN yapılmaz. Büyük listeler sayfalı tohumlanır.
          globalSeedSpec = { all: true };
        } else if (taskType === "create_cards") {
          rows = await getMissingGlobalMovieRows(env, targetCount);
        } else {
          const result = await env.DB.prepare(
            "SELECT movie_id FROM movie_profiles ORDER BY updated_at DESC LIMIT ?"
          ).bind(targetCount).all();
          rows = result.results || [];
        }

        if (!directSeedSpec) {
          itemPayloads = (rows || []).map(row => ({
            key: String(row.movie_id),
            payload: { movieId: String(row.movie_id) }
          }));
        }

        taskTarget = JSON.stringify({ targetCount });
      }

      itemPayloads = [...new Map(itemPayloads.map(entry => [entry.key, entry])).values()];

      const taskTotal = globalSeedSpec ? 1 : (directSeedSpec ? directSeedSpec.count : itemPayloads.length);
      const taskId = "task_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);

      await env.DB.prepare(`
        INSERT INTO admin_tasks (
          id, admin_user_id, task_type, target, list_type,
          status, total, done, failed, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `).bind(
        taskId,
        sess.user_id,
        taskType,
        taskTarget,
        listType || null,
        globalSeedSpec ? "running" : (taskTotal ? "pending" : "completed"),
        taskTotal,
        timestamp,
        timestamp
      ).run();

      if (taskTotal === 0 && !globalSeedSpec) {
        await env.DB.prepare("UPDATE admin_tasks SET finished_at=? WHERE id=?").bind(timestamp, taskId).run();
      }

      let insertedItems = 0;

      try {
        if (globalSeedSpec) {
          await env.DB.prepare(`
            INSERT INTO admin_task_items (
              id, task_id, item_key, payload_json, status, attempts, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
          `).bind(
            crypto.randomUUID(), taskId, "__global_seed__:start",
            JSON.stringify({ seedGlobalArchive: true, cursor: "" }), timestamp, timestamp
          ).run();
          insertedItems = 1;
        } else if (directSeedSpec && taskTotal > 0) {
          const seeded = await env.DB.prepare(`
            INSERT INTO admin_task_items (
              id, task_id, item_key, payload_json, status, attempts,
              created_at, updated_at
            )
            SELECT
              ? || ':' || ROW_NUMBER() OVER (ORDER BY ${directSeedSpec.orderSql}),
              ?,
              CAST(source.movie_id AS TEXT),
              json_object('movieId', CAST(source.movie_id AS TEXT)),
              'pending', 0, ?, ?
            FROM (${directSeedSpec.selectSql}) AS source
          `).bind(taskId, taskId, timestamp, timestamp).run();

          insertedItems = Number(seeded?.meta?.changes ?? taskTotal);

          if (insertedItems !== taskTotal) {
            await env.DB.prepare(`
              UPDATE admin_tasks
              SET total=?, status=?, finished_at=?, updated_at=?
              WHERE id=?
            `).bind(
              insertedItems,
              insertedItems ? "pending" : "completed",
              insertedItems ? null : timestamp,
              timestamp,
              taskId
            ).run();
          }
        }

        for (let offset = 0; offset < itemPayloads.length; offset += 50) {
          const chunk = itemPayloads.slice(offset, offset + 50);

          await env.DB.batch(chunk.map((entry, index) => env.DB.prepare(`
            INSERT INTO admin_task_items (
              id, task_id, item_key, payload_json, status, attempts,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
          `).bind(
            `${taskId}:${offset + index}`,
            taskId,
            entry.key,
            JSON.stringify(entry.payload),
            timestamp,
            timestamp
          )));

          insertedItems += chunk.length;
        }
      } catch (error) {
        await env.DB.prepare(`
          UPDATE admin_tasks
          SET status='failed', total=?, error_log=?, finished_at=?, updated_at=?
          WHERE id=?
        `).bind(
          insertedItems,
          String(error?.message || error).slice(0, 1000),
          timestamp,
          timestamp,
          taskId
        ).run();

        return jsonErr("Görev kuyruğu hazırlanamadı; kısmi kayıt güvenli biçimde başarısız olarak işaretlendi.", 500);
      }

      return jsonRes({
        ok: true,
        taskId,
        total: taskTotal,
        status: taskTotal ? "pending" : "completed"
      });
    }

    if (path.startsWith("/bulk/task/") && request.method === "GET") {
      const taskId = decodeURIComponent(path.replace("/bulk/task/", ""));

      const row = await env.DB.prepare(`
        SELECT * FROM admin_tasks
        WHERE id = ? AND admin_user_id = ?
      `).bind(taskId, sess.user_id).first();

      if (!row) {
        return jsonErr("Görev bulunamadı", 404);
      }

      if (!(await hasExactPermission(env, sess, permissionForTask(row)))) {
        return jsonErr("Bu görevi görüntüleme yetkiniz yok", 403);
      }

      const { results: itemStats } = await env.DB.prepare(`
        SELECT status, COUNT(*) AS count
        FROM admin_task_items WHERE task_id = ?
        GROUP BY status
      `).bind(taskId).all();

      return jsonRes({ ok: true, task: row, itemStats: itemStats || [] });
    }

    if (path === "/bulk/tasks" && request.method === "GET") {
      if (!(await hasAnyBulkPermission(env, sess))) {
        return jsonErr("Toplu görevleri görüntüleme yetkiniz yok", 403);
      }

      const { results } = await env.DB.prepare(`
        SELECT * FROM admin_tasks
        WHERE admin_user_id = ?
        ORDER BY created_at DESC
        LIMIT 50
      `).bind(sess.user_id).all();

      return jsonRes({
        ok: true,
        tasks: results || []
      });
    }

    if (path === "/bulk/task/cancel" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const taskId = String(body.taskId || "").trim();

      if (!taskId) {
        return jsonErr("taskId gerekli", 400);
      }

      const cancelTask = await env.DB.prepare(
        "SELECT task_type, target FROM admin_tasks WHERE id = ? AND admin_user_id = ?"
      ).bind(taskId, sess.user_id).first();

      if (!cancelTask) return jsonErr("Görev bulunamadı", 404);

      if (!(await hasExactPermission(env, sess, permissionForTask(cancelTask)))) {
        return jsonErr("Bu görevi iptal etme yetkiniz yok", 403);
      }

      await env.DB.prepare(`
        UPDATE admin_tasks
        SET status = 'cancelled', updated_at = ?
        WHERE id = ?
          AND admin_user_id = ?
          AND status IN ('pending', 'running')
      `).bind(
        Math.floor(Date.now() / 1000),
        taskId,
        sess.user_id
      ).run();

      await env.DB.prepare(`
        UPDATE admin_task_items
        SET status='cancelled', lease_until=NULL, updated_at=?
        WHERE task_id=? AND status='pending'
      `).bind(Math.floor(Date.now() / 1000), taskId).run();

      return jsonRes({ ok: true });
    }

    if (path === "/bulk/run" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const taskId = String(body.taskId || "").trim();
      if (!taskId) return jsonErr("taskId gerekli", 400);

      const task = await env.DB.prepare(`
        SELECT * FROM admin_tasks WHERE id=? AND admin_user_id=?
      `).bind(taskId, sess.user_id).first();

      if (!task) return jsonErr("Görev bulunamadı", 404);

      if (!(await hasExactPermission(env, sess, permissionForTask(task)))) {
        return jsonErr("Bu görevi çalıştırma yetkiniz yok", 403);
      }

      if (!["pending", "running"].includes(task.status)) {
        return jsonErr("Görev başlatılamaz; durum: " + task.status, 409);
      }

      await env.DB.prepare(`
        UPDATE admin_tasks SET status='running', updated_at=?
        WHERE id=? AND status IN ('pending','running')
      `).bind(now(), taskId).run();

      triggerAdminTaskRunner(request, env, ctx);

      return jsonRes({
        ok: true,
        taskId,
        message: "Görev kalıcı kuyruğa alındı. Sunucu görevleri otomatik olarak sürdürecek."
      });
    }

    if (path === "/bulk/step" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const taskId = String(body.taskId || "").trim();
      if (!taskId) return jsonErr("taskId gerekli", 400);

      const task = await env.DB.prepare(
        "SELECT * FROM admin_tasks WHERE id=? AND admin_user_id=?"
      ).bind(taskId, sess.user_id).first();

      if (!task) return jsonErr("Görev bulunamadı", 404);

      if (!(await hasExactPermission(env, sess, permissionForTask(task)))) {
        return jsonErr("Bu görevi sürdürme yetkiniz yok", 403);
      }

      if (task.status !== "running") {
        return jsonRes({ ok: true, processed: 0, task });
      }

      const result = await processAdminTaskQueue(env, 1, taskId);

      const updated = await env.DB.prepare(
        "SELECT * FROM admin_tasks WHERE id=?"
      ).bind(taskId).first();

      return jsonRes({ ok: true, ...result, task: updated });
    }

    if (path === "/bulk/task/resume" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const taskId = String(body.taskId || "").trim();
      if (!taskId) return jsonErr("taskId gerekli", 400);

      const task = await env.DB.prepare(
        "SELECT * FROM admin_tasks WHERE id=? AND admin_user_id=?"
      ).bind(taskId, sess.user_id).first();

      if (!task) return jsonErr("Görev bulunamadı", 404);

      if (!(await hasExactPermission(env, sess, permissionForTask(task)))) {
        return jsonErr("Bu görevi sürdürme yetkiniz yok", 403);
      }

      if (!["failed", "running", "pending"].includes(task.status)) {
        return jsonErr("Bu görev sürdürülemez: " + task.status, 409);
      }

      await env.DB.prepare(`
        UPDATE admin_task_items
        SET status='pending', attempts=0, lease_until=NULL,
            last_error=NULL, finished_at=NULL, updated_at=?
        WHERE task_id=? AND status='failed'
      `).bind(now(), taskId).run();

      await env.DB.prepare(`
        UPDATE admin_tasks SET status='running', finished_at=NULL, updated_at=?
        WHERE id=? AND status IN ('failed','running','pending')
      `).bind(now(), taskId).run();

      triggerAdminTaskRunner(request, env, ctx);

      return jsonRes({ ok: true, taskId, status: "running" });
    }

    // ============================================================
    // TURSO TOPLU GÖREVLERİ SONU
    // ============================================================

    if (path === "/hf-import/remote/headers" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      try { return jsonRes(await inspectRemoteCsvHeaders(env, body)); }
      catch (error) { return jsonErr(error.message || "Uzak CSV başlıkları okunamadı.", error.status || 400); }
    }

    if (path === "/hf-import/remote/import/start" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      try {
        const metadata = await inspectRemoteCsv(env, body);
        if (String(body.identity || "") !== metadata.identity || String(body.version || "") !== metadata.version || Number(body.size) !== metadata.size) return jsonErr("Uzak CSV sürümü inceleme sırasında değişti; yeniden inceleyin.", 409);
        const headers = Array.isArray(body.headers) ? body.headers.map(value => String(value)) : [];
        if (!headers.length) return jsonErr("CSV başlıkları gerekli.", 400);
        const headerReview = getAdminCsvHeaderReview(headers);
        const confirmMatchingOnly = body.confirmMatchingOnly === true;
        if ((!headerReview.matching.length || headerReview.unknown.length || headerReview.missing.length) && !confirmMatchingOnly) return jsonRes({ ok: false, reviewRequired: true, headerReview }, 409);
        if (!headerReview.matching.length) return jsonErr("CSV içinde tanınan hiçbir sütun yok.", 400);
        const sourceDataset = `remote:${metadata.identity}`;
        const fileHash = createHash("sha256").update(`${metadata.identity}:${metadata.version}:${metadata.size}`).digest("hex");
        const totalRowsPlaceholder = 0; // Uzak dosyada gerçek satır sayısı akış tamamlanana kadar bilinmez.
        const nowTs = Math.floor(Date.now() / 1000);
        const sessionId = `acsv_${sess.user_id}_${fileHash.slice(0, 20)}`;
        await env.DB.prepare(`INSERT OR IGNORE INTO csv_import_sessions
          (id, owner_type, owner_id, list_type, file_hash, file_name, source_dataset, source_revision, total_rows, next_row, chunk_size, status, created_at, updated_at, file_bytes)
          VALUES (?, 'admin', ?, '', ?, ?, ?, ?, ?, 0, 500, 'running', ?, ?, ?)`)
          .bind(sessionId, sess.user_id, fileHash, metadata.fileName, sourceDataset, metadata.version, totalRowsPlaceholder, nowTs, nowTs, metadata.size).run();
        let session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=? AND owner_type='admin' AND owner_id=?")
          .bind(sessionId, sess.user_id).first();
        if (!session) return jsonErr("Uzak CSV aktarım oturumu oluşturulamadı.", 500);
        if (Number(session.file_bytes || 0) !== metadata.size || String(session.source_revision || "") !== metadata.version) return jsonErr("Aynı URL için önceki aktarımın dosya sürümü farklı; eski oturum güvenle sürdürülemez.", 409);
        if (session.status === "completed") return jsonRes({ ok: true, completed: true, session, bytesRead: metadata.size, totalBytes: metadata.size });
        if (["cancelled", "failed"].includes(String(session.status))) return jsonErr(`Önceki aktarım ${session.status} durumunda; bu oturum devam ettirilemez.`, 409);
        const shouldResume = ["pending", "stopped"].includes(String(session.status));
        await env.DB.prepare("UPDATE csv_import_sessions SET status='running', updated_at=? WHERE id=? AND status IN ('pending','stopped','running')")
          .bind(nowTs, sessionId).run();
        session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(sessionId).first();
        await env.DB.prepare(`INSERT OR IGNORE INTO remote_csv_import_jobs
          (id, owner_id, session_id, source_identity, source_revision, file_size, next_byte, carry_text, utf8_tail, headers_json, confirm_matching_only, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, '', '', ?, ?, 'running', ?, ?)`)
          .bind(sessionId, sess.user_id, sessionId, metadata.identity, metadata.version, metadata.size, JSON.stringify(headers), confirmMatchingOnly ? 1 : 0, nowTs, nowTs).run();
        if (shouldResume) {
          await env.DB.prepare(`UPDATE remote_csv_import_jobs
            SET status='running', paused=0, lease_token=NULL, lease_until=NULL, updated_at=?
            WHERE id=? AND owner_id=? AND status!='completed'`)
            .bind(nowTs, sessionId, sess.user_id).run();
        }
        const job = await env.DB.prepare("SELECT * FROM remote_csv_import_jobs WHERE id=? AND owner_id=?").bind(sessionId, sess.user_id).first();
        if (!job || String(job.source_identity) !== metadata.identity || String(job.source_revision) !== metadata.version || Number(job.file_size) !== metadata.size) return jsonErr("Uzak CSV aktarım işi mevcut kaynakla uyuşmuyor.", 409);
        return jsonRes({ ok: true, jobId: sessionId, session, bytesRead: Number(job.next_byte || 0), totalBytes: metadata.size, rowsProcessed: Number(session.next_row || 0), resumed: Number(job.next_byte || 0) > 0 });
      } catch (error) { return jsonErr(error.message || "Uzak CSV aktarımı başlatılamadı.", error.status || 400); }
    }

    if (path === "/hf-import/remote/import/stop" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Turso arşiv yazmaları geçici olarak kapalı; uzak CSV aktarımı duraklatılmış durumda.", 423);
      }
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const jobId = String(body.jobId || "");
      if (!jobId) return jsonErr("jobId gerekli.", 400);
      const job = await env.DB.prepare("SELECT * FROM remote_csv_import_jobs WHERE id=? AND owner_id=?")
        .bind(jobId, sess.user_id).first();
      if (!job) return jsonErr("Uzak CSV aktarım işi bulunamadı.", 404);
      if (job.status === "completed") return jsonErr("Aktarım zaten tamamlandı.", 409);
      const nowTs = now();
      await env.DB.batch([
        env.DB.prepare(`UPDATE remote_csv_import_jobs
          SET paused=1, lease_token=NULL, lease_until=NULL, updated_at=?
          WHERE id=? AND owner_id=? AND status='running'`)
          .bind(nowTs, jobId, sess.user_id),
        env.DB.prepare(`UPDATE csv_import_sessions SET status='stopped', updated_at=?
          WHERE id=? AND owner_type='admin' AND owner_id=? AND status='running'`)
          .bind(nowTs, job.session_id, sess.user_id)
      ]);
      return jsonRes({ ok: true, stopped: true, jobId });
    }

    if (path === "/hf-import/remote/import/step" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const jobId = String(body.jobId || "");
      let leaseToken = null;
      const releaseLease = async () => {
        if (!leaseToken) return;
        await env.DB.prepare("UPDATE remote_csv_import_jobs SET lease_token=NULL, lease_until=NULL, updated_at=? WHERE id=? AND owner_id=? AND lease_token=?")
          .bind(now(), jobId, sess.user_id, leaseToken).run().catch(() => {});
      };
      try {
        const existingJob = await env.DB.prepare("SELECT * FROM remote_csv_import_jobs WHERE id=? AND owner_id=?").bind(jobId, sess.user_id).first();
        if (!existingJob) return jsonErr("Uzak CSV aktarım işi bulunamadı.", 404);
        const session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=? AND owner_type='admin' AND owner_id=?").bind(existingJob.session_id, sess.user_id).first();
        if (!session) return jsonErr("CSV aktarım oturumu bulunamadı.", 404);
        if (existingJob.status === "completed" || session.status === "completed") return jsonRes({ ok: true, completed: true, bytesRead: Number(existingJob.file_size), totalBytes: Number(existingJob.file_size), rowsProcessed: Number(session.next_row), session });
        if (String(session.status) !== "running" || Number(existingJob.paused || 0) === 1) return jsonErr("Uzak CSV aktarımı duraklatılmış. Aynı URL ve sürümle yeniden başlatarak kaldığı yerden devam edebilirsiniz.", 409);
        leaseToken = crypto.randomUUID();
        const leaseNow = now();
        const leaseSeconds = Math.max(30, Number(SETTINGS.csvImport?.remote?.leaseSeconds || 90));
        const job = await env.DB.prepare(`UPDATE remote_csv_import_jobs
          SET lease_token=?, lease_until=?, updated_at=?
          WHERE id=? AND owner_id=? AND status='running' AND paused=0
            AND (lease_until IS NULL OR lease_until < ?)
          RETURNING *`)
          .bind(leaseToken, leaseNow + leaseSeconds, leaseNow, jobId, sess.user_id, leaseNow).first();
        if (!job) return jsonErr("Bu uzak CSV işi başka bir Vercel isteği tarafından işleniyor. Biraz bekleyip yeniden deneyin.", 409);
        if (Number(job.next_byte) >= Number(job.file_size)) { await releaseLease(); return jsonErr("Uzak CSV işaretçisi dosya sonunu aştı.", 409); }
        const rangeSize = Number(SETTINGS.csvImport?.remote?.maxRangeBytes || 1048576);
        const startByte = Number(job.next_byte);
        const endByte = Math.min(Number(job.file_size) - 1, startByte + rangeSize - 1);
        const range = await fetchRemoteCsvRangeBytes(env, { url: body.url, auth: body.auth || {}, identity: job.source_identity, version: job.source_revision, size: job.file_size, start: startByte, end: endByte });
        const decoded = decodeRemoteUtf8(range.bytes, job.utf8_tail);
        const eof = endByte + 1 >= Number(job.file_size);
        const split = splitRemoteCsvRecords(String(job.carry_text || "") + decoded.text, eof);
        const headers = safeJSON(job.headers_json, []);
        let records = split.records;
        let headerConsumed = Number(job.header_consumed || 0) === 1;
        if (!headerConsumed && records.length) {
          const found = records.shift().map((value, index) => String(value || "").trim().replace(/^\uFEFF/, "") || `column_${index + 1}`);
          if (JSON.stringify(found) !== JSON.stringify(headers)) { await releaseLease(); return jsonErr("Uzak CSV başlıkları aktarım sırasında değişti.", 409); }
          headerConsumed = true;
        }
        if (!headers.length) { await releaseLease(); return jsonErr("Uzak CSV başlık satırı bulunamadı.", 400); }
        const rows = remoteCsvRows(records, headers);
        const maxRows = Math.max(1, Math.min(1000, Number(SETTINGS.csvImport?.remote?.maxRowsPerBatch || 200)));
        let currentSession = session;
        for (let offset = 0, batchNo = 0; offset < rows.length; offset += maxRows, batchNo++) {
          const batch = rows.slice(offset, offset + maxRows);
          const chunkIndex = startByte * 1000000 + batchNo;
          const result = await upsertRemoteImportBatch(env, currentSession, batch, session.source_dataset, session.source_revision, chunkIndex, batchNo);
          currentSession = result.session || currentSession;
        }
        const nextByte = endByte + 1;
        const nextCarry = split.remainder;
        const nextTail = decoded.tail;
        const nowTs = Math.floor(Date.now() / 1000);
        if (eof) {
          if (nextCarry || nextTail) { await releaseLease(); return jsonErr("Uzak CSV dosyasının son satırı güvenli biçimde çözümlenemedi.", 400); }
          if (!Number(currentSession.next_row || 0)) { await releaseLease(); return jsonErr("CSV içinde veri satırı bulunamadı.", 400); }
          const completion = await env.DB.batch([
            env.DB.prepare("UPDATE remote_csv_import_jobs SET next_byte=?, carry_text='', utf8_tail='', header_consumed=?, status='completed', lease_token=NULL, lease_until=NULL, updated_at=? WHERE id=? AND owner_id=? AND lease_token=? AND paused=0")
              .bind(nextByte, headerConsumed ? 1 : 0, nowTs, jobId, sess.user_id, leaseToken),
            env.DB.prepare(`UPDATE csv_import_sessions SET total_rows=next_row, status='completed', updated_at=?, finished_at=?, error_log=NULL
              WHERE id=? AND owner_type='admin' AND owner_id=?
                AND EXISTS (SELECT 1 FROM remote_csv_import_jobs WHERE id=? AND status='completed' AND next_byte=?)`)
              .bind(nowTs, nowTs, session.id, sess.user_id, jobId, nextByte)
          ]);
          if (Number(completion?.[0]?.meta?.changes || 0) < 1) return jsonErr("Aktarım durduruldu veya işlem kilidi kaybedildi; aynı URL ile güvenle devam edebilirsiniz.", 409);
          currentSession = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(session.id).first();
          return jsonRes({ ok: true, completed: true, bytesRead: nextByte, totalBytes: Number(job.file_size), rowsProcessed: Number(currentSession.next_row), session: currentSession });
        }
        const progressUpdate = await env.DB.prepare("UPDATE remote_csv_import_jobs SET next_byte=?, carry_text=?, utf8_tail=?, header_consumed=?, lease_token=NULL, lease_until=NULL, updated_at=? WHERE id=? AND owner_id=? AND status='running' AND paused=0 AND lease_token=?")
          .bind(nextByte, nextCarry, nextTail, headerConsumed ? 1 : 0, nowTs, jobId, sess.user_id, leaseToken).run();
        if (Number(progressUpdate?.meta?.changes || 0) < 1) return jsonErr("Aktarım durduruldu veya işlem kilidi kaybedildi; aynı URL ile güvenle devam edebilirsiniz.", 409);
        currentSession = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(session.id).first();
        return jsonRes({ ok: true, completed: false, bytesRead: nextByte, totalBytes: Number(job.file_size), rowsProcessed: Number(currentSession.next_row), session: currentSession });
      } catch (error) {
        const message = String(error.message || "Uzak CSV aktarım adımı başarısız.").replace(/[\r\n]+/g, " ").slice(0, 1000);
        if (jobId) {
          await releaseLease();
          await env.DB.prepare("UPDATE csv_import_sessions SET error_log=?, updated_at=? WHERE id=? AND owner_type='admin' AND owner_id=? AND status='running'").bind(message, Math.floor(Date.now()/1000), jobId, sess.user_id).run().catch(() => {});
        }
        return jsonErr(message, error.status || 500);
      }
    }

    if (path === "/hf-import/remote/inspect" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      try { return jsonRes(await inspectRemoteCsv(env, body)); }
      catch (error) { return jsonErr(error.message || "Uzak CSV adresi incelenemedi.", error.status || 400); }
    }

    if (path === "/hf-import/schema" && request.method === "GET") {
      const schema = SETTINGS.csvImport?.admin || { fields: [], maxChunkRows: 10000, maxChunkBytes: 3500000 };
      const writeEnabled = String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "turso";
      return jsonRes({
        ok: true,
        schema,
        writeEnabled,
        pauseReason: writeEnabled ? null : "Turso'daki global film arşivi geçici olarak salt okunur. CSV arşiv yüklemeleri D1'e yönlendirilmeyecek; Turso'ya dönüş aşamasında yeniden açılacak.",
        headerReview: getAdminCsvHeaderReview(url.searchParams.getAll("header"))
      });
    }

    if (path === "/hf-import/file/sessions" && request.method === "GET") {
      const { results } = await env.DB.prepare(`
        SELECT s.id, s.file_hash, s.file_name, s.source_dataset, s.total_rows, s.next_row,
               s.inserted_rows, s.skipped_rows, s.invalid_fields, s.error_log, s.status, s.created_at, s.updated_at, s.finished_at,
               (SELECT MAX(c.created_at) FROM csv_import_session_chunks c WHERE c.session_id=s.id) AS last_success_at
        FROM csv_import_sessions s
        WHERE s.owner_type='admin' AND s.owner_id=?
        ORDER BY updated_at DESC LIMIT 25
      `).bind(sess.user_id).all();

      return jsonRes({ ok: true, sessions: results || [] });
    }

    if (path === "/hf-import/file/start" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const fileHash = String(body.fileHash || "").toLowerCase();
      const totalRows = Number(body.totalRows);
      const fileBytes = Number(body.fileSize || 0);

      if (!Number.isSafeInteger(fileBytes) || fileBytes < 0) {
        return jsonErr("Dosya boyutu geçersiz", 400);
      }

      if (!/^[a-f0-9]{64}$/.test(fileHash)) {
        return jsonErr("Dosya parmak izi geçersiz", 400);
      }

      if (!Number.isSafeInteger(totalRows) || totalRows < 1) {
        return jsonErr("CSV satır sayısı geçersiz; pozitif ve güvenli bir tam sayı olmalı", 400);
      }

      const headers = Array.isArray(body.headers) ? body.headers.map(value => String(value)) : [];
      if (!headers.length) return jsonErr("CSV başlıkları gerekli; ortak CSV sütun doğrulaması için headers dizisini gönderin.", 400);
      const headerReview = getAdminCsvHeaderReview(headers);
      if ((!headerReview.matching.length || headerReview.unknown.length || headerReview.missing.length) && body.confirmMatchingOnly !== true) return jsonRes({ ok: false, reviewRequired: true, headerReview }, 409);
      if (!headerReview.matching.length) return jsonErr("CSV içinde tanınan hiçbir sütun yok.", 400);

      const fileName = String(body.fileName || "admin-upload.csv").slice(0, 255);
      const sourceUrlIdentity = String(body.sourceUrlIdentity || "").trim();
      if (sourceUrlIdentity && !/^[a-f0-9]{64}$/i.test(sourceUrlIdentity)) return jsonErr("Uzak URL kimliği geçersiz", 400);
      const dataset = sourceUrlIdentity ? `remote:${sourceUrlIdentity.toLowerCase()}` : String(body.sourceDataset || fileName).slice(0, 255);
      const sourceRevision = String(body.sourceRevision || "").slice(0, 120) || null;
      const nowTs = now();
      const id = `acsv_${sess.user_id}_${fileHash.slice(0, 20)}`;

      await env.DB.prepare(`INSERT OR IGNORE INTO csv_import_sessions
        (id, owner_type, owner_id, list_type, file_hash, file_name, source_dataset, source_revision, total_rows, next_row, chunk_size, status, created_at, updated_at)
        VALUES (?, 'admin', ?, '', ?, ?, ?, ?, ?, 0, 100, 'pending', ?, ?)`)
        .bind(
          id,
          sess.user_id,
          fileHash,
          fileName,
          dataset,
          sourceRevision,
          totalRows,
          nowTs,
          nowTs
        ).run();

      let session = await env.DB.prepare(
        "SELECT * FROM csv_import_sessions WHERE owner_type='admin' AND owner_id=? AND list_type='' AND file_hash=?"
      ).bind(sess.user_id, fileHash).first();

      if (!session) return jsonErr("Aktarım kaydı oluşturulamadı", 500);
      if (Number(session.total_rows) !== totalRows) {
        return jsonErr("Aynı dosya parmak izi farklı satır sayısıyla geldi", 409);
      }
      if (sourceUrlIdentity && (String(session.source_dataset || "") !== dataset || String(session.source_revision || "") !== String(sourceRevision || ""))) {
        return jsonErr("Uzak CSV URL kimliği veya sürümü önceki oturumla uyuşmuyor; eski imleç kullanılamaz.", 409);
      }

      if (fileBytes && Number(session.file_bytes || 0) === 0) {
        await env.DB.prepare(
          "UPDATE csv_import_sessions SET file_bytes=? WHERE id=? AND file_bytes=0"
        ).bind(fileBytes, session.id).run();

        session.file_bytes = fileBytes;
      } else if (fileBytes && Number(session.file_bytes) !== fileBytes) {
        return jsonErr("Aynı dosya parmak izi farklı boyutla geldi", 409);
      }

      if (["cancelled", "failed"].includes(session.status)) {
        return jsonErr("Bu aktarım iptal edilmiş veya hata almış", 409);
      }

      if (session.status !== "completed") {
        await env.DB.prepare(
          "UPDATE csv_import_sessions SET status='running', updated_at=? WHERE id=? AND status IN ('pending','stopped','running')"
        ).bind(nowTs, session.id).run();

        session = await env.DB.prepare(
          "SELECT * FROM csv_import_sessions WHERE id=?"
        ).bind(session.id).first();
      }

      return jsonRes({ ok: true, session, nextRow: session.next_row, status: session.status });
    }

    if (path === "/hf-import/file/chunk" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const sessionId = String(body.sessionId || "");
      const chunkIndex = Number(body.chunkIndex);
      const startRow = Number(body.startRow);
      const rows = Array.isArray(body.rows) ? body.rows : [];

      if (
        !sessionId ||
        !Number.isSafeInteger(chunkIndex) ||
        chunkIndex < 0 ||
        !Number.isSafeInteger(startRow) ||
        startRow < 0 ||
        !rows.length ||
        rows.length > Number(SETTINGS.csvImport?.admin?.maxChunkRows || 10000)
      ) {
        return jsonErr(`CSV parçası geçersiz (en fazla ${Number(SETTINGS.csvImport?.admin?.maxChunkRows || 10000).toLocaleString("tr-TR")} satır)`, 400);
      }
      const chunkHeaders = rows[0]?._raw_csv && typeof rows[0]._raw_csv === "object" ? Object.keys(rows[0]._raw_csv) : Object.keys(rows[0] || {});
      const chunkReview = getAdminCsvHeaderReview(chunkHeaders);
      if ((!chunkReview.matching.length || chunkReview.unknown.length || chunkReview.missing.length) && body.confirmMatchingOnly !== true) return jsonRes({ ok: false, reviewRequired: true, headerReview: chunkReview }, 409);
      if (!chunkReview.matching.length) return jsonErr("Chunk içinde tanınan CSV sütunu yok.", 400);

      const session = await env.DB.prepare(
        "SELECT * FROM csv_import_sessions WHERE id=? AND owner_type='admin' AND owner_id=?"
      ).bind(sessionId, sess.user_id).first();

      if (!session) return jsonErr("Aktarım kaydı bulunamadı", 404);

      const chunkHash = createHash("sha256").update(stableJSON({ startRow, chunkIndex, rows })).digest("hex");
      const loadPriorChunk = async () => env.DB.prepare(
        "SELECT result_json FROM csv_import_session_chunks WHERE session_id=? AND (chunk_index=? OR start_row=?) ORDER BY CASE WHEN chunk_index=? THEN 0 ELSE 1 END LIMIT 1"
      ).bind(sessionId, chunkIndex, startRow, chunkIndex).first();
      const returnDuplicateChunk = async priorChunk => {
        const recorded = safeJSON(priorChunk?.result_json, {});
        if (recorded.chunkHash !== chunkHash) return jsonErr("Aynı CSV oturumunda aynı satır aralığı farklı içerikle yeniden gönderildi; aktarım güvenlik için durduruldu.", 409);
        return jsonRes({
          ok: true,
          ...recorded,
          duplicate: true,
          session: await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(sessionId).first()
        });
      };
      const prior = await loadPriorChunk();
      if (prior) return returnDuplicateChunk(prior);

      if (session.status !== "running") {
        return jsonErr(`Aktarım durumu ${session.status}; önce devam ettirin.`, 409);
      }

      if (startRow !== Number(session.next_row)) {
        return jsonErr(`Sıra uyuşmazlığı: beklenen ${session.next_row}, gelen ${startRow}`, 409);
      }

      if (startRow + rows.length > Number(session.total_rows)) {
        return jsonErr("Parça toplam satır sayısını aşıyor", 400);
      }

      const nowTs = now();
      const endRow = startRow + rows.length;

      let result;
      try {
        result = await _upsertGlobalRows(
          env,
          rows,
          session.source_dataset || session.file_name || "admin-upload.csv",
          session.source_revision,
          counts => [
            env.DB.prepare(`INSERT INTO csv_import_session_chunks (session_id, chunk_index, start_row, end_row, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
              .bind(sessionId, chunkIndex, startRow, endRow, JSON.stringify({ ...counts, chunkHash }), nowTs),
            env.DB.prepare(`UPDATE csv_import_sessions SET next_row=?, inserted_rows=inserted_rows+?, skipped_rows=skipped_rows+?, invalid_fields=invalid_fields+?, error_log=NULL, status=?, updated_at=?, finished_at=? WHERE id=? AND status='running' AND next_row=?`)
              .bind(
                endRow,
                counts.inserted,
                counts.skipped,
                counts.invalidFields,
                endRow >= Number(session.total_rows) ? "completed" : "running",
                nowTs,
                endRow >= Number(session.total_rows) ? nowTs : null,
                sessionId,
                startRow
              )
          ]
        );
      } catch (error) {
        const raced = await loadPriorChunk().catch(() => null);
        if (raced) return returnDuplicateChunk(raced);
        if (/csv import chunk out of sequence/i.test(String(error?.message || error))) return jsonErr("CSV parçası başka bir istek tarafından işlendi; son kayıtlı parçadan devam edin.", 409);
        throw error;
      }

      const updated = await env.DB.prepare(
        "SELECT * FROM csv_import_sessions WHERE id=?"
      ).bind(sessionId).first();

      return jsonRes({
        ok: true,
        ...result,
        nextRow: updated.next_row,
        totalRows: updated.total_rows,
        status: updated.status,
        session: updated
      });
    }

    if (path === "/hf-import/file/error" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
      const id = String(body.sessionId || "");
      const message = String(body.error || "Aktarım hatası").replace(/[\r\n]+/g, " ").slice(0, 1000);
      await env.DB.prepare("UPDATE csv_import_sessions SET error_log=?, updated_at=? WHERE id=? AND owner_type='admin' AND owner_id=? AND status IN ('pending','running','stopped')")
        .bind(message, now(), id, sess.user_id).run();
      return jsonRes({ ok: true });
    }

    if (path === "/hf-import/file/stop" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const id = String(body.sessionId || "");

      const r = await env.DB.prepare(
        "UPDATE csv_import_sessions SET status='stopped', updated_at=? WHERE id=? AND owner_type='admin' AND owner_id=? AND status='running'"
      ).bind(now(), id, sess.user_id).run();

      if (!r.meta?.changes) return jsonErr("Çalışan aktarım bulunamadı", 409);

      return jsonRes({ ok: true, status: "stopped" });
    }

    if (path === "/hf-import/file/cancel" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const id = String(body.sessionId || "");

      await env.DB.prepare(
        "UPDATE csv_import_sessions SET status='cancelled', updated_at=?, finished_at=? WHERE id=? AND owner_type='admin' AND owner_id=? AND status IN ('pending','stopped','running')"
      ).bind(now(), now(), id, sess.user_id).run();

      return jsonRes({ ok: true, status: "cancelled" });
    }

    if (path === "/hf-import/file/errors" && request.method === "GET") {
      const sessionId = String(url.searchParams.get("id") || "");
      if (!sessionId) return jsonErr("sessionId gerekli.", 400);
      const session = await env.DB.prepare("SELECT id FROM csv_import_sessions WHERE id=? AND owner_type='admin' AND owner_id=?")
        .bind(sessionId, sess.user_id).first();
      if (!session) return jsonErr("CSV aktarım oturumu bulunamadı.", 404);
      const totalRow = await env.DB.prepare(`SELECT COALESCE(SUM(CAST(json_extract(result_json, '$.invalidFields') AS INTEGER)), 0) AS total
        FROM csv_import_session_chunks WHERE session_id=?`).bind(sessionId).first();
      const chunks = await env.DB.prepare(`SELECT start_row, result_json FROM csv_import_session_chunks
        WHERE session_id=? ORDER BY start_row DESC LIMIT 500`).bind(sessionId).all();
      const errors = [];
      for (const chunk of chunks.results || []) {
        const result = safeJSON(chunk.result_json, {});
        for (const error of result.fieldErrors || []) {
          errors.push({
            rowNumber: Number(chunk.start_row || 0) + Number(error.rowOffset || 0) + 2,
            csvColumn: String(error.header || ""),
            mappedField: String(error.field || ""),
            errorType: String(error.reason || "invalid_value"),
            expectedType: String(error.expectedType || ""),
            safeValue: String(error.safeValue || ""),
            action: String(error.action || "preserved_existing")
          });
          if (errors.length >= 200) break;
        }
        if (errors.length >= 200) break;
      }
      return jsonRes({ ok: true, totalErrors: Number(totalRow?.total || 0), shown: errors.length, truncated: Number(totalRow?.total || 0) > errors.length, errors });
    }

    if (path === "/hf-import/file/status" && request.method === "GET") {
      const id = String(url.searchParams.get("id") || "");
      if (!id) return jsonErr("id gerekli", 400);

      const session = await env.DB.prepare(
        `SELECT s.*, (SELECT MAX(c.created_at) FROM csv_import_session_chunks c WHERE c.session_id=s.id) AS last_success_at
         FROM csv_import_sessions s WHERE s.id=? AND s.owner_type='admin' AND s.owner_id=?`
      ).bind(id, sess.user_id).first();

      if (!session) return jsonErr("Aktarım bulunamadı", 404);

      return jsonRes({ ok: true, session });
           }
        if (path === "/hf-import/start" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const sourceDataset = String(body.sourceDataset || "").trim();
      if (!sourceDataset) return jsonErr("sourceDataset gerekli", 400);
      const totalChunks = Number(body.totalChunks);
      const totalRows = body.totalRows == null ? null : Number(body.totalRows);
      if (!Number.isSafeInteger(totalChunks) || totalChunks < 1) return jsonErr("totalChunks pozitif ve güvenli bir tam sayı olmalı", 400);
      if (totalRows != null && (!Number.isSafeInteger(totalRows) || totalRows < 1)) return jsonErr("totalRows pozitif ve güvenli bir tam sayı olmalı", 400);
      const headers = Array.isArray(body.headers) ? body.headers.map(value => String(value)) : [];
      if (!headers.length) return jsonErr("CSV başlıkları gerekli; ortak CSV sütun doğrulaması için headers dizisini gönderin.", 400);
      const headerReview = getAdminCsvHeaderReview(headers);
      if ((!headerReview.matching.length || headerReview.unknown.length || headerReview.missing.length) && body.confirmMatchingOnly !== true) {
        return jsonRes({ ok: false, reviewRequired: true, headerReview }, 409);
      }
      if (!headerReview.matching.length) return jsonErr("CSV içinde tanınan hiçbir sütun yok; aktarım başlatılamaz.", 400);

      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const nowTs = now();

      await env.DB.prepare(
        `INSERT INTO import_jobs (id, admin_user_id, source_dataset, source_revision, source_total_rows, source_total_chunks, header_confirmed, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      ).bind(
        jobId,
        sess.user_id,
        sourceDataset,
        String(body.sourceRevision || "").trim() || null,
        totalRows,
        totalChunks,
        body.confirmMatchingOnly === true ? 1 : 0,
        nowTs,
        nowTs
      ).run();

      return jsonRes({ ok: true, jobId });
    }

    if (path === "/hf-import/chunk" && request.method === "POST") {
      if (String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual") {
        return jsonErr("Film arşivine CSV yazma işlemi geçici olarak duraklatıldı. Turso salt okunur modda; global_movies D1'e taşınmayacak. Turso yazma erişimi yeniden açıldığında aktarım tekrar etkinleştirilecek.", 423);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonErr("Geçersiz JSON", 400);
      }

      const jobId = String(body.jobId || "").trim();
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!jobId) return jsonErr("jobId gerekli", 400);
      if (!rows.length) return jsonErr("rows boş", 400);
      if (rows.length > Number(SETTINGS.csvImport?.admin?.maxChunkRows || 10000)) return jsonErr(`Tek chunk en fazla ${Number(SETTINGS.csvImport?.admin?.maxChunkRows || 10000).toLocaleString("tr-TR")} satır olabilir`, 400);

      const job = await env.DB.prepare("SELECT * FROM import_jobs WHERE id = ? AND admin_user_id=?").bind(jobId, sess.user_id).first();
      if (!job) return jsonErr("Import job bulunamadı", 404);
      if (!Number.isSafeInteger(Number(job.source_total_chunks)) || Number(job.source_total_chunks) < 1) return jsonErr("Import job geçersiz: totalChunks eksik. Eski job'ı sürdürmeyin; doğru toplam chunk sayısıyla yeniden başlatın.", 409);
      if (["completed", "cancelled"].includes(job.status)) return jsonErr("Bu job artık kapalı", 409);
      if (Number(job.completed_chunks || 0) >= Number(job.source_total_chunks)) return jsonErr("Bu job için tanımlanan tüm chunk'lar tamamlanmış.", 409);

      const chunkHeaders = rows[0]?._raw_csv && typeof rows[0]._raw_csv === "object" ? Object.keys(rows[0]._raw_csv) : Object.keys(rows[0] || {});
      const chunkReview = getAdminCsvHeaderReview(chunkHeaders);
      if ((!chunkReview.matching.length || chunkReview.unknown.length || chunkReview.missing.length) && job.header_confirmed !== 1 && body.confirmMatchingOnly !== true) return jsonRes({ ok: false, reviewRequired: true, headerReview: chunkReview }, 409);
      if (!chunkReview.matching.length) return jsonErr("Chunk içinde tanınan CSV sütunu yok.", 400);

      const chunkIndex = body.chunkIndex == null ? Number(job.completed_chunks || 0) : Number(body.chunkIndex);
      if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Number(job.source_total_chunks)) return jsonErr("chunkIndex geçersiz", 400);
      const chunkHash = createHash("sha256").update(stableJSON({ chunkIndex, rows })).digest("hex");
      const prior = await env.DB.prepare("SELECT result_json, chunk_hash FROM import_job_chunks WHERE job_id=? AND chunk_index=?").bind(jobId, chunkIndex).first();
      if (prior) {
        if (prior.chunk_hash !== chunkHash) return jsonErr("Aynı chunkIndex farklı içerikle yeniden gönderildi; veri bütünlüğü için reddedildi.", 409);
        const current = await env.DB.prepare("SELECT * FROM import_jobs WHERE id=?").bind(jobId).first();
        return jsonRes({ ok: true, ...safeJSON(prior.result_json, {}), duplicate: true, chunkIndex, job: current });
      }
      if (chunkIndex !== Number(job.completed_chunks || 0)) return jsonErr(`Chunk sırası uyuşmuyor; beklenen ${job.completed_chunks}, gelen ${chunkIndex}`, 409);

      const nowTs = now();
      try {
        const result = await _upsertGlobalRows(env, rows, job.source_dataset, job.source_revision);
        const newCompleted = Number(job.completed_chunks || 0) + 1;
        const status = newCompleted >= Number(job.source_total_chunks) ? "completed" : "running";
        const finishedAt = status === "completed" ? nowTs : null;
        const resultJson = JSON.stringify({ inserted: result.inserted, updated: result.updated, skipped: result.skipped, invalidFields: result.invalidFields, fieldErrors: result.fieldErrors || [], chunkIndex });
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO import_job_chunks (job_id, chunk_index, chunk_hash, row_count, inserted_rows, skipped_rows, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .bind(jobId, chunkIndex, chunkHash, rows.length, result.inserted, result.skipped, resultJson, nowTs),
          env.DB.prepare(`UPDATE import_jobs SET completed_chunks=?, inserted_rows=inserted_rows+?, skipped_rows=skipped_rows+?, invalid_fields=invalid_fields+?, header_confirmed=CASE WHEN ?=1 THEN 1 ELSE header_confirmed END, error_log=NULL, status=?, updated_at=?, finished_at=COALESCE(?,finished_at) WHERE id=? AND completed_chunks=?`)
            .bind(newCompleted, result.inserted, result.skipped, result.invalidFields, body.confirmMatchingOnly === true ? 1 : 0, status, nowTs, finishedAt, jobId, Number(job.completed_chunks || 0))
        ]);
        const updatedJob = await env.DB.prepare("SELECT * FROM import_jobs WHERE id=?").bind(jobId).first();
        return jsonRes({ ok: true, jobId, chunkIndex, completedChunks: newCompleted, insertedRows: result.inserted, skippedRows: result.skipped, invalidFields: result.invalidFields, status, job: updatedJob });
      } catch (error) {
        const message = String(error?.message || error).replace(/[\r\n]+/g, " ").slice(0, 1000);
        await env.DB.prepare("UPDATE import_jobs SET error_log=?, updated_at=? WHERE id=? AND admin_user_id=?").bind(message, nowTs, jobId, sess.user_id).run().catch(() => {});
        const duplicateAfterRace = await env.DB.prepare("SELECT result_json, chunk_hash FROM import_job_chunks WHERE job_id=? AND chunk_index=?").bind(jobId, chunkIndex).first().catch(() => null);
        if (duplicateAfterRace?.chunk_hash === chunkHash) return jsonRes({ ok: true, ...safeJSON(duplicateAfterRace.result_json, {}), duplicate: true, chunkIndex });
        return jsonErr(message, 500);
      }
    }

    if (path === "/hf-import/status" && request.method === "GET") {
      const jobId = String(url.searchParams.get("id") || "").trim();

      if (!jobId && url.searchParams.get("list") === "1") {
        const { results } = await env.DB.prepare(
          `SELECT j.*, (SELECT MAX(c.created_at) FROM import_job_chunks c WHERE c.job_id=j.id) AS last_success_at FROM import_jobs j WHERE j.admin_user_id=? ORDER BY j.created_at DESC LIMIT 20`
        ).bind(sess.user_id).all();

        return jsonRes({ ok: true, jobs: (results || []).map(job => ({ ...job, integrityError: !Number.isSafeInteger(Number(job.source_total_chunks)) || Number(job.source_total_chunks) < 1 ? "Eski kayıt: totalChunks eksik/geçersiz; yeni job başlatın." : null })) });
      }

      if (!jobId) return jsonErr("id veya list=1 gerekli", 400);

      const job = await env.DB.prepare(
        "SELECT j.*, (SELECT MAX(c.created_at) FROM import_job_chunks c WHERE c.job_id=j.id) AS last_success_at FROM import_jobs j WHERE j.id = ? AND j.admin_user_id=?"
      ).bind(jobId, sess.user_id).first();

      if (!job) return jsonErr("Import job bulunamadı", 404);

      return jsonRes({ ok: true, job: { ...job, integrityError: !Number.isSafeInteger(Number(job.source_total_chunks)) || Number(job.source_total_chunks) < 1 ? "Eski kayıt: totalChunks eksik/geçersiz; yeni job başlatın." : null } });
    }

    return jsonErr("Admin route bulunamadı", 404);
  } catch (e) {
    return jsonErr(e.message, e.status || 500);
  }
  }
