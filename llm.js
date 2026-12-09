// llm.js — Gemini + Groq çağrıları, model zincirleri, failover ve prompt şablonları.
// Faz 7 Aşama A: Gemini %60 + Groq %40 ayrı süre bütçesi, Groq için minimum 1 deneme payı
// Faz 8 Phase B-2: in-flight lock + exponential backoff + token logging + RPM soft check
import SETTINGS from "./settings.js";
import { loadDeadKeys, isKeyDeadForModel, isProviderModelDead, markDeadKey, logLlmCall, getDailyModelCalls, safeJSON, checkLlmRpm, acquireInFlightLock, simpleHash } from "./db.js";

export const GEMINI_MODEL_CHAIN = [...SETTINGS.llm.gemini.modelChain];
export const GEMINI_MODEL_DEFAULT = SETTINGS.llm.gemini.defaultModel;
export const GROQ_MODEL_CHAIN = [...SETTINGS.llm.groq.modelChain];
export const CLOUDFLARE_MODEL_CHAIN = [...SETTINGS.llm.cloudflare.modelChain];
export const GROQ_MODEL_DEFAULT = SETTINGS.llm.groq.defaultModel;
const GROQ_BASE = SETTINGS.integrations.groqBaseUrl;
const GOOGLE_INTERACTIONS = `${SETTINGS.integrations.geminiBaseUrl}/interactions`;
const GOOGLE_GENERATE = `${SETTINGS.integrations.geminiBaseUrl}/models`;
const GROQ_TPM_BUDGET = SETTINGS.llm.groq.tpmBudget;
const LLM_DEADLINE_MS = SETTINGS.llm.deadlineMs;
const GEMINI_BUDGET_RATIO = SETTINGS.llm.geminiBudgetRatio;
const CLOUDFLARE_BUDGET_RATIO = SETTINGS.llm.cloudflareBudgetRatio;

function makeAbortError(message = "İstemci isteği iptal etti.") {
  try { return new DOMException(message, "AbortError"); }
  catch { const error = new Error(message); error.name = "AbortError"; return error; }
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw makeAbortError();
}

// === FAZ 8 B-2: RPM soft check cache (5s TTL) ===
const _rpmCheckCache = new Map();
function _getRpmCheckCached(env, provider, model, keyIndex, limit) {
  const cacheKey = `${provider}|${model}|${keyIndex}`;
  const nowMs = Date.now();
  const cached = _rpmCheckCache.get(cacheKey);
  if (cached && nowMs - cached.ts < SETTINGS.llm.rpmSoftCheckCacheTtlMs) return cached.promise;
  const promise = checkLlmRpm(env, provider, model, keyIndex, limit).catch(() => ({ ok: true, count: 0 }));
  _rpmCheckCache.set(cacheKey, { ts: nowMs, promise });
  return promise;
}

// === FAZ 8 B-2: Exponential backoff (retriable hatalar için) ===
function backoffMs(attempt, errorClass) {
  if (errorClass === "ratelimit-minute" || errorClass === "ratelimit" || errorClass === "ratelimit-daily") return 0;
  if (errorClass === "invalid" || errorClass === "invalid-param") return 0;
  return Math.min(SETTINGS.llm.retry.maxDelayMs, SETTINGS.llm.retry.baseDelayMs * attempt);
}
async function sleep(ms) {
  if (!ms || ms <= 0) return;
  return new Promise(r => setTimeout(r, ms));
}

let geminiRR = 0;
let groqRR = 0;
const geminiCallLog = new Map();
const promptCache = { stage1: { ts: 0, template: null }, stage2: { ts: 0, template: null } };

const DEFAULT_STAGE1 = [
  "Sen bir film sınıflandırma uzmanısın. Yalnızca verilen bilgilerden hareket et; emin değilsen unknown de, uydurma.",
  "",
  "ARANAN FİLM:",
  "{{FILTER_SENTENCE}}",
  "",
  "FİLTRE BAĞLAMLARI:",
  "{{FILTER_CONTEXT}}",
  "",
  "KARAR KURALI:",
  "- Film tanıma AÇIKÇA uymuyorsa no.",
  "- Film tanıma AÇIKÇA uyuyorsa yes.",
  "- Kısmen uyuyor ama emin değilsen unknown — bu durumda no DEME.",
  "",
  "Filmler:",
  "{{MOVIES}}",
  "",
  "Yanıt YALNIZCA geçerli JSON: [{'id': <film_id>, 'match': 'yes'|'no'|'unknown', 'reason': '<max 12 kelime>'}]"
].join("\n");
const DEFAULT_STAGE2 = [
  "Sen bir film veri uzmanısın. Aşağıdaki filmler hakkında veri doldur.",
  "Yalnızca kanıtlanabilir bilgiyi yaz; bilmiyorsan null bırak.",
  "",
  "Filmler:",
  "{{MOVIES}}",
  "",
  "Doldurulacak alanlar:",
  "{{RULES}}",
  "",
  "Yanıt YALNIZCA geçerli JSON: [{'id': <film_id>, '<alan>': <değer>}]"
].join("\n");

