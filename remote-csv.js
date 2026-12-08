import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import { createHash } from "node:crypto";
import SETTINGS from "./settings.js";

const MAX_REDIRECTS = Number(SETTINGS.csvImport?.remote?.maxRedirects || 4);
function hfToken(env) {
  const key = String(SETTINGS.csvImport?.remote?.huggingFaceTokenEnv || "HF_TOKEN");
  return String(env?.[key] || "").trim();
}
const nowMs = () => Date.now();

function ipv4Private(address) {
  const p = address.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a,b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && p[2] === 100) || (a === 203 && b === 0 && p[2] === 113) || a >= 224;
}
function ipv6Private(address) {
  const value = address.toLowerCase().split("%")[0];
  const mapped = value.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]);
  if (value === "::" || value === "::1") return true;
  const first = Number.parseInt(value.split(":")[0] || "0", 16);
  // Only global-unicast 2000::/3 is accepted; ULA, link-local, multicast,
  // NAT64, discard-only and other non-global ranges are rejected.
  if (!Number.isFinite(first) || (first & 0xe000) !== 0x2000) return true;
  if (first === 0x2002 || first === 0x3fff) return true; // 6to4 and documentation
  if (/^2001:(?:0|db8|10|20)(?::|$)/.test(value)) return true; // Teredo, documentation, ORCHID
  return false;
}
export function assertPublicAddress(address) {
  const family = isIP(address);
  if (!family || (family === 4 ? ipv4Private(address) : ipv6Private(address))) {
    throw new Error("Uzak CSV adresi genel erişime açık bir sunucuya işaret etmiyor.");
  }
}
async function resolvePublicHost(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Yerel veya özel ağ adresleri kabul edilmez.");
  }
  const literalFamily = isIP(host);
  if (literalFamily) { assertPublicAddress(host); return [{ address: host, family: literalFamily }]; }
  let records;
  try { records = await lookup(host, { all: true, verbatim: true }); }
  catch { throw new Error("Uzak sunucu adresi çözümlenemedi."); }
  if (!records?.length) throw new Error("Uzak sunucu adresi çözümlenemedi.");
  for (const record of records) assertPublicAddress(record.address);
  return records;
}
export function normalizeRemoteUrl(input) {
  const raw = typeof input === "string" ? input.trim() : "";
  let url;
  try { if (!raw) throw new Error("empty"); url = new URL(raw); } catch { throw new Error("Geçerli bir CSV URL adresi girin. HTTPS ile başlayan tam CSV bağlantısını kontrol edin."); }
  if (url.protocol !== String(SETTINGS.csvImport?.remote?.allowedProtocol || "https:")) throw new Error("Uzak CSV aktarımında yalnızca HTTPS adresleri kabul edilir.");
  if (url.username || url.password) throw new Error("URL içine kullanıcı adı veya parola yazmayın; kimlik doğrulamayı ayrı alana girin.");
  if (url.hash) url.hash = "";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new Error("Yerel veya özel ağ adresleri kabul edilmez.");
  if (isIP(host)) assertPublicAddress(host);
  if (url.hostname.toLowerCase() === "huggingface.co") {
    url.pathname = url.pathname.replace(/\/blob\//, "/resolve/");
  }
  return url;
}
export function authHeaders(env, url, auth = {}, includeHfToken = false) {
  const headers = { Accept: "text/csv,application/csv,application/octet-stream,*/*", "Accept-Encoding": "identity", "User-Agent": "Disfilm-CSV-Importer/1.0" };
  const host = url.hostname.toLowerCase();
  if (host === "huggingface.co" || host.endsWith(".huggingface.co")) {
    const suppliedToken = String(auth.hfToken || auth.token || "").trim();
    const token = includeHfToken ? hfToken(env) : suppliedToken;
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }
  const mode = String(auth.mode || "none").toLowerCase();
  if (mode === "basic") {
    const username = String(auth.username || ""), password = String(auth.password || "");
    if (!username || !password) throw new Error("Basic Auth için kullanıcı adı ve parola gerekli.");
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  } else if (mode === "bearer") {
    const token = String(auth.token || "");
    if (!token) throw new Error("Bearer Auth için token gerekli.");
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}
function headerValue(headers, name) {
  const value = headers[String(name).toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}
async function pinnedRequest(url, method, headers, rangeHeader = null, extraHeaders = {}) {
  const addresses = await resolvePublicHost(url.hostname);
  const selected = addresses[0];
  return await new Promise((resolve, reject) => {
    const requestHeaders = { ...headers, ...extraHeaders, ...(rangeHeader ? { Range: rangeHeader } : {}) };
    const req = httpsRequest(url, {
      method,
      headers: requestHeaders,
      servername: isIP(url.hostname.replace(/^\[|\]$/g, "")) ? undefined : url.hostname,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address: selected.address, family: selected.family }]);
        else callback(null, selected.address, selected.family);
      },
      timeout: Number(SETTINGS.csvImport?.remote?.requestTimeoutMs || 20000)
    }, response => {
      const chunks = [];
      let size = 0;
      const max = Number(SETTINGS.csvImport?.remote?.maxRangeBytes || 1048576) + 65536;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > max) { req.destroy(new Error("Uzak CSV yanıt parçası izin verilen boyutu aşıyor.")); return; }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode || 0, headers: response.headers, body: Buffer.concat(chunks), url }));
    });
    req.on("timeout", () => req.destroy(new Error("Uzak CSV sunucusu zaman aşımına uğradı.")));
    req.on("error", reject);
    req.end();
  });
}
async function requestFollowingRedirects(inputUrl, method, headers, rangeHeader = null, extraHeaders = {}) {
  let url = new URL(inputUrl.href);
  let requestHeaders = { ...headers };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await resolvePublicHost(url.hostname);
    const result = await pinnedRequest(url, method, requestHeaders, rangeHeader, extraHeaders);
    if (![301,302,303,307,308].includes(result.status)) return result;
    const location = headerValue(result.headers, "location");
    if (!location || hop === MAX_REDIRECTS) throw new Error("Uzak sunucu yönlendirme zinciri geçersiz veya fazla uzun.");
    const next = new URL(location, url);
    if (next.protocol !== "https:" || next.username || next.password) throw new Error("Uzak sunucu güvenli olmayan bir adrese yönlendirdi.");
    await resolvePublicHost(next.hostname);
    if (next.origin !== url.origin) {
      const { Authorization, authorization, ...safeHeaders } = requestHeaders;
      requestHeaders = safeHeaders; // kimlik bilgileri başka origin'e taşınmaz
    }
    url = next;
  }
  throw new Error("Uzak sunucuya erişilemedi.");
}
function remoteIdentity(url) { return createHash("sha256").update(url.href).digest("hex"); }
function fileNameFromUrl(url) {
  let name;
  try { name = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "remote.csv"); }
  catch { name = "remote.csv"; }
  return name.toLowerCase().endsWith(".csv") ? name.slice(0, 255) : `${name.slice(0, 250)}.csv`;
}
function validateMetadata(headers, status, fallbackSize = null) {
  if (status === 401 || status === 403) throw new Error("Uzak sunucu erişimi reddetti. Hugging Face için girdiğiniz token veya Vercel HF_TOKEN secret'ını; diğer sunucularda kimlik doğrulamayı kontrol edin.");
  if (status < 200 || status >= 300) throw new Error(`Uzak CSV sunucusu HTTP ${status} yanıtı verdi.`);
  const size = Number(fallbackSize ?? headerValue(headers, "content-length"));
  const maxSize = Number(SETTINGS.csvImport?.remote?.maxFileBytes || 2147483648);
  if (!Number.isSafeInteger(size) || size < 1) throw new Error("Uzak CSV dosyasının boyutu sunucu tarafından bildirilmiyor.");
  if (size > maxSize) throw new Error(`Uzak CSV dosyası izin verilen ${Math.floor(maxSize / 1024 / 1024)} MB sınırını aşıyor.`);
  const etag = String(headerValue(headers, "etag") || "").trim();
  const lastModified = String(headerValue(headers, "last-modified") || "").trim();
  if (!(etag && !etag.startsWith("W/")) && !lastModified) throw new Error("Uzak sunucu güçlü ETag veya Last-Modified sürüm bilgisi vermiyor; güvenli devam desteği için bu bilgiler gerekli.");
  const version = etag && !etag.startsWith("W/") ? etag : lastModified;
  return { size, etag: etag || null, lastModified: lastModified || null, version };
}
async function requestRemote(env, url, method, auth = {}, rangeHeader = null, extraHeaders = {}) {
  const isHF = url.hostname.toLowerCase() === "huggingface.co" || url.hostname.toLowerCase().endsWith(".huggingface.co");
  let result = await requestFollowingRedirects(url, method, authHeaders(env, url, auth, false), rangeHeader, extraHeaders);
  if (isHF && [401, 403, 404].includes(result.status) && hfToken(env)) {
    result = await requestFollowingRedirects(url, method, authHeaders(env, url, auth, true), rangeHeader, extraHeaders);
  }
  return result;
}
function rangeTotal(headers) {
  const value = String(headerValue(headers, "content-range") || "");
  const match = value.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  return match ? Number(match[1]) : null;
}
function remoteUrlFromBody(body) {
  const value = body?.url ?? body?.remoteUrl ?? body?.remote_url ?? body?.csvUrl ?? body?.csv_url;
  if (typeof value !== "string" || !value.trim()) throw new Error("Geçerli bir CSV URL adresi girin. URL alanı sunucuya ulaşmadı veya boş.");
  return value.trim();
}
export async function inspectRemoteCsv(env, body) {
  const url = normalizeRemoteUrl(remoteUrlFromBody(body));
  const auth = body?.auth || {};
  let result = await requestRemote(env, url, "HEAD", auth);
  if (result.status === 401 || result.status === 403) validateMetadata({}, result.status);
  if (result.status === 404 && (url.hostname.toLowerCase() === "huggingface.co" || url.hostname.toLowerCase().endsWith(".huggingface.co"))) {
    const hasToken = !!String(auth.hfToken || auth.token || "").trim() || !!hfToken(env);
    throw new Error(hasToken ? "Hugging Face HTTP 404: depo/dosya yolunu veya token erişim yetkisini kontrol edin." : `Hugging Face HTTP 404: depo/dosya yolunu kontrol edin; depo private ise bu ekrandan HF token girin veya Vercel ${SETTINGS.csvImport?.remote?.huggingFaceTokenEnv || "HF_TOKEN"} secret'ı tanımlayın.`);
  }
  let fallbackSize = null;
  if (result.status === 405 || result.status === 501 || !headerValue(result.headers, "content-length")) {
    result = await requestRemote(env, url, "GET", auth, "bytes=0-0");
    if (result.status !== 206) throw new Error("Uzak sunucu byte-range isteğini desteklemiyor; güvenli parça aktarımı yapılamaz.");
    fallbackSize = rangeTotal(result.headers);
  }
  const metadata = validateMetadata(result.headers, result.status, fallbackSize);
  const probe = await requestRemote(env, url, "GET", auth, "bytes=0-0");
  const probeTotal = rangeTotal(probe.headers);
  const rangeSupported = probe.status === 206 && /^bytes\s+0-0\//i.test(String(headerValue(probe.headers, "content-range") || "")) && probeTotal === metadata.size;
  if (!rangeSupported) throw new Error("Uzak sunucu HTTP Range desteği vermiyor; kaldığı yerden güvenli aktarım yapılamaz.");
  return { ok: true, identity: remoteIdentity(url), fileName: fileNameFromUrl(url), ...metadata, rangeSupported: true, maxRangeBytes: Number(SETTINGS.csvImport?.remote?.maxRangeBytes || 1048576) };
}
export async function fetchRemoteCsvRangeBytes(env, body) {
  const url = normalizeRemoteUrl(remoteUrlFromBody(body));
  const identity = remoteIdentity(url);
  if (String(body?.identity || "") !== identity) throw new Error("Uzak CSV URL kimliği değişti; aktarımı yeniden inceleyin.");
  const start = Number(body?.start), end = Number(body?.end), size = Number(body?.size);
  const maxRange = Number(SETTINGS.csvImport?.remote?.maxRangeBytes || 1048576);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(size) || start < 0 || end < start || end >= size || end - start + 1 > maxRange) throw new Error("Uzak CSV byte aralığı geçersiz.");
  const auth = body?.auth || {};
  const ifRange = String(body.version || "");
  if (!ifRange) throw new Error("Uzak CSV sürüm doğrulayıcısı eksik.");
  const result = await requestRemote(env, url, "GET", auth, `bytes=${start}-${end}`, { "If-Range": ifRange });
  if (result.status === 200) throw new Error("Uzak CSV dosyası aktarım sırasında değişti (If-Range doğrulaması başarısız). Eski imleç geçersiz; dosyayı yeniden inceleyin.");
  if (result.status === 401 || result.status === 403) validateMetadata({}, result.status);
  if (result.status !== 206) throw new Error("Uzak CSV sunucusu istenen byte aralığını döndürmedi.");
  const contentRange = String(headerValue(result.headers, "content-range") || "");
  const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match || Number(match[1]) !== start || Number(match[2]) !== end || Number(match[3]) !== size || result.body.length !== end - start + 1) throw new Error("Uzak CSV Content-Range doğrulaması başarısız.");
  const responseEtag = String(headerValue(result.headers, "etag") || "").trim();
  const responseModified = String(headerValue(result.headers, "last-modified") || "").trim();
  if (ifRange.startsWith('"') || ifRange.startsWith("W/")) {
    if (responseEtag && responseEtag !== ifRange) throw new Error("Uzak CSV ETag değişti; eski aktarım imleci geçersiz.");
  } else if (responseModified && responseModified !== ifRange) {
    throw new Error("Uzak CSV Last-Modified bilgisi değişti; eski aktarım imleci geçersiz.");
  }
  return { ok: true, start, end: start + result.body.length - 1, size, bytes: result.body, etag: responseEtag || null, lastModified: responseModified || null, version: ifRange };
}


