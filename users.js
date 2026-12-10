// users.js — Faz 8 C-2: refreshCardForImdb çoklu aday disambiguation
import { getCurrentUserWithAdminBridge } from "./auth.js";
import { handleMovieDetails } from "./research.js";
import { evaluateFilters } from "./filters.js";
import SETTINGS from "./settings.js";

const CORS = { "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
function jsonRes(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }); }
function jsonErr(msg, status = 500) { return jsonRes({ error: String(msg) }, status); }
function safeJSON(t, fb = null) { try { return JSON.parse(t); } catch { return fb; } }
async function sha256Text(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const RATING_STATS_CACHE_TTL_MS = SETTINGS.cache.userRatingStats.ttlMs;
const ratingStatsCache = new Map();
function ratingStatsCacheGet(key) { const e = ratingStatsCache.get(key); if (!e) return null; if (Date.now() - e.ts > RATING_STATS_CACHE_TTL_MS) { ratingStatsCache.delete(key); return null; } return e.data; }
function ratingStatsCacheSet(key, data) { ratingStatsCache.set(key, { ts: Date.now(), data }); }
function invalidateRatingStatsCache({ tmdbId, imdbId, movieId }) {
  if (tmdbId != null) ratingStatsCache.delete(`tmdb:${tmdbId}`);
  if (imdbId) ratingStatsCache.delete(`imdb:${cleanImdb(imdbId)}`);
  if (movieId) ratingStatsCache.delete(`mid:${movieId}`);
}

async function userHasAnyPermission(env, sess, perms) { if (sess?.is_admin) return true; if (!sess) return false; try { const placeholders = perms.map(() => "?").join(","); const row = await env.DB.prepare(`SELECT 1 FROM user_permissions WHERE user_id = ? AND permission IN (${placeholders}) LIMIT 1`).bind(sess.user_id, ...perms).first(); return !!row; } catch { return false; } }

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

export async function bulkRemoveListRows(env, userId, listType, movieIds = null) {
  const normalizedUserId = Number(userId);
  if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) {
    throw new Error("Geçersiz kullanıcı ID.");
  }
  if (!["watched", "want", "wont"].includes(listType)) {
    throw new Error("Geçersiz liste türü.");
  }

  let normalizedIds = null;
  if (movieIds !== null) {
    if (!Array.isArray(movieIds) || !movieIds.length || movieIds.length > 100) {
      throw new Error("Seçili film sayısı 1–100 arasında olmalı.");
    }
    normalizedIds = [...new Set(movieIds.map(id => String(id ?? "").trim()))];
    if (normalizedIds.some(id => !id || id.length > 200)) {
      throw new Error("Film ID listesinde geçersiz kayıt var.");
    }
  }

  const idsClause = normalizedIds
    ? `AND movie_id IN (${normalizedIds.map(() => "?").join(",")})`
    : "";
  const args = normalizedIds
    ? [normalizedUserId, listType, ...normalizedIds]
    : [normalizedUserId, listType];
  const now = Math.floor(Date.now() / 1000);

  const { results: affectedRows } = await env.DB.prepare(`
    SELECT movie_id, imdb_id, tmdb_id
    FROM user_movies
    WHERE user_id = ? AND list_type = ? ${idsClause}
  `).bind(...args).all();

  const preserveRatings = env.DB.prepare(`
    INSERT INTO user_movies (
      user_id, list_type, movie_id, imdb_id, tmdb_id,
      title_original, title_tr, url, year, imdb_rating,
      imdb_votes, runtime, genres, directors, user_rating,
      source_meta_json, source, created_at, updated_at
    )
    SELECT
      user_id, 'rating_only', movie_id, imdb_id, tmdb_id,
      title_original, title_tr, url, year, imdb_rating,
      imdb_votes, runtime, genres, directors, user_rating,
      source_meta_json, source, created_at, ?
    FROM user_movies
    WHERE user_id = ?
      AND list_type = ?
      AND user_rating IS NOT NULL
      ${idsClause}
    ON CONFLICT(user_id, list_type, movie_id)
    DO UPDATE SET
      imdb_id = COALESCE(user_movies.imdb_id, excluded.imdb_id),
      tmdb_id = COALESCE(user_movies.tmdb_id, excluded.tmdb_id),
      title_original = COALESCE(user_movies.title_original, excluded.title_original),
      title_tr = COALESCE(user_movies.title_tr, excluded.title_tr),
      url = COALESCE(user_movies.url, excluded.url),
      year = COALESCE(user_movies.year, excluded.year),
      imdb_rating = COALESCE(user_movies.imdb_rating, excluded.imdb_rating),
      imdb_votes = COALESCE(user_movies.imdb_votes, excluded.imdb_votes),
      runtime = COALESCE(user_movies.runtime, excluded.runtime),
      genres = COALESCE(user_movies.genres, excluded.genres),
      directors = COALESCE(user_movies.directors, excluded.directors),
      user_rating = COALESCE(user_movies.user_rating, excluded.user_rating),
      source_meta_json = COALESCE(user_movies.source_meta_json, excluded.source_meta_json),
      source = COALESCE(user_movies.source, excluded.source),
      updated_at = excluded.updated_at
  `).bind(now, ...args);

  const removeRows = env.DB.prepare(`
    DELETE FROM user_movies
    WHERE user_id = ? AND list_type = ? ${idsClause}
  `).bind(...args);

  // Puanlı kayıtlar önce rating_only listesine taşınır; ardından hedef liste temizlenir.
  const batchResults = await env.DB.batch([preserveRatings, removeRows]);
  const deleteResult = batchResults?.[1];
  const deleted = Number(deleteResult?.rowsAffected ?? deleteResult?.meta?.changes ?? 0);

  for (const row of affectedRows || []) {
    invalidateRatingStatsCache({ movieId: row.movie_id, tmdbId: row.tmdb_id, imdbId: row.imdb_id });
  }
  return deleted;
}

function normalizeRatingValue(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return n;
  return null;
}
function cleanImdb(raw) { return String(raw || "").trim().replace(/^tt/, ""); }

// === FAZ 8 C-2: Başlık normalizasyonu (disambiguation için) ===
function normalizeTitle(t) {
  return String(t || "").toLowerCase().trim()
    .replace(/ı/g, "i").replace(/İ/g, "i").replace(/ş/g, "s").replace(/Ş/g, "s")
    .replace(/ğ/g, "g").replace(/Ğ/g, "g").replace(/ü/g, "u").replace(/Ü/g, "u")
    .replace(/ö/g, "o").replace(/Ö/g, "o").replace(/ç/g, "c").replace(/Ç/g, "c")
    .replace(/[^a-z0-9]/g, "");
}