function geminiMinGapMs(model) { return /lite/i.test(model) ? SETTINGS.llm.gemini.liteMinGapMs : SETTINGS.llm.gemini.standardMinGapMs; }
function geminiTryAcquire(model, keyIndex) {
  const k = `${model}|${keyIndex}`;
  const now = Date.now();
  const last = geminiCallLog.get(k) || 0;
  if (now - last < geminiMinGapMs(model)) return false;
  geminiCallLog.set(k, now);
  return true;
}
function estimateTokens(text) { return Math.ceil(String(text || "").length / 4); }
function normalizeModelName(m) { return String(m || "").trim().toLowerCase().replace(/^models\//, ""); }
function rotateKeys(keys, counter) {
  if (keys.length <= 1) return keys;
  const i = counter % keys.length;
  return [...keys.slice(i), ...keys.slice(0, i)];
}
export function buildGroqChain(env) {
  const seen = new Set(), chain = [];
  const push = (m) => { const n = normalizeModelName(m); if (!n || seen.has(n)) return; seen.add(n); chain.push(n); };
  push(env.GROQ_MODEL);
  for (const m of GROQ_MODEL_CHAIN) push(m);
  return chain;
}
export function buildGeminiChain(env) {
  const seen = new Set(), chain = [];
  const push = (m) => { const n = normalizeModelName(m); if (!n || seen.has(n)) return; seen.add(n); chain.push(n); };
  push(env.GEMINI_MODEL);
  for (const m of GEMINI_MODEL_CHAIN) push(m);
  return chain;
}
export function buildCloudflareChain(env) {
  const seen = new Set(), chain = [];
  const push = (m) => { const n = String(m || "").trim(); if (!n || seen.has(n)) return; seen.add(n); chain.push(n); };
  push(env.CLOUDFLARE_AI_MODEL);
  for (const m of CLOUDFLARE_MODEL_CHAIN) push(m);
  return chain;
}
function orderGeminiModels(chain) {
  const lite = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"];
  const flash = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"];
  const seen = new Set(), result = [];
  for (const m of [...lite, ...flash]) if (chain.includes(m) && !seen.has(m)) { seen.add(m); result.push(m); }
  for (const m of chain) if (!seen.has(m)) { seen.add(m); result.push(m); }
  return result;
}
function orderGroqModels(chain, promptLen) {
  const short = promptLen < SETTINGS.llm.groq.shortPromptThresholdChars;
  const first = short ? ["openai/gpt-oss-20b"] : ["openai/gpt-oss-120b"];
  const second = short ? ["openai/gpt-oss-120b"] : ["openai/gpt-oss-20b"];
  const seen = new Set(), result = [];
  for (const m of [...first, ...second]) if (chain.includes(m) && !seen.has(m)) { seen.add(m); result.push(m); }
  for (const m of chain) if (!seen.has(m)) { seen.add(m); result.push(m); }
  return result;
}
function geminiRpmLimit(model) { return /lite/i.test(model) ? 15 : 5; }
function classifyError(msg) {
  if (/HTTP 40[13]|invalid.?key|forbidden|unauthor/i.test(msg)) return { type: "invalid", cooldown: 3600, modelWide: false };
  if (/HTTP 429|rate.?limit|quota|exceeded/i.test(msg)) {
    if (/per day|daily|RPD|requests per day/i.test(msg)) return { type: "ratelimit-daily", cooldown: null, modelWide: false };
    if (/per minute|RPM|requests per minute/i.test(msg)) return { type: "ratelimit-minute", cooldown: 60, modelWide: false };
    return { type: "ratelimit", cooldown: null, modelWide: false };
  }
  if (/HTTP 400|invalid_argument|unknown parameter/i.test(msg)) return { type: "invalid-param", cooldown: 300, modelWide: true };
  if (/HTTP 503|service_unavailable|high demand/i.test(msg)) return { type: "model_down", cooldown: 300, modelWide: true };
  if (/aborted due to timeout|timed? ?out|network|fetch failed|socket/i.test(msg)) return { type: "network", cooldown: 60, modelWide: false };
  return { type: "unknown", cooldown: 120, modelWide: false };
}
function extractGeminiText(data) {
  if (typeof data?.output_text === "string") return data.output_text;
  if (typeof data?.text === "string") return data.text;
  const cand = data?.candidates?.[0];
  if (cand) {
    const parts = cand?.content?.parts || [];
    const texts = parts.map(p => typeof p?.text === "string" ? p.text : "").filter(Boolean);
    if (texts.length) return texts.join("\n");
  }
  const outputs = data?.outputs || data?.output || [];
  const list = Array.isArray(outputs) ? outputs : [outputs];
  const texts = [];
  const walk = (obj, depth = 0) => {
    if (!obj || depth > 6) return;
    if (typeof obj === "string") { if (obj) texts.push(obj); return; }
    if (Array.isArray(obj)) { for (const x of obj) walk(x, depth + 1); return; }
    if (typeof obj === "object") {
      for (const k of ["text", "content", "output", "parts", "result", "response", "value", "message"]) {
        if (obj[k] !== undefined) walk(obj[k], depth + 1);
      }
    }
  };
  for (const o of list) walk(o);
  const steps = data?.steps;
  if (Array.isArray(steps)) for (const s of steps) walk(s);
  return texts.length ? texts.join("\n") : "";
}
function extractGeminiUsage(data) {
  const meta = data?.usageMetadata || data?.usage || null;
  if (!meta) return { promptTokens: null, outputTokens: null };
  const pt = meta.promptTokenCount ?? meta.prompt_tokens ?? null;
  const ot = meta.candidatesTokenCount ?? meta.totalTokenCount ?? meta.output_tokens ?? meta.completion_tokens ?? null;
  return { promptTokens: pt, outputTokens: ot };
}
async function fetchJSON(url, options = {}, label = "Uzak servis", timeoutMs = 18000, outerSignal) {
  const signals = [];
  if (outerSignal) signals.push(outerSignal);
  if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
  let signal;
  if (signals.length === 0) signal = undefined;
  else if (signals.length === 1) signal = signals[0];
  else signal = AbortSignal.any ? AbortSignal.any(signals) : (() => {
    const ac = new AbortController();
    for (const s of signals) {
      if (s.aborted) { ac.abort(); break; }
      s.addEventListener("abort", () => ac.abort(), { once: true });
    }
    return ac.signal;
  })();
  const res = await fetch(url, { ...options, signal });
  const body = await res.text();
  const data = safeJSON(body, null);
  if (!res.ok) {
    const err = new Error(`${label}: HTTP ${res.status} ${body.slice(0, 300)}`);
    err.status = res.status;
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") || 0);
      err.retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : 60000;
    }
    throw err;
  }
  if (!data) throw new Error(`${label}: JSON yanıtı alınamadı`);
  return data;
}
async function callGeminiInteractions(env, key, model, prompt, outerSignal) {
  const data = await fetchJSON(GOOGLE_INTERACTIONS, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ model, input: prompt })
  }, `Gemini Interactions ${model}`, 20000, outerSignal);
  const text = extractGeminiText(data);
  if (!text) throw new Error(`Gemini Interactions ${model} yanıtında metin yok.`);
  const usage = extractGeminiUsage(data);
  return { text, ...usage };
}
async function callGeminiGenerate(env, key, model, prompt, outerSignal) {
  const url = `${GOOGLE_GENERATE}/${encodeURIComponent(model)}:generateContent`;
  const data = await fetchJSON(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
  }, `Gemini generateContent ${model}`, 20000, outerSignal);
  const text = extractGeminiText(data);
  if (!text) throw new Error(`Gemini generateContent ${model} yanıtında metin yok.`);
  const usage = extractGeminiUsage(data);
  return { text, ...usage };
}
async function callGeminiStreamGenerate(env, key, model, prompt, outerSignal) {
  // StreamGenerateContent tüm Gemini model zincirinde genel yedek yöntemdir.
  // Bir model/yöntem çifti sağlayıcı tarafından desteklenmiyorsa HTTP hatası
  // üst seviyedeki model/yöntem fallback döngüsüne bırakılır.
  const url = `${GOOGLE_GENERATE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const signals = [outerSignal, AbortSignal.timeout(SETTINGS.llm.gemini.streamTimeoutMs)].filter(Boolean);
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    signal
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    const error = new Error(`Gemini streamGenerateContent ${model}: HTTP ${res.status} ${body}`);
    error.status = res.status;
    if (res.status === 429) error.retryAfterMs = Number(res.headers.get("retry-after") || 60) * 1000;
    throw error;
  }
  if (!res.body) throw new Error(`Gemini streamGenerateContent ${model}: boş stream gövdesi.`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", text = "", finishReason = null, usage = null, modelVersion = null;
  const consume = (raw) => {
    const payload = raw.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
    if (!payload || payload === "[DONE]") return;
    const data = safeJSON(payload, null);
    if (!data) throw new Error("Gemini streamGenerateContent: geçersiz SSE JSON olayı.");
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    for (const candidate of candidates) {
      const parts = candidate?.content?.parts || [];
      for (const part of parts) if (typeof part?.text === "string") text += part.text;
      if (candidate?.finishReason) finishReason = candidate.finishReason;
    }
    if (data.usageMetadata) usage = data.usageMetadata;
    if (data.modelVersion) modelVersion = data.modelVersion;
    if (data.error) throw new Error(data.error.message || "Gemini stream sağlayıcı hatası.");
  };
  try {
    while (true) {
      throwIfAborted(outerSignal);
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        consume(event);
      }
      if (done) break;
    }
    if (buffer.trim()) consume(buffer);
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (!text.trim()) throw new Error(`Gemini streamGenerateContent ${model}: metin içermeyen yanıt.`);
  if (finishReason !== "STOP") throw new Error(`Gemini streamGenerateContent ${model}: tamamlanmamış yanıt (finishReason=${finishReason || "missing"}).`);
  return {
    text,
    promptTokens: usage?.promptTokenCount ?? null,
    outputTokens: usage?.candidatesTokenCount ?? null,
    modelVersion,
    finishReason
  };
}

// Yönetici anahtar testi. Üretimdeki model önceliklerini izler ve model
// kaynaklı hataları anahtar hatası gibi raporlamamak için yedek modelleri dener.
// Veritabanına yazmaz; anahtar veya ham sağlayıcı yanıtı döndürmez.
export async function testGeminiApiKey(env, key, model, signal) {
  const startedAt = Date.now();
  const testEnv = { ...env, GEMINI_MODEL: model || env.GEMINI_MODEL };
  const models = orderGeminiModels(buildGeminiChain(testEnv));
  const failures = [];
  for (const candidate of models) {
    throwIfAborted(signal);
    try {
      const result = await callGeminiModel(testEnv, key, candidate, "Reply with exactly: OK", signal);
      if (!String(result?.text || "").trim()) throw new Error("Gemini boş yanıt döndürdü.");
      return { ok: true, latencyMs: Date.now() - startedAt, model: candidate, modelsTried: [...failures.map(x => x.model), candidate] };
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") {
        error.modelsTried = [...failures.map(x => x.model), candidate];
        throw error;
      }
      failures.push({ model: candidate, status: Number(error?.status) || null, message: String(error?.message || error).slice(0, 180) });
    }
  }
  const last = failures[failures.length - 1];
  const error = new Error(last?.message || "Gemini modellerinin hiçbiri yanıt vermedi.");
  error.status = last?.status || null;
  error.modelsTried = failures.map(x => x.model);
  error.modelFailures = failures.map(({ model: name, status }) => ({ model: name, status }));
  throw error;
}

export async function testGroqApiKey(env, key, model, signal) {
  const startedAt = Date.now();
  const testPrompt = 'Return a JSON object with the single property "ok" set to true.';
  const testEnv = { ...env, GROQ_MODEL: model || env.GROQ_MODEL };
  const models = orderGroqModels(buildGroqChain(testEnv), estimateTokens(testPrompt));
  const failures = [];
  for (const candidate of models) {
    throwIfAborted(signal);
    try {
      // GPT-OSS reasoning modelleri için 8 token yetersiz olabilir; 128 token,
      // üretimde kullanılan JSON yanıt biçimini korurken testin erken kesilmesini önler.
      const result = await callGroq(testEnv, key, candidate, testPrompt, 128, false, signal);
      if (!String(result?.text || "").trim()) throw new Error("Groq boş yanıt döndürdü.");
      return { ok: true, latencyMs: Date.now() - startedAt, model: candidate, modelsTried: [...failures.map(x => x.model), candidate] };
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") {
        error.modelsTried = [...failures.map(x => x.model), candidate];
        throw error;
      }
      failures.push({ model: candidate, status: Number(error?.status) || null, message: String(error?.message || error).slice(0, 180) });
    }
  }
  const last = failures[failures.length - 1];
  const error = new Error(last?.message || "Groq modellerinin hiçbiri yanıt vermedi.");
  error.status = last?.status || null;
  error.modelsTried = failures.map(x => x.model);
  error.modelFailures = failures.map(({ model: name, status }) => ({ model: name, status }));
  throw error;
}

async function callGeminiModel(env, key, model, prompt, outerSignal) {
  const errors = [];
  try {
    return await callGeminiInteractions(env, key, model, prompt, outerSignal);
  } catch (e) {
    if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
    const msg = String(e.message || e);
    const cls = classifyError(msg);
    errors.push(`interactions: ${msg.slice(0, 150)}`);
    if (cls.type === "invalid" || cls.type === "model_down" || cls.type === "ratelimit") throw e;
  }
  throwIfAborted(outerSignal);
  try {
    return await callGeminiGenerate(env, key, model, prompt, outerSignal);
  } catch (e) {
    if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
    errors.push(`generateContent: ${String(e.message || e).slice(0, 150)}`);
  }
  throwIfAborted(outerSignal);
  try {
    return await callGeminiStreamGenerate(env, key, model, prompt, outerSignal);
  } catch (e) {
    if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
    errors.push(`streamGenerateContent: ${String(e.message || e).slice(0, 150)}`);
    throw new Error(errors.join(" | "));
  }
}
function utcDayKey() { return new Date().toISOString().slice(0, 10); }
function estimateCloudflareMilliNeurons(model, inputTokens, outputTokens) {
  const rates = SETTINGS.llm.cloudflare.neuronsPerMillionTokens[model];
  if (!rates) return null;
  const raw = (Math.max(0, inputTokens) * Number(rates.input || 0) + Math.max(0, outputTokens) * Number(rates.output || 0)) / 1000;
  return Math.max(1, Math.ceil(raw * Number(SETTINGS.llm.cloudflare.reservationSafetyFactor || 1.25)));
}
async function reserveCloudflareBudget(env, model, prompt, maxOutputTokens, priority = "normal") {
  if (!env.DB) return null;
  const day = utcDayKey();
  const inputTokens = estimateTokens(prompt);
  const reserve = estimateCloudflareMilliNeurons(model, inputTokens, maxOutputTokens);
  if (reserve == null) return null;
  const dailyLimit = Math.max(1, Number(SETTINGS.llm.cloudflare.dailyNeuronLimit || 10000));
  const priorityLimit = Number(SETTINGS.llm.cloudflare.priorityCeilings[priority] || SETTINGS.llm.cloudflare.priorityCeilings.normal || dailyLimit);
  const ceiling = Math.floor(Math.min(dailyLimit, priorityLimit) * 1000);
  if (reserve > ceiling) return null;
  const result = await env.DB.prepare(`
    INSERT INTO cloudflare_ai_daily_usage
      (day_utc, reserved_millineurons, consumed_millineurons, request_count, updated_at)
    VALUES (?, ?, 0, 0, ?)
    ON CONFLICT(day_utc) DO UPDATE SET
      reserved_millineurons = reserved_millineurons + excluded.reserved_millineurons,
      updated_at = excluded.updated_at
    WHERE consumed_millineurons + reserved_millineurons + excluded.reserved_millineurons <= ?
  `).bind(day, reserve, Math.floor(Date.now() / 1000), ceiling).run();
  if (Number(result?.meta?.changes || 0) < 1) return null;
  return { day, reserve, inputTokens };
}
async function settleCloudflareBudget(env, reservation, model, usage, success, fallbackOutputText = "") {
  if (!reservation || !env.DB) return;
  const rates = SETTINGS.llm.cloudflare.neuronsPerMillionTokens[model] || { input: 0, output: 0 };
  const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? reservation.inputTokens);
  const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? estimateTokens(fallbackOutputText));
  const actual = success
    ? Math.max(0, Math.ceil((inputTokens * Number(rates.input || 0) + outputTokens * Number(rates.output || 0)) / 1000))
    : 0;
  await env.DB.prepare(`
    UPDATE cloudflare_ai_daily_usage
    SET reserved_millineurons = MAX(0, reserved_millineurons - ?),
        consumed_millineurons = consumed_millineurons + ?,
        request_count = request_count + ?,
        updated_at = ?
    WHERE day_utc = ?
  `).bind(reservation.reserve, actual, success ? 1 : 0, Math.floor(Date.now() / 1000), reservation.day).run().catch(error => {
    console.warn("[cloudflare-ai-budget-settle]", error?.message || error);
  });
}
async function callCloudflareModel(env, model, prompt, maxOutputTokens, outerSignal, messages = null) {
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const token = String(env.CFWAI_API_KEY_1 || "").trim();
  const gateway = String(env.CLOUDFLARE_GATEWAY_ID || "").trim();
  if (!account || !token || !gateway) throw new Error("Cloudflare Workers AI yapılandırması eksik.");
  const url = `${SETTINGS.llm.cloudflare.baseUrl}/${encodeURIComponent(account)}/ai/v1/chat/completions`;
  const data = await fetchJSON(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "cf-aig-gateway-id": gateway,
      "cf-aig-metadata": JSON.stringify({ application: "disfilm", provider: "cloudflare-workers-ai", model, task: messages ? "vision" : "text" }),
      "cf-aig-collect-log-payload": SETTINGS.llm.cloudflare.gatewayLogPayload ? "true" : "false",
      "cf-aig-max-attempts": "1"
    },
    body: JSON.stringify({
      model,
      messages: messages || [{ role: "user", content: prompt }],
      temperature: 0.2,
      max_tokens: Math.max(1, Math.floor(Number(maxOutputTokens) || 800))
    })
  }, `Cloudflare Workers AI ${model}`, SETTINGS.llm.cloudflare.timeoutMs, outerSignal);
  const text = data?.choices?.[0]?.message?.content;
  const content = Array.isArray(text) ? text.map(part => part?.text || "").join("\\n") : String(text || "");
  if (!content.trim()) throw new Error(`Cloudflare Workers AI ${model} boş yanıt döndürdü.`);
  return {
    text: content,
    promptTokens: data?.usage?.prompt_tokens ?? null,
    outputTokens: data?.usage?.completion_tokens ?? null,
    usage: data?.usage || null
  };
}

export async function callCloudflareEmbedding(env, input, outerSignal, priority = "low") {
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const token = String(env.CFWAI_API_KEY_1 || "").trim();
  const gateway = String(env.CLOUDFLARE_GATEWAY_ID || "").trim();
  if (!account || !token || !gateway) throw new Error("Cloudflare Workers AI yapılandırması eksik.");
  const model = SETTINGS.llm.cloudflare.embeddingModel || "@cf/baai/bge-m3";
  const inputs = (Array.isArray(input) ? input : [input]).map(value => String(value ?? "").trim()).filter(Boolean);
  if (!inputs.length) return { embeddings: [], model, provider: "cloudflare", usage: null };
  const prompt = inputs.join("\n");
  const reservation = await reserveCloudflareBudget(env, model, prompt, 0, priority);
  if (!reservation) throw new Error("Cloudflare Workers AI Neuron bütçesinde embedding isteği için yeterli pay yok.");
  const started = Date.now();
  try {
    const data = await fetchJSON(`${SETTINGS.llm.cloudflare.baseUrl}/${encodeURIComponent(account)}/ai/v1/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "cf-aig-gateway-id": gateway,
        "cf-aig-metadata": JSON.stringify({ application: "disfilm", provider: "cloudflare-workers-ai", model, task: "embedding" }),
        "cf-aig-collect-log-payload": SETTINGS.llm.cloudflare.gatewayLogPayload ? "true" : "false",
        "cf-aig-max-attempts": "1"
      },
      body: JSON.stringify({ model, input: inputs })
    }, `Cloudflare Workers AI embedding ${model}`, SETTINGS.llm.cloudflare.timeoutMs, outerSignal);
    const vectors = (data?.data || data?.result?.data || []).map(item => item?.embedding).filter(Array.isArray);
    if (vectors.length !== inputs.length) throw new Error("Cloudflare Workers AI embedding yanıtındaki vektör sayısı giriş sayısıyla eşleşmiyor.");
    await settleCloudflareBudget(env, reservation, model, data?.usage || null, true);
    logLlmCall(env, "cloudflare", model, 1, true, Date.now() - started, null, {
      inputTokens: data?.usage?.prompt_tokens ?? estimateTokens(prompt),
      outputTokens: 0, wasFallback: false, fromCache: false, httpStatus: 200, retryCount: 0, method: "embeddings"
    });
    return { embeddings: vectors, model, provider: "cloudflare", usage: data?.usage || null };
  } catch (error) {
    await settleCloudflareBudget(env, reservation, model, null, false);
    throw error;
  }
}