export async function fetchRemoteCsvRange(env, body) {
  const result = await fetchRemoteCsvRangeBytes(env, body);
  return { ...result, bytes: undefined, dataBase64: result.bytes.toString("base64") };
}

function parseCsvRecord(record) {
  const cells = []; let field = "", quoted = false;
  for (let i = 0; i < record.length; i++) {
    const c = record[i];
    if (quoted) {
      if (c === '"' && record[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") { cells.push(field); field = ""; }
    else field += c;
  }
  if (quoted) throw new Error("CSV içinde kapanmamış çift tırnak var.");
  cells.push(field);
  return cells;
}

export function splitRemoteCsvRecords(input, eof = false) {
  const text = String(input || "");
  const records = []; let quoted = false, fieldStart = true, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { i++; continue; }
      if (c === '"') {
        if (i === text.length - 1 && !eof) break;
        quoted = false; fieldStart = false;
      }
    } else if (c === '"' && fieldStart) {
      if (i === text.length - 1 && !eof) break;
      quoted = true; fieldStart = false;
    } else if (c === ",") {
      fieldStart = true;
    } else if ((c === "\n" || c === "\r") && !quoted) {
      records.push(text.slice(start, i));
      if (c === "\r" && text[i + 1] === "\n") i++;
      start = i + 1; fieldStart = true;
    } else {
      fieldStart = false;
    }
  }
  let remainder = text.slice(start);
  if (eof) {
    if (quoted) throw new Error("CSV içinde kapanmamış çift tırnak var.");
    if (remainder.trim() !== "") records.push(remainder);
    remainder = "";
  }
  const parsedRecords = records.filter(record => record.trim() !== "").map(parseCsvRecord)
    .filter(cells => cells.some(value => String(value).trim() !== ""));
  return { records: parsedRecords, remainder };
}

export async function inspectRemoteCsvHeaders(env, body) {
  const metadata = await inspectRemoteCsv(env, body);
  const end = Math.min(metadata.size - 1, metadata.maxRangeBytes - 1);
  const range = await fetchRemoteCsvRangeBytes(env, { ...body, identity: metadata.identity, version: metadata.version, size: metadata.size, start: 0, end });
  const decoded = range.bytes.toString("utf8").replace(/^\uFEFF/, "");
  const parsed = splitRemoteCsvRecords(decoded, end + 1 >= metadata.size);
  if (!parsed.records.length) throw new Error("Uzak CSV başlık satırı ilk aktarım aralığında tamamlanamadı.");
  return { ...metadata, headers: parsed.records[0].map((value, index) => String(value || "").trim().replace(/^\uFEFF/, "") || `column_${index + 1}`) };
}
