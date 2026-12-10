// sources.js — omdbBest: prefixsiz ID'ye sadece "tt" ekle, sıfırları temizleme (Se7en tt0114369 kritik düzeltme)
// Faz 3: omdb() in-memory cache (5dk TTL, max 100 entry) — OMDb kotasını 2x korur
import { safeJSON, movieKey, yearOf, norm, getFilmmapCache, putFilmmapCache, getMetatakeExtendedCache, putMetatakeExtendedCache } from "./db.js";
import { crawloraStillFrames, getCrawloraDiagnostics } from "./crawlora-images.js";
import SETTINGS from "./settings.js";
import { createTavilyManager } from "./tavily-manager.js";

const TMDB_BASE = SETTINGS.integrations.tmdbBaseUrl;
const USER_AGENT = SETTINGS.sources.userAgent;
const tavilyManager = createTavilyManager(SETTINGS.sources.tavily);

const keyRot = {
  omdb:   { keys: [], current: 0, deadUntil: {}, dead401: 0 },
  tmdb:   { keys: [], current: 0, deadUntil: {} },
  tavily: { keys: [], current: 0, deadUntil: {} }
};
let keySignature = "";
function initKeys(env = {}) {
  // Vercel aynı isolate içinde birden fazla isteği çalıştırabilir. Anahtar kümesi
  // değişmişse rotasyon/cooldown durumunu yeni küme için sıfırla; aynıysa sırayı koru.
  const groups = {
    omdb: [env.OMDB_API_KEY, env.OMDB_API_KEY_2, env.OMDB_API_KEY_3].filter(Boolean),
    tmdb: [env.TMDB_API_KEY, env.TMDB_API_KEY_2, env.TMDB_API_KEY_3].filter(Boolean),
    tavily: [env.TAVILY_API_KEY, env.TAVILY_API_KEY_2, env.TAVILY_API_KEY_3].filter(Boolean),
  };
  const signature = Object.entries(groups).map(([name, keys]) => `${name}:${keys.join("|")}`).join(";");
  if (signature === keySignature) return;
  for (const [name, keys] of Object.entries(groups)) {
    keyRot[name].keys = keys;
    keyRot[name].current = 0;
    keyRot[name].deadUntil = {};
    if (name === "omdb") keyRot[name].dead401 = 0;
  }
  keySignature = signature;
}
function pickKey(provider) {
  const rot = keyRot[provider];
  if (!rot.keys.length) return null;
  const now = Date.now();
  for (let i = 0; i < rot.keys.length; i++) {
    const idx = (rot.current + i) % rot.keys.length;
    if (now >= (rot.deadUntil[idx] || 0)) { rot.current = (idx + 1) % rot.keys.length; return { key: rot.keys[idx], index: idx }; }
  }
  return null;
}
function markKeyDead(provider, index, durationMs) {
  keyRot[provider].deadUntil[index] = Date.now() + Math.max(1000, Number(durationMs) || 1000);
}

