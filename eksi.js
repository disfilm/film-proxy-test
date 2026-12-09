// Ekşi Sözlük review source. Uses the public HTML pages and the site's own
// nice ordering; requests are sequential, cached in the active application database and never bypass
// access controls or rate limits.
import SETTINGS from "./settings.js";

const CFG = SETTINGS.eksi || {};
const BASE = "https://eksisozluk.com";
const inFlight = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function decodeEntities(value) {
  return String(value || "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => { const cp = Number(n); return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ""; })
    .replace(/&#x([\da-f]+);/gi, (_, n) => { const cp = parseInt(n, 16); return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ""; });
}

function stripTags(html) {
  return decodeEntities(String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|blockquote|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/\u00a0/g, " ")
    .replace(/[\t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function readAttribute(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = String(attrs || "").match(re);
  return decodeEntities(match ? (match[1] ?? match[2] ?? match[3] ?? "") : "");
}

function idElement(html, id, tagName = "div") {
  const re = new RegExp(`<${tagName}\\b([^>]*\\bid\\s*=\\s*(?:"${id}"|'${id}')[^>]*)>`, "i");
  const match = re.exec(String(html || ""));
  if (!match) return "";
  const start = match.index + match[0].length;
  const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
  tagRe.lastIndex = start;
  let depth = 1, token;
  while ((token = tagRe.exec(html))) {
    if (/^<\//.test(token[0])) depth--;
    else if (!/\/\s*>$/.test(token[0])) depth++;
    if (depth === 0) return html.slice(start, token.index);
  }
  return "";
}

function classElement(html, className, tagName = "div") {
  const re = new RegExp(`<${tagName}\\b([^>]*class\\s*=\\s*(?:"[^"]*\\b${className}\\b[^"]*"|'[^']*\\b${className}\\b[^']*')[^>]*)>`, "i");
  const match = re.exec(String(html || ""));
  if (!match) return "";
  const start = match.index + match[0].length;
  const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
  tagRe.lastIndex = start;
  let depth = 1, token;
  while ((token = tagRe.exec(html))) {
    if (/^<\//.test(token[0])) depth--;
    else if (!/\/\s*>$/.test(token[0])) depth++;
    if (depth === 0) return html.slice(start, token.index);
  }
  return "";
}

function parseCountLabel(raw) {
  const text = decodeEntities(String(raw || "")).trim().toLocaleLowerCase("tr-TR").replace(/\s/g, "");
  const match = text.match(/([\d.,]+)([bkm])?/i);
  if (!match) return null;
  let number = match[1];
  const suffix = (match[2] || "").toLowerCase();
  if (suffix) {
    number = number.replace(/,/g, ".");
    const value = Number(number);
    if (!Number.isFinite(value)) return null;
    const multiplier = suffix === "b" || suffix === "k" ? 1000 : 1000000;
    return Math.round(value * multiplier);
  }
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(number)) number = number.replace(/[.,]/g, "");
  else number = number.replace(/,/g, ".");
  const value = Number(number);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function extractTotalCount(html) {
  const source = String(html || "");
  const attrPatterns = [
    /data-(?:total-)?(?:entry-)?count\s*=\s*["']([\d.,]+\s*[bkm]?)["']/i,
    /data-count\s*=\s*["']([\d.,]+\s*[bkm]?)["']/i
  ];
  for (const re of attrPatterns) {
    const m = source.match(re);
    if (m) { const n = parseCountLabel(m[1]); if (n != null) return n; }
  }
  const countSelectors = [
    /<(?:a|span|small|div)\b([^>]*class\s*=\s*(?:"[^"]*(?:entry-count|total-count|topic-count)[^"]*"|'[^']*(?:entry-count|total-count|topic-count)[^']*')[^>]*)>([\s\S]*?)<\/(?:a|span|small|div)>/gi,
    /<(?:a|span|small|div)\b([^>]*id\s*=\s*(?:"(?:entry-count|total-count|topic-count)"|'(?:entry-count|total-count|topic-count)')[^>]*)>([\s\S]*?)<\/(?:a|span|small|div)>/gi
  ];
  let m;
  for (const countClass of countSelectors) while ((m = countClass.exec(source))) {
    const n = parseCountLabel(stripTags(m[2]));
    if (n != null) return n;
  }
  const plain = source.match(/([\d.,]+\s*[bkm]?)\s*(?:entry|entries)\b/i);
  if (plain) return parseCountLabel(plain[1]);
  return null;
}

function normalTitle(value) {
  return String(value || "").toLocaleLowerCase("tr-TR")
    .replace(/[ıİ]/g, "i").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function topicCoreTitle(value) {
  return String(value || "").trim()
    .replace(/\s*\(\s*film\s*\)\s*$/i, "")
    .replace(/\s+film\s*$/i, "")
    .trim();
}

function parseTopicCandidates(html) {
  const source = String(html || "");
  const candidates = [];
  const seen = new Set();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(source))) {
    const href = readAttribute(match[1], "href");
    const rawPath = href.startsWith("http") ? new URL(href).pathname : href;
    const path = rawPath.split(/[?#]/)[0];
    const idMatch = path.match(/--(\d+)\/?$/);
    if (!idMatch) continue;
    const id = idMatch[1];
    if (seen.has(id)) continue;
    const slug = path.split("/").filter(Boolean).pop() || "";
    const title = stripTags(match[2]).replace(/\s+/g, " ").trim();
    if (!title) continue;
    seen.add(id);
    const itemStart = source.lastIndexOf("<li", match.index);
    const itemEnd = source.indexOf("</li>", anchorRe.lastIndex);
    const context = itemStart >= 0 && itemEnd >= 0
      ? source.slice(itemStart, itemEnd + 5)
      : source.slice(Math.max(0, match.index - 350), Math.min(source.length, anchorRe.lastIndex + 700));
    const countMatch = context.match(/([\d.,]+\s*[bkm]?)\s*(?:entry|entries)\b/i);
    candidates.push({ id, slug, title, entryCount: countMatch ? parseCountLabel(countMatch[1]) : null, explicitFilm: /\(\s*film\s*\)\s*$/i.test(title) || /-film$/i.test(slug) || /\s+film$/i.test(title) });
  }
  return candidates;
}

function scoreTopic(candidate, query) {
  const q = normalTitle(query);
  const raw = normalTitle(candidate.title);
  const core = normalTitle(topicCoreTitle(candidate.title));
  let score = 0;
  if (core === q) score = 100;
  else if (raw === q) score = 90;
  else if (core.startsWith(q) || q.startsWith(core)) score = 65;
  else {
    const qTokens = new Set(q.split(" ").filter(Boolean));
    const cTokens = new Set(core.split(" ").filter(Boolean));
    const overlap = [...qTokens].filter(x => cTokens.has(x)).length / Math.max(1, qTokens.size);
    if (overlap >= 0.8) score = 50 + overlap * 10;
  }
  if (candidate.explicitFilm) score += 25;
  return score;
}

function parseDateYear(value) {
  const m = String(value || "").match(/(?:^|\D)(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:\D|$)/);
  return m ? Number(m[3]) : null;
}

function parseEntryItem(attrs, innerHtml) {
  const id = readAttribute(attrs, "data-id");
  if (!/^\d+$/.test(id)) return null;
  const contentHtml = classElement(innerHtml, "content", "div") || classElement(innerHtml, "content", "p");
  const content = stripTags(contentHtml);
  if (!content) return null;
  const authorAttr = readAttribute(attrs, "data-author");
  const authorMatch = innerHtml.match(/<a\b([^>]*class\s*=\s*(?:"[^"]*entry-author[^"]*"|'[^']*entry-author[^']*')[^>]*)>([\s\S]*?)<\/a>/i);
  const author = authorAttr || (authorMatch ? stripTags(authorMatch[2]) : "");
  if (!author) return null;
  const dateMatch = innerHtml.match(/<a\b([^>]*class\s*=\s*(?:"[^"]*entry-date[^"]*"|'[^']*entry-date[^']*')[^>]*)>([\s\S]*?)<\/a>/i);
  const dateText = dateMatch ? stripTags(dateMatch[2]) : "";
  const favRaw = readAttribute(attrs, "data-favorite-count");
  const fav = Number(favRaw);
  return {
    id,
    author,
    authorUrl: `${BASE}/biri/${encodeURIComponent(author)}`,
    entryUrl: `${BASE}/entry/${id}`,
    content,
    date: dateText,
    dateYear: parseDateYear(dateText),
    favoriteCount: Number.isFinite(fav) ? fav : null
  };
}

export function parseEksiTopicPage(html) {
  const source = String(html || "");
  const topicRoot = idElement(source, "topic", "div") || classElement(source, "topic", "div") || source;
  const list = idElement(topicRoot, "entry-item-list", "ul") || idElement(topicRoot, "entry-item-list", "ol") || classElement(topicRoot, "entry-item-list", "ul") || classElement(topicRoot, "entry-item-list", "ol") || "";
  const itemsSource = list || topicRoot;
  const entries = [];
  const liRe = /<li\b([^>]*\bdata-id\s*=\s*(?:"\d+"|'\d+')[^>]*)>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = liRe.exec(itemsSource))) {
    const item = parseEntryItem(match[1], match[2]);
    if (item) entries.push(item);
  }
  const titleMatch = source.match(/<h1\b([^>]*\bid\s*=\s*["']title["'][^>]*)>([\s\S]*?)<\/h1>/i)
    || source.match(/<h1\b([^>]*)>([\s\S]*?)<\/h1>/i);
  const title = titleMatch ? stripTags(titleMatch[2]) : "";
  return { title, totalCount: extractTotalCount(source), entries };
}

export function calculateEksiTargetCount(totalEntries, config = CFG) {
  const total = Math.max(0, Math.floor(Number(totalEntries) || 0));
  if (total <= 1) return 0;
  const min = Math.max(1, Number(config.minEntries || 10));
  const max = Math.max(min, Number(config.maxEntries || 50));
  const ratio = Math.max(0, Math.min(1, Number(config.selectionRatio ?? 0.05)));
  const target = Math.min(max, Math.max(min, Math.ceil(total * ratio)));
  return Math.min(total - 1, target);
}

async function fetchHtml(url, signal) {
  const timeout = Math.max(3000, Number(CFG.fetchTimeoutMs || 12000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Ekşi Sözlük isteği zaman aşımına uğradı.")), timeout);
  const abort = () => controller.abort(signal.reason);
  if (signal) signal.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.5",
        "User-Agent": CFG.userAgent || "Disfilm/1.0 (+https://disfilm.github.io)"
      }
    });
    if (!response.ok) {
      const error = new Error(`Ekşi Sözlük HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return { html: await response.text(), url: response.url || url };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abort);
  }
}

function buildTopicUrl(candidate) {
  return `${BASE}/${candidate.slug}`;
}
function buildNicePageUrl(topicUrl, page) {
  const url = new URL(topicUrl);
  url.searchParams.set("a", "nice");
  if (page > 1) url.searchParams.set("p", String(page));
  else url.searchParams.delete("p");
  return url.toString();
}

function qualifies(entry) {
  const text = String(entry.content || "").trim();
  const cfg = CFG.quality || {};
  if (text.length < Number(cfg.minimumTextChars || 150)) return false;
  const words = text.toLocaleLowerCase("tr-TR").match(/[\p{L}\p{N}]+/gu) || [];
  if (words.length < Number(cfg.minimumWords || 20)) return false;
  const uniqueRatio = new Set(words).size / Math.max(1, words.length);
  if (uniqueRatio < Number(cfg.minimumUniqueWordRatio || 0.35)) return false;
  return true;
}

async function findTopic(title, signal) {
  if (!title) return null;
  const searchUrl = `${BASE}/?q=${encodeURIComponent(String(title).toLocaleLowerCase("tr-TR"))}`;
  const { html, url } = await fetchHtml(searchUrl, signal);
  const redirected = new URL(url);
  const redirectedMatch = redirected.pathname.match(/\/([^/]+--\d+)\/?$/);
  let candidates = parseTopicCandidates(html);
  if (redirectedMatch) {
    const slug = redirectedMatch[1];
    const id = slug.match(/--(\d+)$/)?.[1];
    if (id && !candidates.some(x => x.id === id)) candidates.unshift({ id, slug, title: topicCoreTitle(slug.replace(/--\d+$/, "").replace(/-/g, " ")), explicitFilm: /-film$/i.test(slug) });
  }
  candidates = candidates.map(candidate => ({ ...candidate, score: scoreTopic(candidate, title) }))
    .filter(candidate => candidate.score >= Number(CFG.minimumTopicMatchScore || 75))
    .sort((a, b) => b.score - a.score || Number(b.explicitFilm) - Number(a.explicitFilm));
  return candidates[0] || null;
}

async function scrapeMovie(movie, signal) {
  const original = String(movie.original_title || movie.originalTitle || movie.title || "").trim();
  const localized = String(movie.title || movie.localized_title || "").trim();
  let candidate = original ? await findTopic(original, signal) : null;
  let matchedBy = "original";
  if (!candidate && localized && normalTitle(localized) !== normalTitle(original)) {
    await sleep(Number(CFG.requestDelayMs || 750));
    candidate = await findTopic(localized, signal);
    matchedBy = "localized";
  }
  if (!candidate) return { found: false, reviews: [], totalEntries: 0, displayedEntries: 0, remainingEntries: 0, topicUrl: null, continuationUrl: null, matchedBy: null };

  const topicUrl = buildTopicUrl(candidate);
  const firstUrl = buildNicePageUrl(topicUrl, 1);
  await sleep(Number(CFG.requestDelayMs || 750));
  const first = await fetchHtml(firstUrl, signal);
  let parsed = parseEksiTopicPage(first.html);
  const totalEntries = parsed.totalCount ?? candidate.entryCount ?? (parsed.entries.length || 0);
  const target = calculateEksiTargetCount(totalEntries);
  if (!target) return { found: true, topicTitle: parsed.title || candidate.title, topicId: candidate.id, topicUrl, reviews: [], totalEntries, displayedEntries: 0, remainingEntries: Math.max(0, totalEntries), continuationUrl: buildNicePageUrl(topicUrl, 1), matchedBy };

  const year = Number(String(movie.release_date || movie.releaseDate || movie.year || "").slice(0, 4)) || null;
  const maxPages = Math.max(1, Number(CFG.maxPagesPerMovie || 40));
  const maxPerAuthor = Math.max(1, Number(CFG.maxEntriesPerAuthor || 1));
  const selected = [];
  const authorCounts = new Map();
  const seen = new Set();
  let lastScannedPage = 0;
  let page = 1;
  while (page <= maxPages && selected.length < target) {
    if (page === 1) parsed = parseEksiTopicPage(first.html);
    else {
      await sleep(Number(CFG.requestDelayMs || 750));
      const pageResponse = await fetchHtml(buildNicePageUrl(topicUrl, page), signal);
      parsed = parseEksiTopicPage(pageResponse.html);
    }
    if (!parsed.entries.length) break;
    lastScannedPage = page;
    for (const entry of parsed.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (year && entry.dateYear && entry.dateYear < year) continue;
      if (!qualifies(entry)) continue;
      const authorKey = entry.author.toLocaleLowerCase("tr-TR");
      const used = authorCounts.get(authorKey) || 0;
      if (used >= maxPerAuthor) continue;
      authorCounts.set(authorKey, used + 1);
      selected.push(entry);
      if (selected.length >= target) break;
    }
    if (parsed.entries.length < Number(CFG.entriesPerPage || 10)) break;
    if (totalEntries && page * Number(CFG.entriesPerPage || 10) >= totalEntries) break;
    page++;
  }

  const hasLaterPages = totalEntries > lastScannedPage * Number(CFG.entriesPerPage || 10);
  const continuationPage = hasLaterPages ? lastScannedPage + 1 : 1;
  const continuationUrl = buildNicePageUrl(topicUrl, continuationPage);
  return {
    found: true,
    topicTitle: parsed.title || candidate.title,
    topicId: candidate.id,
    topicUrl,
    reviews: selected.slice(0, target),
    totalEntries,
    displayedEntries: Math.min(selected.length, target),
    remainingEntries: Math.max(0, totalEntries - Math.min(selected.length, target)),
    continuationUrl,
    matchedBy,
    lastScannedPage,
    targetEntries: target
  };
}

async function readCache(env, movieId) {
  if (!env?.DB) return null;
  try {
    const row = await env.DB.prepare("SELECT payload_json, fetched_at, expires_at FROM eksi_review_cache WHERE movie_id = ?").bind(String(movieId)).first();
    if (!row?.payload_json) return null;
    const payload = JSON.parse(row.payload_json);
    return { payload, fetchedAt: Number(row.fetched_at || 0), expiresAt: Number(row.expires_at || 0), fresh: Number(row.expires_at || 0) > Math.floor(Date.now() / 1000) };
  } catch (error) {
    console.warn("[eksi] cache read:", error.message);
    return null;
  }
}

async function writeCache(env, movieId, payload) {
  if (!env?.DB) return;
  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(`INSERT INTO eksi_review_cache(movie_id, payload_json, fetched_at, expires_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(movie_id) DO UPDATE SET
      payload_json=excluded.payload_json, fetched_at=excluded.fetched_at, expires_at=excluded.expires_at`)
      .bind(String(movieId), JSON.stringify(payload), now, now + Number(CFG.cacheTtlSeconds || 1209600)).run();
  } catch (error) { console.warn("[eksi] cache write:", error.message); }
}

export async function getEksiReviews(env, movieId, movie, signal) {
  if (!CFG.enabled) return { enabled: false, found: false, reviews: [] };
  const key = String(movieId || "");
  if (!key) throw new Error("Film kimliği gerekli.");
  const cached = await readCache(env, key);
  if (cached?.fresh) return { ...cached.payload, cached: true, fetchedAt: cached.fetchedAt };
  if (inFlight.has(key)) return inFlight.get(key);
  const task = (async () => {
    const controller = new AbortController();
    const maxRunMs = Math.max(10000, Number(CFG.maxExecutionMs || 45000));
    const timer = setTimeout(() => controller.abort(new Error("Ekşi Sözlük taraması için ayrılan süre doldu.")), maxRunMs);
    const abortExternal = () => controller.abort(signal.reason || new Error("İstek iptal edildi."));
    if (signal) {
      if (signal.aborted) abortExternal();
      else signal.addEventListener("abort", abortExternal, { once: true });
    }
    try {
      const payload = await scrapeMovie(movie || {}, controller.signal);
      await writeCache(env, key, payload);
      return { ...payload, cached: false, fetchedAt: Math.floor(Date.now() / 1000) };
    } catch (error) {
      if (cached?.payload) return { ...cached.payload, cached: true, stale: true, fetchedAt: cached.fetchedAt, warning: "Ekşi Sözlük'e erişilemedi; önbellekteki sonuçlar gösteriliyor." };
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", abortExternal);
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, task);
  return task;
}

export const _eksiInternals = { parseCountLabel, extractTotalCount, parseTopicCandidates, scoreTopic, parseEntryItem, qualifies, normalTitle, topicCoreTitle };
