// research.js — Faz D fix: afterLocal skipTaxonomy + zengin AI payload
import SETTINGS from "./settings.js";
import { FIELD_DEFS, FIELD_RULES, SEMANTIC_FIELDS, LLM_FIELDS, CHARACTER_TRAITS_LIST, STORY_DIMENSIONS_LIST, TAXONOMY_LLM_FIELDS, SCHEMA_VERSION, TAXONOMY_VERSION } from "./fields.config.js";

const STORY_DIMENSION_SLUGS = new Set(["has_sequel", "is_sequel", "series_sequel", "series_prequel", "series_spinoff", "reboot", "film_franchise", "remake", "similar_script_version", "same_plot_diff_script", "same_plot_diff_angle"]);
function mergeRelatedFilmLists(detailList, relatedList) {
  const details = Array.isArray(detailList) ? detailList : [];
  const related = Array.isArray(relatedList) ? relatedList : (typeof relatedList === "string" ? [relatedList] : []);
  const merged = new Map();
  for (const raw of [...details, ...related]) {
    const item = typeof raw === "string" ? { title: raw } : (raw && typeof raw === "object" ? raw : null);
    if (!item) continue;
    const title = String(item.title || item.original_title || item.name || item.film_title || "").trim();
    if (!title || STORY_DIMENSION_SLUGS.has(title.toLowerCase())) continue;
    if (/^[a-z][a-z0-9_]{2,}$/.test(title) && title.includes("_")) continue;
    const year = item.year == null ? null : String(item.year).slice(0, 4);
    const titleKey = title.toLowerCase();
    const previous = [...merged.values()].find(x => x.title.toLowerCase() === titleKey && (!year || !x.year || String(x.year) === year));
    if (!previous) merged.set(`${titleKey}::${year || ""}`, { title, ...(year ? { year: Number(year) || year } : {}), ...(item.reason || item.relation || item.description ? { reason: String(item.reason || item.relation || item.description) } : {}) });
    else {
      if (!previous.year && year) previous.year = Number(year) || year;
      if (!previous.reason && (item.reason || item.relation || item.description)) previous.reason = String(item.reason || item.relation || item.description);
    }
  }
  return [...merged.values()].slice(0, 20);
}
import { isValidSlugForCategory } from "./taxonomy.config.js";
import { getProfileRowsBatch, getFieldRowsBatch, getFieldRows, putFieldRowsBatch, putProfileRowsBatch, putFieldRows, putProfileRow, getProfileRow, findStaleFields, movieKey, yearOf, getVerdictsBatch, putVerdictsBatch, putFilterCacheStat, getFilmmapCache, getMetatakeExtendedCache, getSiteRatingForMovie, getSiteRatingsBatch, getVisualProfilesBatch } from "./db.js";
import { callLLMWithFallback, getPromptTemplate } from "./llm.js";
import { enrichClassic, enrichCustomStreaming, sanitizePeopleField } from "./enrich.js";
import { filmmapLocations, metatakeExtended, wikidataBatch, fetchSubtitleDensity } from "./sources.js";
import { buildFilterSentence, buildFilterContext, semanticSignature, hasSemanticFilters, ratioFieldsNeeded, locationFieldsNeeded, taxonomyFieldsNeeded, evaluateFilters, getLocationCount } from "./filters.js";
import { getAllConfig, getMovieLists } from "./config.js";

const FILMMAP_LIMIT = SETTINGS.research.filmMapMaxItems;
const VALID_CHARACTER_TRAITS = new Set(CHARACTER_TRAITS_LIST);
const VALID_STORY_DIMENSIONS = new Set(STORY_DIMENSIONS_LIST);

const ARRAY_NORMALIZE_LLM_FIELDS = new Set([
  "season", "reality",
  "narrative_style", "narrative_pace",
  "production_category", "cinema_approach", "technical_style",
  "sound", "story_geography", "story_period", "color_style", "location_mode", "aspect_ratio",
  "subgenres", "tropes", "themes"
]);

const RATING_SCORE_FIELDS = new Set(["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","metacritic_user_score","letterboxd","trakt","rogerebert"]);
const NUMERIC_BOUNDS = {
  day_ratio: [0, 100], night_ratio: [0, 100], indoor_ratio: [0, 100],
  dialogue_density: [0, 100], dialogue_density_subtitle: [0, 100], location_count: [1, 100],
  rotten_tomatoes_tomatometer: [0, 100], rotten_tomatoes_popcornmeter: [0, 100],
  metacritic_metascore: [0, 100], metascore: [0, 100], metacritic_user_score: [0, 10], letterboxd: [0, 5],
  trakt: [0, 100], rogerebert: [0, 4], imdbRating: [0, 10], vote_average: [0, 10],
  imdbVotes: [0, 1000000000000], vote_count: [0, 1000000000000], site_rating: [0, 10], site_rating_count: [0, 1000000000000]
};
const NUMERIC_DECIMAL_FIELDS = new Set(["metacritic_user_score", "letterboxd", "rogerebert", "imdbRating", "vote_average", "site_rating"]);

const MAX_STAGE2_GROUPS = SETTINGS.research.stage2MaxGroups;

// Visual observations remain in visual_profile_fields; this creates an in-memory filter view only.
function withVisualEvidence(textProfile, visualProfile) {
  const profile = { ...(textProfile || {}) };
  if (visualProfile?.analysisStatus !== "complete") return profile;
  const vf = visualProfile.fields || {};
  const meta = vf.visual_analysis_meta?.value || {};
  const coverage = Number(meta.coverage ?? 0);
  const sampleCount = Number(meta.validSampleCount ?? 0);
  const enoughEvidence = sampleCount >= 8 && coverage >= 0.55;
  if (!enoughEvidence) return profile;
  const conflicts = [];
  for (const field of ["day_ratio", "night_ratio", "indoor_ratio", "outdoor_ratio", "color_ratio"]) {
    const item = vf[field], value = item?.value;
    if (value === null || value === undefined || !Number.isFinite(Number(value)) || !Number.isFinite(Number(item.confidence)) || Number(item.confidence) < 0.55) continue;
    const textValue = Number(profile[field]);
    if (Number.isFinite(textValue) && Math.abs(textValue - Number(value)) >= 25) conflicts.push({ field, text: textValue, visual: Number(value), rule: "visual_primary_text_secondary" });
    profile[field] = Number(value);
  }
  for (const field of ["technical_style", "color_style"]) {
    const item = vf[field];
    if (!Array.isArray(item?.value) || !Number.isFinite(Number(item.confidence)) || Number(item.confidence) < 0.6) continue;
    const current = Array.isArray(profile[field]) ? profile[field] : [];
    profile[field] = [...new Set([...current, ...item.value])];
  }
  if (vf.cinematography?.value) profile.visual_cinematography = vf.cinematography.value;
  profile.visual_evidence = { provider: meta.provider || null, model: meta.model || null, method: meta.method || null, sampleCount, coverage, confidence: Number(vf.day_ratio?.confidence ?? vf.cinematography?.confidence ?? 0), conflicts };
  return profile;
}

const CONFIDENCE = {
  STATIC: 0.95,
  WIKIDATA: 0.9,
  SUBTITLES: 0.9,
  LLM: 0.7
};

// AI'ya gönderilen payload'u zenginleştir.
function buildMoviePayload(m) {
  return {
    id: m.id,
    tmdb_id: m.id,
    imdb_id: m.imdb_id || m.imdbID || null,
    imdbID: m.imdbID || m.imdb_id || null,
    title: m.title,
    original_title: m.original_title,
    year: yearOf(m),
    runtime: m.runtime ?? null,
    imdbRating: m.imdbRating ?? null,
    imdbVotes: m.imdbVotes ?? null,
    vote_average: m.vote_average ?? null,
    vote_count: m.vote_count ?? null,
    metascore: m.metascore ?? null,
    mdblist_ratings: m.mdblist?.ratings || null,
    overview: (m.overview || "").slice(0, SETTINGS.research.payload.overviewMaxChars),
    genres: Array.isArray(m.genres) ? m.genres.slice(0, SETTINGS.research.payload.genresMaxItems) : null,
    director: Array.isArray(m.director) ? m.director.slice(0, SETTINGS.research.payload.directorMaxItems).map(d => d?.name || d).filter(Boolean) : null,
    cast: Array.isArray(m.cast) ? m.cast.slice(0, SETTINGS.research.payload.castMaxItems).map(c => c?.name || c).filter(Boolean) : null,
    production_countries: Array.isArray(m.production_countries) ? m.production_countries.slice(0, SETTINGS.research.payload.productionCountriesMaxItems) : null,
    original_language: m.original_language || null,
    keywords: Array.isArray(m.keywords) ? m.keywords.slice(0, SETTINGS.research.payload.keywordsMaxItems) : null
  };
}

function buildStage2Rules(fields) {
  const rules = [];
  for (const f of fields) {
    if (FIELD_RULES[f]) rules.push(FIELD_RULES[f]);
    else if (f === "day_ratio") rules.push(`day_ratio: 0-100 tam sayı`);
    else if (f === "night_ratio") rules.push(`night_ratio: 0-100 tam sayı`);
    else if (f === "indoor_ratio") rules.push(`indoor_ratio: 0-100 tam sayı`);
    else if (f === "dialogue_density") rules.push(`dialogue_density: 0-100 tam sayı`);
    else if (f === "family_content") rules.push(FIELD_RULES[f] || `family_content: {"main_characters": <int>, "supporting_characters": <int>, "extras": <int>, "<trait>": {"intensity": "none|few|side|main", "approach": "bad|neutral|legit"}}`);
    else if (f === "story_period") rules.push(`story_period: string[]`);
    else if (f === "story_locations") rules.push(`story_locations: string[]`);
    else if (f === "aspect_ratio") rules.push(`aspect_ratio: string[]`);
    else if (f === "color_style") rules.push(`color_style: string[]`);
    else if (f === "dialogue_density_subtitle") rules.push(`dialogue_density_subtitle: 0-100 tam sayı`);
    else if (f === "location_count") rules.push(`location_count: 1-100 tam sayı`);
    else if (f === "original_work") rules.push(`original_work: yalnızca true veya false boolean. true film daha önce yayımlanmış kitap, roman, öykü, oyun, çizgi roman, video oyunu veya başka belirlenebilir bir esere dayanıyorsa; false özgün hikâye/senaryoysa. Devam filmi, yeniden çevrim ve uyarlamayı birbirine karıştırma. Film kimliği, özgün adı, yılı, yönetmeni ve özetinden hareketle en olası doğru sınıfı seç; null veya açıklama metni döndürme.`);
    else if (["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","trakt"].includes(f)) rules.push(`${f}: nesne döndür: {"value":0-100 arası sayısal puan, "votes": doğrulanabiliyorsa sıfır veya daha büyük tam sayı oy sayısı; bilinmiyorsa null}. Yüzde işareti ekleme, oy sayısı uydurma.`);
    else if (f === "metascore") rules.push(`metascore: 0-100 arası sayısal puan; yüzde işareti ekleme.`);
    else if (f === "omdb_ratings") rules.push(`omdb_ratings: nesne; rotten_tomatoes_tomatometer ve metacritic_metascore anahtarlarında 0-100 arası sayısal puan ver. Bilmediğin anahtarı null bırak; kaynak adı veya oy sayısı uydurma.`);
    else if (["site_rating", "site_rating_count"].includes(f)) rules.push(`${f}: Disfilm kullanıcı oylarından hesaplanan özel bir veridir; film kimliğinden çıkarılamaz. Her zaman null döndür, değer veya oy sayısı uydurma.`);
    else if (f === "metacritic_user_score") rules.push(`metacritic_user_score: nesne döndür: {"value":0-10 arası sayısal puan, "votes": doğrulanabiliyorsa tam sayı oy sayısı veya null}. 10 üzerinden.`);
    else if (f === "letterboxd") rules.push(`letterboxd: nesne döndür: {"value":0-5 arası sayısal puan, "votes": doğrulanabiliyorsa tam sayı oy sayısı veya null}. 5 üzerinden.`);
    else if (f === "rogerebert") rules.push(`rogerebert: nesne döndür: {"value":0-4 arası sayısal puan, "votes": doğrulanabiliyorsa tam sayı oy sayısı veya null}. 4 üzerinden.`);
    else if (["imdbRating","vote_average","site_rating"].includes(f)) rules.push(`${f}: 0-10 arası sayısal puan.`);
    else if (["imdbVotes","vote_count","site_rating_count"].includes(f)) rules.push(`${f}: sıfır veya daha büyük tam sayı oy sayısı.`);
    else rules.push(`${f}: uygun değer`);
  }
  return rules.join("\n");
}