// Atomik rezervasyon: D1 uygulama veritabanını kullanan ayrı Vercel örnekleri
// aynı sağlayıcı anahtarının dakika/gün sayaçlarını ve cooldown durumunu paylaşır.
const providerKeyStateCfg = SETTINGS.sources.providerKeyState;
let providerKeyStateWriteBlockedDay = null;
function isD1DailyWriteLimitError(error) {
  const message = String(error?.message || error || "");
  return /daily row write limit|exceeded D1.{0,80}free tier|free tier.{0,120}daily row write limit/i.test(message);
}
function providerKeyStateWritesBlocked() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (providerKeyStateWriteBlockedDay && providerKeyStateWriteBlockedDay !== todayUtc) {
    providerKeyStateWriteBlockedDay = null;
  }
  return providerKeyStateWriteBlockedDay === todayUtc;
}
function blockProviderKeyStateWritesForToday(error) {
  providerKeyStateWriteBlockedDay = new Date().toISOString().slice(0, 10);
  console.warn("[provider-key-state] D1 günlük yazma kotası dolu; anahtar rotasyonu bu UTC günü bellekten sürdürülecek:", String(error?.message || error).slice(0, 240));
}
async function reserveSharedProviderKey(env, provider, index) {
  if (!providerKeyStateCfg?.enabled) return true;
  if (!env?.DB) {
    if (providerKeyStateCfg.requireSharedDatabase) throw new Error(`${provider.toUpperCase()}: ortak anahtar kotası için uygulama veritabanı bağlantısı gerekli.`);
    return true;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const minuteBucket = Math.floor(nowSec / 60) * 60;
  const dayUtc = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const limits = providerKeyStateCfg.providers?.[provider] || {};
  if (providerKeyStateWritesBlocked()) return true;
  let result;
  try {
    result = await env.DB.prepare(`
    INSERT INTO provider_key_usage
      (provider,key_index,minute_bucket,minute_count,day_utc,day_count,cooldown_until,last_status,updated_at)
    VALUES(?,?,?,1,?,1,0,NULL,?)
    ON CONFLICT(provider,key_index) DO UPDATE SET
      minute_count=CASE WHEN provider_key_usage.minute_bucket=excluded.minute_bucket THEN provider_key_usage.minute_count+1 ELSE 1 END,
      minute_bucket=excluded.minute_bucket,
      day_count=CASE WHEN provider_key_usage.day_utc=excluded.day_utc THEN provider_key_usage.day_count+1 ELSE 1 END,
      day_utc=excluded.day_utc,
      updated_at=excluded.updated_at
    WHERE provider_key_usage.cooldown_until<=excluded.updated_at
      AND (?=0 OR CASE WHEN provider_key_usage.minute_bucket=excluded.minute_bucket THEN provider_key_usage.minute_count ELSE 0 END < ?)
      AND (?=0 OR CASE WHEN provider_key_usage.day_utc=excluded.day_utc THEN provider_key_usage.day_count ELSE 0 END < ?)
  `).bind(provider, index + 1, minuteBucket, dayUtc, nowSec,
    Number(limits.maxRequestsPerMinutePerKey || 0), Number(limits.maxRequestsPerMinutePerKey || 0),
    Number(limits.maxRequestsPerDayPerKey || 0), Number(limits.maxRequestsPerDayPerKey || 0)).run();
  } catch (error) {
    if (!isD1DailyWriteLimitError(error)) throw error;
    blockProviderKeyStateWritesForToday(error);
    // Kullanıcı araması TMDB/OMDb yanıtını, yalnızca sayaç yazılamadığı için kaybetmemeli.
    return true;
  }
  return Number(result?.meta?.changes ?? result?.rowsAffected ?? 0) > 0;
}
async function nextSharedProviderKeyIndex(env, provider, keyCount) {
  if (providerKeyStateCfg?.enabled && env?.DB && !providerKeyStateWritesBlocked()) {
    try {
      const row = await env.DB.prepare(`
      INSERT INTO provider_key_rotation(provider,last_index) VALUES(?,1)
      ON CONFLICT(provider) DO UPDATE SET last_index=CASE WHEN provider_key_rotation.last_index>=? THEN 1 ELSE provider_key_rotation.last_index+1 END
      RETURNING last_index
    `).bind(provider, keyCount).first();
      const index = Number(row?.last_index || 0) - 1;
      return index >= 0 && index < keyCount ? index : null;
    } catch (error) {
      if (!isD1DailyWriteLimitError(error)) throw error;
      blockProviderKeyStateWritesForToday(error);
    }
  }
  const rot = keyRot[provider];
  const index = rot.current % keyCount;
  rot.current = (index + 1) % keyCount;
  return index;
}
async function pickSharedProviderKey(env, provider) {
  const rot = keyRot[provider];
  if (!rot.keys.length) return null;
  const tried = new Set();
  for (let i = 0; i < rot.keys.length; i++) {
    const index = await nextSharedProviderKeyIndex(env, provider, rot.keys.length);
    if (index == null || tried.has(index)) break;
    tried.add(index);
    if (Date.now() < (rot.deadUntil[index] || 0)) continue;
    if (await reserveSharedProviderKey(env, provider, index)) return { key: rot.keys[index], index };
  }
  return null;
}
async function markSharedProviderKeyDead(env, provider, index, durationMs, status = null) {
  const until = Date.now() + Math.max(1000, Number(durationMs) || 1000);
  markKeyDead(provider, index, until - Date.now());
  if (!env?.DB || !providerKeyStateCfg?.enabled || providerKeyStateWritesBlocked()) return;
  try {
    await env.DB.prepare(`UPDATE provider_key_usage SET cooldown_until=MAX(cooldown_until,?),last_status=?,updated_at=? WHERE provider=? AND key_index=?`)
      .bind(Math.ceil(until / 1000), status, Math.floor(Date.now() / 1000), provider, index + 1).run();
  } catch (error) {
    if (!isD1DailyWriteLimitError(error)) throw error;
    blockProviderKeyStateWritesForToday(error);
  }
}
function isRetryableProviderError(error) {
  return !error?.status || error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
}
export function getKeyHealth() {
  return {
    omdb:   { total: keyRot.omdb.keys.length, available: keyRot.omdb.keys.length - Object.keys(keyRot.omdb.deadUntil).filter(i => keyRot.omdb.deadUntil[i] > Date.now()).length, dead: Object.keys(keyRot.omdb.deadUntil).filter(i => keyRot.omdb.deadUntil[i] > Date.now()).length, dead401: keyRot.omdb.dead401, cooldowns: Object.fromEntries(Object.entries(keyRot.omdb.deadUntil).map(([i, until]) => [Number(i) + 1, Math.max(0, until - Date.now())])) },
    tmdb:   { total: keyRot.tmdb.keys.length, available: keyRot.tmdb.keys.length - Object.keys(keyRot.tmdb.deadUntil).filter(i => keyRot.tmdb.deadUntil[i] > Date.now()).length, dead: Object.keys(keyRot.tmdb.deadUntil).filter(i => keyRot.tmdb.deadUntil[i] > Date.now()).length, cooldowns: Object.fromEntries(Object.entries(keyRot.tmdb.deadUntil).map(([i, until]) => [Number(i) + 1, Math.max(0, until - Date.now())])) },
    tavily: {
      total: keyRot.tavily.keys.length,
      dead: tavilyManager.getStats().filter((item) => item.cooldownMsRemaining > 0).length,
      keys: tavilyManager.getStats()
    }
  };
}

export async function getSharedKeyHealth(env) {
  const local = getKeyHealth();
  if (!env?.DB || !providerKeyStateCfg?.enabled) return { ...local, shared: { enabled: false, reason: "Uygulama veritabanı ortak durum bağlantısı yok." } };
  try {
    const providers = {};
    for (const provider of ["tmdb", "omdb"]) {
      const result = await env.DB.prepare(`SELECT key_index,minute_bucket,minute_count,day_utc,day_count,cooldown_until,last_status,updated_at FROM provider_key_usage WHERE provider=? ORDER BY key_index`).bind(provider).all();
      providers[provider] = (result?.results || []).map(row => ({
        keyIndex: Number(row.key_index),
        minuteBucket: Number(row.minute_bucket || 0),
        minuteCount: Number(row.minute_count || 0),
        dayUtc: row.day_utc || null,
        dayCount: Number(row.day_count || 0),
        cooldownUntil: Number(row.cooldown_until || 0),
        cooldownSecondsRemaining: Math.max(0, Number(row.cooldown_until || 0) - Math.floor(Date.now() / 1000)),
        lastStatus: row.last_status == null ? null : Number(row.last_status),
        updatedAt: Number(row.updated_at || 0),
      }));
    }
    return { ...local, shared: { enabled: true, providers } };
  } catch (error) {
    return { ...local, shared: { enabled: true, error: String(error?.message || error) } };
  }
}

async function fetchJSON(url, options = {}, label = "Uzak servis", timeoutMs = SETTINGS.sources.defaultFetchTimeoutMs, outerSignal) {
  const signals = [];
  if (outerSignal) signals.push(outerSignal);
  if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
  let signal;
  if (signals.length === 0) signal = undefined;
  else if (signals.length === 1) signal = signals[0];
  else signal = AbortSignal.any ? AbortSignal.any(signals) : (() => { const ac = new AbortController(); for (const s of signals) { if (s.aborted) { ac.abort(); break; } s.addEventListener("abort", () => ac.abort(), { once: true }); } return ac.signal; })();
  const res = await fetch(url, { ...options, signal });
  const body = await res.text();
  const data = safeJSON(body, null);
  if (!res.ok) {
    const err = new Error(`${label}: HTTP ${res.status} ${body.slice(0, 300)}`);
    err.status = res.status;
    if (res.status === 429) {
      const retryHeader = res.headers.get("retry-after") || "";
      const retrySeconds = Number(retryHeader);
      const retryDate = Date.parse(retryHeader);
      err.retryAfterMs = retrySeconds > 0 ? retrySeconds * 1000 : (Number.isFinite(retryDate) ? Math.max(1000, retryDate - Date.now()) : SETTINGS.sources.retryAfterFallbackMs);
    }
    throw err;
  }
  if (!data) throw new Error(`${label}: JSON yanıtı alınamadı`);
  return data;
}

export async function tmdb(env, path, params = {}, outerSignal) {
  initKeys(env);
  if (!keyRot.tmdb.keys.length) throw new Error("TMDB_API_KEY tanımlı değil.");
  const tried = new Set(); let lastErr = null;
  for (let attempt = 0; attempt < keyRot.tmdb.keys.length; attempt++) {
    const picked = await pickSharedProviderKey(env, "tmdb");
    if (!picked || tried.has(picked.index)) break;
    tried.add(picked.index);
    const url = new URL(TMDB_BASE + path);
    url.searchParams.set("api_key", picked.key);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    try {
      return await fetchJSON(url.toString(), {}, "TMDB", SETTINGS.sources.providerTimeoutMs.tmdb, outerSignal);
    } catch (e) {
      lastErr = e;
      if (e.status === 401) { await markSharedProviderKeyDead(env, "tmdb", picked.index, SETTINGS.sources.keyCooldownMs.tmdbUnauthorized, 401); console.warn(`[tmdb] key#${picked.index + 1} 401 → 24 saat devre dışı`); continue; }
      if (e.status === 429) { await markSharedProviderKeyDead(env, "tmdb", picked.index, e.retryAfterMs || SETTINGS.sources.retryAfterFallbackMs, 429); console.warn(`[tmdb] key#${picked.index + 1} 429 → bekletiliyor`); continue; }
      if (isRetryableProviderError(e)) { await markSharedProviderKeyDead(env, "tmdb", picked.index, SETTINGS.sources.keyCooldownMs.transientFailure, e.status || 0); console.warn(`[tmdb] key#${picked.index + 1} geçici hata → kısa süre bekletiliyor`); continue; }
      throw e;
    }
  }
  throw lastErr || new Error("TMDB: tüm anahtarlar tükendi");
}

// === YENİ: OMDb in-memory cache (5dk TTL, max 100 entry) ===
const OMDB_CACHE_TTL_MS = SETTINGS.cache.omdbMemory.ttlMs;
const OMDB_CACHE_MAX = SETTINGS.cache.omdbMemory.maxEntries;
const omdbCache = new Map();
function omdbCacheKey(params) {
  // Deterministik key: parametreleri alfabetik sırala, sadece i/t/y/type kullan (apikey hariç)
  const relevant = {};
  for (const k of ["i", "t", "y", "type", "plot", "r"]) if (params[k]) relevant[k] = String(params[k]).trim();
  const sorted = Object.keys(relevant).sort().map(k => `${k}=${relevant[k]}`).join("&");
  return sorted;
}
function omdbCacheGet(key) {
  if (!key) return null;

  const entry = omdbCache.get(key);
  if (!entry) return null;

  if (Date.now() - entry.ts > OMDB_CACHE_TTL_MS) {
    omdbCache.delete(key);
    return null;
  }

  // Erişilen kaydı Map'in sonuna taşı: gerçek LRU sırası.
  omdbCache.delete(key);
  omdbCache.set(key, entry);

  return entry.data;
}
function omdbCacheSet(key, data) {
  if (!key || !data) return;

  // Aynı anahtar yeniden yazılıyorsa eski konumunu kaldır.
  omdbCache.delete(key);

  // Kapasite doluysa yalnızca en uzun süredir kullanılmayan kaydı çıkar.
  while (omdbCache.size >= OMDB_CACHE_MAX) {
    const oldestKey = omdbCache.keys().next().value;
    if (oldestKey === undefined) break;
    omdbCache.delete(oldestKey);
  }

  omdbCache.set(key, { ts: Date.now(), data });
}

const OMDb_DEAD_MS = SETTINGS.sources.keyCooldownMs.omdbUnauthorized;
export async function omdb(env, params, outerSignal) {
  initKeys(env);
  if (!keyRot.omdb.keys.length) throw new Error("OMDB_API_KEY tanımlı değil.");
  if (Date.now() < keyRot.omdb.dead401) {
    const remainMin = Math.ceil((keyRot.omdb.dead401 - Date.now()) / 60000);
    throw new Error(`OMDb: tüm anahtarlar devre dışı (401). ${remainMin} dk sonra tekrar dene.`);
  }
  // === YENİ: cache kontrolü ===
  const cacheKey = omdbCacheKey(params);
  const cached = omdbCacheGet(cacheKey);
  if (cached) return cached;

  const tried = new Set(); let lastErr = null; let all401 = true;
  for (let attempt = 0; attempt < keyRot.omdb.keys.length; attempt++) {
    const picked = await pickSharedProviderKey(env, "omdb");
    if (!picked || tried.has(picked.index)) break;
    tried.add(picked.index);
    const url = new URL("https://www.omdbapi.com/");
    url.searchParams.set("apikey", picked.key);
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
    try {
      const data = await fetchJSON(url.toString(), {}, "OMDb", SETTINGS.sources.providerTimeoutMs.omdb, outerSignal);
      if (data.Response === "False") {
        const apiError = new Error(data.Error || "OMDb sonucu bulunamadı.");
        apiError.nonRetryable = true;
        throw apiError;
      }
      // === YENİ: başarılı yanıtı cache'e at ===
      omdbCacheSet(cacheKey, data);
      return data;
    } catch (e) {
      lastErr = e;
      if (e.nonRetryable) throw e;
      if (e.status === 401) { await markSharedProviderKeyDead(env, "omdb", picked.index, OMDb_DEAD_MS, 401); console.warn(`[omdb] key#${picked.index + 1} 401 → 1 saat devre dışı`); continue; }
      if (e.status === 429) { await markSharedProviderKeyDead(env, "omdb", picked.index, e.retryAfterMs || SETTINGS.sources.retryAfterFallbackMs, 429); console.warn(`[omdb] key#${picked.index + 1} 429 → bekletiliyor`); all401 = false; continue; }
      all401 = false;
      if (isRetryableProviderError(e)) { await markSharedProviderKeyDead(env, "omdb", picked.index, SETTINGS.sources.keyCooldownMs.transientFailure, e.status || 0); console.warn(`[omdb] key#${picked.index + 1} geçici hata → kısa süre bekletiliyor`); continue; }
      throw e;
    }
  }
  if (all401 && tried.size === keyRot.omdb.keys.length && tried.size > 0) { keyRot.omdb.dead401 = Date.now() + OMDb_DEAD_MS; console.error("[omdb] tüm anahtarlar 401 — 1 saat devre dışı"); }
  throw lastErr || new Error("OMDb: tüm anahtarlar tükendi");
}

// === KRİTİK DÜZELTME: prefixsiz ID'ye sıfır temizlemeden sadece "tt" ekle ===
export async function omdbBest(env, movie, outerSignal) {
  const title = movie.original_title || movie.title || "";
  const year = String(yearOf(movie) || "");
  let lastErr = null;
  if (movie.imdb_id) {
    const raw = String(movie.imdb_id).trim();
    const fullId = raw.startsWith("tt") ? raw : `tt${raw}`; // prefixsiz "0114369" → "tt0114369" (sıfırlar korunur)
    try { return await omdb(env, { i: fullId }, outerSignal); }
    catch (e) { lastErr = e; if (e.status === 401) throw e; }
  }
  if (title) {
    try { return await omdb(env, { t: title, y: year }, outerSignal); }
    catch (e) { lastErr = e; if (e.status === 401) throw e; }
  }
  if (title) {
    try { return await omdb(env, { t: title }, outerSignal); }
    catch (e) { lastErr = e; if (e.status === 401) throw e; }
  }
  throw lastErr || new Error("OMDb: arama yapılamadı");
}

export async function tavilySearch(env, query, outerSignal, options = {}) {
  initKeys(env);
  if (!keyRot.tavily.keys.length) return { results: [] };
  return tavilyManager.search(env, query, {
    signal: outerSignal,
    ...options,
    timeoutMs: options.timeoutMs || SETTINGS.sources.providerTimeoutMs.tavily,
    maxResults: options.maxResults || SETTINGS.sources.queryLimits.tavilyMaxResults,
  });
}

export async function tavilySearchMany(env, queries, outerSignal, options = {}) {
  initKeys(env);
  if (!keyRot.tavily.keys.length) {
    return {
      results: [],
      queries: (Array.isArray(queries) ? queries : []).map((query) => ({
        query, resultCount: 0, keyId: null, attempts: 0,
        error: "Tavily API anahtarı tanımlı değil."
      })),
      failedQueries: (Array.isArray(queries) ? queries : []).map((query) => ({
        query, error: "Tavily API anahtarı tanımlı değil.", code: "TAVILY_NO_KEYS"
      })),
    };
  }
  return tavilyManager.searchMany(env, queries, {
    signal: outerSignal,
    retryEmptyResults: true,
    ...options,
    timeoutMs: options.timeoutMs || SETTINGS.sources.providerTimeoutMs.tavily,
    maxResults: options.maxResults || SETTINGS.sources.queryLimits.tavilyMaxResults,
  });
}

export function getTavilyHealth(env) {
  initKeys(env || {});
  return tavilyManager.getStats(env);
}

export async function filmmapLocations(env, movie, outerSignal) {
  const movieId = movieKey(movie);
  const cached = await getFilmmapCache(env, movieId);
  if (cached) return { locations: cached, fromCache: true };
  const title = movie.original_title || movie.title || "";
  if (!title) return { locations: [], fromCache: false };
  try {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "where_was_it_filmed", arguments: { title, limit: 100 } } };
    const signal = AbortSignal.any ? AbortSignal.any([outerSignal, AbortSignal.timeout(10000)].filter(Boolean)) : undefined;
    const res = await fetch("https://moviescenemap.com/mcp", { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" }, body: JSON.stringify(body), signal });
    if (!res.ok) return { locations: [], fromCache: false, error: `HTTP ${res.status}` };
    const raw = await res.text();
    let data = safeJSON(raw, null);
    if (!data) { for (const l of raw.split(/\r?\n/).filter(l => l.startsWith("data: "))) { const parsed = safeJSON(l.slice(6), null); if (parsed) { data = parsed; break; } } }
    if (!data) return { locations: [], fromCache: false, error: "parse fail" };
    if (data.error) return { locations: [], fromCache: false, error: data.error.message || "rpc error" };
    let payload = null;
    const content = data?.result?.content;
    if (Array.isArray(content)) for (const c of content) if (c?.type === "text" && typeof c.text === "string") { const arr = safeJSON(c.text, null); if (arr) { payload = arr; break; } }
    if (!payload && data?.result) payload = data.result;
    if (!payload) return { locations: [], fromCache: false, error: "no payload" };
    const rawPlaces = payload.places || payload.locations || payload.films || payload.results || payload.data || [];
    const places = Array.isArray(rawPlaces) ? rawPlaces : [];
    const locations = places.map(p => ({ name: String(p.place || p.name || p.location || p.title || "").trim(), country: String(p.country || "").trim(), city: String(p.city || "").trim(), relation: String(p.relation || p.layer || "filmed"), confidence: p.confidence != null ? Number(p.confidence) : null, lat: p.lat != null ? Number(p.lat) : (p.latitude != null ? Number(p.latitude) : null), lng: p.lng != null ? Number(p.lng) : (p.longitude != null ? Number(p.longitude) : null) })).filter(l => l.name);
    const seen = new Set(); const unique = [];
    for (const loc of locations) { const key = `${norm(loc.name)}|${norm(loc.country)}`; if (seen.has(key)) continue; seen.add(key); unique.push(loc); }
    await putFilmmapCache(env, movieId, unique);
    return { locations: unique, fromCache: false, countriesOnly: payload.countries_only || [] };
  } catch (e) { console.warn("filmmap:", e.message); return { locations: [], fromCache: false, error: e.message }; }
}
export async function metatakeExtended(env, movie, outerSignal) {
  const movieId = movieKey(movie);
  const cached = await getMetatakeExtendedCache(env, movieId);
  if (cached) return cached;
  const title = movie.original_title || movie.title || "";
  if (!title) return null;
  const headers = { "Accept": "application/json", "User-Agent": USER_AGENT };
  try {
    const searchData = await fetchJSON(`https://metatake.net/api/v1/films?q=${encodeURIComponent(title)}&limit=5`, { headers }, "Metatake search", SETTINGS.sources.providerTimeoutMs.metaTakeSearch, outerSignal);
    const films = Array.isArray(searchData?.films) ? searchData.films : [];
    if (!films.length) return null;
    const year = yearOf(movie);
    const match = (year && films.find(f => Number(f.year) === Number(year))) || films[0];
    const slug = match.slug;
    if (!slug) return null;
    let film = null;
    try { film = await fetchJSON(`https://metatake.net/api/v1/films/${encodeURIComponent(slug)}`, { headers }, "Metatake film", SETTINGS.sources.providerTimeoutMs.metaTakeFilm, outerSignal); } catch (e) { console.warn("metatake film:", e.message); }
    let locations = [];
    try {
      const locData = await fetchJSON(`https://metatake.net/api/v1/locations?film=${encodeURIComponent(slug)}&limit=100`, { headers }, "Metatake locations", SETTINGS.sources.providerTimeoutMs.metaTakeLocations, outerSignal);
      const locList = Array.isArray(locData?.locations) ? locData.locations : [];
      locations = locList.map(loc => ({ name: String(loc.name || "").trim(), country: String(loc.country || "").trim(), city: "", layer: String(loc.layer || "filmed"), kind: String(loc.role || ""), lat: loc.lat != null ? Number(loc.lat) : null, lng: loc.lng != null ? Number(loc.lng) : null, precision: loc.precision || null })).filter(l => l.name);
    } catch (e) { console.warn("metatake locations:", e.message); }
    const settings = locations.filter(l => String(l.layer).toLowerCase() === "setting").map(l => l.name);
    const filmingPlaces = locations.filter(l => String(l.layer).toLowerCase() !== "setting").map(l => l.name);
    const kindred = Array.isArray(film?.kindred) ? film.kindred.map(k => ({ title: String(k.title || "").trim(), year: k.year != null ? Number(k.year) : null, slug: k.slug || null })).filter(k => k.title) : [];
    const takescore = film?.takescore || null;
    const lowConfidence = takescore?.low_confidence === true;
    const confidence = takescore ? (lowConfidence ? 0.4 : 0.85) : (match.analyzed ? 0.6 : null);
    const result = { narrative_setting: settings, filming_places: filmingPlaces, kindred_films: kindred.map(k => k.title), kindred_full: kindred, awards: [], confidence, low_confidence: lowConfidence, locations, takescore: takescore ? { score: takescore.score ?? null, value: takescore.value ?? null, cost: takescore.cost ?? null, risk: takescore.risk ?? null } : null, url: film?.url || match.url || null, cite_as: film?.cite_as || null };
    await putMetatakeExtendedCache(env, movieId, result);
    return result;
  } catch (e) { console.warn("metatake extended:", e.message); return null; }
}


function getRuntimeMinutes(movie = {}) {
  const candidates = [movie.runtime, movie.runtime_minutes, movie.Runtime];

  for (const value of candidates) {
    if (typeof value === "number") {
      if (Number.isFinite(value) && value > 0) return value;
      continue;
    }

    const text = String(value ?? "").trim().toLowerCase();
    if (!text) continue;

    // 1h 50m, 1 hour 50 minutes
    let match = text.match(/^(\d+(?:[.,]\d+)?)\s*h(?:ours?)?\s*(\d+(?:[.,]\d+)?)?\s*m?(?:in(?:ute)?s?)?$/i);
    if (match) {
      const hours = Number(match[1].replace(",", "."));
      const minutes = Number((match[2] || "0").replace(",", "."));
      const total = hours * 60 + minutes;
      if (Number.isFinite(total) && total > 0) return total;
      continue;
    }

    // 110 min, 110 minutes
    match = text.match(/^(\d+(?:[.,]\d+)?)\s*(?:min|mins|minute|minutes)$/i);
    if (match) {
      const minutes = Number(match[1].replace(",", "."));
      if (Number.isFinite(minutes) && minutes > 0) return minutes;
      continue;
    }

    // 1:50 biçimi
    match = text.match(/^(\d{1,3}):(\d{1,2})$/);
    if (match) {
      const total = Number(match[1]) * 60 + Number(match[2]);
      if (Number.isFinite(total) && total > 0) return total;
      continue;
    }

    // Sadece sayısal dakika
    const numeric = Number(text.replace(",", "."));
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }

  return 0;
}

function getImdbId(movie = {}) {
  const candidates = [
    movie.imdbID,
    movie.imdb_id,
    movie.imdb?.id,
    movie.external_ids?.imdb_id
  ];

  for (const value of candidates) {
    const id = String(value || "").trim().replace(/^tt/i, "");
    if (/^\d{5,12}$/.test(id)) return id;
  }

  return "";
}


async function readSubtitlePlainText(response) {
  if (!response || !response.ok) return null;

  const MAX_ARCHIVE_BYTES = SETTINGS.subtitles.archiveMaxBytes;
  const MAX_TEXT_BYTES = SETTINGS.subtitles.textMaxBytes;
  const SUPPORTED = /\.(srt|vtt|ass|ssa|txt)$/i;

  async function readStreamLimited(stream, maxBytes) {
    if (!stream) return null;

    const reader = stream.getReader();
    const chunks = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;

        total += value.length;

        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          return null;
        }

        chunks.push(value);
      }

      const result = new Uint8Array(total);
      let offset = 0;

      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
      }

      return result;
    } catch {
      try { await reader.cancel(); } catch {}
      return null;
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  async function decompressBytes(input, format) {
    if (typeof DecompressionStream === "undefined") return null;

    try {
      const stream = new Blob([input]).stream().pipeThrough(
        new DecompressionStream(format)
      );

      return await readStreamLimited(stream, MAX_TEXT_BYTES);
    } catch {
      return null;
    }
  }

  function hasForbiddenControls(value) {
    return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value);
  }

  function decodeText(bytes, preferredCharset = "") {
    if (!bytes || !bytes.length) return null;

    try {
      let decoded = null;

      // UTF-8 BOM
      if (
        bytes.length >= 3 &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
      ) {
        decoded = new TextDecoder("utf-8").decode(bytes.subarray(3));
        return hasForbiddenControls(decoded) ? null : decoded;
      }

      // UTF-16 LE BOM
      if (
        bytes.length >= 2 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xfe
      ) {
        decoded = new TextDecoder("utf-16le").decode(bytes.subarray(2));
        return hasForbiddenControls(decoded) ? null : decoded;
      }

      // UTF-16 BE BOM
      if (
        bytes.length >= 2 &&
        bytes[0] === 0xfe &&
        bytes[1] === 0xff
      ) {
        decoded = new TextDecoder("utf-16be").decode(bytes.subarray(2));
        return hasForbiddenControls(decoded) ? null : decoded;
      }

      // BOM bulunmayan metinlerde NUL baytlarını reddet.
      if (bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0)) {
        return null;
      }

      if (preferredCharset) {
        try {
          decoded = new TextDecoder(preferredCharset).decode(bytes);
          if (decoded && !hasForbiddenControls(decoded)) return decoded;
        } catch {}
      }

      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (decoded && !hasForbiddenControls(decoded)) return decoded;
      } catch {}

      // UTF-8 olmayan yaygın altyazılar için yedek kodlamalar.
      for (const charset of [
        "windows-1254",
        "windows-1252",
        "iso-8859-9"
      ]) {
        try {
          decoded = new TextDecoder(charset).decode(bytes);
          if (decoded && !hasForbiddenControls(decoded)) return decoded;
        } catch {}
      }

      return null;
    } catch {
      return null;
    }
  }

  try {
    // HTTP yanıtını belleğe sınırsız yükleme.
    let bytes;

    if (response.body) {
      bytes = await readStreamLimited(
        response.body,
        MAX_ARCHIVE_BYTES
      );
    } else {
      // Body bulunmayan yanıtı sınırsız belleğe alma.
      return null;
    }

    if (!bytes || !bytes.length) return null;

    const contentType = response.headers?.get("content-type") || "";
    const charsetMatch = contentType.match(
      /charset\s*=\s*["']?([^;"'\s]+)/i
    );
    const preferredCharset = charsetMatch?.[1] || "";

    // GZIP
    if (
      bytes.length >= 2 &&
      bytes[0] === 0x1f &&
      bytes[1] === 0x8b
    ) {
      const decompressed = await decompressBytes(bytes, "gzip");
      if (!decompressed) return null;
      return decodeText(decompressed, preferredCharset);
    }

    // ZIP / ZIP64
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      [0x03, 0x05, 0x07].includes(bytes[2])
    ) {
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength
      );

      const decoder = new TextDecoder();

      const readU64 = (offset) => {
        if (offset < 0 || offset + 8 > bytes.length) return null;

        const value = view.getBigUint64(offset, true);

        if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        return Number(value);
      };

      // ZIP64 alanı, kendi tanımlı sınırının dışından veri okuyamaz.
      const readZip64U64 = (offset, fieldEnd) => {
        if (offset < 0 || offset + 8 > fieldEnd) return null;
        return readU64(offset);
      };

      // ZIP girdisinin açılmış içeriği için CRC32 doğrulaması.
      const crc32Table = new Uint32Array(256);

      for (let n = 0; n < 256; n++) {
        let value = n;

        for (let bit = 0; bit < 8; bit++) {
          value = (value & 1)
            ? (0xedb88320 ^ (value >>> 1))
            : (value >>> 1);
        }

        crc32Table[n] = value >>> 0;
      }

      const crc32 = (data) => {
        let crc = 0xffffffff;

        for (let i = 0; i < data.length; i++) {
          crc = crc32Table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
        }

        return (crc ^ 0xffffffff) >>> 0;
      };

      // End of Central Directory
      let eocd = -1;
      const searchStart = Math.max(0, bytes.length - 65557);

      for (let i = bytes.length - 22; i >= searchStart; i--) {
        if (
          i + 4 <= bytes.length &&
          view.getUint32(i, true) === 0x06054b50
        ) {
          eocd = i;
          break;
        }
      }

      if (eocd < 0 || eocd + 22 > bytes.length) return null;

      const commentLength = view.getUint16(eocd + 20, true);

      if (eocd + 22 + commentLength !== bytes.length) return null;

      // Çok diskli ZIP desteklenmiyor.
      if (
        view.getUint16(eocd + 4, true) !== 0 ||
        view.getUint16(eocd + 6, true) !== 0
      ) return null;

      const diskEntries = view.getUint16(eocd + 8, true);
      let entryCount = view.getUint16(eocd + 10, true);
      let centralSize = view.getUint32(eocd + 12, true);
      let centralOffset = view.getUint32(eocd + 16, true);

      if (
        diskEntries !== entryCount &&
        entryCount !== 0xffff
      ) return null;

      const needsZip64 =
        entryCount === 0xffff ||
        centralSize === 0xffffffff ||
        centralOffset === 0xffffffff;

      let zip64RecordOffset = null;

      if (needsZip64) {
        const locator = eocd - 20;

        if (
          locator < 0 ||
          view.getUint32(locator, true) !== 0x07064b50
        ) return null;

        if (
          view.getUint32(locator + 4, true) !== 0 ||
          view.getUint32(locator + 16, true) !== 1
        ) return null;

        const zip64Offset = readU64(locator + 8);
        zip64RecordOffset = zip64Offset;

        if (
          zip64Offset === null ||
          zip64Offset + 56 > locator ||
          view.getUint32(zip64Offset, true) !== 0x06064b50
        ) return null;

        const zip64RecordSize = readU64(zip64Offset + 4);

        // ZIP64 sabit kayıt bölümü en az 44 bayt olmalı.
        // Kayıt, locator alanının üzerine taşmamalı.
        if (
          zip64RecordSize === null ||
          zip64RecordSize < 44 ||
          zip64Offset + 12 + zip64RecordSize > locator
        ) return null;

        if (
          view.getUint32(zip64Offset + 16, true) !== 0 ||
          view.getUint32(zip64Offset + 20, true) !== 0
        ) return null;

        const zip64DiskEntries = readU64(zip64Offset + 24);
        const zip64TotalEntries = readU64(zip64Offset + 32);
        const zip64CentralSize = readU64(zip64Offset + 40);
        const zip64CentralOffset = readU64(zip64Offset + 48);

        if (
          zip64DiskEntries === null ||
          zip64TotalEntries === null ||
          zip64CentralSize === null ||
          zip64CentralOffset === null ||
          zip64DiskEntries !== zip64TotalEntries
        ) return null;

        entryCount = zip64TotalEntries;
        centralSize = zip64CentralSize;
        centralOffset = zip64CentralOffset;
      }

      if (
        !Number.isSafeInteger(entryCount) ||
        entryCount > 1000 ||
        !Number.isSafeInteger(centralSize) ||
        !Number.isSafeInteger(centralOffset) ||
        centralOffset < 0 ||
        centralSize < 0 ||
        centralOffset + centralSize > bytes.length
      ) return null;

      const centralEnd = centralOffset + centralSize;
      const centralLimit = zip64RecordOffset !== null
        ? zip64RecordOffset
        : eocd;

      if (
        !Number.isSafeInteger(centralEnd) ||
        centralEnd > centralLimit
      ) return null;

      const extracted = [];
      let offset = centralOffset;
      let totalExtracted = 0;

      for (let i = 0; i < entryCount; i++) {
        // Bozuk merkez dizininde kısmi sonuç döndürme.
        if (
          offset + 46 > centralEnd ||
          view.getUint32(offset, true) !== 0x02014b50
        ) return null;

        const flags = view.getUint16(offset + 8, true);
        const method = view.getUint16(offset + 10, true);
        const expectedCrc32 = view.getUint32(offset + 16, true);

        let compressedSize = view.getUint32(offset + 20, true);
        let uncompressedSize = view.getUint32(offset + 24, true);

        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);

        let localOffset = view.getUint32(offset + 42, true);

        const nextOffset =
          offset + 46 + nameLength + extraLength + commentLength;

        if (nextOffset > centralEnd) return null;

        const nameStart = offset + 46;
        const name = decoder.decode(
          bytes.slice(nameStart, nameStart + nameLength)
        );

        // ZIP64 ek alanları
        if (
          compressedSize === 0xffffffff ||
          uncompressedSize === 0xffffffff ||
          localOffset === 0xffffffff
        ) {
          let extraPos = nameStart + nameLength;
          const extraEnd = extraPos + extraLength;
          let zip64Found = false;

          while (extraPos < extraEnd) {
            if (extraPos + 4 > extraEnd) return null;

            const fieldId = view.getUint16(extraPos, true);
            const fieldLength = view.getUint16(extraPos + 2, true);
            const fieldStart = extraPos + 4;
            const fieldEnd = fieldStart + fieldLength;

            if (fieldEnd > extraEnd) return null;

            if (fieldId === 0x0001) {
              if (zip64Found) return null;

              let p = fieldStart;

              if (uncompressedSize === 0xffffffff) {
                uncompressedSize = readZip64U64(p, fieldEnd);
                if (uncompressedSize === null) return null;
                p += 8;
              }

              if (compressedSize === 0xffffffff) {
                compressedSize = readZip64U64(p, fieldEnd);
                if (compressedSize === null) return null;
                p += 8;
              }

              if (localOffset === 0xffffffff) {
                localOffset = readZip64U64(p, fieldEnd);
                if (localOffset === null) return null;
              }

              zip64Found = true;
            }

            // ZIP64 sonrasında gelen diğer ek alanları da denetle.
            extraPos = fieldEnd;
          }

          if (extraPos !== extraEnd) return null;
          if (!zip64Found) return null;
        }

        offset = nextOffset;

        if (!SUPPORTED.test(name) || name.endsWith("/")) continue;

        // Geleneksel, güçlü veya merkezi dizin şifrelemesi olan
        // girdileri açmaya çalışma.
        if ((flags & (0x0001 | 0x0040 | 0x2000)) !== 0) continue;

        if (
          ![0, 8].includes(method) ||
          !Number.isSafeInteger(compressedSize) ||
          !Number.isSafeInteger(uncompressedSize) ||
          !Number.isSafeInteger(localOffset) ||
          compressedSize < 0 ||
          uncompressedSize < 0 ||
          uncompressedSize > MAX_TEXT_BYTES ||
          localOffset < 0 ||
          localOffset + 30 > centralOffset
        ) return null;

        if (view.getUint32(localOffset, true) !== 0x04034b50) {
          return null;
        }

        const localFlags = view.getUint16(localOffset + 6, true);
        const localMethod = view.getUint16(localOffset + 8, true);

        if (
          (localFlags & 0x0001) !== 0 ||
          localMethod !== method ||
          localFlags !== flags
        ) return null;

        const localNameLength = view.getUint16(localOffset + 26, true);
        const localExtraLength = view.getUint16(localOffset + 28, true);

        const localNameStart = localOffset + 30;
        const localNameEnd = localNameStart + localNameLength;
        const localHeaderEnd = localNameEnd + localExtraLength;

        if (
          localHeaderEnd > centralOffset ||
          localNameLength !== nameLength
        ) return null;

        const localNameBytes = bytes.slice(
          localNameStart,
          localNameEnd
        );

        const centralNameBytes = bytes.slice(
          nameStart,
          nameStart + nameLength
        );

        if (
          localNameBytes.length !== centralNameBytes.length ||
          localNameBytes.some((value, index) =>
            value !== centralNameBytes[index]
          )
        ) return null;

        const dataStart = localHeaderEnd;
        const dataEnd = dataStart + compressedSize;

        if (
          dataStart < localOffset + 30 ||
          dataEnd < dataStart ||
          dataEnd > centralOffset
        ) return null;

        const compressed = bytes.slice(dataStart, dataEnd);
        let content = null;

        if (method === 0) {
          content = compressed;
        } else {
          content = await decompressBytes(compressed, "deflate-raw");
        }

        if (!content || content.length > MAX_TEXT_BYTES) return null;

        // Sıfır dahil her beyan edilen boyutu doğrula.
        if (content.length !== uncompressedSize) return null;

        // ZIP merkez dizinindeki CRC32 ile açılmış veriyi karşılaştır.
        if (crc32(content) !== expectedCrc32) return null;

        totalExtracted += content.length;

        if (totalExtracted > MAX_TEXT_BYTES) return null;

        const decoded = decodeText(content, preferredCharset);

        if (decoded && decoded.trim()) {
          extracted.push(decoded);
        }
      }

      // Merkez dizininin tam olarak tüketilmesini zorunlu tut.
      if (offset !== centralEnd) return null;

      return extracted.length ? extracted.join("\n") : null;
    }

    // Normal metin dosyası
    if (
      bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0)
    ) return null;

    return decodeText(bytes, preferredCharset);
  } catch (error) {
    console.warn("Altyazı metni okunamadı:", error.message);
    return null;
  }
}
async function opensubtitlesDensity(env, movie, outerSignal) { if (!env.OPENSUBTITLES_API_KEY) return null; const imdbId = getImdbId(movie); const runtime = getRuntimeMinutes(movie); if (!imdbId || !runtime) return null; try { const base = SETTINGS.integrations.openSubtitlesBaseUrl; const headers = { "Api-Key": env.OPENSUBTITLES_API_KEY, "User-Agent": USER_AGENT, "Accept": "application/json" }; const search = await fetchJSON(`${base}/subtitles?imdb_id=${encodeURIComponent(imdbId)}&languages=en`, { headers }, "OpenSubtitles search", SETTINGS.subtitles.providerTimeouts.openSubtitlesSearchMs, outerSignal); const items = Array.isArray(search?.data) ? search.data : []; if (!items.length) return null; items.sort((a, b) => Number((b.attributes?.download_count) || 0) - Number((a.attributes?.download_count) || 0)); const fileId = items[0]?.attributes?.files?.[0]?.file_id; if (!fileId) return null; if (!env.OPENSUBTITLES_USERNAME || !env.OPENSUBTITLES_PASSWORD) return null; const login = await fetchJSON(`${base}/login`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ username: env.OPENSUBTITLES_USERNAME, password: env.OPENSUBTITLES_PASSWORD }) }, "OpenSubtitles login", SETTINGS.subtitles.providerTimeouts.openSubtitlesLoginMs, outerSignal); const token = login?.token; if (!token) return null; const dl = await fetchJSON(`${base}/download`, { method: "POST", headers: { ...headers, "Content-Type": "application/json", "Authorization": `Bearer ${token}` }, body: JSON.stringify({ file_id: fileId }) }, "OpenSubtitles download", SETTINGS.subtitles.providerTimeouts.openSubtitlesDownloadMs, outerSignal); const link = dl?.link; if (!link) return null; const subRes = await fetch(link, { signal: AbortSignal.any ? AbortSignal.any([outerSignal, AbortSignal.timeout(15000)].filter(Boolean)) : undefined }); if (!subRes.ok) return null; const plain = await readSubtitlePlainText(subRes); if (!plain) return null; const chars = plain.length; if (chars < SETTINGS.subtitles.minimumTextChars) return null; const density = Math.max(0, Math.min(100, (chars / runtime) / (SETTINGS.subtitles.charsPerMinuteAt100Percent / 100))); return { density, chars, runtime, source: "opensubtitles" }; } catch (e) { console.warn("opensubtitles:", e.message); return null; } }
async function subsourceDensity(env, movie, outerSignal) { if (!env.SUBSOURCE_API_KEY) return null; const imdbId = getImdbId(movie); const runtime = getRuntimeMinutes(movie); if (!imdbId || !runtime) return null; try { const headers = { "X-API-Key": env.SUBSOURCE_API_KEY, "User-Agent": USER_AGENT, "Accept": "application/json" }; const search = await fetchJSON(`${SETTINGS.integrations.subSourceBaseUrl}/search?imdb=${encodeURIComponent(imdbId)}&language=en`, { headers }, "SubSource search", SETTINGS.subtitles.providerTimeouts.subSourceSearchMs, outerSignal); const items = Array.isArray(search?.subtitles) ? search.subtitles : (Array.isArray(search?.data) ? search.data : []); if (!items.length) return null; const best = items[0]; const downloadUrl = best?.download_url || best?.url; if (!downloadUrl) return null; const subRes = await fetch(downloadUrl, { headers, signal: AbortSignal.any ? AbortSignal.any([outerSignal, AbortSignal.timeout(15000)].filter(Boolean)) : undefined }); if (!subRes.ok) return null; const plain = await readSubtitlePlainText(subRes); if (!plain) return null; const chars = plain.length; if (chars < SETTINGS.subtitles.minimumTextChars) return null; const density = Math.max(0, Math.min(100, (chars / runtime) / (SETTINGS.subtitles.charsPerMinuteAt100Percent / 100))); return { density, chars, runtime, source: "subsource" }; } catch (e) { console.warn("subsource:", e.message); return null; } }
async function subdlDensity(env, movie, outerSignal) { if (!env.SUBDL_API_KEY) return null; const imdbId = getImdbId(movie); const runtime = getRuntimeMinutes(movie); if (!imdbId || !runtime) return null; try { const headers = { "api_key": env.SUBDL_API_KEY, "User-Agent": USER_AGENT, "Accept": "application/json" }; const search = await fetchJSON(`${SETTINGS.integrations.subDlBaseUrl}/subtitles?api_key=${encodeURIComponent(env.SUBDL_API_KEY)}&imdb_id=${encodeURIComponent(imdbId)}&languages=EN`, { headers }, "SubDL search", SETTINGS.subtitles.providerTimeouts.subDlSearchMs, outerSignal); const items = Array.isArray(search?.subtitles) ? search.subtitles : (Array.isArray(search?.data) ? search.data : []); if (!items.length) return null; const best = items[0]; const link = best?.url || best?.download_url; if (!link) return null; const fullUrl = link.startsWith("http") ? link : `${SETTINGS.integrations.subDlDownloadBaseUrl}${link}`; const subRes = await fetch(fullUrl, { signal: AbortSignal.any ? AbortSignal.any([outerSignal, AbortSignal.timeout(15000)].filter(Boolean)) : undefined }); if (!subRes.ok) return null; const plain = await readSubtitlePlainText(subRes); if (!plain) return null; const chars = plain.length; if (chars < SETTINGS.subtitles.minimumTextChars) return null; const density = Math.max(0, Math.min(100, (chars / runtime) / (SETTINGS.subtitles.charsPerMinuteAt100Percent / 100))); return { density, chars, runtime, source: "subdl" }; } catch (e) { console.warn("subdl:", e.message); return null; } }
export async function fetchSubtitleDensity(env, movie, outerSignal) {
  const sources = [
    ["subsource", subsourceDensity],
    ["subdl", subdlDensity],
    ["opensubtitles", opensubtitlesDensity]
  ];

  const results = await Promise.all(
    sources.map(async ([name, fn]) => {
      try {
        const result = await fn(env, movie, outerSignal);
        if (!result || !Number.isFinite(Number(result.density))) return null;

        return {
          source: name,
          density: Math.max(0, Math.min(100, Number(result.density))),
          chars: Number(result.chars) || 0,
          runtime: Number(result.runtime) || 0
        };
      } catch (error) {
        return null;
      }
    })
  );

  const valid = results.filter(Boolean);
  if (!valid.length) return null;

  const average = valid.reduce((sum, item) => sum + item.density, 0) / valid.length;
  // Farklı kaynaklardan gelen altyazılar farklı uzunlukta olabilir; ortalama
  // almak yerine en yüksek yoğunluğu kullan. Böylece kısa/eksik altyazı sonucu
  // düşürmez, tam indirilmiş altyazı gerçek yoğunluğu yansıtır.
  const best = valid.reduce((max, item) => (item.density > max.density ? item : max), valid[0]);

  return {
    density: Math.round(best.density),
    source: best.source,
    sources: valid.map(item => item.source),
    perSource: valid,
    sourceCount: valid.length,
    chars: valid.reduce((sum, item) => sum + item.chars, 0),
    runtime: valid[0].runtime
  };
}
function stripCommonsMarkup(value = "") {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&#\d+;/g, " ").replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ").trim();
}
function normalizeImageMatchText(value = "") {
  return stripCommonsMarkup(value).toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function isLikelySceneImage(img, movieTitle = "") {
  // Commons aramasında açıklama metnindeki tesadüfi "film/frame" sözcükleri
  // eşleşme sayılmamalı. Kanıt yalnızca dosya adı ve kategorilerden alınır.
  const file = normalizeImageMatchText(img.title || "");
  const categories = normalizeImageMatchText(img.categories || "");
  const evidence = `${file} ${categories}`;
  if (/(^| )(poster|portrait|headshot|actor|actress|cast|logo|cover|selfie|signature|autograph|award|festival|premiere|monument|book|engraving)( |$)/.test(evidence)) return false;
  const sceneEvidence = /\b(film|movie|production) stills?\b|\b(film|movie) scenes?\b|\b(screenshot|screen capture|film frame|movie frame)\b/.test(evidence);
  if (!sceneEvidence) return false;
  const title = normalizeImageMatchText(movieTitle);
  const tokens = title.split(/\s+/).filter(t => t.length >= 3);
  if (!tokens.length) return false;
  // Dosya adında tam başlık veya başlığın tüm anlamlı kelimeleri bulunmalı.
  const fileHasFullTitle = file.includes(title);
  const fileMatched = tokens.filter(token => file.includes(token)).length;
  const categoryMatched = tokens.filter(token => categories.includes(token)).length;
  return fileHasFullTitle || fileMatched === tokens.length || categoryMatched === tokens.length;
}

async function commonsScenes(env, movie, outerSignal) {
  const title = String(movie?.original_title || movie?.title || "").trim();
  if (!title) return [];

  try {
    const params = new URLSearchParams({
      action: "query",
      format: "json",
      formatversion: "2",
      generator: "search",
      gsrsearch: `filetype:bitmap "${title}" (film still OR scene OR frame)`,
      gsrnamespace: "6",
      gsrlimit: "20",
      prop: "imageinfo|categories",
      iiprop: "url|extmetadata",
      iiurlwidth: "640",
      cllimit: "max"
    });

    const data = await fetchJSON(
      `https://commons.wikimedia.org/w/api.php?${params.toString()}`,
      {
        headers: {
          "Accept": "application/json",
          "User-Agent": USER_AGENT
        }
      },
      "Wikimedia Commons",
      18000,
      outerSignal
    );

    const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
    return pages.map((page) => {
      const info = page?.imageinfo?.[0];
      if (!info) return null;

      const meta = info.extmetadata || {};
      const categories = (page.categories || [])
        .map((item) => String(item.title || "").replace(/^Category:/i, ""))
        .join(" ");

      const description = String(
        meta.ImageDescription?.value ||
        meta.ObjectName?.value ||
        ""
      ).replace(/<[^>]*>/g, " ").trim();

      const license = String(
        meta.LicenseShortName?.value ||
        meta.UsageTerms?.value ||
        "Commons lisans bilgisi"
      ).replace(/<[^>]*>/g, " ").trim();

      return {
        source: "commons",
        source_id: `commons:${page.pageid || page.title}`,
        title: String(page.title || ""),
        url: info.thumburl || info.url || "",
        pageUrl: info.descriptionurl || "",
        description,
        categories,
        license,
        attribution: String(meta.Artist?.value || "").replace(/<[^>]*>/g, " ").trim(),
        width: Number(info.thumbwidth || info.width || 0),
        height: Number(info.thumbheight || info.height || 0),
        vote_average: 0
      };
    }).filter((image) =>
      image &&
      /^https:\/\//i.test(image.url) &&
      isLikelySceneImage(
        { title: image.title, categories: image.categories },
        title
      )
    );
  } catch (error) {
    console.warn("commons scenes:", error.message);
    throw error;
  }
}

async function tmdbBackdrops(env, movie, outerSignal) {
  if (!movie.id) return [];
  const data = await tmdb(env, `/movie/${movie.id}/images`, { include_image_language: "en,tr,null" }, outerSignal);
  return (Array.isArray(data.backdrops) ? data.backdrops : []).map((b, index) => ({
    source: "tmdb", source_id: `tmdb:${b.file_path}`, image_type: "still_frame", title: movie.original_title || movie.title || "",
    url: `https://image.tmdb.org/t/p/w780${b.file_path}`, pageUrl: `https://www.themoviedb.org/movie/${movie.id}`,
    license: "TMDB terms apply", attribution: "TMDB", width: Number(b.width)||0, height: Number(b.height)||0,
    vote_average: Number(b.vote_average)||0, position: index + 1
  })).filter(x => x.url);
}
async function wikidataImages(env, imdbId, outerSignal) {
  const diagnostics = { requested: 0, bindings: 0, accepted: 0, rejectedNoSceneEvidence: 0, reason: null };
  if (!/^tt\d{5,12}$/.test(String(imdbId || ""))) {
    diagnostics.reason = "invalid_or_missing_imdb_id";
    const empty = []; empty.diagnostics = diagnostics; return empty;
  }
  diagnostics.requested = 1;
  const query = `SELECT ?item ?itemLabel ?image WHERE { ?item wdt:P345 "${imdbId}"; wdt:P18 ?image. SERVICE wikibase:label { bd:serviceParam wikibase:language "en,tr". } } LIMIT ${SETTINGS.sources.queryLimits.wikidataInitialImages}`;
  const url = "https://query.wikidata.org/sparql?query=" + encodeURIComponent(query);
  const data = await fetchJSON(url, { headers: { "Accept": "application/sparql-results+json", "User-Agent": USER_AGENT } }, "Wikidata images", 18000, outerSignal);
  const bindings = data.results?.bindings || [];
  diagnostics.bindings = bindings.length;
  const results = bindings.map((b, i) => {
    const rawImageUrl = b.image?.value || "";
    const imageUrl = rawImageUrl.replace(/^http:\/\//i, "https://");
    const fileName = decodeURIComponent(imageUrl.split("/").pop() || "").replace(/_/g, " ").toLowerCase();
    const sceneNameMatch = /\b(still|scene|frame|screenshot|film[ ._-]?still|movie[ ._-]?still|production[ ._-]?still)\b/i.test(fileName);
    if (!sceneNameMatch) diagnostics.rejectedNoSceneEvidence++;
    return { source: "wikidata", source_id: `wikidata:${imageUrl || i}`, image_type: "still_frame",
      title: b.itemLabel?.value || fileName,
      description: "Wikidata P18; yalnızca dosya adında sahne/kare kanıtı bulunan görseller kabul edilir",
      url: imageUrl, pageUrl: b.item?.value || "", license: "Commons dosya sayfasında doğrulanmalı",
      attribution: "Wikidata / bağlı medya", width: 0, height: 0, position: i + 1, vote_average: 0,
      sceneNameMatch };
  }).filter(x => /^https:\/\//i.test(x.url) && x.sceneNameMatch);
  diagnostics.accepted = results.length;
  if (!results.length) diagnostics.reason = bindings.length ? "no_scene_evidence_in_p18_filenames" : "no_p18_images_for_imdb_id";
  results.diagnostics = diagnostics;
  return results;
}
function imageDedupeKey(img) {
  try { const u = new URL(img.url); return `${u.hostname.toLowerCase()}${u.pathname.toLowerCase()}`; }
  catch { return String(img.source_id || img.url || "").toLowerCase(); }
}
// Aynı film karesinin açıklamaları çoğu zaman film/oyuncu adlarını tekrar eder.
// Açıklama benzerliği kare benzerliği değildir; bu nedenle yalnızca gerçek URL
// tekrarlarını ayıklıyoruz. Aksi halde TMDB ve Crawlora'daki farklı kareler
// aynı başlığı taşıdığı için yanlışlıkla eleniyordu.
function selectRepresentativeImages(groups, limit = 20) {
  // Kalite önceliği: Crawlora sahne kareleri, ardından TMDB backdrops.
  // Commons yalnızca dosya adı/kategori düzeyinde güçlü sahne kanıtı verirse
  // son çare olarak kullanılır; Wikidata da aynı şekilde sıkı filtrelenir.
  const sourceOrder = ["crawlora", "tmdb", "wikidata", "commons"];
  const sourceCaps = { crawlora: 14, tmdb: 6, wikidata: 1, commons: 1 };
  const seen = new Set();
  const uniqueBySource = Object.fromEntries(sourceOrder.map(source => [source, []]));
  for (const source of sourceOrder) {
    for (const image of groups[source] || []) {
      const key = imageDedupeKey(image);
      if (!key || seen.has(key)) continue;
      const w = Number(image.width) || 0, h = Number(image.height) || 0;
      if (w && h && (w < 640 || h < 360)) continue;
      seen.add(key);
      uniqueBySource[source].push(image);
    }
  }
  const pickSpaced = (items, count) => {
    if (items.length <= count) return items.slice();
    if (count <= 1) return [items[0]];
    return Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]);
  };
  const ordered = [];
  const chosen = new Set();
  for (const source of ["crawlora", "tmdb"]) {
    const candidates = pickSpaced(uniqueBySource[source], Math.min(sourceCaps[source], limit));
    for (const image of candidates) {
      if (ordered.length >= limit) break;
      ordered.push(image);
      chosen.add(image);
    }
  }
  // Önce iki güvenilir kaynağın bütün uygun kareleriyle 20'yi tamamla.
  for (const source of ["crawlora", "tmdb"]) {
    for (const image of uniqueBySource[source]) {
      if (ordered.length >= limit) break;
      if (chosen.has(image)) continue;
      ordered.push(image); chosen.add(image);
    }
  }
  // Wikidata ve Commons yalnızca Crawlora + TMDB toplamı 20'ye ulaşamazsa
  // son çare olarak değerlendirilir.
  for (const source of ["wikidata", "commons"]) {
    for (const image of uniqueBySource[source]) {
      if (ordered.length >= limit) break;
      if (chosen.has(image)) continue;
      ordered.push(image); chosen.add(image);
    }
  }
  return ordered.slice(0, limit).map((x, i) => ({ ...x, sample_order: i + 1, source_type: "still_frame" }));
}
const VISUAL_SAMPLE_POLICY_VERSION = 6;
const VISUAL_SAMPLE_CACHE_TTL_SECONDS = SETTINGS.cache.visualSamples.ttlSeconds;

async function loadVisualSampleSetMeta(env, movieId) {
  if (!env.DB || !movieId) return null;
  try {
    const row = await env.DB.prepare(`SELECT policy_version, checked_at, counts_json
      FROM visual_sample_sets WHERE movie_id = ?`).bind(String(movieId)).first();
    return row || null;
  } catch (e) {
    // Kod, migration tamamlanmadan dağıtılırsa galeri çalışmaya devam etsin.
    console.warn("visual sample policy metadata henüz hazır değil:", e.message);
    return null;
  }
}
async function saveVisualSampleSetMeta(env, movieId, counts) {
  if (!env.DB || !movieId) return;
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(`INSERT INTO visual_sample_sets (movie_id, policy_version, checked_at, counts_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(movie_id) DO UPDATE SET policy_version = excluded.policy_version,
        checked_at = excluded.checked_at, counts_json = excluded.counts_json`)
      .bind(String(movieId), VISUAL_SAMPLE_POLICY_VERSION, now, JSON.stringify(counts || {})).run();
  } catch (e) {
    console.warn("visual sample policy metadata kaydedilemedi:", e.message);
  }
}
async function loadStoredVisualSamples(env, movieId) {
  if (!env.DB || !movieId) return [];
  try {
    const { results } = await env.DB.prepare(`SELECT vs.id, vs.source_url AS url, vs.source_id, vs.source_name AS source, vs.license, vs.attribution, vs.sample_timestamp, vs.source_type, vp.analysis_status
      FROM visual_samples vs LEFT JOIN visual_profiles vp ON vp.movie_id = vs.movie_id WHERE vs.movie_id = ? AND vs.source_type = 'still_frame' ORDER BY vs.id ASC LIMIT 20`).bind(String(movieId)).all();
    const rows = results || [];
    if (!rows.length) return [];

    // source_id kimlik bilgisidir; thumbnail servisine yalnızca gerçek HTTPS URL'si gönderilir.
    const validRows = rows.filter((row) => {
      try { const parsed = new URL(String(row.url || "")); return parsed.protocol === "https:" && Boolean(parsed.hostname); }
      catch { return false; }
    });
    if (validRows.length !== rows.length) {
      console.warn(`[visual-samples] geçersiz source_url bulundu; yeniden toplanacak: ${movieId}`, { total: rows.length, valid: validRows.length });
      await env.DB.prepare("DELETE FROM visual_samples WHERE movie_id = ? AND source_type = 'still_frame'").bind(String(movieId)).run();
      return [];
    }
    return validRows.map((r, i) => ({ ...r, title: r.source_id || `Sahne ${i + 1}`,
      thumbnailPath: `/image/thumbnail?src=${encodeURIComponent(r.url)}`, sample_order: i + 1 }));
  } catch (e) {
    console.error("visual samples read failed:", e.message);
    throw new Error(`Seçilmiş görsel listesi uygulama veritabanından okunamadı: ${e.message}`);
  }
}