// === FAZ 8 C-2: Çoklu TMDB adayı skorlama ===
function pickBestTmdbCandidate(candidates, meta) {
  if (!Array.isArray(candidates) || !candidates.length) {
    return { picked: null, reason: "no-candidate", candidates };
  }

  const targetYear = meta.year ? parseInt(meta.year, 10) : null;
  const targetTitles = [meta.title_original, meta.title_tr, meta.title]
    .filter(Boolean).map(normalizeTitle).filter(Boolean);

  const scored = candidates.map(candidate => {
    let score = 0;
    const candidateYear = parseInt(String(candidate.release_date || "").slice(0, 4), 10);
    const candidateTitles = [
      normalizeTitle(candidate.original_title || ""),
      normalizeTitle(candidate.title || "")
    ].filter(Boolean);

    const exactTitle = targetTitles.length > 0 &&
      targetTitles.some(title => candidateTitles.includes(title));
    const partialTitle = targetTitles.length > 0 &&
      targetTitles.some(title => candidateTitles.some(candidateTitle =>
        candidateTitle.includes(title) || title.includes(candidateTitle)
      ));

    if (targetTitles.length) {
      if (exactTitle) score += 200;
      else if (partialTitle) score += 60;
      else score -= 150;
    }

    let yearMismatch = false;
    if (targetYear && candidateYear) {
      const difference = Math.abs(targetYear - candidateYear);
      if (difference === 0) score += 100;
      else if (difference === 1) score += 30;
      else if (difference === 2) score += 10;
      else {
        score -= 150;
        yearMismatch = true;
      }
    }

    return {
      candidate,
      score,
      exactTitle,
      partialTitle,
      yearMismatch
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // Even a single result must agree with supplied title/year metadata.
  if (scored.length === 1) {
    const only = scored[0];
    const hasMetadata = targetTitles.length > 0 || !!targetYear;
    const hasTitleConflict = targetTitles.length > 0 &&
      !only.exactTitle && !only.partialTitle;
    if (only.yearMismatch || hasTitleConflict) {
      return { picked: null, reason: "metadata-mismatch", candidates };
    }
    return {
      picked: only.candidate,
      reason: hasMetadata ? "single-validated" : "single-no-metadata",
      candidates
    };
  }

  const best = scored[0];
  const second = scored[1];
  const uniqueWinner = best.score >= 100 && best.score > second.score;
  const metadataConflict = best.yearMismatch ||
    (targetTitles.length > 0 && !best.exactTitle && !best.partialTitle);

  if (uniqueWinner && !metadataConflict) {
    return { picked: best.candidate, reason: "scored-validated", candidates };
  }

  return { picked: null, reason: "ambiguous-or-mismatch", candidates };
}

function parseCsv(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (!lines.length) return [];
  const parseRow = (line) => { const out = []; let cur = ""; let q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (c === "," && !q) { out.push(cur); cur = ""; } else cur += c; } out.push(cur); return out; };
  const headers = parseRow(lines[0]).map(h => h.trim().replace(/^"|"$/g, ""));
  const idx = (name) => headers.findIndex(h => h.toLowerCase() === name.toLowerCase());
  const iConst = idx("Const"), iOrig = idx("Original Title"), iTitle = idx("Title"), iUrl = idx("URL"),
    iRating = idx("Imdb Rating"), iVotes = idx("Num Votes"), iYear = idx("Year"),
    iGenres = idx("Genres"), iDirectors = idx("Directors");
  const iRuntime = (() => { for (const c of ["Runtime", "Runtime (mins)", "Duration", "Duration (mins)"]) { const i = idx(c); if (i >= 0) return i; } return -1; })();
  const iUserRating = idx("Your Rating");
  const iTmdbId = (() => { for (const c of ["TMDB ID", "Tmdb Id", "tmdb_id", "TMDB Id", "TmdbID"]) { const i = idx(c); if (i >= 0) return i; } return -1; })();
  console.log(`[parseCsv] headers=${JSON.stringify(headers)} → iConst=${iConst} iUserRating=${iUserRating} iTmdbId=${iTmdbId} iOrig=${iOrig} iYear=${iYear}`);
  const out = [];
  for (let li = 1; li < lines.length; li++) {
    const cols = parseRow(lines[li]);
    const rawImdb = iConst >= 0 ? (cols[iConst] || "").trim() : "";
    if (!rawImdb) continue;
    const userRating = iUserRating >= 0 ? normalizeRatingValue(cols[iUserRating]) : null;
    const tmdbIdFromCsv = iTmdbId >= 0 ? (parseInt(String(cols[iTmdbId] || "").replace(/[^\d]/g, "")) || null) : null;
    out.push({ imdbId: cleanImdb(rawImdb), titleOriginal: iOrig >= 0 ? (cols[iOrig] || "").trim() : "", titleTr: iTitle >= 0 ? (cols[iTitle] || "").trim() : "", url: iUrl >= 0 ? (cols[iUrl] || "").trim() : "", year: iYear >= 0 ? parseInt(cols[iYear]) || null : null, imdbRating: iRating >= 0 ? parseFloat(cols[iRating]) || null : null, imdbVotes: iVotes >= 0 ? parseInt(String(cols[iVotes] || "").replace(/[^\d]/g, "")) || null : null, runtime: iRuntime >= 0 ? (parseInt(String(cols[iRuntime] || "").replace(/[^\d]/g, "")) || null) : null, genres: iGenres >= 0 ? (cols[iGenres] || "").trim() : "", directors: iDirectors >= 0 ? (cols[iDirectors] || "").trim() : "", userRating, tmdbId: tmdbIdFromCsv });
  }
  return out;
}
function movieIdFromImdb(imdbId) { return "imdb:" + String(imdbId || "").replace(/^tt/, ""); }

async function importCsv(env, userId, listType, items, atomicTail = null) {
  if (!env.DB) throw new Error("DB yok");
  if (!["watched", "want", "wont"].includes(listType)) throw new Error("Geçersiz liste türü");
  const now = Math.floor(Date.now() / 1000);
  let added = 0, skipped = 0, conflicts = 0, withRating = 0;

  // IMDb/TMDB kimliklerinden mevcut kaydı bul; aynı filmi başka listede
  // görürsek hedef listeye taşırken kullanıcı verilerini koru.
  const existingResult = await env.DB.prepare(`
    SELECT *
    FROM user_movies
    WHERE user_id = ? AND list_type IN ('watched','want','wont')
  `).bind(userId).all();
  const existing = existingResult.results || [];
  const byImdb = new Map(), byTmdb = new Map(), byMovie = new Map();
  for (const row of existing) {
    if (row.imdb_id) {
      const k = cleanImdb(row.imdb_id);
      if (!byImdb.has(k)) byImdb.set(k, []);
      byImdb.get(k).push(row);
    }
    if (row.tmdb_id) {
      const k = String(row.tmdb_id);
      if (!byTmdb.has(k)) byTmdb.set(k, []);
      byTmdb.get(k).push(row);
    }
    if (row.movie_id) {
      if (!byMovie.has(String(row.movie_id))) byMovie.set(String(row.movie_id), []);
      byMovie.get(String(row.movie_id)).push(row);
    }
  }

  const rowGroups = [];
  const seenInCsv = new Set();
  for (const it of items) {
    const imdb = cleanImdb(it.imdbId);
    const tmdb = it.tmdbId ? String(it.tmdbId) : "";
    if (!imdb && !tmdb) { skipped++; continue; }
    const canonical = imdb ? `imdb:${imdb}` : `tmdb:${tmdb}`;
    if (seenInCsv.has(canonical)) { skipped++; continue; }
    seenInCsv.add(canonical);

    const matches = new Map();
    for (const row of [
      ...(imdb ? (byImdb.get(imdb) || []) : []),
      ...(tmdb ? (byTmdb.get(tmdb) || []) : []),
      ...(imdb ? (byMovie.get(`imdb:${imdb}`) || []) : []),
      ...(tmdb ? (byMovie.get(`tmdb:${tmdb}`) || []) : [])
    ]) matches.set(`${row.list_type}|${row.movie_id}`, row);
    const priorRows = [...matches.values()];
    const bestPrior = [...priorRows].sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0] || null;
    const preservedRating = priorRows.find(r => r.user_rating != null)?.user_rating ?? null;

    // Aynı film başka bir listede ise oradan kaldır; puan ve kişisel alanlar
    // yeni hedef kaydında korunur. Bu iki SQL aynı uygulama veritabanı batch işlemi içindedir.
    const movieId = imdb ? `imdb:${imdb}` : `tmdb:${tmdb}`;
    const conflictingRows = priorRows.filter(r =>
      String(r.list_type) !== listType || String(r.movie_id) !== movieId
    );
    const rowStatements = [];
    if (conflictingRows.length) {
      const uniqueConflicts = [...new Map(conflictingRows.map(r =>
        [`${r.list_type}|${r.movie_id}`, r]
      )).values()];
      const clauses = uniqueConflicts.map(() => "(list_type = ? AND movie_id = ?)").join(" OR ");
      const conflictArgs = uniqueConflicts.flatMap(r => [String(r.list_type), String(r.movie_id)]);
      rowStatements.push(env.DB.prepare(`DELETE FROM user_movies
        WHERE user_id = ? AND list_type IN ('watched','want','wont')
          AND (${clauses})`).bind(userId, ...conflictArgs));
    }

    const titleOriginal = String(it.titleOriginal || "").trim() || null;
    const titleTr = String(it.titleTr || "").trim() || null;
    const url = String(it.url || "").trim() || null;
    const genres = String(it.genres || "").trim() || null;
    const directors = String(it.directors || "").trim() || null;
    const csvRating = it.userRating ?? null;
    rowStatements.push(env.DB.prepare(`
      INSERT INTO user_movies (
        user_id, list_type, movie_id, imdb_id, tmdb_id, title_original, title_tr,
        url, year, imdb_rating, imdb_votes, runtime, genres, directors,
        user_rating, source, source_meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, list_type, movie_id) DO UPDATE SET
        imdb_id = COALESCE(excluded.imdb_id, user_movies.imdb_id),
        tmdb_id = COALESCE(excluded.tmdb_id, user_movies.tmdb_id),
        title_original = COALESCE(excluded.title_original, user_movies.title_original),
        title_tr = COALESCE(excluded.title_tr, user_movies.title_tr),
        url = COALESCE(excluded.url, user_movies.url),
        year = COALESCE(excluded.year, user_movies.year),
        imdb_rating = COALESCE(excluded.imdb_rating, user_movies.imdb_rating),
        imdb_votes = COALESCE(excluded.imdb_votes, user_movies.imdb_votes),
        runtime = COALESCE(excluded.runtime, user_movies.runtime),
        genres = COALESCE(excluded.genres, user_movies.genres),
        directors = COALESCE(excluded.directors, user_movies.directors),
        user_rating = COALESCE(user_movies.user_rating, excluded.user_rating),
        source = COALESCE(user_movies.source, excluded.source),
        source_meta_json = COALESCE(user_movies.source_meta_json, excluded.source_meta_json),
        updated_at = excluded.updated_at
    `).bind(userId, listType, movieId, imdb || bestPrior?.imdb_id || null,
      it.tmdbId || bestPrior?.tmdb_id || null,
      titleOriginal || bestPrior?.title_original || null,
      titleTr || bestPrior?.title_tr || null,
      url || bestPrior?.url || null,
      it.year || bestPrior?.year || null,
      it.imdbRating || bestPrior?.imdb_rating || null,
      it.imdbVotes || bestPrior?.imdb_votes || null,
      it.runtime || bestPrior?.runtime || null,
      genres || bestPrior?.genres || null,
      directors || bestPrior?.directors || null,
      preservedRating ?? csvRating,
      bestPrior?.source || "csv", bestPrior?.source_meta_json || null,
      bestPrior?.created_at || now, now));

    // Aynı CSV parçası içinde sonraki satırlar aynı filmi diğer kimlikle
    // (IMDb yerine TMDB veya tersi) verirse, yeni hedef kaydı da eşleşme
    // indekslerinde görünür; böylece tek listede çift kayıt oluşmaz.
    const currentRecord = {
      list_type: listType,
      movie_id: movieId,
      imdb_id: imdb || bestPrior?.imdb_id || null,
      tmdb_id: it.tmdbId || bestPrior?.tmdb_id || null,
      user_rating: preservedRating ?? csvRating,
      updated_at: now
    };
    if (currentRecord.imdb_id) {
      const key = cleanImdb(currentRecord.imdb_id);
      if (!byImdb.has(key)) byImdb.set(key, []);
      byImdb.get(key).push(currentRecord);
    }
    if (currentRecord.tmdb_id) {
      const key = String(currentRecord.tmdb_id);
      if (!byTmdb.has(key)) byTmdb.set(key, []);
      byTmdb.get(key).push(currentRecord);
    }
    if (!byMovie.has(movieId)) byMovie.set(movieId, []);
    byMovie.get(movieId).push(currentRecord);

    rowGroups.push(rowStatements);

    added++;
    if (preservedRating != null || csvRating != null) withRating++;
  }

  if (atomicTail) {
    const tail = typeof atomicTail === "function"
      ? atomicTail({ added, skipped, conflicts, withRating })
      : atomicTail;
    await env.DB.batch([...rowGroups.flat(), ...tail]);
  } else {
    // Her film için eski kaydı kaldırma + hedef listeye yazma aynı batch'te kalır.
    for (let i = 0; i < rowGroups.length; i += 40) {
      await env.DB.batch(rowGroups.slice(i, i + 40).flat());
    }
  }
  if (items.length > 0 && withRating === 0) {
    console.warn(`[importCsv] UYARI: ${items.length} satırda kullanıcı puanı bulunamadı.`);
  }
  return { added, skipped, conflicts, withRating };
}

async function importCsvSessionStart(env, userId, body) {
  const listType = String(body.listType || "");
  const fileHash = String(body.fileHash || "").toLowerCase();
  const totalRows = Number(body.totalRows);
  if (!["watched", "want", "wont"].includes(listType)) throw Object.assign(new Error("Geçersiz liste türü"), { status: 400 });
  if (!/^[a-f0-9]{64}$/.test(fileHash)) throw Object.assign(new Error("Dosya parmak izi geçersiz"), { status: 400 });
  const fileSize = Number(body.fileSize);
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > 5 * 1024 * 1024) {
    throw Object.assign(new Error("CSV dosyası en fazla 5 MB olabilir."), { status: 413 });
  }
  if (!Number.isSafeInteger(totalRows) || totalRows < 1 || totalRows > 5000) {
    throw Object.assign(new Error("CSV en fazla 5.000 film içerebilir."), { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const id = `ucsv_${userId}_${fileHash.slice(0, 20)}`;
  await env.DB.prepare(`INSERT OR IGNORE INTO csv_import_sessions
    (id, owner_type, owner_id, list_type, file_hash, file_name, file_bytes, total_rows, next_row, chunk_size, status, created_at, updated_at)
    VALUES (?, 'user', ?, ?, ?, ?, ?, ?, 0, 100, 'pending', ?, ?)`)
    .bind(id, userId, listType, fileHash, String(body.fileName || "").slice(0, 255) || null, fileSize, totalRows, now, now).run();
  let session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE owner_type='user' AND owner_id=? AND list_type=? AND file_hash=?")
    .bind(userId, listType, fileHash).first();
  if (!session) throw new Error("CSV aktarım kaydı oluşturulamadı");
  if (Number(session.total_rows) !== totalRows) throw Object.assign(new Error("Aynı dosya parmak izi farklı satır sayısıyla geldi; dosya değişmiş olabilir."), { status: 409 });
  if (Number(session.file_bytes || 0) === 0) {
    await env.DB.prepare("UPDATE csv_import_sessions SET file_bytes = ? WHERE id = ? AND file_bytes = 0").bind(fileSize, session.id).run();
    session.file_bytes = fileSize;
  } else if (Number(session.file_bytes) !== fileSize) {
    throw Object.assign(new Error("Aynı dosya parmak izi farklı boyutla geldi; dosya değişmiş olabilir."), { status: 409 });
  }
  if (session.status === "cancelled" || session.status === "failed") {
    throw Object.assign(new Error(`Bu aktarım ${session.status === "cancelled" ? "iptal edilmiş" : "hata almış"}. Yeni bir dosya adıyla tekrar seçin.`), { status: 409 });
  }
  if (session.status !== "completed") {
    await env.DB.prepare("UPDATE csv_import_sessions SET status='running', updated_at=? WHERE id=? AND status IN ('pending','stopped','running')")
      .bind(now, session.id).run();
    session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(session.id).first();
  }
  return session;
}

async function importCsvSessionChunk(env, userId, body) {
  const sessionId = String(body.sessionId || "");
  const chunkIndex = Number(body.chunkIndex);
  const startRow = Number(body.startRow);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!sessionId || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || !Number.isSafeInteger(startRow) || startRow < 0 || !rows.length || rows.length > 100) {
    throw Object.assign(new Error("CSV parçası geçersiz (en fazla 100 satır)"), { status: 400 });
  }
  const session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=? AND owner_type='user' AND owner_id=?")
    .bind(sessionId, userId).first();
  if (!session) throw Object.assign(new Error("Aktarım kaydı bulunamadı"), { status: 404 });
  const chunkHash = await sha256Text(JSON.stringify({ startRow, chunkIndex, rows }));
  const loadPriorChunk = async () => env.DB.prepare("SELECT result_json FROM csv_import_session_chunks WHERE session_id=? AND (chunk_index=? OR start_row=?) ORDER BY CASE WHEN chunk_index=? THEN 0 ELSE 1 END LIMIT 1")
    .bind(sessionId, chunkIndex, startRow, chunkIndex).first();
  const prior = await loadPriorChunk();
  const returnDuplicate = async recordedRow => {
    const recorded = safeJSON(recordedRow?.result_json, {});
    if (recorded.chunkHash !== chunkHash) throw Object.assign(new Error("Aynı CSV oturumunda aynı satır aralığı farklı içerikle yeniden gönderildi."), { status: 409 });
    return { ...recorded, duplicate: true, session: await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(sessionId).first() };
  };
  if (prior) return returnDuplicate(prior);
  if (session.status !== "running") throw Object.assign(new Error(`Aktarım durumu ${session.status}; önce devam ettirin.`), { status: 409 });
  if (startRow !== Number(session.next_row)) throw Object.assign(new Error(`Sıra uyuşmazlığı: beklenen ${session.next_row}, gelen ${startRow}`), { status: 409 });
  if (startRow + rows.length > Number(session.total_rows)) throw Object.assign(new Error("Parça toplam satır sayısını aşıyor"), { status: 400 });
  const normalized = rows.map(r => ({
    imdbId: cleanImdb(r.imdbId || r.imdb_id || r.Const),
    titleOriginal: String(r.titleOriginal || r.title_original || r.original_title || ""),
    titleTr: String(r.titleTr || r.title_tr || r.Title || ""),
    url: String(r.url || r.URL || ""),
    year: Number.parseInt(r.year, 10) || null,
    imdbRating: Number.parseFloat(r.imdbRating ?? r.imdb_rating) || null,
    imdbVotes: Number.parseInt(String(r.imdbVotes ?? r.imdb_votes ?? "").replace(/[^\d]/g, ""), 10) || null,
    runtime: Number.parseInt(String(r.runtime ?? "").replace(/[^\d]/g, ""), 10) || null,
    genres: String(r.genres || ""), directors: String(r.directors || ""),
    userRating: normalizeRatingValue(r.userRating ?? r.user_rating),
    tmdbId: Number.parseInt(r.tmdbId ?? r.tmdb_id, 10) || null
  }));
  const now = Math.floor(Date.now() / 1000);
  const endRow = startRow + rows.length;
  let result;
  try {
    result = await importCsv(env, userId, session.list_type, normalized, counts => [
      env.DB.prepare(`INSERT INTO csv_import_session_chunks (session_id, chunk_index, start_row, end_row, result_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(sessionId, chunkIndex, startRow, endRow, JSON.stringify({ ...counts, chunkHash }), now),
      env.DB.prepare(`UPDATE csv_import_sessions SET next_row=?, added_rows=added_rows+?, skipped_rows=skipped_rows+?, conflict_rows=conflict_rows+?, rated_rows=rated_rows+?, status=?, updated_at=?, finished_at=? WHERE id=? AND status='running' AND next_row=?`)
        .bind(endRow, counts.added, counts.skipped, counts.conflicts, counts.withRating, endRow >= Number(session.total_rows) ? "completed" : "running", now, endRow >= Number(session.total_rows) ? now : null, sessionId, startRow)
    ]);
  } catch (error) {
    const raced = await loadPriorChunk().catch(() => null);
    if (raced) return returnDuplicate(raced);
    if (/csv import chunk out of sequence/i.test(String(error?.message || error))) throw Object.assign(new Error("CSV parçası başka bir istek tarafından işlendi; son kayıtlı parçadan devam edin."), { status: 409 });
    throw error;
  }
  const updated = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=?").bind(sessionId).first();
  return { ok: true, ...result, nextRow: updated.next_row, totalRows: updated.total_rows, status: updated.status, session: updated };
}

async function importCsvFile(env, userId, listType, csvText) {
  const items = parseCsv(csvText);
  if (!items.length) throw new Error("CSV'de geçerli film bulunamadı");
  if (items.length > 5000) throw Object.assign(new Error("CSV en fazla 5.000 film içerebilir."), { status: 400 });
  const res = await importCsv(env, userId, listType, items);
  const hash = String(items.length) + "|" + (items[0]?.imdbId || "");
  await env.DB.prepare(`INSERT INTO csv_imports (user_id, list_type, filename, content_hash, row_count, conflicts, imported_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`).bind(userId, listType, hash, items.length, res.conflicts, Math.floor(Date.now() / 1000)).run();
  return { ...res, total: items.length };
}

async function getList(env, userId, listType, page = 1, pageSize = 10, sort = "year_desc") {
  const offset = (page - 1) * pageSize;
  let orderBy;
  if (sort === "imdb_desc") orderBy = "imdb_rating DESC, year DESC";
  else if (sort === "user_desc") orderBy = "COALESCE(user_rating, -1) DESC, year DESC";
  else orderBy = "year DESC, imdb_rating DESC";
  const { results } = await env.DB.prepare(`SELECT movie_id, imdb_id, tmdb_id, title_original, title_tr, url, year, imdb_rating, imdb_votes, runtime, genres, directors, user_rating, source FROM user_movies WHERE user_id = ? AND list_type = ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`).bind(userId, listType, pageSize, offset).all();
  const items = results || [];
  const tmdbCandidates = new Set();
  for (const it of items) { if (it.tmdb_id) tmdbCandidates.add(String(it.tmdb_id)); else if (it.movie_id && it.movie_id.startsWith("tmdb:")) { const n = parseInt(it.movie_id.slice(5)); if (Number.isFinite(n)) tmdbCandidates.add(String(n)); } }
  const profileByTmdbId = new Map();
  if (tmdbCandidates.size) { const arr = [...tmdbCandidates]; const placeholders = arr.map(() => "?").join(","); const { results: profiles } = await env.DB.prepare(`SELECT movie_id, data_json FROM movie_profiles WHERE movie_id IN (${placeholders})`).bind(...arr).all(); for (const p of profiles || []) { try { profileByTmdbId.set(String(p.movie_id), { ...JSON.parse(p.data_json), id: String(p.movie_id) }); } catch {} } }
  const needFallback = items.filter(it => { const key = it.tmdb_id ? String(it.tmdb_id) : (it.movie_id?.startsWith("tmdb:") ? String(parseInt(it.movie_id.slice(5))) : null); if (key && profileByTmdbId.has(key)) return false; return !!it.imdb_id; });
  const profileByImdb = new Map();
  if (needFallback.length) {
    const imdbIdsFull = needFallback.map(it => { const c = cleanImdb(it.imdb_id); return `tt${c}`; });
    const placeholders = imdbIdsFull.map(() => "?").join(",");
    try {
      const { results: profilesByImdb } = await env.DB.prepare(`SELECT movie_id, data_json FROM movie_profiles WHERE json_extract(data_json, '$.imdbID') IN (${placeholders}) OR json_extract(data_json, '$.imdb_id') IN (${placeholders})`).bind(...imdbIdsFull, ...imdbIdsFull).all();
      for (const p of profilesByImdb || []) { try { const data = JSON.parse(p.data_json); const pImdb = data.imdbID || data.imdb_id; if (pImdb) profileByImdb.set(cleanImdb(pImdb), { ...data, id: String(p.movie_id) }); } catch {} }
    } catch (e) { console.warn("imdb fallback:", e.message); }
  }
  const siteRatingMap = new Map();
  if (items.length) {
    try {
      const tmdbIds = items.map(it => it.tmdb_id).filter(Boolean);
      const cleanImdbIds = items.map(it => it.imdb_id ? cleanImdb(it.imdb_id) : null).filter(Boolean);
      const tmdbPlace = tmdbIds.length ? tmdbIds.map(() => "?").join(",") : null;
      const imdbPlace = cleanImdbIds.length ? cleanImdbIds.map(() => "?").join(",") : null;
      const clauses = []; const params = [];
      if (tmdbPlace) { clauses.push(`tmdb_id IN (${tmdbPlace})`); params.push(...tmdbIds); }
      if (imdbPlace) { clauses.push(`REPLACE(imdb_id, 'tt', '') IN (${imdbPlace})`); params.push(...cleanImdbIds); }
      if (clauses.length) {
        const { results: rows } = await env.DB.prepare(`SELECT tmdb_id, imdb_id, COUNT(user_rating) AS c, AVG(user_rating) AS avg FROM user_movies WHERE user_rating IS NOT NULL AND (${clauses.join(" OR ")}) GROUP BY tmdb_id, imdb_id`).bind(...params).all();
        for (const r of rows || []) {
          const entry = { avg: r.avg != null ? Math.round(Number(r.avg) * 10) / 10 : null, count: Number(r.c || 0) };
          if (r.tmdb_id != null) siteRatingMap.set(`tmdb:${r.tmdb_id}`, entry);
          if (r.imdb_id) siteRatingMap.set(`imdb:${cleanImdb(r.imdb_id)}`, entry);
        }
      }
    } catch (e) { console.warn("site-rating batch:", e.message); }
  }
  const enriched = items.map(it => {
    let profile = null;
    const tmdbKey = it.tmdb_id ? String(it.tmdb_id) : (it.movie_id?.startsWith("tmdb:") ? String(parseInt(it.movie_id.slice(5))) : null);
    if (tmdbKey) profile = profileByTmdbId.get(tmdbKey) || null;
    if (!profile && it.imdb_id) { profile = profileByImdb.get(cleanImdb(it.imdb_id)) || null; }
    if (profile) {
      if (!profile.original_title) profile.original_title = it.title_original || it.title_tr || profile.title || `IMDb: ${it.imdb_id}`;
      if (!profile.title) profile.title = it.title_tr || it.title_original || profile.original_title;
      if (!profile.release_date && it.year) profile.release_date = String(it.year);
      if (!profile.runtime && it.runtime) profile.runtime = it.runtime;
      if (!profile.imdbRating && it.imdb_rating) profile.imdbRating = it.imdb_rating;
      if (!profile.imdbVotes && it.imdb_votes) profile.imdbVotes = String(it.imdb_votes);
      if (!profile.genres && it.genres) profile.genres = String(it.genres).split(",").map(s => s.trim()).filter(Boolean);
      if (!profile.director && it.directors) profile.director = String(it.directors).split(",").map(n => ({ name: n.trim(), profile_path: null })).filter(p => p.name);
      if (!profile.imdb_id && it.imdb_id) profile.imdb_id = `tt${cleanImdb(it.imdb_id)}`;
      if (!profile.imdbID && it.imdb_id) profile.imdbID = `tt${cleanImdb(it.imdb_id)}`;
      if (!profile.id && tmdbKey) profile.id = tmdbKey;
      if (it.user_rating != null) profile.user_rating = it.user_rating;
      const cleanImdbId = it.imdb_id ? cleanImdb(it.imdb_id) : null;
      const sr = (it.tmdb_id && siteRatingMap.get(`tmdb:${it.tmdb_id}`)) || (cleanImdbId && siteRatingMap.get(`imdb:${cleanImdbId}`));
      if (sr && sr.count > 0) { profile.site_rating = sr.avg; profile.site_rating_count = sr.count; }
    }
    return { ...it, profile: profile || null, needs_card: !profile };
  });
  const { results: countRows } = await env.DB.prepare("SELECT COUNT(*) AS c FROM user_movies WHERE user_id = ? AND list_type = ?").bind(userId, listType).all();
  return { items: enriched, total: countRows?.[0]?.c || 0, page, pageSize };
}

async function getMovieCounts(env, movieId) { if (!env.DB) return { watched: 0, want: 0, wont: 0 }; const { results } = await env.DB.prepare(`SELECT list_type, COUNT(*) AS c FROM user_movies WHERE movie_id = ? AND list_type IN ('watched','want','wont') GROUP BY list_type`).bind(movieId).all(); const out = { watched: 0, want: 0, wont: 0 }; for (const r of results || []) out[r.list_type] = r.c; return out; }

// === FAZ 8 C-2: refreshCardForImdb — meta parametresi + disambiguation ===
export async function refreshCardForImdb(env, imdbId, signal, meta = {}) {
  const cleanId = cleanImdb(imdbId);
  if (!cleanId) throw new Error("imdb_id gerekli");
  const { tmdb } = await import("./sources.js");
  const findData = await tmdb(env, `/find/tt${cleanId}`, { external_source: "imdb_id", language: "tr-TR" }, signal);
  const candidates = findData.movie_results || [];
  if (!candidates.length) throw new Error("Film TMDB'de bulunamadı");

  const fullMeta = { imdb_id: cleanId, ...meta };
  const result = pickBestTmdbCandidate(candidates, fullMeta);

  if (!result.picked) {
    const list = candidates.slice(0, 5).map(c => `TMDB#${c.id} "${c.original_title || c.title}" (${(c.release_date || "").slice(0, 4) || "?"})`).join(" | ");
    const err = new Error(`IMDb ID (tt${cleanId}) için ${candidates.length} aday bulundu, otomatik seçim yapılamadı: ${list}`);
    err.code = "ambiguous";
    err.candidates = candidates.map(c => ({ id: c.id, title: c.original_title || c.title, year: (c.release_date || "").slice(0, 4) || null }));
    throw err;
  }

  const tmdbMovie = result.picked;

  // If the source CSV supplied directors, verify at least one against TMDB credits.
  // A mismatch remains unresolved; it is never silently discarded or auto-linked.
  const sourceDirectors = String(fullMeta.directors || "")
    .split(/[;,|]/)
    .map(name => normalizeTitle(name))
    .filter(Boolean);
  if (sourceDirectors.length) {
    const credits = await tmdb(
      env,
      `/movie/${tmdbMovie.id}/credits`,
      { language: "en-US" },
      signal
    );
    const tmdbDirectors = (credits.crew || [])
      .filter(person => String(person.job || "").toLowerCase() === "director")
      .map(person => normalizeTitle(person.name || ""))
      .filter(Boolean);
    const directorMatch = sourceDirectors.some(sourceName =>
      tmdbDirectors.some(tmdbName =>
        sourceName === tmdbName ||
        (sourceName.length >= 5 && tmdbName.includes(sourceName)) ||
        (tmdbName.length >= 5 && sourceName.includes(tmdbName))
      )
    );
    if (!directorMatch) {
      const err = new Error(
        `IMDb ID (tt${cleanId}) adayı başlık/yıl açısından seçildi ancak yönetmen doğrulaması başarısız. Kayıt otomatik eşleştirilmedi.`
      );
      err.code = "ambiguous";
      err.candidates = [{
        id: tmdbMovie.id,
        title: tmdbMovie.original_title || tmdbMovie.title,
        year: (tmdbMovie.release_date || "").slice(0, 4) || null,
        directors: tmdbDirectors
      }];
      throw err;
    }
  }

  const detailResult = await handleMovieDetails(env, { movie: { id: tmdbMovie.id, imdb_id: `tt${cleanId}`, title: tmdbMovie.title, original_title: tmdbMovie.original_title, release_date: tmdbMovie.release_date, overview: tmdbMovie.overview, poster_path: tmdbMovie.poster_path, vote_average: tmdbMovie.vote_average, vote_count: tmdbMovie.vote_count, genre_ids: tmdbMovie.genre_ids || [] }, forceAll: true }, signal);
  return { tmdbId: tmdbMovie.id, movie: detailResult.movie, disambiguation: result.reason };
}

async function searchCsvCache(env, filters, limit, viewerId, query) {
  if (!env.DB) return [];
  const { results } = await env.DB.prepare(
    `SELECT um.tmdb_id, um.imdb_id, um.title_original, um.title_tr, um.year, um.runtime, um.imdb_rating, um.imdb_votes, um.genres, um.directors, mp.data_json
     FROM user_movies um
     INNER JOIN movie_profiles mp ON mp.movie_id = CAST(um.tmdb_id AS TEXT)
     WHERE um.tmdb_id IS NOT NULL AND mp.data_json IS NOT NULL
     GROUP BY um.tmdb_id ORDER BY mp.updated_at DESC LIMIT 500`
  ).all();
  const q = String(query || "").trim().toLowerCase();
  const matches = [];
  for (const r of results || []) {
    if (matches.length >= limit) break;
    try {
      const profile = JSON.parse(r.data_json);
      profile.id = String(r.tmdb_id);
      if (r.imdb_id && !profile.imdb_id) profile.imdb_id = `tt${cleanImdb(r.imdb_id)}`;
      if (!profile.imdbID && r.imdb_id) profile.imdbID = `tt${cleanImdb(r.imdb_id)}`;
      if (!profile.original_title) profile.original_title = r.title_original || r.title_tr || null;
      if (!profile.title) profile.title = r.title_tr || r.title_original || null;
      if (!profile.release_date && r.year) profile.release_date = String(r.year);
      if (!profile.runtime && r.runtime) profile.runtime = r.runtime;
      if (!profile.imdbRating && r.imdb_rating) profile.imdbRating = r.imdb_rating;
      if (!profile.imdbVotes && r.imdb_votes) profile.imdbVotes = String(r.imdb_votes);
      if (!profile.genres && r.genres) profile.genres = String(r.genres).split(",").map(s => s.trim()).filter(Boolean);
      if (!profile.director && r.directors) profile.director = String(r.directors).split(",").map(n => ({ name: n.trim(), profile_path: null })).filter(p => p.name);
      if (q) { const hay = `${profile.original_title || ""} ${profile.title || ""}`.toLowerCase(); if (!hay.includes(q)) continue; }
      const evalResult = evaluateFilters(profile, filters, null, null, null);
      if (evalResult.match) matches.push({ ...profile, _csv_cache: true });
    } catch (e) {}
  }
  return matches;
}

export function buildGlobalMovieSearch(filters = {}, query = "", options = {}) {
  const clauses = [];
  const params = [];
  if (filters.yearMin != null) { clauses.push("year >= ?"); params.push(parseInt(filters.yearMin)); }
  if (filters.yearMax != null) { clauses.push("year <= ?"); params.push(parseInt(filters.yearMax)); }
  if (filters.runtimeMin != null) { clauses.push("runtime >= ?"); params.push(parseInt(filters.runtimeMin)); }
  if (filters.runtimeMax != null) { clauses.push("runtime <= ?"); params.push(parseInt(filters.runtimeMax)); }
  if (filters.imdbMin > 0) { clauses.push("imdb_rating >= ?"); params.push(Number(filters.imdbMin)); }
  if (filters.imdbMax < 10) { clauses.push("imdb_rating <= ?"); params.push(Number(filters.imdbMax)); }
  if (filters.imdbVotesMin != null) { clauses.push("imdb_votes >= ?"); params.push(parseInt(filters.imdbVotesMin)); }
  const genreLabels = (filters.genres?.include || []).map(x => x.label || x).filter(Boolean);
  for (const g of genreLabels.slice(0, 3)) { clauses.push("genres LIKE ?"); params.push(`%${g}%`); }
  const directorLabels = (filters.director?.include || []).map(x => x.label || x).filter(Boolean);
  for (const d of directorLabels.slice(0, 2)) { clauses.push("directors LIKE ?"); params.push(`%${d}%`); }
  const normalizedQuery = String(query || "").trim().slice(0, 120);
  if (normalizedQuery) {
    // İlk sorgu 0060 migration'ındaki NOCASE başlık indekslerini kullanabilen önek aramasıdır.
    // Yalnızca gerektiğinde çağrılan contains modu orta başlık eşleşmelerini korur.
    const pattern = options.contains === true ? `%${normalizedQuery}%` : `${normalizedQuery}%`;
    clauses.push("(title_original LIKE ? COLLATE NOCASE OR title_tr LIKE ? COLLATE NOCASE OR imdb_id = ? OR imdb_id LIKE ?)");
    params.push(pattern, pattern, normalizedQuery, pattern);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return {
    sql: `SELECT movie_id, imdb_id, tmdb_id, title_original, title_tr, year, runtime, imdb_rating, imdb_votes, genres, directors, data_json FROM global_movies ${where} ORDER BY imdb_votes DESC, imdb_rating DESC LIMIT ?`,
    params
  };
}

export async function handleUser(request, env, ctx) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/user/, "");
  const sess = await getCurrentUserWithAdminBridge(env, request);
  const isAuth = !!sess && !sess.is_suspended;

  if (path === "/preferences" && request.method === "GET") {
    const country = String(
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") || ""
    ).toUpperCase();
    const suggestedLanguage = country
      ? (country === "TR" ? "tr" : "en")
      : null;
    if (!isAuth) return jsonRes({ ok: true, preferences: null, suggestedLanguage });
    try {
      const row = await env.DB.prepare(
        "SELECT settings_json FROM user_preferences WHERE user_id = ?"
      ).bind(sess.user_id).first();
      if (!row) return jsonRes({ ok: true, preferences: null, suggestedLanguage });
      const preferences = safeJSON(row.settings_json, {}) || {};
      return jsonRes({ ok: true, preferences: {
        language: SETTINGS.userPreferences.supportedLanguages.includes(preferences.language) ? preferences.language : SETTINGS.userPreferences.defaultLanguage,
        theme: SETTINGS.userPreferences.supportedThemes.includes(preferences.theme) ? preferences.theme : SETTINGS.userPreferences.defaultTheme
      }});
    } catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/preferences" && request.method === "PUT") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body;
    try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const language = SETTINGS.userPreferences.supportedLanguages.includes(body.language) ? body.language : SETTINGS.userPreferences.defaultLanguage;
    const theme = SETTINGS.userPreferences.supportedThemes.includes(body.theme) ? body.theme : SETTINGS.userPreferences.defaultTheme;
    const now = Math.floor(Date.now() / 1000);
    try {
      await env.DB.prepare(`
        INSERT INTO user_preferences (user_id, settings_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          settings_json = excluded.settings_json,
          updated_at = excluded.updated_at
      `).bind(sess.user_id, JSON.stringify({ language, theme }), now).run();
      return jsonRes({ ok: true, preferences: { language, theme } });
    } catch (e) { return jsonErr(e.message, 500); }
  }

  if (path === "/visual-profile" && request.method === "GET") {
    const movieId = String(url.searchParams.get("movieId") || "").trim();
    if (!movieId) return jsonErr("movieId gerekli", 400);
    try {
      const { getVisualProfile } = await import("./db.js");
      const vp = await getVisualProfile(env, movieId);
      return jsonRes({ ok: true, visualProfile: vp });
    } catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/visual-profile" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const movieId = String(body.movieId || "").trim();
    if (!movieId) return jsonErr("movieId gerekli", 400);
    const fields = body.fields && typeof body.fields === "object" ? body.fields : null;
    if (!fields || !Object.keys(fields).length) return jsonErr("fields gerekli", 400);
    if (Object.keys(fields).length > 20) return jsonErr("Çok fazla alan (max 20)", 400);
    for (const [k, v] of Object.entries(fields)) {
      if (!v || typeof v !== "object") return jsonErr(`Geçersiz alan: ${k}`, 400);
      try { if (JSON.stringify(v.value).length > 10240) return jsonErr(`Alan çok büyük: ${k}`, 400); } catch { return jsonErr(`Alan serileştirilemiyor: ${k}`, 400); }
    }
    try {
      const { putVisualProfile } = await import("./db.js");
      await putVisualProfile(env, movieId, fields, { status: "complete", schemaVersion: 1 });
      return jsonRes({ ok: true });
    } catch (e) { return jsonErr(e.message, 500); }
  }

  if (path.startsWith("/movie/rating-stats/") && request.method === "GET") {
    const rawId = decodeURIComponent(path.replace("/movie/rating-stats/", ""));
    let tmdbId = null, imdbId = null, movieIdParam = null;
    if (/^\d+$/.test(rawId)) tmdbId = parseInt(rawId, 10);
    else if (/^tt\d+$/i.test(rawId)) imdbId = cleanImdb(rawId);
    else movieIdParam = rawId;
    const cacheKey = tmdbId ? `tmdb:${tmdbId}` : (imdbId ? `imdb:${imdbId}` : `mid:${movieIdParam}`);
    const cached = ratingStatsCacheGet(cacheKey);
    if (cached) return jsonRes(cached);
    const clauses = []; const params = [];
    if (tmdbId) { clauses.push("(tmdb_id = ? OR movie_id = ?)"); params.push(tmdbId, `tmdb:${tmdbId}`); }
    if (imdbId) { clauses.push("(imdb_id = ? OR imdb_id = ? OR movie_id = ?)"); params.push(imdbId, `tt${imdbId}`, `imdb:${imdbId}`); }
    if (movieIdParam) { clauses.push("movie_id = ?"); params.push(movieIdParam); }
    if (!clauses.length) return jsonErr("movieId gerekli", 400);
    const { results } = await env.DB.prepare(`
      WITH matched AS (
        SELECT user_id, user_rating,
          ROW_NUMBER() OVER (
            PARTITION BY user_id
            ORDER BY CASE WHEN list_type IN ('watched','want','wont') THEN 0 ELSE 1 END,
                     updated_at DESC
          ) AS rn
        FROM user_movies
        WHERE user_rating IS NOT NULL AND (${clauses.join(" OR ")})
      )
      SELECT user_rating, COUNT(*) AS c
      FROM matched WHERE rn = 1
      GROUP BY user_rating
    `).bind(...params).all();
    const distribution = { 1:0,2:0,3:0,4:0,5:0,6:0,7:0,8:0,9:0,10:0 };
    let totalVotes = 0, sum = 0;
    for (const r of results || []) {
      const rt = Math.round(Number(r.user_rating));
      if (rt >= 1 && rt <= 10) { distribution[rt] = Number(r.c); totalVotes += Number(r.c); sum += rt * Number(r.c); }
    }
    const avg = totalVotes > 0 ? Math.round((sum / totalVotes) * 10) / 10 : null;
    const result = { distribution, totalVotes, avg };
    ratingStatsCacheSet(cacheKey, result);
    return jsonRes(result);
  }

  if (path.startsWith("/movie/rating-users/") && request.method === "GET") {
    const rawId = decodeURIComponent(path.replace("/movie/rating-users/", ""));
    const ratingQ = parseInt(url.searchParams.get("rating") || "0", 10);
    if (ratingQ < 1 || ratingQ > 10) return jsonErr("rating 1-10 olmalı", 400);
    let tmdbId = null, imdbId = null, movieIdParam = null;
    if (/^\d+$/.test(rawId)) tmdbId = parseInt(rawId, 10);
    else if (/^tt\d+$/i.test(rawId)) imdbId = cleanImdb(rawId);
    else movieIdParam = rawId;
    const clauses = []; const params = [];
    if (tmdbId) { clauses.push("(um.tmdb_id = ? OR um.movie_id = ?)"); params.push(tmdbId, `tmdb:${tmdbId}`); }
    if (imdbId) { clauses.push("(um.imdb_id = ? OR um.imdb_id = ? OR um.movie_id = ?)"); params.push(imdbId, `tt${imdbId}`, `imdb:${imdbId}`); }
    if (movieIdParam) { clauses.push("um.movie_id = ?"); params.push(movieIdParam); }
    if (!clauses.length) return jsonErr("movieId gerekli", 400);
    const { results } = await env.DB.prepare(`
      WITH matched AS (
        SELECT um.user_id, um.user_rating,
          ROW_NUMBER() OVER (
            PARTITION BY um.user_id
            ORDER BY CASE WHEN um.list_type IN ('watched','want','wont') THEN 0 ELSE 1 END,
                     um.updated_at DESC
          ) AS rn
        FROM user_movies um
        WHERE um.user_rating IS NOT NULL AND (${clauses.join(" OR ")})
      )
      SELECT m.user_id, u.username, u.rating_visibility
      FROM matched m
      JOIN users u ON u.id = m.user_id
      WHERE m.rn = 1 AND m.user_rating = ?
    `).bind(...params, ratingQ).all();
    const adminCheck = isAuth && sess.is_admin;
    const list = []; let hiddenCount = 0;
    for (const r of results || []) {
      const isSelf = isAuth && r.user_id === sess.user_id;
      if (adminCheck || isSelf || r.rating_visibility === "public") list.push({ username: r.username, isSelf, isPublic: r.rating_visibility === "public" });
      else hiddenCount++;
    }
    return jsonRes({ rating: ratingQ, users: list, hiddenCount, total: list.length + hiddenCount });
  }

  if (path.startsWith("/admin/user-lists/") && request.method === "GET") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    const allowed = await userHasAnyPermission(env, sess, ["user_lists_view"]);
    if (!allowed) return jsonErr("Bu işlem için yetkiniz yok", 403);
    const userId = parseInt(path.replace("/admin/user-lists/", ""), 10);
    if (!userId) return jsonErr("userId gerekli", 400);
    const user = await env.DB.prepare("SELECT id, username, register_number, is_public, rating_visibility FROM users WHERE id = ? AND deleted_at IS NULL").bind(userId).first();
    if (!user) return jsonErr("Kullanıcı bulunamadı", 404);
    const lists = { watched: [], want: [], wont: [] };
    const requestedPage = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const pageSizeParam = url.searchParams.get("pageSize");
    const requestedPageSize = pageSizeParam == null ? 500 : parseInt(pageSizeParam, 10);
    const pageSize = pageSizeParam == null
      ? 500
      : (Number.isFinite(requestedPageSize)
          ? Math.min(100, Math.max(10, Math.floor(requestedPageSize / 10) * 10))
          : 10);
    const offset = (requestedPage - 1) * pageSize;
    const pagination = {};
    for (const lt of ["watched", "want", "wont"]) {
      const { results } = await env.DB.prepare(`
        SELECT movie_id, imdb_id, tmdb_id, title_original, title_tr, year,
               imdb_rating, user_rating, updated_at
        FROM user_movies
        WHERE user_id = ? AND list_type = ?
        ORDER BY updated_at DESC
        LIMIT ? OFFSET ?
      `).bind(userId, lt, pageSize, offset).all();
      const countRow = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM user_movies WHERE user_id = ? AND list_type = ?"
      ).bind(userId, lt).first();
      const total = Number(countRow?.total || 0);
      lists[lt] = results || [];
      pagination[lt] = { page: requestedPage, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    }
    return jsonRes({ user, lists, pagination });
  }

  if (path.startsWith("/admin/user-ratings/") && request.method === "GET") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    const allowed = await userHasAnyPermission(env, sess, ["user_lists_view"]);
    if (!allowed) return jsonErr("Bu işlem için yetkiniz yok", 403);
    const userId = parseInt(path.replace("/admin/user-ratings/", ""), 10);
    if (!userId) return jsonErr("userId gerekli", 400);
    const { results } = await env.DB.prepare(`SELECT movie_id, imdb_id, tmdb_id, title_original, title_tr, year, user_rating, list_type, updated_at FROM user_movies WHERE user_id = ? AND user_rating IS NOT NULL ORDER BY user_rating DESC, updated_at DESC`).bind(userId).all();
    return jsonRes({ ratings: results || [] });
  }

  if (path.startsWith("/movie-counts/") && request.method === "GET") { const movieId = decodeURIComponent(path.replace("/movie-counts/", "")); return jsonRes({ counts: await getMovieCounts(env, movieId) }); }
  if (path === "/membership" && request.method === "GET") {
    if (!isAuth) return jsonRes({ listType: null });
    const tmdbId = url.searchParams.get("tmdbId") || ""; const imdbIdRaw = cleanImdb(url.searchParams.get("imdbId") || "");
    const ids = []; if (tmdbId) { ids.push(`tmdb:${tmdbId}`); } if (imdbIdRaw) { ids.push(`imdb:${imdbIdRaw}`); }
    if (!ids.length) return jsonRes({ listType: null });
    try {
      const clauses = []; const params = [];
      if (ids.length) { const placeholders = ids.map(() => "?").join(","); clauses.push(`movie_id IN (${placeholders})`); params.push(...ids); }
      if (tmdbId) { clauses.push("tmdb_id = ?"); params.push(parseInt(tmdbId, 10) || tmdbId); }
      if (imdbIdRaw) { clauses.push("(imdb_id = ? OR imdb_id = ?)"); params.push(imdbIdRaw, `tt${imdbIdRaw}`); }
      const { results } = await env.DB.prepare(`SELECT list_type, user_rating FROM user_movies WHERE user_id = ? AND (${clauses.join(" OR ")}) ORDER BY CASE WHEN list_type IN ('watched','want','wont') THEN 0 ELSE 1 END, user_rating IS NOT NULL DESC`).bind(sess.user_id, ...params).all();
      const rows = results || [];
      const normal = rows.find(r => ["watched", "want", "wont"].includes(r.list_type));
      const savedRating = rows.find(r => r.user_rating != null);
      return jsonRes({
        listType: normal?.list_type || null,
        userRating: normal?.user_rating ?? savedRating?.user_rating ?? null
      });
    } catch (e) { return jsonRes({ listType: null }); }
  }
  if (path.startsWith("/public/") && request.method === "GET") {
    const username = decodeURIComponent(path.replace("/public/", ""));
    if (!env.DB) return jsonErr("DB yok", 503);
    const user = await env.DB.prepare("SELECT id, username, register_number, is_public, is_suspended, created_at, rating_visibility FROM users WHERE username = ? COLLATE NOCASE AND deleted_at IS NULL").bind(username).first();
    if (!user) return jsonErr("Kullanıcı bulunamadı", 404);
    if (user.is_suspended) return jsonErr("Bu profil gizli", 403);
    if (!user.is_public) return jsonErr("Bu profil gizli", 403);
    const ratingVisible = user.rating_visibility === "public";
    const lists = {};
    for (const lt of ["watched", "want", "wont"]) {
      const setting = await env.DB.prepare("SELECT is_public FROM user_list_settings WHERE user_id = ? AND list_type = ?").bind(user.id, lt).first().catch(() => null);
      const isPublicList = setting?.is_public === 1;
      if (!isPublicList) { lists[lt] = []; continue; }
      const { results } = await env.DB.prepare(`SELECT movie_id, title_original, title_tr, year, imdb_rating, user_rating FROM user_movies WHERE user_id = ? AND list_type = ? ORDER BY updated_at DESC LIMIT 200`).bind(user.id, lt).all();
      lists[lt] = (results || []).map(r => ({ ...r, user_rating: ratingVisible ? r.user_rating : null }));
    }
    return jsonRes({ user: { username: user.username, registerNumber: user.register_number, isPublic: true, ratingVisibility: user.rating_visibility }, lists });
  }
  // Global CSV kataloğu herkese açık arama verisidir; kullanıcı oturumu gerektirmez.
  if (!isAuth && !(path === "/global-search" && request.method === "POST")) return jsonErr("Giriş gerekli", 401);

  if (path === "/list-settings" && request.method === "GET") {
    try { const { results } = await env.DB.prepare("SELECT list_type, is_public FROM user_list_settings WHERE user_id = ?").bind(sess.user_id).all(); const settings = { watched: false, want: false, wont: false }; for (const r of results || []) settings[r.list_type] = !!r.is_public; return jsonRes({ settings }); } catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/list-settings" && request.method === "PUT") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const lt = String(body.listType || "");
    if (!["watched", "want", "wont"].includes(lt)) return jsonErr("listType watched/want/wont olmalı", 400);
    const isPublic = !!body.isPublic;
    const now = Math.floor(Date.now() / 1000);
    try { await env.DB.prepare(`INSERT INTO user_list_settings (user_id, list_type, is_public, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, list_type) DO UPDATE SET is_public = excluded.is_public, updated_at = excluded.updated_at WHERE user_list_settings.is_public IS NOT excluded.is_public`).bind(sess.user_id, lt, isPublic ? 1 : 0, now).run(); return jsonRes({ ok: true, listType: lt, isPublic }); }
    catch (e) { return jsonErr(e.message, 500); }
  }

  if (path === "/excluded-imdbs" && request.method === "GET") {
    const allowedLists = new Set(["watched", "want", "wont"]);
    const lt = [...new Set((url.searchParams.get("listType") || "").split(",").map(x => x.trim()).filter(x => allowedLists.has(x)))];
    if (!lt.length) return jsonRes({ imdbs: [], tmdbIds: [] });
    try { const placeholders = lt.map(() => "?").join(","); const { results } = await env.DB.prepare(`SELECT imdb_id, tmdb_id FROM user_movies WHERE user_id = ? AND list_type IN (${placeholders})`).bind(sess.user_id, ...lt).all(); const imdbs = [], tmdbIds = []; for (const r of results || []) { if (r.imdb_id) imdbs.push(cleanImdb(r.imdb_id)); if (r.tmdb_id) tmdbIds.push(String(r.tmdb_id)); } return jsonRes({ imdbs, tmdbIds }); }
    catch (e) { return jsonErr(e.message, 500); }
  }

  if (path === "/csv-search" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const filters = body.filters && typeof body.filters === "object" ? body.filters : {};
    const limit = Math.min(50, Math.max(1, parseInt(body.limit) || 10));
    const query = String(body.query || "").trim();
    try { const movies = await searchCsvCache(env, filters, limit, sess.user_id, query); return jsonRes({ movies, total: movies.length }); }
    catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/profile" && request.method === "GET") {
    const { results: perms } = await env.DB.prepare("SELECT permission FROM user_permissions WHERE user_id = ?").bind(sess.user_id).all();
    const userRow = await env.DB.prepare("SELECT rating_visibility FROM users WHERE id = ?").bind(sess.user_id).first();
    return jsonRes({ userId: sess.user_id, username: sess.username, registerNumber: sess.register_number, isAdmin: !!sess.is_admin, isPublic: !!sess.is_public, isApproved: !!sess.is_approved, isEmailVerified: !!sess.is_email_verified, ratingVisibility: userRow?.rating_visibility || "private", permissions: (perms || []).map(p => p.permission) });
  }
  if (path === "/profile" && request.method === "PUT") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const publicValue = typeof body.isPublic === "boolean" ? (body.isPublic ? 1 : 0) : null;
    const ratingValue = typeof body.ratingVisibility === "string" && ["public", "private"].includes(body.ratingVisibility)
      ? body.ratingVisibility : null;
    if (publicValue !== null || ratingValue !== null) {
      const now = Math.floor(Date.now() / 1000);
      await env.DB.prepare(`UPDATE users
        SET is_public = COALESCE(?, is_public), rating_visibility = COALESCE(?, rating_visibility), updated_at = ?
        WHERE id = ? AND (
          (? IS NOT NULL AND is_public IS NOT ?)
          OR (? IS NOT NULL AND rating_visibility IS NOT ?)
        )`).bind(publicValue, ratingValue, now, sess.user_id,
          publicValue, publicValue, ratingValue, ratingValue).run();
    }
    return jsonRes({ ok: true });
  }
  if (path === "/csv-import/start" && request.method === "POST") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    try { const session = await importCsvSessionStart(env, sess.user_id, body); return jsonRes({ ok: true, session, nextRow: session.next_row, status: session.status }); }
    catch (e) { return jsonErr(e.message, e.status || 400); }
  }
  if (path === "/csv-import/chunk" && request.method === "POST") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    try { return jsonRes(await importCsvSessionChunk(env, sess.user_id, body)); }
    catch (e) { return jsonErr(e.message, e.status || 400); }
  }
  if (path === "/csv-import/stop" && request.method === "POST") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const id = String(body.sessionId || "");
    const r = await env.DB.prepare("UPDATE csv_import_sessions SET status='stopped', updated_at=? WHERE id=? AND owner_type='user' AND owner_id=? AND status='running'")
      .bind(Math.floor(Date.now()/1000), id, sess.user_id).run();
    if (!r.meta?.changes) return jsonErr("Çalışan aktarım bulunamadı", 409);
    return jsonRes({ ok: true, status: "stopped" });
  }
  if (path === "/csv-import/cancel" && request.method === "POST") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const id = String(body.sessionId || "");
    await env.DB.prepare("UPDATE csv_import_sessions SET status='cancelled', updated_at=?, finished_at=? WHERE id=? AND owner_type='user' AND owner_id=? AND status IN ('pending','stopped','running')")
      .bind(Math.floor(Date.now()/1000), Math.floor(Date.now()/1000), id, sess.user_id).run();
    return jsonRes({ ok: true, status: "cancelled" });
  }
  if (path === "/csv-import/status" && request.method === "GET") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    const id = String(url.searchParams.get("id") || "");
    if (!id) return jsonErr("id gerekli", 400);
    const session = await env.DB.prepare("SELECT * FROM csv_import_sessions WHERE id=? AND owner_type='user' AND owner_id=?").bind(id, sess.user_id).first();
    if (!session) return jsonErr("Aktarım bulunamadı", 404);
    return jsonRes({ ok: true, session });
  }
  if (path === "/csv-import" && request.method === "POST") { let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); } const listType = String(body.listType || ""); const csvText = String(body.csvText || ""); if (new TextEncoder().encode(csvText).byteLength > 5 * 1024 * 1024) return jsonErr("CSV dosyası en fazla 5 MB olabilir.", 413); if (!["watched", "want", "wont"].includes(listType)) return jsonErr("listType watched/want/wont olmalı", 400); if (!csvText) return jsonErr("csvText boş", 400); try { const r = await importCsvFile(env, sess.user_id, listType, csvText); return jsonRes({ ok: true, ...r }); } catch (e) { return jsonErr(e.message, 400); } }
  if (path.startsWith("/lists/") && request.method === "GET") {
    const lt = path.split("/")[2];
    if (!["watched", "want", "wont"].includes(lt)) return jsonErr("Geçersiz liste", 400);
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1"));
 const requestedPageSize = parseInt(url.searchParams.get("pageSize") || "10", 10);
 const pageSize = Number.isFinite(requestedPageSize)
   ? Math.min(100, Math.max(10, Math.floor(requestedPageSize / 10) * 10))
   : 10;
    const sortParam = url.searchParams.get("sort");
    const sort = sortParam === "imdb" ? "imdb_desc" : sortParam === "user" ? "user_desc" : "year_desc";
    try { return jsonRes(await getList(env, sess.user_id, lt, page, pageSize, sort)); } catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/lists/add" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const lt = String(body.listType || ""); const imdbId = cleanImdb(body.imdbId || ""); const movieId = String(body.movieId || (imdbId ? "imdb:" + imdbId : ""));
    if (!["watched", "want", "wont"].includes(lt)) return jsonErr("Geçersiz liste", 400);
    if (!movieId) return jsonErr("movieId veya imdbId gerekli", 400);
    let tmdbId = null; if (movieId.startsWith("tmdb:")) { const n = parseInt(movieId.slice(5)); if (Number.isFinite(n)) tmdbId = n; } else if (body.tmdbId) { const n = parseInt(body.tmdbId); if (Number.isFinite(n)) tmdbId = n; }
    const now = Math.floor(Date.now() / 1000);
    let saved = null;
    if (imdbId) saved = await env.DB.prepare("SELECT * FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND (imdb_id = ? OR imdb_id = ?) ORDER BY updated_at DESC LIMIT 1").bind(sess.user_id, imdbId, `tt${imdbId}`).first();
    if (!saved && tmdbId != null) saved = await env.DB.prepare("SELECT * FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND (tmdb_id = ? OR movie_id = ?) ORDER BY updated_at DESC LIMIT 1").bind(sess.user_id, tmdbId, `tmdb:${tmdbId}`).first();
    if (!saved) saved = await env.DB.prepare("SELECT * FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND movie_id = ? LIMIT 1").bind(sess.user_id, movieId).first();

    const userRating = normalizeRatingValue(body.userRating) ?? saved?.user_rating ?? null;
    await env.DB.prepare(`INSERT INTO user_movies (user_id, list_type, movie_id, imdb_id, tmdb_id, title_original, title_tr, url, year, imdb_rating, imdb_votes, runtime, genres, directors, user_rating, source_meta_json, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
      ON CONFLICT(user_id, list_type, movie_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      tmdb_id = COALESCE(excluded.tmdb_id, user_movies.tmdb_id),
      imdb_id = COALESCE(excluded.imdb_id, user_movies.imdb_id),
      title_original = COALESCE(excluded.title_original, user_movies.title_original),
      title_tr = COALESCE(excluded.title_tr, user_movies.title_tr),
      url = COALESCE(excluded.url, user_movies.url),
      year = COALESCE(excluded.year, user_movies.year),
      imdb_rating = COALESCE(excluded.imdb_rating, user_movies.imdb_rating),
      imdb_votes = COALESCE(excluded.imdb_votes, user_movies.imdb_votes),
      runtime = COALESCE(excluded.runtime, user_movies.runtime),
      genres = COALESCE(excluded.genres, user_movies.genres),
      directors = COALESCE(excluded.directors, user_movies.directors),
      user_rating = COALESCE(excluded.user_rating, user_movies.user_rating),
      source_meta_json = COALESCE(excluded.source_meta_json, user_movies.source_meta_json)`)
      .bind(sess.user_id, lt, movieId, imdbId || saved?.imdb_id || null,
        tmdbId ?? saved?.tmdb_id ?? null,
        body.titleOriginal || saved?.title_original || null,
        body.titleTr || saved?.title_tr || null,
        body.url || saved?.url || null,
        body.year || saved?.year || null,
        body.imdbRating || saved?.imdb_rating || null,
        body.imdbVotes || saved?.imdb_votes || null,
        body.runtime || saved?.runtime || null,
        body.genres || saved?.genres || null,
        body.directors || saved?.directors || null,
        userRating, saved?.source_meta_json || null, now, now).run();

    if (imdbId) await env.DB.prepare("DELETE FROM user_movies WHERE user_id = ? AND list_type IN ('watched','want','wont') AND (imdb_id = ? OR imdb_id = ? OR movie_id = ?) AND NOT (list_type = ? AND movie_id = ?)").bind(sess.user_id, imdbId, `tt${imdbId}`, movieId, lt, movieId).run();
    else await env.DB.prepare("DELETE FROM user_movies WHERE user_id = ? AND list_type IN ('watched','want','wont') AND movie_id = ? AND list_type <> ?").bind(sess.user_id, movieId, lt).run();

    if (saved) await env.DB.prepare("DELETE FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND movie_id = ?").bind(sess.user_id, saved.movie_id).run();
    invalidateRatingStatsCache({ tmdbId, imdbId, movieId });
    invalidateRatingStatsCache({
      tmdbId: saved?.tmdb_id,
      imdbId: saved?.imdb_id,
      movieId: saved?.movie_id
    });
    return jsonRes({ ok: true });
  }
  if (path === "/rating" && request.method === "PUT") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const movieIdRaw = String(body.movieId || "");
    const imdbId = cleanImdb(body.imdbId || "");
    const tmdbId = body.tmdbId != null && !isNaN(parseInt(body.tmdbId, 10)) ? parseInt(body.tmdbId, 10) : null;
    if (!movieIdRaw && !imdbId && !tmdbId) return jsonErr("movieId, imdbId veya tmdbId gerekli", 400);
    const val = normalizeRatingValue(body.userRating);
    const now = Math.floor(Date.now() / 1000);
    let effMovieId = movieIdRaw;
    if (!effMovieId && imdbId) effMovieId = "imdb:" + imdbId;
    if (!effMovieId && tmdbId) effMovieId = "tmdb:" + tmdbId;
    try {
      let existing = null;
      const identity = [];
      const identityParams = [];
      if (imdbId) {
        identity.push("(imdb_id = ? OR imdb_id = ? OR movie_id = ?)");
        identityParams.push(imdbId, `tt${imdbId}`, `imdb:${imdbId}`);
      }
      if (tmdbId != null) {
        identity.push("(tmdb_id = ? OR movie_id = ?)");
        identityParams.push(tmdbId, `tmdb:${tmdbId}`);
      }
      if (effMovieId) {
        identity.push("movie_id = ?");
        identityParams.push(effMovieId);
      }
      if (identity.length) {
        existing = await env.DB.prepare(
          `SELECT list_type, tmdb_id, imdb_id, movie_id FROM user_movies
           WHERE user_id = ? AND (${identity.join(" OR ")})
           ORDER BY CASE WHEN list_type IN ('watched','want','wont') THEN 0 ELSE 1 END,
                    updated_at DESC
           LIMIT 1`
        ).bind(sess.user_id, ...identityParams).first();
      }

      if (existing && existing.list_type !== "rating_only") {
      await env.DB.prepare(
        `UPDATE user_movies SET user_rating = ?, updated_at = ?
         WHERE user_id = ? AND list_type = ? AND (${identity.join(" OR ")})`
      ).bind(val, now, sess.user_id, existing.list_type, ...identityParams).run();

      await env.DB.prepare(
        `DELETE FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND (${identity.join(" OR ")})`
      ).bind(sess.user_id, ...identityParams).run();

    } else if (existing?.list_type === "rating_only" && val != null) {
      await env.DB.prepare(
        `UPDATE user_movies SET user_rating = ?, updated_at = ?
         WHERE user_id = ? AND list_type = 'rating_only' AND (${identity.join(" OR ")})`
      ).bind(val, now, sess.user_id, ...identityParams).run();

    } else if (existing?.list_type === "rating_only" && val == null) {
      await env.DB.prepare(
        `DELETE FROM user_movies WHERE user_id = ? AND list_type = 'rating_only' AND (${identity.join(" OR ")})`
      ).bind(sess.user_id, ...identityParams).run();

    } else if (!existing && val != null) {
      await env.DB.prepare(`INSERT INTO user_movies
        (user_id, list_type, movie_id, imdb_id, tmdb_id, title_original, title_tr, year, imdb_rating, user_rating, source, created_at, updated_at)
        VALUES (?, 'rating_only', ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
        ON CONFLICT(user_id, list_type, movie_id)
        DO UPDATE SET user_rating = excluded.user_rating, updated_at = excluded.updated_at`
      ).bind(sess.user_id, effMovieId, imdbId || null, tmdbId,
        body.titleOriginal || null, body.titleTr || null, body.year || null,
        body.imdbRating || null, val, now, now).run();
    }
    invalidateRatingStatsCache({ tmdbId, imdbId, movieId: effMovieId });
    invalidateRatingStatsCache({
      tmdbId: existing?.tmdb_id,
      imdbId: existing?.imdb_id,
      movieId: existing?.movie_id
    });
      return jsonRes({ ok: true });
    } catch (e) { return jsonErr(e.message, 500); }
  }
  if (path === "/lists/bulk-remove" && request.method === "POST") {
    if (!isAuth) return jsonErr("Giriş gerekli", 401);
    let body;
    try { body = await request.json(); }
    catch { return jsonErr("Geçersiz JSON", 400); }

    const listType = String(body.listType || "");
    if (!["watched", "want", "wont"].includes(listType)) {
      return jsonErr("Geçersiz liste türü", 400);
    }
    const movieIds = body.movieIds == null ? null : body.movieIds;
    if (movieIds !== null && (!Array.isArray(movieIds) || !movieIds.length || movieIds.length > 100)) {
      return jsonErr("Seçili film sayısı 1–100 arasında olmalı", 400);
    }
    if (movieIds !== null && movieIds.some(id => typeof id !== "string" || !id.trim() || id.length > 200)) {
      return jsonErr("Film ID listesinde geçersiz kayıt var", 400);
    }

    const idsClause = movieIds === null ? "" : `AND movie_id IN (${movieIds.map(() => "?").join(",")})`;
    const countArgs = movieIds === null ? [sess.user_id, listType] : [sess.user_id, listType, ...movieIds];
    const { results: snapshotRows } = await env.DB.prepare(`
      SELECT movie_id, user_rating
      FROM user_movies
      WHERE user_id = ? AND list_type = ? ${idsClause}
      ORDER BY movie_id
    `).bind(...countArgs).all();
    const total = (snapshotRows || []).length;
    const ratedCount = (snapshotRows || []).filter(row => row.user_rating != null).length;
    const snapshotHash = hashListSnapshot(snapshotRows || []);
    const action = String(body.action || "");

    if (action === "preview") {
      return jsonRes({ ok: true, preview: true, listType, total, ratedCount, snapshotHash });
    }
    if (action !== "confirm") return jsonErr("action preview veya confirm olmalı", 400);

    const expectedCount = Number(body.expectedCount);
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
      return jsonErr("Önizlemede dönen expectedCount gerekli", 400);
    }
    const expectedHash = String(body.snapshotHash || "");
    if (expectedCount !== total || !expectedHash || expectedHash !== snapshotHash) {
      return jsonRes({ ok: false, error: "Liste önizlemeden sonra değişmiş. Yeniden önizleme yapın.", total, ratedCount, snapshotHash }, 409);
    }
    if (total === 0) return jsonRes({ ok: true, deletedCount: 0, ratingsPreserved: 0 });

    try {
      const deletedCount = await bulkRemoveListRows(env, sess.user_id, listType, movieIds);
      return jsonRes({ ok: true, deletedCount, ratingsPreserved: ratedCount });
    } catch (e) {
      return jsonErr(e.message, 400);
    }
  }

  if (path.startsWith("/lists/remove/") && request.method === "DELETE") {
    const parts = path.replace("/lists/remove/", "").split("/");
    const lt = parts[0];
    const movieId = decodeURIComponent(parts.slice(1).join("/"));

    if (!["watched", "want", "wont"].includes(lt)) {
        return jsonErr("Geçersiz liste", 400);
    }

    let body = {};
    try {
        body = await request.json();
    } catch {}

    const keepRating = body.keepRating !== false;
    const clearMarks = body.clearMarks === true;

    const existing = await env.DB.prepare(`
        SELECT user_rating, tmdb_id, imdb_id
        FROM user_movies
        WHERE user_id = ? AND list_type = ? AND movie_id = ?
    `).bind(sess.user_id, lt, movieId).first();

    const rating = existing?.user_rating ?? null;
    const now = Math.floor(Date.now() / 1000);

    // Kullanıcı puanı varsa rating_only listesinde koru.
    if (keepRating && rating != null) {
        await env.DB.prepare(`
            INSERT INTO user_movies (
                user_id, list_type, movie_id, imdb_id, tmdb_id,
                title_original, title_tr, url, year, imdb_rating,
                imdb_votes, runtime, genres, directors, user_rating,
                source_meta_json, source, created_at, updated_at
            )
            SELECT
                user_id, 'rating_only', movie_id, imdb_id, tmdb_id,
                title_original, title_tr, url, year, imdb_rating,
                imdb_votes, runtime, genres, directors, user_rating,
                source_meta_json, source, created_at, ?
            FROM user_movies
            WHERE user_id = ? AND list_type = ? AND movie_id = ?
            ON CONFLICT(user_id, list_type, movie_id)
            DO UPDATE SET
                imdb_id = COALESCE(excluded.imdb_id, user_movies.imdb_id),
                tmdb_id = COALESCE(excluded.tmdb_id, user_movies.tmdb_id),
                title_original = COALESCE(excluded.title_original, user_movies.title_original),
                title_tr = COALESCE(excluded.title_tr, user_movies.title_tr),
                url = COALESCE(excluded.url, user_movies.url),
                year = COALESCE(excluded.year, user_movies.year),
                imdb_rating = COALESCE(excluded.imdb_rating, user_movies.imdb_rating),
                imdb_votes = COALESCE(excluded.imdb_votes, user_movies.imdb_votes),
                runtime = COALESCE(excluded.runtime, user_movies.runtime),
                genres = COALESCE(excluded.genres, user_movies.genres),
                directors = COALESCE(excluded.directors, user_movies.directors),
                user_rating = COALESCE(excluded.user_rating, user_movies.user_rating),
                source_meta_json = COALESCE(excluded.source_meta_json, user_movies.source_meta_json),
                updated_at = excluded.updated_at
        `).bind(now, sess.user_id, lt, movieId).run();
    }

    // Asıl listedeki kaydı kaldır.
    await env.DB.prepare(`
        DELETE FROM user_movies
        WHERE user_id = ? AND list_type = ? AND movie_id = ?
    `).bind(sess.user_id, lt, movieId).run();

    // İstenmişse oy/işaret kayıtlarını da sil.
    if (clearMarks) {
        try {
            await env.DB.prepare(`
                DELETE FROM user_votes
                WHERE user_id = ? AND movie_id = ?
            `).bind(sess.user_id, movieId).run();
        } catch (e) {
            console.warn("user_votes temizleme:", e.message);
        }
    }

    invalidateRatingStatsCache({ movieId });
    invalidateRatingStatsCache({
      tmdbId: existing?.tmdb_id,
      imdbId: existing?.imdb_id,
      movieId
    });
    return jsonRes({ ok: true, ratingPreserved: keepRating && rating != null });
}
  if (path === "/lists/refresh" && request.method === "POST") { let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); } const listType = String(body.listType || ""); const page = Math.max(1, parseInt(body.page || "1")); if (!["watched", "want", "wont"].includes(listType)) return jsonErr("Geçersiz liste", 400); const { items } = await getList(env, sess.user_id, listType, page, 10, "year_desc"); return jsonRes({ ok: true, items }); }
  if (path.startsWith("/refresh-card/") && request.method === "POST") {
    const allowed = await userHasAnyPermission(env, sess, ["refresh_movie", "csv_import_cards"]);
    if (!allowed) return jsonErr("Bu işlem için yetkiniz yok", 403);
    const imdbId = cleanImdb(decodeURIComponent(path.replace("/refresh-card/", "")));
    if (!imdbId) return jsonErr("imdb_id gerekli", 400);
    // === FAZ 8 C-2: CSV'den metadata çek (disambiguation için) ===
    let meta = {};
    try {
      const row = await env.DB.prepare("SELECT title_original, title_tr, year, directors FROM user_movies WHERE (imdb_id = ? OR imdb_id = ?) LIMIT 1").bind(imdbId, `tt${imdbId}`).first();
      if (row) meta = { title_original: row.title_original, title_tr: row.title_tr, year: row.year, directors: row.directors };
    } catch (e) { console.warn("refresh-card meta:", e.message); }
    try {
      const r = await refreshCardForImdb(env, imdbId, request.signal, meta);
      await env.DB.prepare("UPDATE user_movies SET tmdb_id = ?, updated_at = ? WHERE (imdb_id = ? OR imdb_id = ?) AND tmdb_id IS NOT ?").bind(r.tmdbId, Math.floor(Date.now() / 1000), imdbId, `tt${imdbId}`, r.tmdbId).run();
      return jsonRes({ ok: true, tmdbId: r.tmdbId, movie: r.movie, disambiguation: r.disambiguation, message: "Film kartı oluşturuldu/güncellendi." });
    } catch (e) {
      // === FAZ 8 C-2: Ambiguous → 422 + candidates listesi ===
      if (e.code === "ambiguous") {
        return jsonRes({ ok: false, error: e.message, code: "ambiguous", candidates: e.candidates || [] }, 422);
      }
      return jsonErr("İşlem başarısız: " + e.message, 500);
    }
  }
  if (path.startsWith("/votes/") && request.method === "GET") { const movieId = decodeURIComponent(path.replace("/votes/", "")); const { results } = await env.DB.prepare("SELECT field, value_json, updated_at FROM user_votes WHERE user_id = ? AND movie_id = ?").bind(sess.user_id, movieId).all(); const votes = {}; for (const r of results || []) votes[r.field] = safeJSON(r.value_json, null); return jsonRes({ movieId, votes }); }
  if (path.startsWith("/votes/") && request.method === "PUT") {
    const movieId = decodeURIComponent(path.replace("/votes/", ""));
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const votes = body.votes && typeof body.votes === "object" ? body.votes : {};
    const now = Math.floor(Date.now() / 1000);
    const stmts = [];
    for (const [field, value] of Object.entries(votes)) {
      if (value === null || value === undefined) stmts.push(env.DB.prepare("DELETE FROM user_votes WHERE user_id = ? AND movie_id = ? AND field = ?").bind(sess.user_id, movieId, field));
      else stmts.push(env.DB.prepare(`INSERT INTO user_votes (user_id, movie_id, field, value_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, movie_id, field) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at WHERE user_votes.value_json IS NOT excluded.value_json`).bind(sess.user_id, movieId, field, JSON.stringify(value), now));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return jsonRes({ ok: true });
  }
  if (path === "/votes" && request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT movie_id, field, value_json, updated_at FROM user_votes WHERE user_id = ? ORDER BY updated_at DESC LIMIT 500").bind(sess.user_id).all();
    return jsonRes({ votes: results || [] });
  }
  if (path.startsWith("/votes-aggregate/") && request.method === "GET") {
    const movieId = decodeURIComponent(path.replace("/votes-aggregate/", ""));
    const { results } = await env.DB.prepare("SELECT field, value_json FROM user_votes WHERE movie_id = ?").bind(movieId).all();
    const fieldMap = {}; let totalVotes = 0;
    for (const r of results || []) { const val = safeJSON(r.value_json, null); if (!fieldMap[r.field]) fieldMap[r.field] = new Map(); const key = JSON.stringify(val); fieldMap[r.field].set(key, (fieldMap[r.field].get(key) || 0) + 1); totalVotes++; }
    const aggregated = {};
    for (const [field, counts] of Object.entries(fieldMap)) { let bestKey = null, bestCount = 0; for (const [k, c] of counts) if (c > bestCount) { bestKey = k; bestCount = c; } aggregated[field] = { value: safeJSON(bestKey, null), count: bestCount, total: totalVotes }; }
    return jsonRes({ movieId, aggregated });
  }
  if (path === "/global-search" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return jsonErr("Geçersiz JSON", 400); }
    const filters = body.filters && typeof body.filters === "object" ? body.filters : {};
    const limit = Math.min(50, Math.max(1, parseInt(body.limit) || 10));
    const query = String(body.query || "").trim().slice(0, 120);
    try {
      const { sql, params } = buildGlobalMovieSearch(filters, query);
      const dualMode = String(env.DB_ARCHITECTURE_MODE || "dual").toLowerCase() === "dual";
      // dual modda global arşiv daima salt-okunur test/prod Turso bağlantısından okunur.
      const archiveDB = dualMode ? env.TURSO_DB : (env.TURSO_DB || env.DB);
      if (!archiveDB) return jsonErr("Global katalog için salt okunur Turso bağlantısı kullanılamıyor.", 503);
      let { results } = await archiveDB.prepare(sql).bind(...params, limit).all();
      // Kısa sorgularda contains taraması çok pahalıdır. 3+ karakterde, önek
      // eşleşmesi yoksa orta başlık eşleşmesini korumak için tek fallback yap.
      if (query.length >= 3 && !(results || []).length) {
        const contains = buildGlobalMovieSearch(filters, query, { contains: true });
        ({ results } = await archiveDB.prepare(contains.sql).bind(...contains.params, limit).all());
      }
      const movies = (results || []).map(r => {
        const d = safeJSON(r.data_json, {}) || {};
        return {
          ...d,
          id: r.tmdb_id != null ? r.tmdb_id : (d.id != null ? d.id : "global:" + r.movie_id),
          global_movie_id: r.movie_id,
          imdb_id: r.imdb_id || d.imdb_id || d.imdbID || null,
          imdbID: r.imdb_id || d.imdbID || d.imdb_id || null,
          title_original: r.title_original || d.original_title || d.title || null,
          title: r.title_tr || d.title || r.title_original || null,
          release_date: r.year ? String(r.year) : d.release_date || null,
          runtime: r.runtime || d.runtime || null,
          imdbRating: r.imdb_rating || d.imdbRating || null,
          imdbVotes: r.imdb_votes != null ? String(r.imdb_votes) : d.imdbVotes || null,
          genres: r.genres ? String(r.genres).split(",").map(s => s.trim()).filter(Boolean) : d.genres || null,
          director: r.directors ? String(r.directors).split(",").map(n => ({ name: n.trim(), profile_path: null })).filter(p => p.name) : d.director || null,
          _global_movie: true
        };
      });
      return jsonRes({ ok: true, movies, total: movies.length });
    } catch (e) { return jsonErr(e.message, 500); }
  }

  return jsonErr("Kullanıcı route bulunamadı", 404);
}