function extractJSONArray(text) {
  const clean = String(text)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();

  const start = clean.indexOf("[");
  const end = clean.lastIndexOf("]");

  if (start < 0 || end < start) return null;

  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

function extractJSON(text) {
  const clean = String(text)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();

  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");

  if (start < 0 || end < start) {
    throw new Error("LLM geçerli JSON döndürmedi.");
  }

  return JSON.parse(clean.slice(start, end + 1));
}

async function classifyBatch(
  env,
  movies,
  filterSentence,
  filterContext,
  useSearch,
  signal,
  context = {}
) {
  const payload = movies.map(m => ({
    id: m.id,
    title: m.original_title || m.title || "",
    year: yearOf(m),
    overview: (m.overview || "").slice(0, SETTINGS.research.payload.stage1OverviewMaxChars)
  }));

  const aiInstruction = String(context.aiInstruction || "").trim().slice(0, SETTINGS.research.aiInstructionMaxChars);
  const template = await getPromptTemplate(env, "prompt_template.stage1");

  let prompt = template
    .replace(/\{\{FILTER_SENTENCE\}\}/g, filterSentence)
    .replace(/\{\{FILTER_CONTEXT\}\}/g, filterContext || "(bağlam yok)")
    .replace(/\{\{MOVIES\}\}/g, JSON.stringify(payload));
  // Kullanıcının özel AI talimatını stage1 prompt'una ekle; aksi halde
  // arama sırasında AI rastgele film döndürür.
  if (aiInstruction) {
    prompt += `\n\nKULLANICININ YAPAY ZEKAYA ÖZEL TALİMATI (en fazla 300 karakter):\n${aiInstruction}\nBu talimatı filtrelerle çelişmediği sürece dikkate al; doğrulanmamış bilgi uydurma.`;
  }
  prompt += outputLanguageInstruction(context.language || "tr");

  const raw = await callLLMWithFallback(
    env,
    prompt,
    800,
    useSearch,
    signal,
    { ...context, method: "stage1", hasSemantic: true, priority: "critical", maxAttempts: 3 }
  );

  const arr = extractJSONArray(raw) || [];
  const byId = new Map();

  for (const item of arr) {
    if (!item || item.id == null) continue;

    const match = String(item.match || "").toLowerCase();

    byId.set(String(item.id), {
      verdict: ["yes", "no", "unknown"].includes(match) ? match : "unknown",
      reason: String(item.reason || "").slice(0, SETTINGS.research.payload.reasonMaxChars)
    });
  }

  return byId;
}

async function fillDetailsBatch(
  env,
  movies,
  staleFields,
  signal,
  context = {},
  outConfidences = null
) {
  const out = new Map();

  if (!staleFields.length || !movies.length) return out;

  const template = await getPromptTemplate(env, "prompt_template.stage2");
  const moviePayload = movies.map(buildMoviePayload);
  const rules = buildStage2Rules(staleFields);

  const basePrompt = template
    .replace(/\{\{MOVIES\}\}/g, JSON.stringify(moviePayload))
    .replace(/\{\{RULES\}\}/g, rules);
  const userInstruction = typeof context.aiInstruction === "string" ? context.aiInstruction.trim().slice(0, 300) : "";
  const prompt = (userInstruction
    ? `${basePrompt}\n\nKULLANICININ YAPAY ZEKAYA ÖZEL TALİMATI (en fazla 300 karakter):\n${userInstruction}\nBu talimatı alanları doldururken dikkate al; kanıtlanabilirlik ve JSON biçimi kurallarını ihlal etme.`
    : basePrompt) + outputLanguageInstruction(context.language || "tr");

  let raw;

  try {
    raw = await callLLMWithFallback(
      env,
      prompt,
      2500,
      false,
      signal,
      {
        ...Object.fromEntries(Object.entries(context).filter(([key]) => key !== "aiInstruction")),
        aiInstructionLength: userInstruction.length,
        method: context.method || "stage2",
        priority: context.priority || "normal",
        hasSemantic: true,
        maxAttempts: 3,
        timeoutMs: context.timeoutMs
      }
    );
  } catch (e) {
    console.warn("fillDetailsBatch:", String(e.message || e).slice(0, 200));
    if (context.throwOnError === true) throw e;
    return out;
  }

  const arr = extractJSONArray(raw) || (() => {
    try {
      const o = extractJSON(raw);
      return o.movies || [];
    } catch {
      return [];
    }
  })();
  if ((!Array.isArray(arr) || !arr.length) && context.throwOnEmpty === true) throw new Error("Bağımsız AI yanıtında kullanılabilir JSON alanı bulunamadı.");

  for (const item of arr) {
    if (!item || item.id == null) continue;

    const updates = {};
    const confidences = {};

    for (const f of staleFields) {
      const val = item[f];

      if (val === undefined || val === null || val === "") continue;

      if (f === "original_work") {
        let parsed = val;
        if (typeof val === "string") {
          const normalized = val.trim().toLowerCase();
          if (["true", "yes", "y", "evet", "1"].includes(normalized)) parsed = true;
          else if (["false", "no", "n", "hayır", "hayir", "0"].includes(normalized)) parsed = false;
          else continue;
        }
        if (typeof parsed === "boolean") { updates[f] = parsed; confidences[f] = CONFIDENCE.LLM; }
        continue;
      }

      if (f === "character_traits") {
        const arrVal = Array.isArray(val) ? val : [val];
        const valid = arrVal
          .map(x => String(x).trim())
          .filter(x => x.length > 0);

        if (valid.length) {
          updates[f] = valid;
          confidences[f] = CONFIDENCE.LLM;

          const slugCount = valid.filter(
            x => VALID_CHARACTER_TRAITS.has(x)
          ).length;

          if (slugCount === 0) {
            console.warn(
              `[fillDetails] character_traits: hiç slug yok (${valid.join(", ")}) — filtre eşleşmeyebilir`
            );
          }
        }
        continue;
      }

      if (f === "story_dimensions") {
        const arrVal = Array.isArray(val) ? val : [val];
        const valid = arrVal
          .map(x => String(x).trim())
          .filter(x => x.length > 0);

        if (valid.length) {
          updates[f] = valid;
          confidences[f] = CONFIDENCE.LLM;

          const slugCount = valid.filter(
            x => VALID_STORY_DIMENSIONS.has(x)
          ).length;

          if (slugCount === 0) {
            console.warn("[fillDetails] story_dimensions: hiç slug yok");
          }
        }
        continue;
      }

      if (f === "subgenres" || f === "tropes" || f === "themes") {
        const arrVal = Array.isArray(val) ? val : [val];
        const valid = arrVal
          .map(x => String(x).trim())
          .filter(x => x.length > 0 && isValidSlugForCategory(x, f));

        const rejected = arrVal.length - valid.length;

        if (rejected > 0) {
          console.warn(
            `[fillDetails] ${f}: ${rejected} geçersiz slug reddedildi (whitelist dışı)`
          );
        }

        if (valid.length) {
          updates[f] = valid;
          confidences[f] = CONFIDENCE.LLM;
        }
        continue;
      }

      if (ARRAY_NORMALIZE_LLM_FIELDS.has(f)) {
        const arrVal = Array.isArray(val) ? val : [val];
        const valid = arrVal
          .map(x => String(x).trim())
          .filter(x => x.length > 0);

        if (valid.length) {
          updates[f] = valid;
          confidences[f] = CONFIDENCE.LLM;
        }
        continue;
      }

      if (RATING_SCORE_FIELDS.has(f) && val && typeof val === "object" && !Array.isArray(val)) {
        const [min, max] = NUMERIC_BOUNDS[f];
        const normalized = {};
        if (val.value !== undefined && val.value !== null && val.value !== "") {
          const n = Number(String(val.value).replace(/[^0-9.+-]/g, ""));
          if (Number.isFinite(n)) normalized.value = Math.max(min, Math.min(max, Math.round(n * (NUMERIC_DECIMAL_FIELDS.has(f) ? 10 : 1)) / (NUMERIC_DECIMAL_FIELDS.has(f) ? 10 : 1)));
        }
        if (val.votes !== undefined && val.votes !== null && val.votes !== "") {
          const votes = Number(String(val.votes).replace(/[^0-9.+-]/g, ""));
          if (Number.isFinite(votes) && votes >= 0) normalized.votes = Math.min(1000000000000, Math.round(votes));
        }
        if (Object.keys(normalized).length) { updates[f] = normalized; confidences[f] = CONFIDENCE.LLM; }
        continue;
      }

      if (NUMERIC_BOUNDS[f]) {
        const n = Number(val);

        if (!Number.isFinite(n)) {
          console.warn(`[fillDetails] ${f}: geçersiz sayısal değer`);
          continue;
        }

        const [min, max] = NUMERIC_BOUNDS[f];
        const precision = NUMERIC_DECIMAL_FIELDS.has(f) ? 1 : 0;
        const rounded = precision ? Math.round(n * 10) / 10 : Math.round(n);
        const clamped = Math.max(min, Math.min(max, rounded));

        if (clamped !== rounded) console.warn(`[fillDetails] ${f}: ${n} → ${clamped}`);
        updates[f] = clamped;
        confidences[f] = CONFIDENCE.LLM;
        continue;
      }

      updates[f] = val;
      confidences[f] = CONFIDENCE.LLM;
    }

    if (Object.keys(updates).length) {
      out.set(String(item.id), updates);

      if (outConfidences) {
        outConfidences.set(String(item.id), confidences);
      }
    }
  }

  return out;
}

function independentNumericValue(value) {
  if (value === undefined || value === null || value === "") return null;
  const cleaned = String(value).replace(/[^0-9.+-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "-" || cleaned === "+") return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}
function normalizeIndependentFieldValue(field, value) {
  if (value === undefined || value === null || value === "") return null;
  if (field === "original_work") {
    if (typeof value === "boolean") return value;
    const normalized = String(value).trim().toLowerCase();
    if (["true", "yes", "y", "evet", "1"].includes(normalized)) return true;
    if (["false", "no", "n", "hayır", "hayir", "0"].includes(normalized)) return false;
    return null;
  }
  if (RATING_SCORE_FIELDS.has(field)) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : { value };
    const [min, max] = NUMERIC_BOUNDS[field];
    const normalized = {};
    if (source.value !== undefined && source.value !== null && source.value !== "") {
      const number = independentNumericValue(source.value);
      if (number !== null) {
        const precision = NUMERIC_DECIMAL_FIELDS.has(field) ? 1 : 0;
        const rounded = precision ? Math.round(number * 10) / 10 : Math.round(number);
        normalized.value = Math.max(min, Math.min(max, rounded));
      }
    }
    if (source.votes !== undefined && source.votes !== null && source.votes !== "") {
      const votes = independentNumericValue(source.votes);
      if (votes !== null && votes >= 0) normalized.votes = Math.min(1000000000000, Math.round(votes));
    }
    return Object.keys(normalized).length ? normalized : null;
  }
  if (field === "mdblist_ratings" && value && typeof value === "object" && !Array.isArray(value)) {
    const ratings = {};
    for (const [key, item] of Object.entries(value)) {
      if (!item || typeof item !== "object") continue;
      const [min, max] = NUMERIC_BOUNDS[key] || [0, 100];
      const normalized = {};
      if (item.value !== undefined && item.value !== null && item.value !== "") {
        const number = independentNumericValue(item.value);
        if (number !== null) normalized.value = Math.max(min, Math.min(max, Math.round(number * (NUMERIC_DECIMAL_FIELDS.has(key) ? 10 : 1)) / (NUMERIC_DECIMAL_FIELDS.has(key) ? 10 : 1)));
      }
      if (item.votes !== undefined && item.votes !== null && item.votes !== "") {
        const votes = independentNumericValue(item.votes);
        if (votes !== null && votes >= 0) normalized.votes = Math.min(1000000000000, Math.round(votes));
      }
      if (Object.keys(normalized).length) ratings[key] = normalized;
    }
    return Object.keys(ratings).length ? ratings : null;
  }
  if (field === "omdb_ratings" && value && typeof value === "object" && !Array.isArray(value)) {
    const ratings = {};
    for (const key of ["rotten_tomatoes_tomatometer", "metacritic_metascore"]) {
      const number = independentNumericValue(value[key]);
      if (number !== null) ratings[key] = Math.max(0, Math.min(100, Math.round(number)));
    }
    return Object.keys(ratings).length ? ratings : null;
  }
  if (NUMERIC_BOUNDS[field]) {
    const number = independentNumericValue(value);
    if (number === null) return null;
    const [min, max] = NUMERIC_BOUNDS[field];
    const precision = NUMERIC_DECIMAL_FIELDS.has(field) ? 1 : 0;
    const rounded = precision ? Math.round(number * 10) / 10 : Math.round(number);
    return Math.max(min, Math.min(max, rounded));
  }
  if (["runtime", "budget", "revenue", "actor_count"].includes(field)) {
    const number = independentNumericValue(value);
    return number === null ? value : Math.max(0, number);
  }
  if (field === "overview") {
    const synopsis = String(value ?? "").replace(/\s+/g, " ").trim();
    return synopsis ? synopsis.slice(0, 360) : null;
  }
  if (ARRAY_NORMALIZE_LLM_FIELDS.has(field)) {
    const values = Array.isArray(value) ? value : [value];
    return values.map(item => String(item).trim()).filter(Boolean);
  }
  return value;
}
async function queryIndependentFieldWithAI(env, movie, field, signal, context = {}) {
  const payload = buildMoviePayload(movie);
  const rule = buildStage2Rules([field]);
  const aiInstruction = typeof context.aiInstruction === "string" ? context.aiInstruction.trim().slice(0, 300) : "";
  const prompt = [
    "You are performing one independent film-metadata lookup, not the normal batch enrichment workflow.",
    "Identify the exact film using TMDB and IMDb identifiers when available. If either rating ID is missing, identify the film using its original title, production year, and director name from the supplied context; do not stop merely because an external ID is absent. Do not infer a different film from a similar title.",
    `Target field: ${field}`,
    `Field rule: ${field === "overview" ? "Write a concise, factual, spoiler-free plot synopsis in the requested output language. Maximum 360 characters. Do not reveal twists, endings, deaths, hidden identities, or late-film revelations." : rule}`,
    context.missingParts?.length ? `Only fill these currently missing subfields: ${context.missingParts.join(", ")}. Do not replace any already-known subfield.` : "",
    `Film identity and available context: ${JSON.stringify([payload])}`,
    aiInstruction ? `User instruction: ${aiInstruction}` : "",
    `Return only a JSON array with exactly one object: {"id":${JSON.stringify(movie.id)},"${field}":<value>}. Do not return other fields or prose. If the requested value cannot be verified, return null for that field.`
  ].filter(Boolean).join("\n\n") + outputLanguageInstruction(context.language || "tr");
  const raw = await callLLMWithFallback(env, prompt, 1400, false, signal, {
    movie_id: context.movie_id || String(movie.id),
    method: "independent-field-refresh",
    priority: "high",
    hasSemantic: true,
    maxAttempts: 3,
    timeoutMs: 30000
  });
  let rows = extractJSONArray(raw) || [];
  if (!rows.length) {
    try {
      const parsed = extractJSON(raw);
      rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.movies) ? parsed.movies : [parsed]);
    } catch { rows = []; }
  }
  const result = rows.find(item => item && String(item.id) === String(movie.id));
  if (!result || !Object.prototype.hasOwnProperty.call(result, field)) return null;
  return normalizeIndependentFieldValue(field, result[field]);
}