export async function saveVisualSamples(env, movieId, images) {
  if (!env.DB) throw new Error("Uygulama veritabanı bağlantısı yok; görsel örnekleri kaydedilmedi.");
  if (!movieId || !images.length) return false;

  const movieKey = String(movieId);
  const desired = images.map((img) => ({
    source_url: String(img.url || ""),
    source_id: String(img.source_id || ""),
    source_name: String(img.source || ""),
    license: String(img.license || ""),
    attribution: String(img.attribution || ""),
    match_confidence: img.source === "crawlora" ? 0.95 : 0.8,
    image_hash: null,
    sample_timestamp: Number(img.position || img.sample_order || 0),
  }));

  // Aynı görsel seti tekrar geldiyse DELETE + INSERT zinciri çalıştırma.
  // Okuma başarısız olursa eski davranışa dönülür; kalıcı kayıt atlanmaz.
  try {
    const { results } = await env.DB.prepare(`SELECT source_url, source_id, source_name, license, attribution,
      match_confidence, image_hash, sample_timestamp
      FROM visual_samples WHERE movie_id = ? AND source_type = 'still_frame' ORDER BY id ASC`)
      .bind(movieKey).all();
    const existing = results || [];
    const same = existing.length === desired.length && existing.every((row, i) => {
      const next = desired[i];
      return String(row.source_url || "") === next.source_url
        && String(row.source_id || "") === next.source_id
        && String(row.source_name || "") === next.source_name
        && String(row.license || "") === next.license
        && String(row.attribution || "") === next.attribution
        && Number(row.match_confidence) === next.match_confidence
        && (row.image_hash ?? null) === next.image_hash
        && Number(row.sample_timestamp || 0) === next.sample_timestamp;
    });
    if (same) return false;
  } catch (error) {
    console.warn("[visual-samples] mevcut set karşılaştırılamadı; kayıt yenilenecek:", error.message);
  }

  const now = Math.floor(Date.now() / 1000);
  const statements = [env.DB.prepare("DELETE FROM visual_samples WHERE movie_id = ? AND source_type = 'still_frame'").bind(movieKey)];
  for (let i = 0; i < images.length; i++) {
    const next = desired[i];
    statements.push(env.DB.prepare(`INSERT INTO visual_samples
      (movie_id, source_type, source_url, source_id, source_name, license, attribution, match_confidence, image_hash, sample_timestamp, created_at)
      VALUES (?, 'still_frame', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(movieKey, next.source_url, next.source_id, next.source_name, next.license, next.attribution, next.match_confidence, null, next.sample_timestamp, now));
  }
  await env.DB.batch(statements);
  return true;
}
async function wikidataBatchOnce(env, movies, timeoutMs, outerSignal) { const results = new Map(); if (!movies.length) return results; const rows = movies.map(m => { const title = (m.original_title || m.title || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"'); return `("${title}"@en ${m.id})`; }).join(" "); const query = `SELECT ?movieId ?item ?originalWorkLabel ?filmingLocationLabel ?filmingCountryLabel ?award ?awardLabel ?nominatedLabel WHERE { VALUES (?title ?movieId) { ${rows} } ?item rdfs:label ?title . ?item wdt:P31 wd:Q11424 . OPTIONAL { ?item wdt:P144 ?originalWork. } OPTIONAL { ?item wdt:P915 ?filmingLocation. } OPTIONAL { ?filmingLocation wdt:P17 ?filmingCountry. } OPTIONAL { ?item wdt:P166 ?award. } OPTIONAL { ?item wdt:P1411 ?nominated. } SERVICE wikibase:label { bd:serviceParam wikibase:language "en,tr". } } LIMIT ${SETTINGS.sources.queryLimits.wikidataBatchRows}`; const url = "https://query.wikidata.org/sparql?query=" + encodeURIComponent(query); const data = await fetchJSON(url, { headers: { "Accept": "application/sparql-results+json", "User-Agent": USER_AGENT } }, "Wikidata", timeoutMs, outerSignal); const bindings = data.results?.bindings || []; const byId = new Map(); for (const b of bindings) { const id = b.movieId?.value || ""; if (!byId.has(id)) byId.set(id, { originalWork: null, locations: new Set(), countries: new Set(), awards: new Set(), nominations: new Set() }); const rec = byId.get(id); if (b.originalWorkLabel?.value) rec.originalWork = b.originalWorkLabel.value; if (b.filmingLocationLabel?.value) rec.locations.add(b.filmingLocationLabel.value); if (b.filmingCountryLabel?.value) rec.countries.add(b.filmingCountryLabel.value); const aq = b.award?.value || ""; if (aq) { const q = aq.split("/").pop(); if (/^Q\d+$/.test(q)) rec.awards.add(q); } const nq = b.nominated?.value || ""; if (nq) { const q = nq.split("/").pop(); if (/^Q\d+$/.test(q)) rec.nominations.add(q); } } for (const [id, rec] of byId) results.set(id, { originalWork: rec.originalWork, filmingLocations: [...rec.locations], filmingCountries: [...rec.countries], awards: [...rec.awards], nominations: [...rec.nominations] }); return results; }
export async function wikidataBatch(env, movies, outerSignal) { try { return await wikidataBatchOnce(env, movies, 25000, outerSignal); } catch (e) { console.warn("wikidata batch:", e.message); return new Map(); } }

export async function handleImages(env, url, signal) {
  const id = url.searchParams.get("id");
  const title = url.searchParams.get("title") || "";
  const originalTitle = url.searchParams.get("original_title") || title;
  const imdbId = url.searchParams.get("imdb_id") || url.searchParams.get("imdbId") || "";
  const movie = { id, title, original_title: originalTitle };

  // Aynı politika sürümüyle son 6 saatte toplanmış set varsa tekrar harici kaynak çağırma.
  const meta = await loadVisualSampleSetMeta(env, id);
  const now = Math.floor(Date.now() / 1000);
  const forceRefresh = ["1", "true", "yes"].includes(String(url.searchParams.get("refresh") || "").toLowerCase());
  const cacheIdentity = {
    imdbId: String(imdbId || "").trim().toLowerCase(),
    title: String(originalTitle || title || "").trim().toLowerCase(),
  };
  let cachedCounts = {};
  try { cachedCounts = JSON.parse(meta?.counts_json || "{}"); } catch {}
  const previousIdentity = cachedCounts.cacheIdentity || null;
  const identityMatches = previousIdentity
    && String(previousIdentity.imdbId || "") === cacheIdentity.imdbId
    && String(previousIdentity.title || "") === cacheIdentity.title;
  const previousHadErrors = Object.keys(cachedCounts.sourceErrors || {}).length > 0;
  const cacheValid = !forceRefresh && meta
    && Number(meta.policy_version) === VISUAL_SAMPLE_POLICY_VERSION
    && identityMatches && !previousHadErrors
    && now - Number(meta.checked_at || 0) < VISUAL_SAMPLE_CACHE_TTL_SECONDS;
  if (cacheValid) {
    try {
      const stored = await loadStoredVisualSamples(env, id);
      if (stored.length) return { images: stored, counts: { ...cachedCounts, stored: stored.length }, imdbId: imdbId || null,
        analysisStatus: stored[0]?.analysis_status || "pending", sourcePolicyVersion: VISUAL_SAMPLE_POLICY_VERSION, cached: true };
    } catch (error) {
      // Cache okuması başarısız olsa bile kaynaklardan yeni görseller alınabilir.
      console.warn("[visual-samples] cache okunamadı; canlı kaynaklara geçiliyor:", error.message);
    }
  }

  // Dört kaynak da her yenilemede sorgulanır. Böylece bir kaynağın tek başına
  // 20 görsel sağlaması diğer kaynakların katkısını engellemez.
  const groups = { crawlora: [], tmdb: [], commons: [], wikidata: [] };
  const counts = { crawlora: 0, tmdb: 0, commons: 0, wikidata: 0, sourceErrors: {} };
  try { groups.crawlora = await crawloraStillFrames(env, imdbId, signal, 1000, { forceRefresh }); }
  catch (e) { console.warn("crawlora still frames:", e.message); counts.sourceErrors.crawlora = String(e?.message || e).slice(0, 240); }
  counts.crawlora = groups.crawlora.length;
  counts.crawloraDiagnostics = getCrawloraDiagnostics(imdbId) || {
    requested: 0, accepted: 0, rejected: 0,
    reason: !imdbId ? "movie_has_no_imdb_id" : (!env.CRAWLORA_API_KEY ? "api_key_missing" : "no_diagnostic"),
  };

  try { groups.tmdb = await tmdbBackdrops(env, movie, signal); }
  catch (e) { console.warn("tmdb backdrops:", e.message); counts.sourceErrors.tmdb = String(e?.message || e).slice(0, 240); }
  counts.tmdb = groups.tmdb.length;

  try { groups.commons = await commonsScenes(env, movie, signal); }
  catch (e) { console.warn("commons scenes:", e.message); counts.sourceErrors.commons = String(e?.message || e).slice(0, 240); }
  counts.commons = groups.commons.length;

  try { groups.wikidata = await wikidataImages(env, imdbId, signal); }
  catch (e) { console.warn("wikidata images:", e.message); counts.sourceErrors.wikidata = String(e?.message || e).slice(0, 240); }
  counts.wikidata = groups.wikidata.length;
  counts.wikidataDiagnostics = groups.wikidata.diagnostics || { requested: 0, bindings: 0, accepted: 0, reason: "not_run" };

  const selected = selectRepresentativeImages(groups, 20);
  counts.fetchedBySource = {
    crawlora: groups.crawlora.length,
    tmdb: groups.tmdb.length,
    commons: groups.commons.length,
    wikidata: groups.wikidata.length,
  };
  // Kaynak bazında gerçek seçimi raporla; 20 hedefi tamamlanamadıysa eksik
  // kalan miktar da teşhiste açıkça görülsün.
  counts.selected = selected.length;
  counts.selectedBySource = {
    crawlora: selected.filter(x => x.source === "crawlora").length,
    tmdb: selected.filter(x => x.source === "tmdb").length,
    commons: selected.filter(x => x.source === "commons").length,
    wikidata: selected.filter(x => x.source === "wikidata").length,
  };
  counts.remainingTo20 = Math.max(0, 20 - selected.length);
  counts.cacheIdentity = cacheIdentity;
  counts.refreshRequested = forceRefresh;

  // Yeni kaynaklar hiç sonuç vermediyse önceki geçerli galeri setini silme.
  // Kaynak sonucu önce bellekte hazırlanır; kalıcı kayıt ayrı, best-effort işlemdir.
  // D1 günlük yazma kotası veya Turso geçici yazma hatası görsellerin UI'ya
  // dönmesini engellememelidir.
  let persistenceError = null;
  if (selected.length) {
    try { await saveVisualSamples(env, id, selected); }
    catch (error) { persistenceError = String(error?.message || error).slice(0, 240); console.warn("[visual-samples] görseller geçici gösterilecek; DB kaydı başarısız:", persistenceError); }
  }
  // Hatalı/eksik tarama metadatası da yalnızca best-effort kaydedilir.
  try { await saveVisualSampleSetMeta(env, id, counts); }
  catch (error) { persistenceError ||= String(error?.message || error).slice(0, 240); }
  let images = selected.map(img => ({ ...img, thumbnailPath: `/image/thumbnail?src=${encodeURIComponent(img.url)}` }));
  if (!images.length) {
    try { images = await loadStoredVisualSamples(env, id); }
    catch (error) { console.warn("[visual-samples] önceki görseller okunamadı:", error.message); }
  }
  return { images, counts, imdbId: imdbId || null,
    analysisStatus: images[0]?.analysis_status || "pending", sourcePolicyVersion: VISUAL_SAMPLE_POLICY_VERSION, cached: false,
    persistence: { status: persistenceError ? "not_saved" : (selected.length ? "saved" : "not_needed"), error: persistenceError } };
}

export async function tmdbRoute(env, url, signal) {
  initKeys(env);
  const path = url.pathname.replace(/^\/tmdb/, "");
  if (path === "/genre/movie/list") return tmdb(env, path, { language: url.searchParams.get("language") || "tr-TR" }, signal);
  if (path === "/configuration/languages") return tmdb(env, path, {}, signal);
  if (path === "/watch/providers/movie") return tmdb(env, path, { language: url.searchParams.get("language") || "tr-TR", watch_region: url.searchParams.get("watch_region") || "TR" }, signal);
  if (path === "/configuration/countries") return tmdb(env, path, { language: url.searchParams.get("language") || "tr-TR" }, signal);
  if (path === "/search/movie") return tmdb(env, path, { query: url.searchParams.get("query") || "", language: url.searchParams.get("language") || "tr-TR", page: url.searchParams.get("page") || 1, include_adult: url.searchParams.get("include_adult") === "true" ? "true" : "false" }, signal);
  if (path === "/search/person") return tmdb(env, path, { query: url.searchParams.get("query") || "", language: url.searchParams.get("language") || "tr-TR", page: url.searchParams.get("page") || 1, include_adult: "false" }, signal);
  if (path === "/search/company") return tmdb(env, path, { query: url.searchParams.get("query") || "", page: url.searchParams.get("page") || 1 }, signal);
  if (path === "/search/keyword") return tmdb(env, path, { query: url.searchParams.get("query") || "", page: url.searchParams.get("page") || 1 }, signal);
  if (path === "/person/popular") return tmdb(env, path, { language: url.searchParams.get("language") || "tr-TR", page: url.searchParams.get("page") || 1 }, signal);
  if (path === "/discover/movie") {
    const allowed = ["language","sort_by","vote_average.gte","vote_average.lte","vote_count.gte","page","primary_release_date.gte","primary_release_date.lte","with_genres","without_genres","with_original_language","with_origin_country","with_runtime.gte","with_runtime.lte","with_text_query","with_companies","with_keywords","without_companies","without_keywords","with_cast","with_crew","with_people","with_release_type","release_date.gte","release_date.lte","with_watch_providers","with_status","include_adult"];
    const params = {}; for (const k of allowed) if (url.searchParams.has(k)) params[k] = url.searchParams.get(k);
    return tmdb(env, path, params, signal);
  }
  throw Object.assign(new Error("Bilinmeyen TMDB uç noktası."), { status: 404 });
    } 