export async function callCloudflareVision(env, messages, promptForBudget, maxOutputTokens, outerSignal) {
  const models = SETTINGS.llm.cloudflare.visionModelChain || [];
  const prompt = `${String(promptForBudget || "")}\n${"image input ".repeat(Math.max(1, (messages?.[0]?.content || []).filter(x => x?.type === "image_url").length) * 1024)}`;
  const errors = [];
  for (const model of models) {
    throwIfAborted(outerSignal);
    if (isProviderModelDead(await loadDeadKeys(env), "cloudflare", model, 1)) continue;
    const reservation = await reserveCloudflareBudget(env, model, prompt, maxOutputTokens, "high").catch(() => null);
    if (!reservation) continue;
    const started = Date.now();
    try {
      const result = await callCloudflareModel(env, model, prompt, maxOutputTokens, outerSignal, messages);
      await settleCloudflareBudget(env, reservation, model, result.usage, true, result.text);
      logLlmCall(env, "cloudflare", model, 1, true, Date.now() - started, null, {
        inputTokens: result.promptTokens ?? estimateTokens(prompt),
        outputTokens: result.outputTokens ?? estimateTokens(result.text),
        wasFallback: true, fromCache: false, httpStatus: 200, retryCount: 0, method: "visual-analysis"
      });
      return { ...result, model, provider: "cloudflare", method: "chat.completions-vision", keySlot: 1 };
    } catch (error) {
      await settleCloudflareBudget(env, reservation, model, null, false);
      if (outerSignal?.aborted || error?.name === "AbortError") throw makeAbortError();
      const msg = String(error?.message || error);
      errors.push(`${model}: ${msg.slice(0, 140)}`);
      const cls = classifyError(msg);
      if (cls.type === "ratelimit-daily" || /daily|per day|daily limit|günlük/i.test(msg)) {
        const tomorrow = new Date(); tomorrow.setUTCHours(0, 0, 0, 0); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
        await markDeadKey(env, "cloudflare", 1, Math.floor(tomorrow.getTime() / 1000) + 3600, msg.slice(0, 200), "");
      } else if (cls.cooldown) {
        await markDeadKey(env, "cloudflare", 1, Math.floor(Date.now() / 1000) + cls.cooldown, msg.slice(0, 200), model);
      }
    }
  }
  throw new Error(`Cloudflare Workers AI görsel analiz zinciri başarısız: ${errors.join(" | ") || "uygun model/kota bulunamadı"}`);
}