function filmingNamesFromFilmmap(locations) {
  if (!Array.isArray(locations)) return [];

  const out = [];
  const seen = new Set();

  for (const loc of locations) {
    const name = String(loc?.name || loc?.city || "").trim();
    if (!name) continue;

    const key = name.toLowerCase();

    if (seen.has(key)) continue;

    seen.add(key);
    out.push(name);
  }

  return out;
}

function normalizeAiInstruction(body) {
  return typeof body?.aiInstruction === "string"
    ? body.aiInstruction.trim().slice(0, 300)
    : "";
}

function normalizeOutputLanguage(body) {
  const language = String(body?.language || "tr").toLowerCase();
  return ["tr", "en", "ar"].includes(language) ? language : "tr";
}

function outputLanguageInstruction(language) {
  const names = { tr: "Turkish (Türkçe)", en: "English", ar: "Arabic (العربية)" };
  return `\n\nOUTPUT LANGUAGE: Write all human-readable explanations, reasons, summaries, and descriptive text in ${names[language] || names.tr}. Preserve movie titles, proper names, IDs, JSON keys, fixed taxonomy slugs, enum values, and machine-readable identifiers exactly as specified. Do not translate identifiers or alter the required JSON schema.`;
}

export function getPersistenceStatus(state = {}, errors = []) {
  const attempted = Number(state?.attempted || 0);
  const succeeded = Number(state?.succeeded || 0);
  if (!attempted) return "not_needed";
  if (!errors.length && succeeded === attempted) return "saved";
  if (succeeded > 0) return "partial";
  return "not_saved";
}

export async function persistWithoutStopping(errors, operation, write, state = null) {
  if (state) state.attempted = (state.attempted || 0) + 1;
  try {
    await write();
    if (state) state.succeeded = (state.succeeded || 0) + 1;
    return true;
  } catch (error) {
    const message = String(error?.message || error).slice(0, 300);
    errors.push({ operation, error: message });
    console.warn(`[research-persistence] ${operation}:`, message);
    return false;
  }
}

export async function handleResearchStream(env, body, controller, signal) {
  const aiInstruction = normalizeAiInstruction(body);
  const enc = new TextEncoder();
  const outputLanguage = normalizeOutputLanguage(body);
  const persistenceErrors = [];
  const persistenceState = { attempted: 0, succeeded: 0 };
  const safePutFieldRowsBatch = (...args) => persistWithoutStopping(persistenceErrors, "field-rows-batch", () => putFieldRowsBatch(...args), persistenceState);
  const safePutProfileRowsBatch = (...args) => persistWithoutStopping(persistenceErrors, "profile-rows-batch", () => putProfileRowsBatch(...args), persistenceState);
  const safePutFilterCacheStat = (...args) => persistWithoutStopping(persistenceErrors, "filter-cache-stat", () => putFilterCacheStat(...args), persistenceState);
  const safePutVerdictsBatch = (...args) => persistWithoutStopping(persistenceErrors, "verdicts-batch", () => putVerdictsBatch(...args), persistenceState);

  const send = obj => {
    controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
  };

  try {
    const filters = body.filters || {};

    const needFilmMap = !!(
      filters.filming_locations?.include?.length ||
      filters.filming_locations?.exclude?.length ||
      filters.locationMin != null ||
      filters.locationMax != null
    );

    const needMetatakeForNarrative = !!(
      filters.story_locations?.include?.length ||
      filters.story_locations?.exclude?.length ||
      filters.related_films?.include?.length ||
      filters.related_films?.exclude?.length
    );

    // Kart yenilemesinde de AI ilişkileri ile Metatake ilişkili filmlerini birleştir.
    const needMetatake = needMetatakeForNarrative || body.forceAll === true;
    // Vercel'e geçiş sonrası Cloudflare Worker alt-istek bütçesi geçerli değil.
    // Tek bir araştırma isteğinde en fazla 10 film işle; kaynak/API limitleri
    // için zenginleştirme eşzamanlılığı ayrıca sınırlandırılmıştır.
    const effectiveBatch = 10;
    const movies = Array.isArray(body.movies)
      ? body.movies.slice(0, effectiveBatch)
      : [];

    const total = movies.length;

    if (!total) {
      send({ type: "done", movies: [] });
      return;
    }

    const settings = {
      useAI: body.useAI === true || body.forceAll === true,
      useWebResearch: body.useWebResearch === true
    };

    const forceRefresh = body.refresh === true || body.forceAll === true;
    const forceAll = body.forceAll === true;

    send({ type: "start", total });

    if (body.poolInfo && typeof body.poolInfo === "object") {
      send({
        type: "poolInfo",
        poolA: Number(body.poolInfo.a || 0),
        poolB: Number(body.poolInfo.b || 0)
      });
    }

    send({ type: "rule", minMovies: 10, maxSeconds: 30 });

    const allMovieIds = movies.map(m => movieKey(m)).filter(Boolean);
    const profilesMap = await getProfileRowsBatch(env, allMovieIds);
    const fieldsMap = await getFieldRowsBatch(env, allMovieIds);
    const visualProfilesMap = await getVisualProfilesBatch(env, allMovieIds);

    const prepared = [];

    for (let i = 0; i < movies.length; i++) {
      const movie = movies[i];
      const movieId = movieKey(movie);
      const title = movie.original_title || movie.title || movieId;

      send({
        type: "step",
        index: i,
        total,
        title,
        stage: "okunuyor"
      });

      const existing = profilesMap.get(movieId);
      const fieldRows = fieldsMap.get(movieId) || [];
      const profile = { ...(existing?.data || {}) };
      const csvSeedFields = [];
      for (const [field, value] of Object.entries(globalCsvProfileFields(movie))) {
        const next = mergeCsvSeedValue(profile[field], value);
        if (JSON.stringify(next) !== JSON.stringify(profile[field])) { profile[field] = next; csvSeedFields.push(field); }
      }
      let adultFlagChanged = false;

      // TMDB adayındaki adult alanı güncel ve otoritatiftir. Eski profildeki
      // hatalı true/false değerinin yeni aramada sonucu ters çevirmesine izin verme.
      if (typeof movie.adult === "boolean" && profile.adult !== movie.adult) {
        profile.adult = movie.adult;
        adultFlagChanged = true;
      }

      if (!profile.vote_average && movie.vote_average != null) {
        profile.vote_average = movie.vote_average;
      }

      if (!profile.vote_count && movie.vote_count != null) {
        profile.vote_count = movie.vote_count;
      }

      if (!profile.overview && movie.overview) profile.overview = movie.overview;

      if (profile.poster_path === undefined && movie.poster_path) {
        profile.poster_path = movie.poster_path;
      }

      if (!profile.release_date && movie.release_date) {
        profile.release_date = movie.release_date;
      }

      if (!profile.imdb_id && movie.imdb_id) profile.imdb_id = movie.imdb_id;
      if (!profile.imdbID && movie.imdbID) profile.imdbID = movie.imdbID;

      if (!profile.original_title && movie.original_title) {
        profile.original_title = movie.original_title;
      }

      if (!profile.title && movie.title) profile.title = movie.title;
      if (!profile.runtime && movie.runtime != null) profile.runtime = movie.runtime;

      if (!profile.imdbRating && movie.imdbRating != null) {
        profile.imdbRating = movie.imdbRating;
      }

      if (!profile.imdbVotes && movie.imdbVotes != null) {
        profile.imdbVotes = String(movie.imdbVotes);
      }

      if (!profile.genres && Array.isArray(movie.genres)) {
        profile.genres = movie.genres;
      }

      if (!profile.director && Array.isArray(movie.director)) {
        profile.director = movie.director;
      }

      if (!profile.user_rating && movie.user_rating != null) {
        profile.user_rating = movie.user_rating;
      }

      if (!movie.imdb_id && profile.imdb_id) {
        movie.imdb_id = profile.imdb_id;
      }

      if (!movie.imdb_id && profile.imdbID) {
        movie.imdb_id = profile.imdbID;
      }

      const mgInit = Array.isArray(movie.genre_ids) ? movie.genre_ids : [];

      if (mgInit.length) {
        const pgInit = Array.isArray(profile.genres_ids)
          ? profile.genres_ids
          : [];

        const combined = new Set([
          ...pgInit.map(String),
          ...mgInit.map(String)
        ]);

        profile.genres_ids = [...combined].map(x => {
          const n = Number(x);
          return Number.isFinite(n) ? n : x;
        });
      }

      const filterProfile = withVisualEvidence(profile, visualProfilesMap.get(movieId));
      prepared.push({
        movie,
        movieId,
        profile,
        filterProfile,
        fieldRows,
        staleDeterministic: [],
        filmmap: null,
        metatakeLocations: null,
        dirty: adultFlagChanged || csvSeedFields.length > 0,
        csvSeedFields,
        sourceErrors: []
      });
    }

    const filmmapTargets = needFilmMap
      ? prepared
      : prepared.slice(0, FILMMAP_LIMIT);

    if (filmmapTargets.length) {
      await Promise.all(filmmapTargets.map(async p => {
        if (signal?.aborted) return;

        try {
          const fm = await filmmapLocations(env, p.movie, signal);
          p.filmmap = fm.locations || [];

          if (fm.error) {
            p.sourceErrors.push({ source: "filmmap", error: fm.error });
          }

          if (
            p.filmmap.length &&
            (!p.profile.filming_locations || !p.profile.filming_locations.length)
          ) {
            const names = filmingNamesFromFilmmap(p.filmmap);

            if (names.length) {
              p.profile.filming_locations = names;
              p.dirty = true;
            }
          }
        } catch (e) {
          console.warn("filmmap fail:", e.message);
          p.filmmap = [];
          p.sourceErrors.push({
            source: "filmmap",
            error: String(e.message || e)
          });
        }
      }));
    }

    if (needMetatake) {
      await Promise.all(prepared.map(async p => {
        if (signal?.aborted) return;

        try {
          const mt = await metatakeExtended(env, p.movie, signal);
          if (!mt) return;

          let profileChanged = false;

          if (
            mt.narrative_setting?.length &&
            (!p.profile.story_locations || !p.profile.story_locations.length)
          ) {
            p.profile.story_locations = mt.narrative_setting;
            profileChanged = true;
          }

          if (mt.kindred_films?.length && (!p.profile.related_films || !p.profile.related_films.length)) {
            p.profile.related_films = mt.kindred_films;
            profileChanged = true;
          }
          if (mt.kindred_full?.length || mt.kindred_films?.length) {
            const combinedRelated = mergeRelatedFilmLists(
              p.profile.related_films_detail,
              mt.kindred_full?.length ? mt.kindred_full : mt.kindred_films
            );
            if (combinedRelated.length && JSON.stringify(combinedRelated) !== JSON.stringify(p.profile.related_films_detail || [])) {
              p.profile.related_films_detail = combinedRelated;
              profileChanged = true;
            }
          }

          if (mt.awards?.length) {
            const before = Array.isArray(p.profile.awards_ids)
              ? p.profile.awards_ids.length
              : 0;

            const values = new Set(p.profile.awards_ids || []);

            for (const award of mt.awards) {
              values.add(String(award));
            }

            p.profile.awards_ids = [...values];

            if (p.profile.awards_ids.length !== before) {
              profileChanged = true;
            }
          }

          if (mt.locations?.length) {
            p.metatakeLocations = mt.locations;
          }

          if (profileChanged) p.dirty = true;
        } catch (e) {
          console.warn("metatake fail:", e.message);

          p.sourceErrors.push({
            source: "metatake",
            error: String(e.message || e)
          });
        }
      }));
    }

    for (const p of prepared) {
      let stale = findStaleFields(p.profile, p.fieldRows, forceRefresh);

      if (forceAll) {
        stale = Object.keys(FIELD_DEFS).filter(
          f => !TAXONOMY_LLM_FIELDS.includes(f)
        );
      }

      p.staleDeterministic = stale.filter(
        f => FIELD_DEFS[f]?.source !== "llm"
      );

      const forced = new Set(p.staleDeterministic);

      if (filters.adult != null && typeof p.movie.adult !== "boolean") {
        forced.add("adult");
      }

      if (
        filters.company &&
        (!Array.isArray(p.profile.production_companies_ids) ||
          p.profile.production_companies_ids.length === 0)
      ) {
        forced.add("production_companies_ids");
      }

      if (
        filters.director &&
        (!Array.isArray(p.profile.director_ids) ||
          p.profile.director_ids.length === 0)
      ) {
        forced.add("director_ids");
      }

      if (
        filters.writers &&
        (!Array.isArray(p.profile.writers_ids) ||
          p.profile.writers_ids.length === 0)
      ) {
        forced.add("writers_ids");
      }

      if (
        filters.cast &&
        (!Array.isArray(p.profile.cast_ids) ||
          p.profile.cast_ids.length === 0)
      ) {
        forced.add("cast_ids");
      }

      if (
        filters.keywords &&
        (!Array.isArray(p.profile.keywords_ids) ||
          p.profile.keywords_ids.length === 0)
      ) {
        forced.add("keywords_ids");
      }

      p.staleDeterministic = [...forced];
      if (p.staleDeterministic.includes("dialogue_density_subtitle")) {
        p.profile.dialogue_density_subtitle = null;
        p.dirty = true;
      }
    }

    const ENRICH_CONCURRENCY = SETTINGS.research.enrichmentConcurrency;
    const allCoveredFields = [];
    for (const p of prepared) {
      for (const field of p.csvSeedFields || []) {
        if (FIELD_DEFS[field]) allCoveredFields.push({ movieId: p.movieId, field, source: "csv", confidence: CONFIDENCE.STATIC });
      }
    }

    for (let i = 0; i < prepared.length; i += ENRICH_CONCURRENCY) {
      if (signal?.aborted) return;

      const group = prepared.slice(i, i + ENRICH_CONCURRENCY);

      await Promise.all(group.map(async (p, j) => {
        if (signal?.aborted) return;

        const idx = i + j;

        send({
          type: "step",
          index: idx,
          total,
          title: p.movie.original_title || p.movie.title,
          stage: p.staleDeterministic.length
            ? "zenginleştiriliyor"
            : "önbellekten",
          fields: p.staleDeterministic.slice(0, SETTINGS.research.payload.staleDeterministicFieldsMaxItems)
        });

        try {
          const classic = await enrichClassic(
            env,
            p.movie,
            p.staleDeterministic,
            signal
          );

          for (const [field, value] of Object.entries(classic.updates || {})) {
            if (isUsefulProfileValue(value)) p.profile[field] = mergeFreshProfileValue(p.profile[field], value);
          }
          if (Array.isArray(filters.streamingCustom) && filters.streamingCustom.length) {
            p.profile.streaming_custom_results = await enrichCustomStreaming(
              env, p.movie, filters.streamingCustom, settings.useAI, signal
            );
            p.dirty = true;
          }

          if (classic.errors?.length) {
            p.sourceErrors.push(...classic.errors);
          }

          const covered = [...classic.covered].filter(
            f => p.profile[f] !== undefined && p.profile[f] !== null && isUsefulProfileValue(classic.updates?.[f])
          );

          if (covered.length) {
            p.dirty = true;

            for (const f of covered) {
              allCoveredFields.push({
                movieId: p.movieId,
                field: f,
                source: FIELD_DEFS[f]?.source || "unknown",
                confidence: CONFIDENCE.STATIC
              });
            }
          }
        } catch (e) {
          console.warn("enrich fail:", p.movieId, e.message);

          p.sourceErrors.push({
            source: "enrich",
            error: String(e.message || e)
          });
        }
      }));
    }

    if (allCoveredFields.length) {
      await safePutFieldRowsBatch(env, allCoveredFields);
    }

    for (const p of prepared) {
      if (p.profile.imdbID && !p.profile.imdb_id) {
        p.profile.imdb_id = p.profile.imdbID;
      }

      if (p.movie.imdb_id && !p.profile.imdb_id) {
        p.profile.imdb_id = p.movie.imdb_id;
      }
    }

    if (filters.dialogueDensityMin != null || forceAll) {
      const subtitleTargets = prepared.filter(
        p => forceAll || p.profile.dialogue_density_subtitle == null
      );

      if (subtitleTargets.length) {
        const subFields = [];

        await Promise.all(subtitleTargets.slice(0, SETTINGS.research.subtitleDensityMaxMoviesPerRun).map(async p => {
          try {
            const subtitleMovie = {
              ...p.movie,
              runtime: Number(p.profile.runtime) > 0 ? p.profile.runtime : (p.movie.runtime ?? p.profile.runtime),
              imdb_id: p.profile.imdb_id || p.profile.imdbID || p.movie.imdb_id || p.movie.imdbID,
              imdbID: p.profile.imdbID || p.profile.imdb_id || p.movie.imdbID || p.movie.imdb_id
            };
            const r = await fetchSubtitleDensity(env, subtitleMovie, signal);

            if (r && r.density != null) {
              p.profile.dialogue_density_subtitle = r.density;
              p.dirty = true;

              subFields.push({
                movieId: p.movieId,
                field: "dialogue_density_subtitle",
                source: `subtitles-v7:${r.source || "unknown"}`,
                confidence: CONFIDENCE.SUBTITLES
              });
            }
          } catch (e) {
            console.warn("subtitle fail:", p.movieId, e.message);

            p.sourceErrors.push({
              source: "subtitles",
              error: String(e.message || e)
            });
          }
        }));

        if (subFields.length) {
          await safePutFieldRowsBatch(env, subFields);
        }
      }
    }

    for (const p of prepared) {
      const mg = Array.isArray(p.movie.genre_ids) ? p.movie.genre_ids : [];

      if (mg.length) {
        const pg = Array.isArray(p.profile.genres_ids)
          ? p.profile.genres_ids
          : [];

        const combined = new Set([
          ...pg.map(String),
          ...mg.map(String)
        ]);

        p.profile.genres_ids = [...combined].map(x => {
          const n = Number(x);
          return Number.isFinite(n) ? n : x;
        });
      }
    }

    const needWiki = !!(
      filters.original_work?.include?.length ||
      filters.original_work?.exclude?.length ||
      filters.filming_locations?.include?.length ||
      filters.filming_locations?.exclude?.length ||
      filters.award?.include?.length ||
      filters.award?.exclude?.length
    );

    if (needWiki) {
      const wikiNeeded = prepared.filter(p =>
        [
          "original_work",
          "filming_locations",
          "filming_countries",
          "awards_ids",
          "nominated_ids"
        ].some(f => p.staleDeterministic.includes(f))
      );

      if (wikiNeeded.length) {
        const wikiResults = await wikidataBatch(
          env,
          wikiNeeded.map(p => p.movie),
          signal
        );

        const wikiCovered = [];

        for (const p of wikiNeeded) {
          const rec = wikiResults.get(String(p.movie.id));
          if (!rec) continue;

          let movieCovered = false;

          if (rec.originalWork) {
            p.profile.original_work = rec.originalWork;

            wikiCovered.push({
              movieId: p.movieId,
              field: "original_work",
              source: "wikidata",
              confidence: CONFIDENCE.WIKIDATA
            });

            movieCovered = true;
          }

          if (rec.filmingLocations?.length) {
            p.profile.filming_locations = rec.filmingLocations;

            wikiCovered.push({
              movieId: p.movieId,
              field: "filming_locations",
              source: "wikidata",
              confidence: CONFIDENCE.WIKIDATA
            });

            movieCovered = true;
          }

          if (rec.filmingCountries?.length) {
            p.profile.filming_countries = rec.filmingCountries;

            wikiCovered.push({
              movieId: p.movieId,
              field: "filming_countries",
              source: "wikidata",
              confidence: CONFIDENCE.WIKIDATA
            });

            movieCovered = true;
          }

          if (rec.awards?.length) {
            p.profile.awards_ids = rec.awards;

            wikiCovered.push({
              movieId: p.movieId,
              field: "awards_ids",
              source: "wikidata",
              confidence: CONFIDENCE.WIKIDATA
            });

            movieCovered = true;
          }

          if (rec.nominations?.length) {
            p.profile.nominated_ids = rec.nominations;

            wikiCovered.push({
              movieId: p.movieId,
              field: "nominated_ids",
              source: "wikidata",
              confidence: CONFIDENCE.WIKIDATA
            });

            movieCovered = true;
          }

          if (movieCovered) p.dirty = true;
        }

        if (wikiCovered.length) {
          await safePutFieldRowsBatch(env, wikiCovered);
        }
      }
    }

    // Son zenginleştirmelerden sonra filtre profilini güncelle.
    for (const p of prepared) {
      p.filterProfile = withVisualEvidence(p.profile, visualProfilesMap.get(p.movieId));
    }

    // Taxonomy alanları yerel ilk elemede atlanır.
    const afterLocal = prepared.filter(p =>
      evaluateFilters(
        p.filterProfile || p.profile,
        { ...filters, includeUnknown: true },
        null,
        null,
        null,
        { skipTaxonomy: true }
      ).match
    );

    const taxonomyRequested = taxonomyFieldsNeeded(filters);

    const stage2bFields = (() => {
      if (forceAll && settings.useAI) return LLM_FIELDS;

      const fields = new Set(ratioFieldsNeeded(filters));

      for (const f of locationFieldsNeeded(filters)) {
        fields.add(f);
      }

      if (
        filters.story_locations &&
        (filters.story_locations.include?.length ||
          filters.story_locations.exclude?.length)
      ) {
        if (
          afterLocal.some(
            p => !p.profile.story_locations ||
              !p.profile.story_locations.length
          )
        ) {
          fields.add("story_locations");
        }
      }

      if (
        filters.related_films &&
        (filters.related_films.include?.length ||
          filters.related_films.exclude?.length)
      ) {
        if (
          afterLocal.some(
            p => !p.profile.related_films ||
              !p.profile.related_films.length
          )
        ) {
          fields.add("related_films");
        }
      }

      if (
        filters.color_style &&
        (filters.color_style.include?.length ||
          filters.color_style.exclude?.length)
      ) {
        if (
          afterLocal.some(
            p => !p.profile.color_style ||
              !p.profile.color_style.length
          )
        ) {
          fields.add("color_style");
        }
      }

      const familyFilters = filters.family_content || {};
      const sexDetailsFilter = familyFilters.sex_nudity?.details;
      const hasSexDetailsFilter = !!(
        sexDetailsFilter?.include?.length || sexDetailsFilter?.exclude?.length
      );
      const hasFamilyContentFilter = Object.keys(familyFilters).length > 0;

      if (hasFamilyContentFilter && afterLocal.some(p => {
        const fc = p.profile.family_content;
        if (!fc || typeof fc !== "object") return true;
        if (hasSexDetailsFilter) {
          const details = fc.sex_nudity?.details;
          return !(Array.isArray(details) || Array.isArray(details?.include));
        }
        return false;
      })) {
        fields.add("family_content");
      }

      if (taxonomyRequested.length) {
        for (const f of taxonomyRequested) {
          if (afterLocal.some(p => {
            const val = p.profile[f];
            const isEmpty = !val || (Array.isArray(val) && !val.length);

            if (isEmpty) return true;

            const st = findStaleFields(
              p.profile,
              p.fieldRows || [],
              forceRefresh
            );

            return st.includes(f);
          })) {
            fields.add(f);
          }
        }
      }

      return Array.from(fields);
    })();

    const useStage2b = settings.useAI && stage2bFields.length > 0;

    const hasUnresolvedKeywords =
      Array.isArray(filters.keywords?.__unresolved) &&
      filters.keywords.__unresolved.length > 0;

    const useStage1 =
      settings.useAI &&
      (hasSemanticFilters(filters) || hasUnresolvedKeywords || !!aiInstruction);

    const stage1UseSearch = settings.useWebResearch;

    let semanticVerdicts = new Map();
    let stage1Error = null;

    if (useStage2b) {
      send({
        type: "step",
        index: 0,
        total: afterLocal.length,
        title: "Oransal/semantik alanlar dolduruluyor",
        stage: "sınıflandırılıyor",
        fields: stage2bFields.slice(0, SETTINGS.research.payload.stage2bFieldsMaxItems)
      });

      const needMap = new Map();

      for (const p of afterLocal) {
        const stale = findStaleFields(
          p.profile,
          p.fieldRows || [],
          forceRefresh
        );

        const need = stage2bFields.filter(f => {
          if (forceAll) return true;

          const val = p.profile[f];
          const isEmpty = !val || (Array.isArray(val) && !val.length);

          if (isEmpty) return true;

          if (f === "family_content") {
            const requested = filters.family_content || {};
            const sexDetails = requested.sex_nudity?.details;
            if (sexDetails?.include?.length || sexDetails?.exclude?.length) {
              const stored = val?.sex_nudity?.details;
              if (!(Array.isArray(stored) || Array.isArray(stored?.include))) {
                return true;
              }
            }
          }

          if (FIELD_DEFS[f]?.source === "llm" && stale.includes(f)) {
            return true;
          }

          return false;
        });

        if (need.length) needMap.set(p.movieId, need);
      }

      if (needMap.size > 0 && !signal?.aborted) {
        const groupsBySignature = new Map();

        for (const p of afterLocal) {
          const need = needMap.get(p.movieId);
          if (!need) continue;

          const sig = [...need].sort().join("|");

          if (!groupsBySignature.has(sig)) {
            groupsBySignature.set(sig, {
              fields: need,
              movies: []
            });
          }

          groupsBySignature.get(sig).movies.push(p);
        }

        let groupsToProcess;

        if (groupsBySignature.size <= MAX_STAGE2_GROUPS) {
          groupsToProcess = [...groupsBySignature.values()];

          console.log(
            `[stage2] ${groupsToProcess.length} grup: ${
              groupsToProcess.map(
                g => `${g.movies.length}f×${g.fields.length}a`
              ).join(", ")
            }`
          );
        } else {
          const allFields = [
            ...new Set([].concat(...[...needMap.values()]))
          ];

          const allMovies = afterLocal.filter(
            p => needMap.has(p.movieId)
          );

          groupsToProcess = [{
            fields: allFields,
            movies: allMovies
          }];

          console.log(
            `[stage2] union (${allFields.length} alan, ${allMovies.length} film)`
          );
        }

        for (const group of groupsToProcess) {
          if (signal?.aborted) break;

          const llmConf = new Map();
          let stage2Results = new Map();

          try {
            stage2Results = await fillDetailsBatch(
              env,
              group.movies.map(p => p.movie),
              group.fields,
              signal,
              { method: "stage2", aiInstruction, language: outputLanguage },
              llmConf
            );
          } catch (e) {
            console.warn(
              `[stage2 generation fail] ${group.fields.join(",")}:`,
              String(e.message || e).slice(0, 200)
            );

            continue;
          }

          const llmCovered = [];

          for (const p of group.movies) {
            if (signal?.aborted) break;

            const updates = stage2Results.get(String(p.movie.id)) || {};

            if (!Object.keys(updates).length) continue;

            for (const [field, value] of Object.entries(updates)) if (isUsefulProfileValue(value)) p.profile[field] = mergeFreshProfileValue(p.profile[field], value);

            const confMap = llmConf.get(String(p.movie.id)) || {};

            const covered = Object.keys(updates).filter(
              f => p.profile[f] !== undefined && p.profile[f] !== null
            );

            if (covered.length) {
              p.dirty = true;

              for (const f of covered) {
                llmCovered.push({
                  movieId: p.movieId,
                  field: f,
                  source: "llm",
                  confidence: confMap[f] ?? CONFIDENCE.LLM
                });
              }
            }
          }

          // DB yazma hatası AI hatası gibi ele alınmaz.
          if (llmCovered.length) {
            await safePutFieldRowsBatch(env, llmCovered);
          }
        }
      }
    }

    // Semantik filtreler ve kullanıcı talimatı, oran/detay alanları da
    // üretiliyor olsa bile ayrı bir sınıflandırma aşamasında değerlendirilir.
    if (useStage1 && afterLocal.length) {
      send({
        type: "step",
        index: 0,
        total: afterLocal.length,
        title: "Semantik filtre uygulanıyor",
        stage: "sınıflandırılıyor",
        fields: []
      });

      // Şema + taksonomi + aktif filtreler + özel talimat tek imzada tutulur.
      const signatureInput = `${outputLanguage}|${aiInstruction}`;
      const instructionHash = signatureInput
        .split("").reduce((hash, char) => Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36);
      const signature = semanticSignature(filters, { instructionHash });

      const cachedVerdicts = await getVerdictsBatch(
        env,
        afterLocal.map(p => p.movieId),
        signature
      );

      const cacheMisses = [];
      let cacheHits = 0;
      let expiredOrUnknown = 0;

      for (const p of afterLocal) {
        const cached = cachedVerdicts.get(p.movieId);

        if (cached && cached.verdict !== "unknown" && !forceRefresh) {
          semanticVerdicts.set(p.movieId, cached);
          cacheHits++;
        } else {
          if (cached) expiredOrUnknown++;
          cacheMisses.push(p);
        }
      }

      const cacheStat = {
        inputMovies: afterLocal.length, cacheHits, cacheMisses: cacheMisses.length,
        expiredOrUnknown, forceRefresh: !!forceRefresh
      };
      console.info("[filter-cache]", JSON.stringify({
        schemaVersion: SCHEMA_VERSION, taxonomyVersion: TAXONOMY_VERSION,
        signatureVersioned: true, ...cacheStat, instructionHash
      }));
      await safePutFilterCacheStat(env, cacheStat);

      if (cacheMisses.length) {
        const newVerdicts = [];

        try {
          const configAll = await getAllConfig(env);
          const baseSentence = buildFilterSentence(filters);
          const sentence = [baseSentence, aiInstruction ? `Kullanıcının özel talimatına göre değerlendir: ${aiInstruction}` : ""]
            .filter(Boolean).join("\n");
          const baseContext = buildFilterContext(filters, configAll);
          const context = aiInstruction ? `${baseContext}\n\nKULLANICININ YAPAY ZEKAYA ÖZEL TALİMATI (en fazla 300 karakter):\n${aiInstruction}\nBu talimatı filtrelerle çelişmediği sürece dikkate al; doğrulanmamış bilgi uydurma.` : baseContext;
          const batchSize = Math.min(5, cacheMisses.length);

          for (
            let start = 0;
            start < cacheMisses.length;
            start += batchSize
          ) {
            if (signal?.aborted) break;

            const chunk = cacheMisses.slice(start, start + batchSize);

            try {
              const verdicts = await classifyBatch(
                env,
                chunk.map(p => p.movie),
                sentence,
                context,
                stage1UseSearch,
                signal,
                { movie_id: chunk[0].movieId, aiInstruction, aiInstructionLength: aiInstruction.length, language: outputLanguage }
              );

              for (const p of chunk) {
                const v = verdicts.get(String(p.movie.id)) || {
                  verdict: "unknown",
                  reason: "LLM yanıt vermedi"
                };

                semanticVerdicts.set(p.movieId, v);

                if (v.verdict !== "unknown") {
                  newVerdicts.push({
                    movieId: p.movieId,
                    verdict: v.verdict,
                    reason: v.reason
                  });
                }
              }
            } catch (e) {
              console.warn("stage1 chunk:", e.message);
              stage1Error = e.message;

              for (const p of chunk) {
                if (!semanticVerdicts.has(p.movieId)) {
                  semanticVerdicts.set(p.movieId, {
                    verdict: "unknown",
                    reason: "LLM başarısız"
                  });
                }
              }
            }
          }
        } catch (e) {
          console.warn("stage1 fail:", e.message);
          stage1Error = e.message;
        }

        if (newVerdicts.length) {
          await safePutVerdictsBatch(env, newVerdicts, signature);
        }
      }
    }

    const movieIds = afterLocal.map(p => p.movieId);
    const listsMap = await getMovieLists(env, movieIds);

    let siteRatingMap = new Map();

    try {
      if (afterLocal.length) {
        siteRatingMap = await getSiteRatingsBatch(
          env,
          afterLocal.map(p => ({
            id: p.movie.id,
            imdbID: p.profile.imdbID || p.profile.imdb_id
          }))
        );
      }
    } catch (e) {
      console.warn("site-rating batch:", e.message);
    }

    const profileUpdates = [];
    const results = [];

    for (const p of afterLocal) {
      try {
        const verdict = semanticVerdicts.get(p.movieId) || null;

        const evalProfile = withVisualEvidence(p.profile, visualProfilesMap.get(p.movieId));
        const evalResult = evaluateFilters(
          evalProfile,
          filters,
          verdict,
          p.metatakeLocations,
          p.filmmap
        );

        if (p.dirty || p.staleDeterministic.length) {
          profileUpdates.push({
            movieId: p.movieId,
            title: p.movie.title || p.profile.title || p.profile.original_title,
            year: yearOf(p.movie),
            data: p.profile
          });
        }

        const movieLists = listsMap.get(p.movieId) || [];

        const locInfo = getLocationCount(
          p.profile,
          p.metatakeLocations,
          p.filmmap
        );

        const siteRating = siteRatingMap.get(String(p.movie.id)) || {
          avg: null,
          count: 0
        };

        const result = {
          id: p.movie.id,
          ...p.movie,
          ...p.profile,
          // Keep the source/original title separate from locale-specific TMDB display data.
          original_title: p.movie.original_title || p.profile.original_title || p.movie.title || p.profile.title,
          [`title_${outputLanguage}`]: p.profile[`title_${outputLanguage}`] || p.movie.title || null,
          [`overview_${outputLanguage}`]: p.profile[`overview_${outputLanguage}`] || p.movie.overview || null,
          localized_language: outputLanguage,
          filter_match: evalResult.match,
          filter_reasons: evalResult.reasons,
          unknown: evalResult.unknown,
          conflicts: evalResult.conflicts,
          semantic_used: useStage1,
          semantic_ok: useStage1 && !!verdict && verdict.verdict !== "unknown",
          stage1_error: stage1Error,
          stage2b_used: useStage2b,
          web_used: useStage1 && stage1UseSearch,
          web_ok: false,
          ai_model_used: useStage1 || useStage2b
            ? "Gemini 3.x Flash / Groq GPT-OSS"
            : null,
          location_count: locInfo.count,
          location_count_estimated: locInfo.estimated,
          location_count_source: locInfo.source,
          related_films_detail: mergeRelatedFilmLists(
            p.profile.related_films_detail,
            p.profile.related_films
          ),
          color_style: Array.isArray(p.profile.color_style)
            ? p.profile.color_style
            : null,
          movie_lists: movieLists,
          site_rating: siteRating.avg,
          site_rating_count: siteRating.count,
          _fromCache: p.staleDeterministic.length === 0,
          _source_errors: p.sourceErrors.length
            ? p.sourceErrors
            : null
        };

        for (const f of [
          "director",
          "writers",
          "cast",
          "producers",
          "actors"
        ]) {
          if (result[f] !== undefined) {
            result[f] = sanitizePeopleField(result[f]);
          }
        }

        results.push(result);

        send({
          type: "movie",
          index: results.length - 1,
          total,
          movie: result
        });
      } catch (perMovieErr) {
        console.error(
          `[research] per-movie fail (${p.movieId}):`,
          perMovieErr.stack || perMovieErr.message
        );

        try {
          const fallback = {
            id: p.movie.id,
            ...p.movie,
            ...p.profile,
            filter_match: false,
            filter_reasons: [
              "İşleme hatası: " + perMovieErr.message
            ],
            unknown: true,
            conflicts: false,
            _source_errors: [{
              source: "internal",
              error: String(perMovieErr.message)
            }]
          };

          results.push(fallback);

          send({
            type: "movie",
            index: results.length - 1,
            total,
            movie: fallback
          });
        } catch {}
      }
    }

    if (profileUpdates.length) {
      await safePutProfileRowsBatch(env, profileUpdates, forceRefresh);
    }

    for (const result of results) {
      result._persistence_status = getPersistenceStatus(persistenceState, persistenceErrors);
      result._persistence_errors = persistenceErrors.length ? persistenceErrors.slice() : null;
    }
    send({ type: "done", movies: results, persistence: {
      status: getPersistenceStatus(persistenceState, persistenceErrors),
      attempted: persistenceState.attempted,
      succeeded: persistenceState.succeeded,
      errors: persistenceErrors
    } });
  } catch (err) {
    console.error("handleResearchStream fatal:", err);

    try {
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            type: "error",
            message: String(err.message || err)
          })}\n\n`
        )
      );
    } catch {}
  } finally {
    try {
      controller.close();
    } catch {}
  }
}

function isUsefulProfileValue(value) {
  if (value === undefined || value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.values(value).some(isUsefulProfileValue);
  return true;
}
function mergeProfileArrays(previous, incoming, preferIncoming) {
  const merged = new Map();
  const keyOf = value => value && typeof value === "object"
    ? String(value.id ?? value.tmdb_id ?? value.imdb_id ?? value.name ?? value.title ?? JSON.stringify(value))
    : String(value);
  for (const value of Array.isArray(previous) ? previous : []) merged.set(keyOf(value), value);
  for (const value of Array.isArray(incoming) ? incoming : []) {
    if (!isUsefulProfileValue(value)) continue;
    const key = keyOf(value);
    merged.set(key, merged.has(key) && value && typeof value === "object" && typeof merged.get(key) === "object"
      ? mergeFreshProfileValue(merged.get(key), value)
      : value);
  }
  return [...merged.values()];
}
function mergeFreshProfileValue(previous, incoming) {
  if (!isUsefulProfileValue(incoming)) return previous;
  if (Array.isArray(incoming)) return mergeProfileArrays(previous, incoming, true);
  if (previous && incoming && typeof previous === "object" && typeof incoming === "object" && !Array.isArray(previous) && !Array.isArray(incoming)) {
    const merged = { ...previous };
    for (const [key, value] of Object.entries(incoming)) if (isUsefulProfileValue(value)) merged[key] = mergeFreshProfileValue(previous[key], value);
    return merged;
  }
  return incoming;
}
function mergeCsvSeedValue(previous, incoming) {
  if (!isUsefulProfileValue(incoming)) return previous;
  if (Array.isArray(incoming)) return mergeProfileArrays(previous, incoming, false);
  if (previous && incoming && typeof previous === "object" && typeof incoming === "object" && !Array.isArray(previous) && !Array.isArray(incoming)) {
    const merged = { ...previous };
    for (const [key, value] of Object.entries(incoming)) if (isUsefulProfileValue(value)) merged[key] = mergeCsvSeedValue(previous[key], value);
    return merged;
  }
  return isUsefulProfileValue(previous) ? previous : incoming;
}
function globalCsvProfileFields(movie) {
  if (movie?._global_movie !== true) return {};
  const out = {};
  for (const field of ["original_language", "spoken_languages", "overview", "keywords", "production_companies", "budget", "revenue", "adult", "poster_path", "backdrop_path"]) {
    if (isUsefulProfileValue(movie[field])) out[field] = movie[field];
  }
  if (Array.isArray(movie.writers) && movie.writers.length) out.writers = movie.writers.map(value => typeof value === "object" ? value : ({ name: String(value).trim(), profile_path: null })).filter(value => value.name || value.original_name);
  if (Array.isArray(movie.cast_names) && movie.cast_names.length) out.cast = movie.cast_names.map(value => typeof value === "object" ? value : ({ name: String(value).trim(), profile_path: null })).filter(value => value.name || value.original_name);
  if (Array.isArray(movie.genres) && movie.genres.length) out.genres = movie.genres;
  if (Array.isArray(movie.director) && movie.director.length) out.director = movie.director;
  if (isUsefulProfileValue(movie.imdbRating)) out.imdbRating = movie.imdbRating;
  if (isUsefulProfileValue(movie.imdbVotes)) out.imdbVotes = String(movie.imdbVotes);
  if (isUsefulProfileValue(movie.vote_average)) out.vote_average = movie.vote_average;
  if (isUsefulProfileValue(movie.vote_count)) out.vote_count = movie.vote_count;
  if (isUsefulProfileValue(movie.runtime)) out.runtime = movie.runtime;
  if (isUsefulProfileValue(movie.release_date)) out.release_date = movie.release_date;
  if (isUsefulProfileValue(movie.original_title || movie.title_original)) out.original_title = movie.original_title || movie.title_original;
  if (isUsefulProfileValue(movie.title)) out.title = movie.title;
  return out;
}

export async function handleMovieDetails(env, body, signal) {
  const movie = body?.movie && typeof body.movie === "object" ? { ...body.movie } : null;

  if (!movie || !movie.id) {
    throw Object.assign(new Error("movie gerekli"), { status: 400 });
  }

  const forceAll = body.forceAll === true;
  const forceTaxonomy = body.forceTaxonomy === true;
  const aiInstruction = normalizeAiInstruction(body);
  const outputLanguage = normalizeOutputLanguage(body);
  movie._uiLanguage = outputLanguage;
  const movieId = movieKey(movie);
  const persistenceErrors = [];
  const persistenceState = { attempted: 0, succeeded: 0 };
  const safePutFieldRows = (...args) => persistWithoutStopping(persistenceErrors, "field-rows", () => putFieldRows(...args), persistenceState);
  const safePutProfileRow = (...args) => persistWithoutStopping(persistenceErrors, "profile-row", () => putProfileRow(...args), persistenceState);

  const existing = await getProfileRow(env, movieId);
  const fieldRows = await getFieldRows(env, movieId);
  const profile = { ...(existing?.data || {}) };
  const importedFields = globalCsvProfileFields(movie);
  const importedApplied = [];
  for (const [field, value] of Object.entries(importedFields)) {
    const next = mergeCsvSeedValue(profile[field], value);
    if (JSON.stringify(next) !== JSON.stringify(profile[field])) { profile[field] = next; importedApplied.push(field); }
  }
  const requestedOnlyFields = Array.isArray(body.onlyFields)
    ? [...new Set(body.onlyFields.map(value => String(value || "").trim()).filter(value => FIELD_DEFS[value]))]
    : null;
  if (Array.isArray(body.onlyFields) && (!requestedOnlyFields || requestedOnlyFields.length !== body.onlyFields.length || !requestedOnlyFields.length)) {
    throw Object.assign(new Error("Yenilenecek alan listesi geçersiz."), { status: 400 });
  }
  const targetedRefresh = Array.isArray(requestedOnlyFields);
  const shouldSeed = field => !targetedRefresh || requestedOnlyFields.includes(field);
  const adultFlagChanged = shouldSeed("adult") && typeof movie.adult === "boolean" && profile.adult !== movie.adult;
  if (adultFlagChanged) profile.adult = movie.adult;

  if (shouldSeed("vote_average") && !profile.vote_average && movie.vote_average != null) profile.vote_average = movie.vote_average;
  if (shouldSeed("vote_count") && !profile.vote_count && movie.vote_count != null) profile.vote_count = movie.vote_count;
  if (shouldSeed("overview") && !profile.overview && movie.overview) profile.overview = movie.overview;
  if (shouldSeed("poster_path") && profile.poster_path === undefined && movie.poster_path) profile.poster_path = movie.poster_path;
  if (shouldSeed("release_date") && !profile.release_date && movie.release_date) profile.release_date = movie.release_date;
  if (shouldSeed("imdb_id") && !profile.imdb_id && movie.imdb_id) profile.imdb_id = movie.imdb_id;

  if (!movie.imdb_id && profile.imdb_id) {
    movie.imdb_id = profile.imdb_id;
  }

  if (!movie.imdb_id && profile.imdbID) {
    movie.imdb_id = profile.imdbID;
  }

  if (shouldSeed("genres_ids") && Array.isArray(movie.genre_ids) && movie.genre_ids.length) {
    const pg = Array.isArray(profile.genres_ids)
      ? profile.genres_ids
      : [];

    const combined = new Set([
      ...pg.map(String),
      ...movie.genre_ids.map(String)
    ]);

    profile.genres_ids = [...combined].map(x => {
      const n = Number(x);
      return Number.isFinite(n) ? n : x;
    });
  }

  const fmCache = targetedRefresh ? [] : await getFilmmapCache(env, movieId);
  const mtCache = targetedRefresh ? null : await getMetatakeExtendedCache(env, movieId);

  let metatakeLocations = null;
  let filmmapLocationsList = fmCache || [];
  let mt = mtCache;

  if (!targetedRefresh && (!fmCache || !mtCache)) {
    const tasks = [];

    if (!fmCache) {
      tasks.push(
        filmmapLocations(env, movie, signal).catch(e => {
          console.warn("filmmap details:", e.message);
          return { locations: [] };
        })
      );
    } else {
      tasks.push(Promise.resolve({ locations: fmCache }));
    }

    if (!mtCache) {
      tasks.push(
        metatakeExtended(env, movie, signal).catch(e => {
          console.warn("metatake details:", e.message);
          return null;
        })
      );
    } else {
      tasks.push(Promise.resolve(mtCache));
    }

    const [fmRes, mtRes] = await Promise.all(tasks);

    filmmapLocationsList = fmRes?.locations || filmmapLocationsList;
    mt = mtRes || mt;
  }

  let dirty = adultFlagChanged || importedApplied.length > 0;
  const sourceErrors = [];
  const targetedSourceCovered = new Set();
  const sourceHasFreshValue = new Set();
  if (importedApplied.length) {
    await safePutFieldRows(env, movieId, importedApplied, Object.fromEntries(importedApplied.map(field => [field, "csv"])), Object.fromEntries(importedApplied.map(field => [field, CONFIDENCE.STATIC])));
  }
  if (targetedRefresh && (requestedOnlyFields.includes("site_rating") || requestedOnlyFields.includes("site_rating_count"))) {
    targetedSourceCovered.add("site_rating");
    targetedSourceCovered.add("site_rating_count");
    // Disfilm kullanıcı puanları yapay zekâ tarafından tahmin edilmez; gerçek oy tablosu tek kaynaktır.
    try {
      const siteRating = await getSiteRatingForMovie(env, {
        movieId, tmdbId: movie.id,
        imdbId: profile.imdbID || profile.imdb_id || movie.imdb_id || movie.imdbID
      });
      const siteFields = [];
      if (siteRating?.avg != null) { profile.site_rating = siteRating.avg; siteFields.push("site_rating"); sourceHasFreshValue.add("site_rating"); }
      if (siteRating?.count != null) { profile.site_rating_count = siteRating.count; siteFields.push("site_rating_count"); sourceHasFreshValue.add("site_rating_count"); }
      if (siteFields.length) {
        dirty = true;
        await safePutFieldRows(env, movieId, siteFields, Object.fromEntries(siteFields.map(field => [field, "site"])), Object.fromEntries(siteFields.map(field => [field, CONFIDENCE.STATIC])));
      }
    } catch (error) { sourceErrors.push({ source: "site", error: String(error?.message || error).slice(0, 240) }); }
  }

  if (targetedRefresh) {
    const wikidataFields = ["original_work", "filming_locations", "filming_countries", "awards_ids", "nominated_ids"];
    const requestedWiki = requestedOnlyFields.filter(field => wikidataFields.includes(field));
    if (requestedWiki.length) {
      const wikiResults = await wikidataBatch(env, [movie], signal);
      const rec = wikiResults.get(String(movie.id));
      const map = { original_work: rec?.originalWork, filming_locations: rec?.filmingLocations, filming_countries: rec?.filmingCountries, awards_ids: rec?.awards, nominated_ids: rec?.nominations };
      const fields = [];
      for (const field of requestedWiki) {
        const value = map[field];
        if (value != null && value !== "" && (!Array.isArray(value) || value.length)) { profile[field] = value; fields.push(field); targetedSourceCovered.add(field); sourceHasFreshValue.add(field); }
      }
      if (fields.length) {
        dirty = true;
        await safePutFieldRows(env, movieId, fields, Object.fromEntries(fields.map(field => [field, "wikidata"])), Object.fromEntries(fields.map(field => [field, CONFIDENCE.WIKIDATA])));
      }
    }

    if (requestedOnlyFields.includes("filmmap_locations")) {
      try {
        const result = await filmmapLocations(env, movie, signal);
        if (Array.isArray(result?.locations) && result.locations.length) {
          profile.filmmap_locations = result.locations; dirty = true; targetedSourceCovered.add("filmmap_locations");
          await safePutFieldRows(env, movieId, ["filmmap_locations"], { filmmap_locations: "filmmap" }, { filmmap_locations: CONFIDENCE.STATIC });
        } else if (result?.error) sourceErrors.push({ source: "filmmap", error: String(result.error).slice(0, 240) });
      } catch (error) { sourceErrors.push({ source: "filmmap", error: String(error?.message || error).slice(0, 240) }); }
    }

    const metatakeFields = ["story_locations", "related_films", "related_films_detail", "location_count", "metatake_locations", "metatake_confidence"];
    const requestedMeta = requestedOnlyFields.filter(field => metatakeFields.includes(field));
    if (requestedMeta.length) {
      try {
        const result = await metatakeExtended(env, movie, signal);
        if (result) {
          const map = {
            story_locations: result.narrative_setting,
            related_films: result.kindred_films,
            related_films_detail: result.kindred_full,
            location_count: Array.isArray(result.locations) && result.locations.length ? result.locations.length : null,
            metatake_locations: result.locations,
            metatake_confidence: result.confidence
          };
          const fields = [];
          for (const field of requestedMeta) {
            const value = map[field];
            if (value != null && value !== "" && (!Array.isArray(value) || value.length)) { profile[field] = value; fields.push(field); targetedSourceCovered.add(field); sourceHasFreshValue.add(field); }
          }
          if (fields.length) {
            dirty = true;
            await safePutFieldRows(env, movieId, fields, Object.fromEntries(fields.map(field => [field, "metatake"])), Object.fromEntries(fields.map(field => [field, CONFIDENCE.STATIC])));
          }
        }
      } catch (error) { sourceErrors.push({ source: "metatake", error: String(error?.message || error).slice(0, 240) }); }
    }

    if (requestedOnlyFields.includes("streaming_custom_results")) {
      const fieldOptions = body.fieldOptions && typeof body.fieldOptions === "object" ? body.fieldOptions : {};
      const platforms = Array.isArray(fieldOptions.platforms) ? fieldOptions.platforms.map(value => String(value || "").trim()).filter(value => value.length >= 2 && value.length <= 100).slice(0, 20) : [];
      if (!platforms.length) throw Object.assign(new Error("Özel platform alanını yenilemek için arama filtresinde en az bir özel platform seçin."), { status: 400 });
      const result = await enrichCustomStreaming(env, movie, platforms, fieldOptions.useAI !== false, signal);
      if (Array.isArray(result) && result.length) {
        profile.streaming_custom_results = result; dirty = true; targetedSourceCovered.add("streaming_custom_results"); sourceHasFreshValue.add("streaming_custom_results");
        await safePutFieldRows(env, movieId, ["streaming_custom_results"], { streaming_custom_results: "tavily" }, { streaming_custom_results: CONFIDENCE.STATIC });
      }
    }
  }

  if (
    filmmapLocationsList?.length &&
    (!profile.filming_locations || !profile.filming_locations.length)
  ) {
    const names = filmingNamesFromFilmmap(filmmapLocationsList);

    if (names.length) {
      profile.filming_locations = names;
      dirty = true;
    }
  }

  if (mt) {
    if (
      mt.narrative_setting?.length &&
      (!profile.story_locations || !profile.story_locations.length)
    ) {
      profile.story_locations = mt.narrative_setting;
      dirty = true;
    }

    if (mt.kindred_films?.length && (!profile.related_films || !profile.related_films.length)) {
      profile.related_films = mt.kindred_films;
      dirty = true;
    }
    if (mt.kindred_full?.length || mt.kindred_films?.length) {
      const combinedRelated = mergeRelatedFilmLists(
        profile.related_films_detail,
        mt.kindred_full?.length ? mt.kindred_full : mt.kindred_films
      );
      if (combinedRelated.length && JSON.stringify(combinedRelated) !== JSON.stringify(profile.related_films_detail || [])) {
        profile.related_films_detail = combinedRelated;
        dirty = true;
      }
    }

    if (mt.awards?.length) {
      const before = Array.isArray(profile.awards_ids)
        ? profile.awards_ids.length
        : 0;

      const values = new Set(profile.awards_ids || []);

      for (const award of mt.awards) {
        values.add(String(award));
      }

      profile.awards_ids = [...values];

      if (profile.awards_ids.length !== before) {
        dirty = true;
      }
    }

    if (mt.locations?.length) {
      metatakeLocations = mt.locations;
    }
  }

  const stale = targetedRefresh
    ? requestedOnlyFields.filter(field => !targetedSourceCovered.has(field))
    : findStaleFields(profile, fieldRows, forceAll);

  const staleDet = stale.filter(
    f => FIELD_DEFS[f]?.source !== "llm"
  );
  if (stale.includes("dialogue_density_subtitle") && profile.dialogue_density_subtitle != null) {
    profile.dialogue_density_subtitle = null;
    dirty = true;
  }

  const staleLLM = stale.filter(
    f => FIELD_DEFS[f]?.source === "llm"
  );

  if (staleDet.length) {
    const classic = await enrichClassic(
      env,
      movie,
      staleDet,
      signal
    );
    const mdblistRatingFields = ["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","metacritic_user_score","letterboxd","trakt","rogerebert"];
    const mdblistDirectFields = ["mdblist_ratings","parents_guide","awards_won","awards_nominated","reviews","formats","justwatch","release_dates_digital","release_dates_physical"];
    const requestedMDBFields = targetedRefresh ? requestedOnlyFields.filter(field => mdblistRatingFields.includes(field) || mdblistDirectFields.includes(field)) : [];
    if (requestedMDBFields.length && classic.updates?.mdblist) {
      const fresh = classic.updates.mdblist;
      const current = profile.mdblist || {};
      let next = { ...current };
      const staticMDBFields = [];
      for (const field of requestedMDBFields) {
        targetedSourceCovered.add(field);
        if (mdblistRatingFields.includes(field)) {
          const incoming = fresh.ratings?.[field];
          if (isUsefulProfileValue(incoming?.value) || isUsefulProfileValue(incoming?.votes)) {
            next.ratings = { ...(next.ratings || {}), [field]: mergeFreshProfileValue(current.ratings?.[field], incoming) };
            staticMDBFields.push(field);
            if (isUsefulProfileValue(incoming?.value) && isUsefulProfileValue(incoming?.votes)) sourceHasFreshValue.add(field);
          }
        } else if (field === "mdblist_ratings") {
          const incomingRatings = fresh.ratings || {};
          const ratings = { ...(next.ratings || {}) };
          for (const [key, incoming] of Object.entries(incomingRatings)) {
            if (isUsefulProfileValue(incoming?.value) || isUsefulProfileValue(incoming?.votes)) { ratings[key] = mergeFreshProfileValue(ratings[key], incoming); staticMDBFields.push(field); }
          }
          if (Object.keys(ratings).length) next.ratings = ratings;
          if (Object.values(incomingRatings).some(item => isUsefulProfileValue(item?.value))) sourceHasFreshValue.add(field);
        } else if (field === "release_dates_digital" || field === "release_dates_physical") {
          const key = field.endsWith("digital") ? "digital" : "physical";
          const incoming = fresh.release_dates?.[key];
          if (isUsefulProfileValue(incoming)) { next.release_dates = { ...(next.release_dates || {}), [key]: incoming }; staticMDBFields.push(field); sourceHasFreshValue.add(field); }
        } else {
          const incoming = fresh[field];
          if (isUsefulProfileValue(incoming)) { next[field] = mergeFreshProfileValue(next[field], incoming); staticMDBFields.push(field); sourceHasFreshValue.add(field); }
        }
      }
      if (staticMDBFields.length) {
        profile.mdblist = next; dirty = true;
        await safePutFieldRows(env, movieId, [...new Set(staticMDBFields)], Object.fromEntries([...new Set(staticMDBFields)].map(field => [field, "mdblist"])), Object.fromEntries([...new Set(staticMDBFields)].map(field => [field, CONFIDENCE.STATIC])));
      }
    }

    const classicUpdates = targetedRefresh
      ? Object.fromEntries(Object.entries(classic.updates || {}).filter(([field]) => requestedOnlyFields.includes(field) || (field.startsWith("overview_") && requestedOnlyFields.includes("overview")) || (field === "omdb_ratings" && (requestedOnlyFields.includes("omdb_ratings") || requestedOnlyFields.some(target => target === "imdbRating" || target === "imdbVotes")))))
      : (classic.updates || {});
    for (const field of requestedOnlyFields || []) {
      if (field === "omdb_ratings") {
        const omdbValue = classic.updates?.omdb_ratings;
        if (isUsefulProfileValue(omdbValue?.rotten_tomatoes_tomatometer)) sourceHasFreshValue.add(field);
      } else if (isUsefulProfileValue(classicUpdates[field])) sourceHasFreshValue.add(field);
      if (field === "overview" && isUsefulProfileValue(classicUpdates.overview)) sourceHasFreshValue.add(field);
      if (field === "imdbRating" && isUsefulProfileValue(classicUpdates.imdbRating)) sourceHasFreshValue.add(field);
      if (field === "imdbVotes" && isUsefulProfileValue(classicUpdates.imdbVotes)) sourceHasFreshValue.add(field);
      if (["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","metacritic_user_score","letterboxd","trakt","rogerebert"].includes(field) && isUsefulProfileValue(classic.updates?.mdblist?.ratings?.[field]?.value) && isUsefulProfileValue(classic.updates?.mdblist?.ratings?.[field]?.votes)) sourceHasFreshValue.add(field);
      if (field === "mdblist_ratings" && Object.values(classic.updates?.mdblist?.ratings || {}).some(item => isUsefulProfileValue(item?.value))) sourceHasFreshValue.add(field);
      if (["parents_guide","awards_won","awards_nominated","reviews","formats","justwatch"].includes(field) && isUsefulProfileValue(classic.updates?.mdblist?.[field])) sourceHasFreshValue.add(field);
      if (field === "release_dates_digital" && isUsefulProfileValue(classic.updates?.mdblist?.release_dates?.digital)) sourceHasFreshValue.add(field);
      if (field === "release_dates_physical" && isUsefulProfileValue(classic.updates?.mdblist?.release_dates?.physical)) sourceHasFreshValue.add(field);
    }
    for (const [field, value] of Object.entries(classicUpdates)) {
      if (field === "omdb_ratings" && isUsefulProfileValue(value)) profile[field] = mergeFreshProfileValue(profile[field], value);
      else if (isUsefulProfileValue(value)) profile[field] = mergeFreshProfileValue(profile[field], value);
    }
    if (targetedRefresh && classic.updates?.omdb_ratings) {
      const checkedOMDbFields = requestedOnlyFields.filter(field => (field === "imdbRating" || field === "imdbVotes") && profile[field] == null);
      if (checkedOMDbFields.length) await safePutFieldRows(env, movieId, checkedOMDbFields, Object.fromEntries(checkedOMDbFields.map(field => [field, "omdb"])), Object.fromEntries(checkedOMDbFields.map(field => [field, CONFIDENCE.STATIC])));
    }

    if (classic.errors?.length) {
      sourceErrors.push(...classic.errors);
    }

    const covered = [...classic.covered].filter(
      f => (!targetedRefresh || requestedOnlyFields.includes(f)) && profile[f] !== undefined && profile[f] !== null && isUsefulProfileValue(classic.updates?.[f])
    );

    if (covered.length) dirty = true;

    const confLookup = {};

    for (const f of covered) {
      confLookup[f] = CONFIDENCE.STATIC;
    }

    await safePutFieldRows(
      env,
      movieId,
      covered,
      Object.fromEntries(
        covered.map(f => [f, f === "actor_count" && classic.updates.actor_count_source ? (classic.updates.actor_count_source === "mdblist_keyword_tag" ? "mdblist" : classic.updates.actor_count_source) : (FIELD_DEFS[f]?.source || "unknown")])
      ),
      confLookup
    );
  }

  if (Array.isArray(movie.genre_ids) && movie.genre_ids.length) {
    const pg = Array.isArray(profile.genres_ids)
      ? profile.genres_ids
      : [];

    const combined = new Set([
      ...pg.map(String),
      ...movie.genre_ids.map(String)
    ]);

    profile.genres_ids = [...combined].map(x => {
      const n = Number(x);
      return Number.isFinite(n) ? n : x;
    });
  }

  if (staleLLM.length || forceAll) {
    const llmFieldsToFill = (
      forceAll ? LLM_FIELDS : staleLLM
    ).filter(f => !TAXONOMY_LLM_FIELDS.includes(f));

    if (llmFieldsToFill.length) {
      let updates = new Map();
      const llmConf = new Map();

      try {
        const movieForAI = { ...movie, ...profile };

        updates = await fillDetailsBatch(
          env,
          [movieForAI],
          llmFieldsToFill,
          signal,
          {
            movie_id: movieId,
            aiInstruction,
            language: outputLanguage,
            maxAttempts: 3,
            timeoutMs: 30000
          },
          llmConf
        );
      } catch (e) {
        console.warn("stage2 details generation fail:", e.message);

        sourceErrors.push({
          source: "llm",
          error: String(e.message || e)
        });
      }

      const u = updates.get(String(movie.id)) || {};

      // AI çıktısı boş related_films döndürürse mevcut TMDB/Metatake verisini koru.
      if (u.related_films !== undefined || u.related_films_detail !== undefined) {
        const prevRelated = profile.related_films_detail || profile.related_films;
        const mergedRelated = mergeRelatedFilmLists(
          u.related_films_detail || u.related_films,
          prevRelated
        );
        if (mergedRelated.length) {
          u.related_films_detail = mergedRelated;
          u.related_films = mergedRelated.map(x => x.title || x);
        }
      }

      for (const [field, value] of Object.entries(u)) if (isUsefulProfileValue(value)) profile[field] = mergeFreshProfileValue(profile[field], value);
      for (const field of Object.keys(u)) sourceHasFreshValue.add(field);

      const confMap = llmConf.get(String(movie.id)) || {};
      const covered = Object.keys(u).filter(
        f => profile[f] !== undefined && profile[f] !== null
      );

      if (covered.length) {
        dirty = true;

        const confLookup = {};

        for (const f of covered) {
          confLookup[f] = confMap[f] ?? CONFIDENCE.LLM;
        }

        // Kritik DB yazımı: hata yakalanıp kaynak hatası olarak gizlenmez.
        await safePutFieldRows(
          env,
          movieId,
          covered,
          Object.fromEntries(covered.map(f => [f, "llm"])),
          confLookup
        );
      }
    }
  }

  const staleTaxonomy = (forceTaxonomy || forceAll)
    ? TAXONOMY_LLM_FIELDS.filter(f => FIELD_DEFS[f])
    : stale.filter(f => TAXONOMY_LLM_FIELDS.includes(f));

  if (staleTaxonomy.length) {
    let updates = new Map();
    const llmConf = new Map();

    try {
      const movieForAI = { ...movie, ...profile };

      updates = await fillDetailsBatch(
        env,
        [movieForAI],
        staleTaxonomy,
        signal,
        {
          movie_id: movieId,
          aiInstruction,
          language: outputLanguage,
          maxAttempts: 3,
          timeoutMs: 30000
        },
        llmConf
      );
    } catch (e) {
      console.warn("taxonomy details generation fail:", e.message);

      sourceErrors.push({
        source: "llm-taxonomy",
        error: String(e.message || e)
      });
    }

    const u = updates.get(String(movie.id)) || {};

    if (u.related_films !== undefined || u.related_films_detail !== undefined) {
      const prevRelated = profile.related_films_detail || profile.related_films;
      const mergedRelated = mergeRelatedFilmLists(
        u.related_films_detail || u.related_films,
        prevRelated
      );
      if (mergedRelated.length) {
        u.related_films_detail = mergedRelated;
        u.related_films = mergedRelated.map(x => x.title || x);
      }
    }

    for (const [field, value] of Object.entries(u)) if (isUsefulProfileValue(value)) profile[field] = mergeFreshProfileValue(profile[field], value);

    const confMap = llmConf.get(String(movie.id)) || {};
    const covered = Object.keys(u).filter(
      f => profile[f] !== undefined && profile[f] !== null
    );

    if (covered.length) {
      dirty = true;

      const confLookup = {};

      for (const f of covered) {
        confLookup[f] = confMap[f] ?? CONFIDENCE.LLM;
      }

      // Kritik DB yazımı: hata yakalanıp kaynak hatası olarak gizlenmez.
      await safePutFieldRows(
        env,
        movieId,
        covered,
        Object.fromEntries(covered.map(f => [f, "llm"])),
        confLookup
      );
    }
  }

  // Tek alan yenilemesinde önce statik kaynaklar tamamlanır. Sonuç üretmeyen her alan
  // için Stage-2 toplu doldurma yolundan bağımsız, yalnızca o alanı isteyen bir AI çağrısı yapılır.
  if (targetedRefresh) {
    const identityFields = new Set(["id", "tmdb_id", "imdb_id", "imdbID"]);
    const fallbackFields = requestedOnlyFields.filter(field => !identityFields.has(field) && !sourceHasFreshValue.has(field));
    const payloadFieldMap = { genres: "genres", director: "director", cast: "cast", production_countries: "production_countries", original_language: "original_language", keywords: "keywords", overview: "overview", imdbRating: "imdbRating", imdbVotes: "imdbVotes", vote_average: "vote_average", vote_count: "vote_count", metascore: "metascore", metacritic_metascore: "metascore", omdb_ratings: "omdb_ratings", release_date: "release_date", runtime: "runtime", site_rating: "site_rating" };
    for (const field of fallbackFields) {
      try {
        let missingParts = null;
        if (RATING_SCORE_FIELDS.has(field)) {
          const existingRating = profile.mdblist?.ratings?.[field] || {};
          missingParts = ["value", "votes"].filter(part => !isUsefulProfileValue(existingRating[part]));
          if (!missingParts.length) continue;
        } else if (field === "omdb_ratings") {
          const existingRatings = profile.omdb_ratings || {};
          missingParts = ["rotten_tomatoes_tomatometer"].filter(part => !isUsefulProfileValue(existingRatings[part]));
          if (!missingParts.length) continue;
        }
        const movieForAI = { ...movie, ...profile, imdb_id: profile.imdb_id || profile.imdbID || movie.imdb_id || movie.imdbID };
        const payloadField = payloadFieldMap[field] || field;
        if (payloadField === "mdblist_ratings") movieForAI.mdblist = { ...(movieForAI.mdblist || {}), ratings: {} };
        else if (RATING_SCORE_FIELDS.has(field)) {
          const ratings = { ...(movieForAI.mdblist?.ratings || {}) }; delete ratings[field];
          movieForAI.mdblist = { ...(movieForAI.mdblist || {}), ratings };
        } else delete movieForAI[payloadField];
        if (field === "release_date") movieForAI.year = null;
        const value = await queryIndependentFieldWithAI(env, movieForAI, field, signal, {
          movie_id: movieId, aiInstruction, language: outputLanguage, missingParts
        });
        if (!isUsefulProfileValue(value)) {
          sourceErrors.push({ source: "llm-field-fallback", field, error: "Bağımsız AI hedef alan için doğrulanabilir yeni bir değer üretmedi." });
          continue;
        }
        if (field === "site_rating" || field === "site_rating_count") continue; // Disfilm kullanıcı verisi AI tarafından uydurulamaz.
        if (RATING_SCORE_FIELDS.has(field)) {
          const ratings = { ...(profile.mdblist?.ratings || {}) };
          const previous = ratings[field] || {};
          const newParts = Object.fromEntries((missingParts || ["value", "votes"]).filter(part => isUsefulProfileValue(value[part])).map(part => [part, value[part]]));
          if (!Object.keys(newParts).length) { sourceErrors.push({ source: "llm-field-fallback", field, error: "AI mevcut puan/oy bilgisi dışındaki eksik alt alanı doğrulayamadı." }); continue; }
          ratings[field] = mergeFreshProfileValue(previous, { ...newParts, source: "ai", updated_at: Math.floor(Date.now() / 1000) });
          profile.mdblist = { ...(profile.mdblist || {}), ratings };
        } else if (field === "mdblist_ratings") {
          const ratings = { ...(profile.mdblist?.ratings || {}) };
          for (const [key, item] of Object.entries(value || {})) ratings[key] = mergeFreshProfileValue(ratings[key], { ...item, source: "ai" });
          profile.mdblist = { ...(profile.mdblist || {}), ratings };
        } else if (field === "omdb_ratings") {
          const newParts = Object.fromEntries((missingParts || Object.keys(value || {})).filter(part => isUsefulProfileValue(value[part])).map(part => [part, value[part]]));
          if (!Object.keys(newParts).length) { sourceErrors.push({ source: "llm-field-fallback", field, error: "AI eksik Rotten Tomatoes puanını doğrulayamadı." }); continue; }
          profile[field] = mergeFreshProfileValue(profile[field], newParts);
        } else {
          profile[field] = mergeFreshProfileValue(profile[field], value);
          if (field === "imdbVotes") profile[field] = String(profile[field]);
        }
        dirty = true;
        await safePutFieldRows(env, movieId, [field], { [field]: "llm" }, { [field]: CONFIDENCE.LLM });
      } catch (error) {
        sourceErrors.push({ source: "llm-field-fallback", field, error: String(error?.message || error).slice(0, 240) });
      }
    }
  }

  if ((!targetedRefresh || requestedOnlyFields.includes("dialogue_density_subtitle")) && (profile.dialogue_density_subtitle == null || forceAll || targetedRefresh)) {
    let subtitleResult = null;

    try {
      const subtitleMovie = {
        ...movie,
        runtime: Number(profile.runtime) > 0 ? profile.runtime : (movie.runtime ?? profile.runtime),
        imdb_id: profile.imdb_id || profile.imdbID || movie.imdb_id || movie.imdbID,
        imdbID: profile.imdbID || profile.imdb_id || movie.imdbID || movie.imdb_id
      };
      subtitleResult = await fetchSubtitleDensity(env, subtitleMovie, signal);
    } catch (e) {
      console.warn("subtitle details source fail:", e.message);

      sourceErrors.push({
        source: "subtitles",
        error: String(e.message || e)
      });
    }

    if (subtitleResult && subtitleResult.density != null) {
      profile.dialogue_density_subtitle = subtitleResult.density;
      dirty = true;

      // Kaynak verisi geldiyse alan kaydı zorunludur.
      await safePutFieldRows(
        env,
        movieId,
        ["dialogue_density_subtitle"],
        {
          dialogue_density_subtitle:
            `subtitles-v7:${subtitleResult.source || "unknown"}`
        },
        {
          dialogue_density_subtitle: CONFIDENCE.SUBTITLES
        }
      );
    }
  }

  if (profile.imdbID && !profile.imdb_id) {
    profile.imdb_id = profile.imdbID;
  }

  if (movie.imdb_id && !profile.imdb_id) {
    profile.imdb_id = movie.imdb_id;
  }

  if (dirty || forceAll) {
    await safePutProfileRow(
      env,
      movieId,
      movie.title || profile.title || profile.original_title,
      yearOf(movie),
      profile,
      forceAll
    );
  }

  const merged = { ...movie, ...profile };

  for (const f of [
    "director",
    "writers",
    "cast",
    "producers",
    "actors"
  ]) {
    if (merged[f] !== undefined) {
      merged[f] = sanitizePeopleField(merged[f]);
    }
  }

  const locInfo = getLocationCount(
    profile,
    metatakeLocations,
    filmmapLocationsList
  );

  merged.location_count = locInfo.count;
  merged.location_count_estimated = locInfo.estimated;
  merged.location_count_source = locInfo.source;

  merged.related_films_detail = mergeRelatedFilmLists(
    profile.related_films_detail,
    profile.related_films
  );

  merged.color_style = Array.isArray(profile.color_style)
    ? profile.color_style
    : null;

  merged.dialogue_density_subtitle =
    profile.dialogue_density_subtitle ?? null;

  try {
    const finalFieldRows = await getFieldRows(env, movieId);
    merged._field_sources = Object.fromEntries((finalFieldRows || []).map(row => [row.field, row.source || "unknown"]));
  } catch { merged._field_sources = {}; }

  try {
    const sr = await getSiteRatingForMovie(env, {
      movieId,
      tmdbId: movie.id,
      imdbId: merged.imdbID || merged.imdb_id
    });

    merged.site_rating = sr.avg;
    merged.site_rating_count = sr.count;
  } catch {}

  if (sourceErrors.length) {
    merged._source_errors = sourceErrors;
  }
  merged._persistence_status = getPersistenceStatus(persistenceState, persistenceErrors);
  merged._persistence_errors = persistenceErrors.length ? persistenceErrors : null;

  return { movie: merged, persistence: {
    status: getPersistenceStatus(persistenceState, persistenceErrors),
    attempted: persistenceState.attempted,
    succeeded: persistenceState.succeeded,
    errors: persistenceErrors
  } };
}