async function callGroq(env, key, model, prompt, maxOutputTokens, useSearch, outerSignal) {
  const promptTokens = estimateTokens(prompt);
  const requestedOutput = Number(maxOutputTokens);
  const availableOutput = GROQ_TPM_BUDGET - promptTokens;
  if (!Number.isFinite(requestedOutput) || requestedOutput < 1) {
    throw new Error("Groq için maxOutputTokens geçerli bir pozitif sayı olmalıdır.");
  }
  // Prompt TPM bütçesinin tamamını tüketmişse sağlayıcıya istek gönderme.
  // Kalan bütçe 1-255 token ise, istenen çıktı limitini kalan bütçeye indir.
  if (availableOutput < 1) {
    throw new Error(`Groq TPM bütçesi yetersiz: prompt yaklaşık ${promptTokens} token, bütçe ${GROQ_TPM_BUDGET}.`);
  }
  const safeOutput = Math.max(1, Math.min(Math.floor(requestedOutput), availableOutput));
  const content = /json/i.test(prompt) ? prompt : `${prompt}\n\nYanıtı yalnızca geçerli JSON formatında ver.`;
  const body = { model, messages: [{ role: "user", content }], temperature: 0.2, max_completion_tokens: safeOutput };
  if (useSearch) {
    body.tools = [{ type: "browser_search" }];
    body.tool_choice = "required";
  } else {
    body.response_format = { type: "json_object" };
  }
  const data = await fetchJSON(`${GROQ_BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
    body: JSON.stringify(body)
  }, `Groq ${model}`, 30000, outerSignal);
  const text = data?.choices?.[0]?.message?.content || "";
  if (!text) throw new Error(`Groq ${model} yanıtında metin yok.`);
  const usage = data?.usage || {};
  return { text, promptTokens: usage.prompt_tokens ?? null, outputTokens: usage.completion_tokens ?? null };
}
export async function testCloudflareAi(env, model, signal) {
  const chosenModel = model || SETTINGS.llm.cloudflare.defaultModel;
  const prompt = 'Return exactly this JSON: {"ok":true}';
  const reservation = await reserveCloudflareBudget(env, chosenModel, prompt, 64, "low");
  if (!reservation) throw new Error("Cloudflare Workers AI günlük Neuron bütçesi test isteği için yetersiz.");
  const startedAt = Date.now();
  try {
    const result = await callCloudflareModel(env, chosenModel, prompt, 64, signal);
    await settleCloudflareBudget(env, reservation, chosenModel, result.usage, true, result.text);
    if (!String(result.text || "").trim()) throw new Error("Cloudflare Workers AI boş yanıt döndürdü.");
    return { ok: true, latencyMs: Date.now() - startedAt, model: chosenModel };
  } catch (error) {
    await settleCloudflareBudget(env, reservation, chosenModel, null, false);
    throw error;
  }
}

export async function reserveGroqModelRequest(env, model, nowOverrideMs = Date.now()) {
  if (!env?.DB) return false;
  const nowMs = Number(nowOverrideMs);
  const minuteBucket = Math.floor(nowMs / 60000);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const nowTs = Math.floor(nowMs / 1000);
  const configuredRpm = Math.max(1, Number(SETTINGS.llm.groq.requestsPerMinutePerModel || 10));
  const configuredRpd = Math.max(1, Number(SETTINGS.llm.groq.requestsPerDayPerModel || 100));
  const effectiveAt = Date.parse(SETTINGS.llm.groq.requestLimitsEffectiveAt || "");
  const enforceLimits = !Number.isFinite(effectiveAt) || nowMs >= effectiveAt;
  // 14 Aralık 2026 UTC öncesinde yeni ücretsiz katman sınırlarını erken uygulama;
  // sayaçlar yine tutulur, belirlenen tarihten itibaren atomik sınırlar devreye girer.
  const rpm = enforceLimits ? configuredRpm : 2147483647;
  const rpd = enforceLimits ? configuredRpd : 2147483647;
  try {
    const result = await env.DB.prepare(`
      INSERT INTO groq_model_usage (model, minute_bucket, minute_count, day_utc, day_count, updated_at)
      VALUES (?, ?, 1, ?, 1, ?)
      ON CONFLICT(model) DO UPDATE SET
        minute_count=CASE WHEN groq_model_usage.minute_bucket=excluded.minute_bucket THEN groq_model_usage.minute_count+1 ELSE 1 END,
        minute_bucket=excluded.minute_bucket,
        day_count=CASE WHEN groq_model_usage.day_utc=excluded.day_utc THEN groq_model_usage.day_count+1 ELSE 1 END,
        day_utc=excluded.day_utc,
        updated_at=excluded.updated_at
      WHERE (CASE WHEN groq_model_usage.minute_bucket=excluded.minute_bucket THEN groq_model_usage.minute_count ELSE 0 END) < ?
        AND (CASE WHEN groq_model_usage.day_utc=excluded.day_utc THEN groq_model_usage.day_count ELSE 0 END) < ?
    `).bind(model, minuteBucket, day, nowTs, rpm, rpd).run();
    return Number(result?.meta?.changes || 0) > 0;
  } catch (error) {
    console.warn("[groq-request-budget] ortak model sayacı okunamadı; istek güvenli biçimde atlandı:", error?.message || error);
    return false;
  }
}

async function callGroqModel(env, key, model, prompt, maxOutputTokens, useSearch, outerSignal, beforeRequest) {
  if (!useSearch) {
    if (beforeRequest) await beforeRequest();
    return callGroq(env, key, model, prompt, maxOutputTokens, false, outerSignal);
  }
  try {
    if (beforeRequest) await beforeRequest();
    return await callGroq(env, key, model, prompt, maxOutputTokens, true, outerSignal);
  } catch (e) {
    if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
    if (e?.budgetBlocked) throw e;
    console.warn(`groq: search başarısız, no-search denenecek — ${String(e.message || e).slice(0, 120)}`);
    if (beforeRequest) await beforeRequest();
    return await callGroq(env, key, model, prompt, maxOutputTokens, false, outerSignal);
  }
}

// === FAZ 8 B-2: In-flight lock wrapper ===
export async function callLLMWithFallback(env, prompt, maxOutputTokens, useSearch, outerSignal, context = {}) {
  const promptStr = String(prompt || "");
  const run = () => _callLLMWithFallbackInner(env, promptStr, maxOutputTokens, useSearch, outerSignal, context);

  // İptal sinyalli istekleri ortak promise'e bağlama: bir istemcinin bağlantısı
  // kesilirse aynı promise'i bekleyen başka bir kullanıcının çağrısı iptal olmamalı.
  if (outerSignal) return run();

  // Farklı prompt, çıktı bütçesi, arama modu veya model zincirleri aynı kilidi paylaşmasın.
  const lockMaterial = JSON.stringify({
    prompt: promptStr,
    maxOutputTokens: Number(maxOutputTokens) || null,
    useSearch: Boolean(useSearch),
    geminiModel: env.GEMINI_MODEL || null,
    groqModel: env.GROQ_MODEL || null,
    customLockKey: context.lockKey || null,
    aiInstructionLength: Number(context.aiInstructionLength) || 0
  });
  const lockKey = `llm:${simpleHash(lockMaterial)}`;
  return acquireInFlightLock(lockKey, run);
}

async function _callLLMWithFallbackInner(env, prompt, maxOutputTokens, useSearch, outerSignal, context = {}) {
  const totalBudgetMs = context.timeoutMs ? Math.min(context.timeoutMs, LLM_DEADLINE_MS) : LLM_DEADLINE_MS;
  const startTs = Date.now();
  const geminiDeadline = startTs + Math.floor(totalBudgetMs * GEMINI_BUDGET_RATIO);
  const cloudflareDeadline = startTs + Math.floor(totalBudgetMs * Math.min(0.95, GEMINI_BUDGET_RATIO + CLOUDFLARE_BUDGET_RATIO));
  const totalDeadline = startTs + totalBudgetMs;
  const errors = [];
  const promptLen = estimateTokens(prompt);
  const dead = await loadDeadKeys(env);
  const nowSec = () => Math.floor(Date.now() / 1000);
  const maxAttempts = Math.max(1, Math.min(context.maxAttempts ?? 6, 6));
  const geminiMaxAttempts = Math.max(1, Math.floor(maxAttempts / 2));
  const cloudflareMaxAttempts = Math.max(1, Math.floor(maxAttempts / 3));
  let attempts = 0;

  // === Gemini döngüsü ===
  const geminiKeys = [env.GEMINI_API_KEY_1, env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3, env.GEMINI_API_KEY_4]
    .map((k, i) => ({ key: k, index: i + 1 }))
    .filter(x => x.key);
  const rotatedG = rotateKeys(geminiKeys, geminiRR++);
  const geminiModels = orderGeminiModels(buildGeminiChain(env));

  outer: for (const model of geminiModels) {
    if (Date.now() > geminiDeadline || attempts >= geminiMaxAttempts) break;
    let rpdSkip = false;
    try {
      const daily = await getDailyModelCalls(env, "gemini", model);
      const rpdLimit = /lite/i.test(model) ? 500 : 20;
      if (daily >= rpdLimit - 2) rpdSkip = true;
    } catch {}
    if (rpdSkip) continue;
    let modelWideIssue = false;
    for (const { key, index } of rotatedG) {
      if (attempts >= geminiMaxAttempts) break outer;
      if (modelWideIssue || isKeyDeadForModel(dead, model, index)) continue;
      if (Date.now() > geminiDeadline) break outer;
      throwIfAborted(outerSignal);
      if (!geminiTryAcquire(model, index)) continue;
      const rpmLimit = geminiRpmLimit(model);
      const rpmInfo = await _getRpmCheckCached(env, "gemini", model, index, rpmLimit);
      if (!rpmInfo.ok) {
        errors.push(`gemini ${model} key=${index}: RPM soft skip (${rpmInfo.count}/${rpmLimit})`);
        continue;
      }
      attempts++;
      const start = Date.now();
      const wasFallback = attempts > 1;
      try {
        const result = await callGeminiModel(env, key, model, prompt, outerSignal);
        const respTokens = result.outputTokens ?? estimateTokens(result.text);
        const promptTokens = result.promptTokens ?? estimateTokens(prompt);
        logLlmCall(env, "gemini", model, index, true, Date.now() - start, null, {
          ...context,
          inputTokens: promptTokens,
          outputTokens: respTokens,
          wasFallback,
          fromCache: false,
          httpStatus: 200,
          retryCount: attempts - 1
        });
        return result.text;
      } catch (e) {
        if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
        const msg = String(e.message || e);
        const cls = classifyError(msg);
        logLlmCall(env, "gemini", model, index, false, Date.now() - start, msg.slice(0, 200), {
          ...context,
          inputTokens: estimateTokens(prompt),
          outputTokens: null,
          wasFallback,
          fromCache: false,
          httpStatus: e.status ?? null,
          retryCount: attempts - 1
        });
        errors.push(`gemini ${model} key=${index}: ${msg.slice(0, 120)}`);
        if (cls.modelWide) {
          modelWideIssue = true;
          errors.push(`[${model} ${cls.type} model-wide]`);
        } else if (cls.type === "ratelimit-daily") {
          const tomorrow = new Date();
          tomorrow.setUTCHours(0, 0, 0, 0);
          tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
          await markDeadKey(env, "gemini", index, Math.floor(tomorrow.getTime() / 1000) + 3600, msg.slice(0, 200), model);
        } else if (cls.type === "ratelimit-minute" || cls.type === "ratelimit") {
          const waitSec = e.retryAfterMs ? Math.ceil(e.retryAfterMs / 1000) : 60;
          await markDeadKey(env, "gemini", index, nowSec() + waitSec, msg.slice(0, 200), model);
        } else if (cls.cooldown) {
          await markDeadKey(env, "gemini", index, nowSec() + cls.cooldown, msg.slice(0, 200), model);
        }
        const delay = backoffMs(attempts, cls.type);
        if (delay > 0) await sleep(delay);
      }
    }
  }

  // === Cloudflare Workers AI döngüsü (Gemini'den sonra, Groq'tan önce) ===
  const cloudflareConfigured = !!(env.CFWAI_API_KEY_1 && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_GATEWAY_ID);
  if (cloudflareConfigured && !useSearch && Date.now() < cloudflareDeadline && attempts < maxAttempts) {
    const cloudflareModels = buildCloudflareChain(env);
    const orderedCloudflare = [...cloudflareModels].sort((a, b) => {
      const ai = cloudflareModels.indexOf(a), bi = cloudflareModels.indexOf(b);
      return ai - bi;
    });
    let cfAttempts = 0;
    cloudflareModelsLoop: for (const model of orderedCloudflare) {
      if (isProviderModelDead(dead, "cloudflare", model, 1)) continue;
      if (cfAttempts >= cloudflareMaxAttempts || attempts >= maxAttempts || Date.now() > cloudflareDeadline) break;
      const reservation = await reserveCloudflareBudget(env, model, prompt, maxOutputTokens, context.priority || "normal").catch(error => {
        console.warn("[cloudflare-ai-budget]", error?.message || error);
        return null;
      });
      if (!reservation) {
        errors.push(`cloudflare ${model}: günlük Neuron bütçesi ayrılan görev payı için yetersiz veya sayaç kullanılamıyor`);
        continue;
      }
      throwIfAborted(outerSignal);
      attempts++; cfAttempts++;
      const started = Date.now();
      const wasFallback = attempts > 1;
      try {
        const result = await callCloudflareModel(env, model, prompt, maxOutputTokens, outerSignal);
        await settleCloudflareBudget(env, reservation, model, result.usage, true, result.text);
        logLlmCall(env, "cloudflare", model, 1, true, Date.now() - started, null, {
          ...context,
          inputTokens: result.promptTokens ?? estimateTokens(prompt),
          outputTokens: result.outputTokens ?? estimateTokens(result.text),
          wasFallback, fromCache: false, httpStatus: 200, retryCount: attempts - 1
        });
        return result.text;
      } catch (error) {
        await settleCloudflareBudget(env, reservation, model, null, false);
        if (outerSignal?.aborted || error?.name === "AbortError") throw makeAbortError();
        const msg = String(error?.message || error);
        const cls = classifyError(msg);
        logLlmCall(env, "cloudflare", model, 1, false, Date.now() - started, msg.slice(0, 200), {
          ...context, inputTokens: estimateTokens(prompt), outputTokens: null,
          wasFallback, fromCache: false, httpStatus: error?.status ?? null, retryCount: attempts - 1
        });
        errors.push(`cloudflare ${model}: ${msg.slice(0, 140)}`);
        if (cls.type === "ratelimit-daily") {
          const tomorrow = new Date(); tomorrow.setUTCHours(0, 0, 0, 0); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
          await markDeadKey(env, "cloudflare", 1, Math.floor(tomorrow.getTime() / 1000) + 3600, msg.slice(0, 200), "");
          break cloudflareModelsLoop;
        } else if (cls.type === "ratelimit-minute" || cls.type === "ratelimit") {
          await markDeadKey(env, "cloudflare", 1, nowSec() + (error?.retryAfterMs ? Math.ceil(error.retryAfterMs / 1000) : 60), msg.slice(0, 200), model);
        } else if (cls.cooldown) {
          await markDeadKey(env, "cloudflare", 1, nowSec() + cls.cooldown, msg.slice(0, 200), model);
        }
      }
    }
  }

  // === Groq döngüsü (son seçenek; ücretsiz RPD/RPM sınırları nedeniyle düşük öncelik) ===
  const groqKeys = [env.GROQ_API_KEY_1, env.GROQ_API_KEY_2, env.GROQ_API_KEY_3]
    .map((k, i) => ({ key: k, index: i + 1 }))
    .filter(x => x.key);
  const rotatedQ = rotateKeys(groqKeys, groqRR++);
  const groqModels = orderGroqModels(buildGroqChain(env), promptLen);

  if (groqKeys.length && Date.now() < totalDeadline) {
    outerQ: for (const model of groqModels) {
      if (attempts >= maxAttempts) break;
      if (Date.now() > totalDeadline) break;
      for (const { key, index } of rotatedQ) {
        if (attempts >= maxAttempts) break outerQ;
        if (dead.groq.has(index)) continue;
        if (Date.now() > totalDeadline) break outerQ;
        throwIfAborted(outerSignal);
        attempts++;
        const start = Date.now();
        const wasFallback = attempts > 1;
        const beforeGroqRequest = async () => {
          const allowed = await reserveGroqModelRequest(env, model);
          if (!allowed) throw Object.assign(new Error(`Groq ${model} model başına istek kotası dolu (dakikada ${SETTINGS.llm.groq.requestsPerMinutePerModel}, günde ${SETTINGS.llm.groq.requestsPerDayPerModel}).`), { budgetBlocked: true, status: 429 });
        };
        try {
          const result = await callGroqModel(env, key, model, prompt, maxOutputTokens, useSearch, outerSignal, beforeGroqRequest);
          const respTokens = result.outputTokens ?? estimateTokens(result.text);
          const promptTokens = result.promptTokens ?? estimateTokens(prompt);
          logLlmCall(env, "groq", model, index, true, Date.now() - start, null, {
            ...context,
            inputTokens: promptTokens,
            outputTokens: respTokens,
            wasFallback,
            fromCache: false,
            httpStatus: 200,
            retryCount: attempts - 1
          });
          return result.text;
        } catch (e) {
          if (outerSignal?.aborted || e?.name === "AbortError") throw makeAbortError();
          const msg = String(e.message || e);
          if (e?.budgetBlocked) {
            errors.push(`groq ${model}: model başına istek kotası dolu; sonraki modele geçiliyor`);
            break;
          }
          const cls = classifyError(msg);
          logLlmCall(env, "groq", model, index, false, Date.now() - start, msg.slice(0, 200), {
            ...context,
            inputTokens: estimateTokens(prompt),
            outputTokens: null,
            wasFallback,
            fromCache: false,
            httpStatus: e.status ?? null,
            retryCount: attempts - 1
          });
          errors.push(`groq ${model} key=${index}: ${msg.slice(0, 120)}`);
          if (cls.type === "ratelimit-daily") {
            const tomorrow = new Date();
            tomorrow.setUTCHours(0, 0, 0, 0);
            tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
            await markDeadKey(env, "groq", index, Math.floor(tomorrow.getTime() / 1000) + 3600, msg.slice(0, 200));
          } else if (cls.type === "ratelimit-minute" || cls.type === "ratelimit") {
            const waitSec = e.retryAfterMs ? Math.ceil(e.retryAfterMs / 1000) : 60;
            await markDeadKey(env, "groq", index, nowSec() + waitSec, msg.slice(0, 200));
          } else if (cls.cooldown) {
            await markDeadKey(env, "groq", index, nowSec() + cls.cooldown, msg.slice(0, 200));
          }
          const delay = backoffMs(attempts, cls.type);
          if (delay > 0) await sleep(delay);
        }
      }
    }
  }

  const totalMs = Date.now() - startTs;
  throw new Error(`LLM tüm sağlayıcılarda başarısız (${totalMs}ms, Gemini=${Math.floor(totalBudgetMs * GEMINI_BUDGET_RATIO)}ms, Cloudflare=${Math.floor(totalBudgetMs * CLOUDFLARE_BUDGET_RATIO)}ms, Groq=kalan süre): ${errors.join(" | ")}`);
}

export async function getPromptTemplate(env, key) {
  const cache = promptCache[key === "prompt_template.stage2" ? "stage2" : "stage1"];
  const now = Date.now();
  if (now - cache.ts < SETTINGS.llm.templateCacheTtlMs && cache.template) return cache.template;
  const fallback = key === "prompt_template.stage2" ? DEFAULT_STAGE2 : DEFAULT_STAGE1;
  if (!env.DB) return fallback;
  try {
    const row = await env.DB.prepare("SELECT value FROM app_config WHERE key = ?").bind(key).first();
    if (row?.value) {
      cache.ts = now;
      cache.template = row.value;
      return row.value;
    }
  } catch (e) {
    console.warn("prompt read:", e.message);
  }
  return fallback;
}
export function invalidatePromptCache(key) {
  if (key === "prompt_template.stage1") promptCache.stage1.ts = 0;
  if (key === "prompt_template.stage2") promptCache.stage2.ts = 0;
}
