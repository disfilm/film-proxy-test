// filters.js — Faz D fix: evaluateFilters skipTaxonomy
// ✅ FAZ H: TRAIT_TR.propaganda + buildFilterSentence'da propaganda detayları + serbest keyword'ler.
import { SEMANTIC_FIELDS, FIELD_DEFS, LLM_FIELDS, SCHEMA_VERSION, TAXONOMY_VERSION } from "./fields.config.js";
import { norm, yearOf, safeJSON } from "./db.js";
import SETTINGS from "./settings.js";

const DEFAULT_MIN_IMDB_VOTES = SETTINGS.limits.filterDefaults.minImdbVotes;
const INTENSITY_TR = { none: "hiç yok", few: "bir veya birkaç sahnede var", side: "yan konu (yoğun)", main: "ana konu (çok yoğun)" };
const APPROACH_TR = { bad: "kötü gösteriyor", neutral: "tarafsız kalıyor", legit: "meşrulaştırıyor" };
const TRAIT_TR = {
  tobacco: "tütün ve nikotin ürünleri kullanımı", alcohol: "alkol kullanımı", drugs: "uyuşturucu ve yasadışı madde kullanımı",
  sex_nudity: "cinsellik, çıplaklık ve cinsel sahneler",
  violence: "şiddet, kan, dövüş, yaralanma, işkence ve ölüm sahneleri",
  crimes_against_humanity: "insanlığa karşı suçlar, soykırım ve toplu katliam",
  terror: "terör, terörizm ve terör örgütleri",
  illegal: "yasadışı eylemler, suç, kaçakçılık ve kanun dışı faaliyetler",
  lgbt: "LGBT+ içeriği, eşcinsel ilişki ve cinsiyet kimliği",
  pedophilia: "pedofili, çocuk istismarı, ensest, reşit olmayanlarla cinsellik ve diğer cinsel sapkınlıklar",
  unmarried: "nikahsız ilişkiler, evlilik dışı birliktelik",
  profanity: "argo, küfür, hakaret ve kaba dil",
  disturbing: "ürkütücü, rahatsız edici, mide bulandırıcı veya travmatik sahneler",
  racism: "ırkçılık, ayrımcılık, dini değerlere hakaret, nefret söylemi ve nefret suçu",
  propaganda: "propaganda ve reklam içeriği"
};

const TAXONOMY_FIELDS = new Set(["subgenres", "tropes", "themes"]);

export function buildFilterSentence(filters) {
  const f = filters || {}; const parts = [];
  if (f.genres?.include?.length) { const n = f.genres.include.map(x => x.label || x).filter(Boolean); if (n.length) parts.push(`türü ${n.join(" veya ")} olan`); }
  if (f.genres?.exclude?.length) { const n = f.genres.exclude.map(x => x.label || x).filter(Boolean); if (n.length) parts.push(`${n.join(", ")} türünde olmamalı`); }
  if (f.original_language?.include?.length) {
    const labels = f.original_language.include.map(x => x.label || x).filter(Boolean);
    const onlyOrig = f.languageOnlyOriginal === true;
    if (labels.length) parts.push(`${onlyOrig ? "filmin ana dili" : "ana dili veya konuşulan dilleri"} şunlardan biri olan: ${labels.join(", ")}`);
  }
  const setInclude = (field, prefix) => { const v = f[field]; if (!v?.include?.length) return; const n = v.include.map(x => x.label || x).filter(Boolean); if (n.length) parts.push(`${prefix}: ${n.join(" veya ")}`); };
  const setExclude = (field, suffix) => { const v = f[field]; if (!v?.exclude?.length) return; const n = v.exclude.map(x => x.label || x).filter(Boolean); if (n.length) parts.push(`${suffix} ${n.join(", ")} olmamalı`); };
  setInclude("season", "hikâyesi şu mevsimde geçen"); setExclude("season", "hikâyesi şu mevsimlerde geçmemeli:");
  setInclude("reality", "gerçeklik"); setExclude("reality", "gerçeklik açısından:");
  setInclude("production_category", "filmin yapım kategorisi"); setExclude("production_category", "filmin yapım kategorisi şunlardan olmamalı:");
  setInclude("narrative_pace", "anlatım temposu"); setExclude("narrative_pace", "anlatım temposu şunlardan olmamalı:");
  setInclude("cinema_approach", "sinemasal akım/yaklaşım"); setExclude("cinema_approach", "sinemasal akım/yaklaşım şunlardan olmamalı:");
  setInclude("technical_style", "kamera kullanım tekniği"); setExclude("technical_style", "kamera kullanım tekniği şunlardan olmamalı:");
  setInclude("narrative_style", "anlatım tarzı (yapı)"); setExclude("narrative_style", "anlatım tarzı şunlardan olmamalı:");
  setInclude("sound", "ses ve müzik özelliği"); setExclude("sound", "ses ve müzik özelliği şunlardan olmamalı:");
  setInclude("story_geography", "coğrafya"); setExclude("story_geography", "coğrafya şunlardan olmamalı:");
  setInclude("story_period", "dönem"); setExclude("story_period", "dönem şunlardan olmamalı:");
  setInclude("character_traits", "karakter özellikleri"); setExclude("character_traits", "karakter özellikleri şunlardan olmamalı:");
  setInclude("story_dimensions", "filmin diğer filmlerle ilgisi"); setExclude("story_dimensions", "filmin diğer filmlerle ilgisi şunlardan olmamalı:");
  setInclude("aspect_ratio", "en-boy oranı"); setExclude("aspect_ratio", "en-boy oranı şunlardan olmamalı:");
  setInclude("color_style", "görsel renk stili"); setExclude("color_style", "görsel renk stili şunlardan olmamalı:");
  setInclude("subgenres", "alt tür"); setExclude("subgenres", "alt tür şunlardan olmamalı:");
  setInclude("tropes", "anlatı motifi"); setExclude("tropes", "anlatı motifi şunlardan olmamalı:");
  setInclude("themes", "tema"); setExclude("themes", "tema şunlardan olmamalı:");
  // ✅ FAZ H: family_content döngüsüne propaganda details + freeText eklendi
  if (f.family_content) for (const [key, val] of Object.entries(f.family_content)) {
    if (!val) continue;
    const label = TRAIT_TR[key] || key;
    const intensity = INTENSITY_TR[val.intensity];
    if (intensity) parts.push(`${label} içeriği ${intensity}`);
    if (val.approach && APPROACH_TR[val.approach]) parts.push(`${label} yaklaşımı ${APPROACH_TR[val.approach]}`);
    if (key === "sex_nudity" && val.details) {
      const detailLabel = d => (d && typeof d === "object")
        ? (d.label || d.id || "")
        : String(d || "");
      const included = (val.details.include || []).map(detailLabel).filter(Boolean);
      const excluded = (val.details.exclude || []).map(detailLabel).filter(Boolean);
      if (included.length) parts.push(`cinsellik ve çıplaklık düzeyi şu ayrıntılardan en az birini içermeli: ${included.join(", ")}`);
      if (excluded.length) parts.push(`cinsellik ve çıplaklık düzeyinde şu ayrıntılar bulunmamalı: ${excluded.join(", ")}`);
    }
    if (key === "propaganda") {
      const typeLabels = (val.details?.include || []).map(d => d.label || d.id).filter(Boolean);
      if (typeLabels.length) parts.push(`propaganda türü: ${typeLabels.join(", ")}`);
      if (val.freeText) parts.push(`propaganda serbest açıklaması: "${val.freeText}"`);
    }
  }
  if (f.characterDensity) {
    const c = f.characterDensity; const clauses = [];
    if (c.mainMin != null || c.mainMax != null) clauses.push(`ana karakter sayısı ${c.mainMin ?? "?"}-${c.mainMax ?? "?"}`);
    if (c.supportMin != null || c.supportMax != null) clauses.push(`yan karakter sayısı ${c.supportMin ?? "?"}-${c.supportMax ?? "?"}`);
    if (c.extraMin != null || c.extraMax != null) clauses.push(`figüran sayısı ${c.extraMin ?? "?"}-${c.extraMax ?? "?"}`);
    if (clauses.length) parts.push(clauses.join(", "));
  }
  if (f.locationMin != null || f.locationMax != null) parts.push(`mekân sayısı ${f.locationMin ?? "?"}-${f.locationMax ?? "?"}`);
  // ✅ FAZ H: Serbest anahtar kelimeler (AI tarafından yorumlanır)
  if (f.keywords?.__unresolved?.length) parts.push(`serbest anahtar kelimeler (anlamca uyum aranıyor): ${f.keywords.__unresolved.join(", ")}`);
  return parts.length ? parts.join(". ") + "." : "";
}
export function buildFilterContext(filters, configAll) {
  const f = filters || {}; const lines = []; const activeFields = new Set();
  for (const field of SEMANTIC_FIELDS) if (f[field] && (f[field].include?.length || f[field].exclude?.length)) activeFields.add(field);
  if (f.family_content && Object.keys(f.family_content).length) activeFields.add("family_content");
  if (f.characterDensity) activeFields.add("characterDensity");
  for (const field of activeFields) {
    const info = configAll[`filter_info.${field}`]; if (!info) continue;
    const usedSlugs = new Set();
    if (f[field]?.include) for (const x of f[field].include) if (x.id) usedSlugs.add(x.id);
    if (f[field]?.exclude) for (const x of f[field].exclude) if (x.id) usedSlugs.add(x.id);
    const yzIdx = info.indexOf("[YZ bağlamı]");
    let contextPart = yzIdx >= 0 ? info.slice(yzIdx + "[YZ bağlamı]".length).trim() : "";
    if (!contextPart) continue;
    if (usedSlugs.size > 0) contextPart = contextPart.split("\n").filter(l => { const m = l.trim().match(/^[-•]\s*([a-z_0-9]+):/i); return !m || usedSlugs.has(m[1].toLowerCase()); }).join("\n").trim();
    if (contextPart) lines.push(`${field}:\n${contextPart}`);
  }
  return lines.join("\n\n");
}
export function semanticSignature(filters, options = {}) {
  const f = filters || {}; const active = {};
  for (const field of SEMANTIC_FIELDS) if (f[field] && (f[field].include?.length || f[field].exclude?.length)) active[field] = f[field];
  if (f.filming_locations && (f.filming_locations.include?.length || f.filming_locations.exclude?.length)) active.filming_locations = f.filming_locations;
  if (f.story_locations && (f.story_locations.include?.length || f.story_locations.exclude?.length)) active.story_locations = f.story_locations;
  if (f.family_content && Object.keys(f.family_content).length) active.family_content = f.family_content;
  if (f.characterDensity) active.characterDensity = f.characterDensity;
  if (f.languageOnlyOriginal) active.languageOnlyOriginal = true;
  if (f.dayRatioMin != null) active.dayRatioMin = f.dayRatioMin;
  if (f.outdoorRatioMin != null) active.outdoorRatioMin = f.outdoorRatioMin;
  if (f.dialogueDensityMin != null) active.dialogueDensityMin = f.dialogueDensityMin;
  if (f.locationMin != null) active.locationMin = f.locationMin;
  if (f.locationMax != null) active.locationMax = f.locationMax;
  const sorted = Object.keys(active).sort().reduce((o, k) => { o[k] = active[k]; return o; }, {});
  return JSON.stringify({ v: SCHEMA_VERSION, taxonomy: TAXONOMY_VERSION, instruction: options.instructionHash || "default", f: sorted });
}
export function hasSemanticFilters(filters) { return semanticSignature(filters) !== JSON.stringify({ v: SCHEMA_VERSION, taxonomy: TAXONOMY_VERSION, instruction: "default", f: {} }); }
export function hasFamilyFilters(filters) { const f = filters || {}; return !!(f.family_content && Object.keys(f.family_content).length); }
export function ratioFieldsNeeded(filters) { const f = filters || {}; const fields = []; if (f.dayRatioMin != null) fields.push("day_ratio"); if (f.outdoorRatioMin != null) fields.push("indoor_ratio"); if (f.dialogueDensityMin != null) fields.push("dialogue_density"); return fields; }
export function locationFieldsNeeded(filters) { const f = filters || {}; return (f.locationMin != null || f.locationMax != null) ? ["location_count"] : []; }
export function taxonomyFieldsNeeded(filters) {
  const f = filters || {};
  const fields = [];
  const hasSel = (v) => !!(v?.include?.length || v?.exclude?.length);
  if (hasSel(f.subgenres)) fields.push("subgenres");
  if (hasSel(f.tropes)) fields.push("tropes");
  if (hasSel(f.themes)) fields.push("themes");
  return fields;
}
export function hasTaxonomyFilters(filters) { return taxonomyFieldsNeeded(filters).length > 0; }

function toNum(v) { if (v === null || v === undefined || v === "") return null; if (typeof v === "string" && /^n\/?a$/i.test(v.trim())) return null; const n = Number(String(v).replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : null; }

function parseAspect(s) {
  if (s == null) return null;
  const m = String(s).match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const w = parseFloat(m[1]), h = parseFloat(m[2]);
  if (!w || !h) return null;
  return w / h;
}
function matchAspectRatio(profileAr, filterObj) {
  if (!filterObj) return { match: true, unknown: false, reasons: [] };
  const raw = Array.isArray(profileAr) ? profileAr : (profileAr ? [profileAr] : []);
  const profileRatios = raw.map(parseAspect).filter(x => x !== null);
  if (!profileRatios.length) {
    if (filterObj.include?.length) return { match: true, unknown: true, reasons: ["bilinmiyor"] };
    return { match: true, unknown: false, reasons: [] };
  }
  const matches = (x) => {
    const target = parseAspect(x.id || x.label);
    if (target === null) return false;
    return profileRatios.some(pr => Math.abs(pr - target) <= 0.05);
  };
  if (filterObj.include?.length) {
    const matched = filterObj.include.filter(matches);
    if (!matched.length) return { match: false, unknown: false, reasons: [`eşleşmiyor: ${filterObj.include.map(x => x.label || x.id).join(", ")}`] };
  }
  if (filterObj.exclude?.length) {
    const hit = filterObj.exclude.filter(matches);
    if (hit.length) return { match: false, unknown: false, reasons: [`hariç: ${hit.map(x => x.label || x.id).join(", ")}`] };
  }
  return { match: true, unknown: false, reasons: [] };
}

function matchAwards(profileIds, filterObj, mode) {
  if (!filterObj) return { match: true, unknown: false, reasons: [] };
  const ids = (profileIds || []).map(x => String(x).trim()).filter(Boolean);
  const label = mode === "win" ? "Ödül" : "Adaylık";
  if (!ids.length) {
    if (filterObj.include?.length) return { match: true, unknown: true, reasons: [`${label} bilgisi bilinmiyor`] };
    return { match: true, unknown: false, reasons: [] };
  }
  const all = new Set(ids);
  if (filterObj.include?.length) {
    const matched = filterObj.include.filter(x => x.id != null && all.has(String(x.id)));
    if (!matched.length) return { match: false, unknown: false, reasons: [`${label} eksik: ${filterObj.include.map(x => x.label || x.id).join(", ")}`] };
  }
  if (filterObj.exclude?.length) {
    const hit = filterObj.exclude.filter(x => x.id != null && all.has(String(x.id)));
    if (hit.length) return { match: false, unknown: false, reasons: [`${label} hariç: ${hit.map(x => x.label || x.id).join(", ")}`] };
  }
  return { match: true, unknown: false, reasons: [] };
}

function matchSet(profileField, filterObj, altProfileField) {
  if (!filterObj) return { match: true, unknown: false, conflict: false, reasons: [] };
  const raw = Array.isArray(profileField) ? profileField.map(norm) : (profileField ? [norm(profileField)] : []);
  const altRaw = Array.isArray(altProfileField) ? altProfileField.map(norm) : (altProfileField ? [norm(altProfileField)] : []);
  const allRaw = [...raw, ...altRaw]; const empty = allRaw.length === 0; const reasons = []; let match = true, unknown = false, conflict = false;
  const matches = (x) => { const v = norm(x.label || x); if (allRaw.includes(v)) return true; if (x.id != null && x.id !== "" && allRaw.includes(norm(x.id))) return true; return allRaw.some(h => h.includes(v) || v.includes(h)); };
  if (filterObj.include?.length) {
    const matched = filterObj.include.filter(x => matches(x));
    if (matched.length === 0) {
      if (empty) { unknown = true; reasons.push(`bilinmiyor: ${filterObj.include.map(x => x.label || x).join(", ")}`); }
      else { match = false; reasons.push(`eksik: ${filterObj.include.map(x => x.label || x).join(", ")}`); }
    }
  }
  if (filterObj.exclude?.length) {
    const hit = filterObj.exclude.filter(x => matches(x));
    if (hit.length) {
      const hasOverlap = filterObj.include?.length && filterObj.include.some(x => matches(x));
      if (hasOverlap && filterObj.conflict === true) {
        conflict = true;
        reasons.push(`çakışma (dahil edildi): ${hit.map(x => x.label || x).join(", ")}`);
      } else {
        match = false;
        conflict = true;
        reasons.push(`hariç: ${hit.map(x => x.label || x).join(", ")}`);
      }
    }
  }
  return { match, unknown, conflict, reasons };
}
function matchIdSet(profileIds, filterObj) {
  if (!filterObj) return { match: true, unknown: false, reasons: [] };
  const have = (profileIds || []).map(x => String(x).trim()).filter(Boolean);
  if (filterObj.include?.length) { const matched = filterObj.include.filter(x => x.id != null && have.includes(String(x.id).trim())); if (matched.length === 0) { if (have.length === 0) return { match: true, unknown: true, reasons: ["bilinmiyor"] }; return { match: false, unknown: false, reasons: [`eksik: ${filterObj.include.map(x => x.label || x.id).join(", ")}`] }; } }
  if (filterObj.exclude?.length) { const hit = filterObj.exclude.filter(x => x.id != null && have.includes(String(x.id).trim())); if (hit.length) return { match: false, unknown: false, reasons: [`hariç: ${hit.map(x => x.label || x).join(", ")}`] }; }
  return { match: true, unknown: false, reasons: [] };
}
function matchRated(profileRated, filterObj) { if (!filterObj) return { match: true, unknown: false, reasons: [] }; const have = profileRated ? norm(profileRated) : ""; if (!have) return { match: true, unknown: true, reasons: ["Yaş sınırı bilinmiyor"] }; if (filterObj.include?.length) { const labels = filterObj.include.map(x => norm(x.label || x)); if (!labels.includes(have)) return { match: false, unknown: false, reasons: [`Yaş sınırı ${profileRated} uygun değil`] }; } if (filterObj.exclude?.length) { const labels = filterObj.exclude.map(x => norm(x.label || x)); if (labels.includes(have)) return { match: false, unknown: false, reasons: [`Yaş sınırı ${profileRated} hariç tutuldu`] }; } return { match: true, unknown: false, reasons: [] }; }

function matchLanguage(profile, filterObj, languageOnlyOriginal) {
  if (!filterObj) return { match: true, unknown: false, reasons: [] };
  const orig = profile.original_language ? norm(profile.original_language) : "";
  const spoken = Array.isArray(profile.spoken_languages_ids) ? profile.spoken_languages_ids.map(norm) : (Array.isArray(profile.spoken_languages) ? profile.spoken_languages.map(norm) : []);
  const allLangs = new Set([orig, ...spoken].filter(Boolean));
  if (filterObj.include?.length) {
    const matched = filterObj.include.filter(x => {
      const v = norm(x.id || x.label);
      if (languageOnlyOriginal) return orig === v;
      return allLangs.has(v);
    });
    if (matched.length === 0) {
      if (!allLangs.size) return { match: true, unknown: true, reasons: ["Dil bilgisi bilinmiyor"] };
      return { match: false, unknown: false, reasons: [`Dil eksik: ${filterObj.include.map(x => x.label || x.id).join(", ")}`] };
    }
  }
  if (filterObj.exclude?.length) {
    const hit = filterObj.exclude.filter(x => {
      const v = norm(x.id || x.label);
      if (languageOnlyOriginal) return orig === v;
      return allLangs.has(v);
    });
    if (hit.length) return { match: false, unknown: false, reasons: [`Dil hariç: ${hit.map(x => x.label || x.id).join(", ")}`] };
  }
  return { match: true, unknown: false, reasons: [] };
}

function passesLocalFilters(profile, filters) {
  const includeUnknown = filters.includeUnknown === true;
  const imdb = Number(String(profile.imdbRating || "").replace(/[^\d.]/g, "")) || null;
  if (filters.imdbMin > 0 && imdb != null && imdb < filters.imdbMin) return false;
  if (filters.imdbMax < 10 && imdb != null && imdb > filters.imdbMax) return false;
  const minVotes = filters.imdbVotesMin == null ? DEFAULT_MIN_IMDB_VOTES : Number(filters.imdbVotesMin);
  if (minVotes > 0) { const ivRaw = String(profile.imdbVotes || "").replace(/[^\d]/g, ""); if (ivRaw && Number(ivRaw) < minVotes) return false; }
  const year = yearOf(profile) || null;
  if (filters.yearMin != null && year != null && year < filters.yearMin) return false;
  if (filters.yearMax != null && year != null && year > filters.yearMax) return false;
  const runtime = toNum(profile.runtime);
  const tmdbRating = toNum(profile.vote_average) == null ? null : toNum(profile.vote_average) * 10;
  if (filters.tmdbMin > 0 || filters.tmdbMax < 100) {
    if (tmdbRating == null) { if (!includeUnknown) return false; }
    else if ((filters.tmdbMin > 0 && tmdbRating < filters.tmdbMin) || (filters.tmdbMax < 100 && tmdbRating > filters.tmdbMax)) return false;
  }
  const tmdbVotes = toNum(profile.vote_count);
  const tmdbVotesMin = Number(filters.tmdbVotesMin) || 0;
  if (tmdbVotesMin > 0) {
    if (tmdbVotes == null) { if (!includeUnknown) return false; }
    else if (tmdbVotes < tmdbVotesMin) return false;
  }
  if (filters.runtimeMin != null && runtime != null && runtime < filters.runtimeMin) return false;
  if (filters.runtimeMax != null && runtime != null && runtime > filters.runtimeMax) return false;
  const scoreFields = ["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","metacritic_user_score","letterboxd"];
  for (const field of scoreFields) {
    const base = ({rotten_tomatoes_tomatometer:"tomatometer",rotten_tomatoes_popcornmeter:"popcornmeter",metacritic_metascore:"metascore",metacritic_user_score:"user_score",letterboxd:"letterboxd"})[field];
    const min = filters[base+"Min"], max = filters[base+"Max"];
    if (min != null || max != null) {
      const sources = [...new Set([toNum(profile.mdblist?.ratings?.[field]?.value), field==="rotten_tomatoes_tomatometer"?toNum(profile.omdb_ratings?.rotten_tomatoes_tomatometer):null, field==="metacritic_metascore"?toNum(profile.omdb_ratings?.metacritic_metascore):null, field==="metacritic_metascore"?toNum(profile.metascore):null].filter(v=>v!=null))];
      if(!sources.length){if(!includeUnknown)return false;}
      else if(!sources.some(v=>(min==null||v>=min)&&(max==null||v<=max)))return false;
    }
  }
  if(filters.actorCountMin!=null||filters.actorCountMax!=null){const v=toNum(profile.actor_count??profile.mdblist?.actor_count);if(v==null){if(!includeUnknown)return false;}else if((filters.actorCountMin!=null&&v<filters.actorCountMin)||(filters.actorCountMax!=null&&v>filters.actorCountMax))return false;}
  const gross = toNum(profile.boxOffice) ?? toNum(profile.revenue);
  if (filters.revenueMin != null || filters.revenueMax != null) { if (gross == null) { if (!includeUnknown) return false; } else if ((filters.revenueMin != null && gross < filters.revenueMin) || (filters.revenueMax != null && gross > filters.revenueMax)) return false; }
  if (filters.budgetMin != null || filters.budgetMax != null) { const v = toNum(profile.budget); if (v == null) { if (!includeUnknown) return false; } else if ((filters.budgetMin != null && v < filters.budgetMin) || (filters.budgetMax != null && v > filters.budgetMax)) return false; }
  if (filters.adult != null) { const v = profile.adult; if (typeof v !== "boolean") { if (!includeUnknown) return false; } else if (v !== (filters.adult === true || filters.adult === "true")) return false; }
  // İzleme platformu filtresi: watch_providers (TMDB ID'leri) ve streamingCustom
  // (serbest metin) OR mantığıyla çalışır. Her ikisi de aktifse en az biri eşleşmelidir.
  const wpInclude = (filters.watch_providers?.include || []).filter(x => x.id != null && !String(x.id).startsWith("custom:"));
  const wpExclude = (filters.watch_providers?.exclude || []).filter(x => x.id != null);
  const scList = Array.isArray(filters.streamingCustom) ? filters.streamingCustom : [];
  const hasWpFilter = wpInclude.length > 0 || wpExclude.length > 0;
  const hasScFilter = scList.length > 0;
  if (hasWpFilter || hasScFilter) {
    let wpMatch = true;
    let scMatch = true;
    if (hasWpFilter) {
      const profileProviders = Array.isArray(profile.watch_providers) ? profile.watch_providers.map(x => String(x.id)) : [];
      if (wpInclude.length && !wpInclude.some(x => profileProviders.includes(String(x.id)))) wpMatch = false;
      if (wpExclude.some(x => profileProviders.includes(String(x.id)))) wpMatch = false;
      if (!Array.isArray(profile.watch_providers) && !includeUnknown) wpMatch = false;
    }
    if (hasScFilter) {
      const results = Array.isArray(profile.streaming_custom_results) ? profile.streaming_custom_results : [];
      const byPlatform = new Map(results.map(r => [norm(r.platform), r]));
      const selected = scList.map(name => byPlatform.get(norm(name)));
      const anyMatched = selected.some(r => r?.status === "matched" || r?.matched === true);
      if (!anyMatched) {
        const allConfirmedNoMatch = selected.length > 0 && selected.every(r => r?.status === "not_matched");
        const hasAnyResult = selected.some(r => r != null);
        // Kesin "eşleşme yok" veya hiç sonuç yoksa ve includeUnknown kapalıysa elenir.
        // "inconclusive" / "error" durumunda elenmez; kullanıcıya Google bağlantısı gösterilir.
        if (allConfirmedNoMatch || (!hasAnyResult && !includeUnknown)) scMatch = false;
      }
    }
    const shouldFail = (hasWpFilter && hasScFilter)
      ? (!wpMatch && !scMatch)
      : (hasWpFilter ? !wpMatch : !scMatch);
    if (shouldFail) return false;
            }
  if (filters.rated) { const r = matchRated(profile.rated, filters.rated); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.award) { const r = matchAwards(profile.awards_ids, filters.award, "win"); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.award_nom) { const r = matchAwards(profile.nominated_ids, filters.award_nom, "nom"); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.director) { const r = matchIdSet(profile.director_ids, filters.director); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.writers) { const r = matchIdSet(profile.writers_ids, filters.writers); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.cast) { const r = matchIdSet(profile.cast_ids, filters.cast); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.company) { const r = matchIdSet(profile.production_companies_ids, filters.company); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  if (filters.original_language) { const r = matchLanguage(profile, filters.original_language, filters.languageOnlyOriginal === true); if (!r.match) return false; if (r.unknown && !includeUnknown) return false; }
  return true;
}
function evalFilmingLocations(profile, f, metatakeLocations, filmmapLocations) {
  if (!f) return { match: true, unknown: false, reason: null };
  const wdLocs = (profile.filming_locations || []).map(norm); const wdCountries = (profile.filming_countries || []).map(norm);
  const fmLocs = (filmmapLocations || []).map(x => norm(x.name || x.city || "")); const fmCountries = (filmmapLocations || []).map(x => norm(x.country || ""));
  const mtLocs = (metatakeLocations || []).map(x => norm(x.name || x.city || "")); const mtCountries = (metatakeLocations || []).map(x => norm(x.country || ""));
  const allLocs = [...wdLocs, ...fmLocs, ...mtLocs].filter(Boolean); const allCountries = [...wdCountries, ...fmCountries, ...mtCountries].filter(Boolean);
  const empty = allLocs.length === 0 && allCountries.length === 0; const hasStudio = allLocs.some(x => /studio|stüdyo/.test(x));
  const matches = (x) => { const v = norm(x.label || x); if (v === "__studio__" || v === "stüdyo") return hasStudio; if (allCountries.includes(v)) return true; return allLocs.some(loc => loc.includes(v) || v.includes(loc)); };
  if (f.include?.length) { const matched = f.include.filter(x => matches(x)); if (matched.length === 0) { if (empty) return { match: true, unknown: true, reason: "Çekim yeri: bilinmiyor" }; return { match: false, unknown: false, reason: `Çekim yeri eksik: ${f.include.map(x => x.label || x).join(", ")}` }; } }
  if (f.exclude?.length) { const hit = f.exclude.filter(x => matches(x)); if (hit.length) return { match: false, unknown: false, reason: `Çekim yeri hariç: ${hit.map(x => x.label || x).join(", ")}` }; }
  return { match: true, unknown: false, reason: null };
}
function evalRange(profile, field, min, max, label, state, strict) { if (min == null && max == null) return; const v = toNum(profile[field]); if (v === null) { if (strict) { state.match = false; state.reasons.push(`${label}: bilinmiyor (elendi)`); } else { state.unknown = true; state.reasons.push(`${label}: bilinmiyor`); } return; } if ((min != null && v < min) || (max != null && v > max)) { state.match = false; state.reasons.push(`${label}: ${v} aralık dışı`); } }
function ratioThreshold(x) { if (x === 0) return { min: 0, max: 0 }; if (x === 100) return { min: 100, max: 100 }; return { min: Math.max(0, x - 20), max: Math.min(100, x + 20) }; }
function evalRatioFilters(profile, filters, state) {
  if (filters.dayRatioMin != null) { const t = ratioThreshold(filters.dayRatioMin); const v = toNum(profile.day_ratio); if (v === null) { state.unknown = true; state.reasons.push("Gündüz oranı: bilinmiyor"); } else if (v < t.min || v > t.max) { state.match = false; state.reasons.push(`Gündüz %${v} [${t.min}-${t.max}] dışı`); } }
  if (filters.outdoorRatioMin != null) { const t = ratioThreshold(filters.outdoorRatioMin); const indoor = toNum(profile.indoor_ratio); if (indoor === null) { state.unknown = true; state.reasons.push("Dış mekân oranı: bilinmiyor"); } else { const outdoor = 100 - indoor; if (outdoor < t.min || outdoor > t.max) { state.match = false; state.reasons.push(`Dış mekân %${outdoor} [${t.min}-${t.max}] dışı`); } } }
  if (filters.dialogueDensityMin != null) { const t = ratioThreshold(filters.dialogueDensityMin); const v = toNum(profile.dialogue_density); const vs = toNum(profile.dialogue_density_subtitle); const chosen = (v != null) ? v : vs; if (chosen === null) { state.unknown = true; state.reasons.push("Diyalog yoğunluğu: bilinmiyor"); } else if (chosen < t.min || chosen > t.max) { state.match = false; state.reasons.push(`Diyalog %${chosen} [${t.min}-${t.max}] dışı`); } }
}
export function getLocationCount(profile, metatakeLocations, filmmapLocations) {
  const exact = toNum(profile.location_count); if (exact !== null && exact > 0) return { count: exact, estimated: false, source: "ai" };
  if (profile.location_mode) { const map = { single: 1, mostly_single: 2, few: 3, many: 6 }; const mode = String(profile.location_mode).trim().toLowerCase(); if (map[mode] !== undefined) return { count: map[mode], estimated: true, source: "ai-mode" }; }
  const wdCount = (profile.filming_locations || []).length; const fmCount = (filmmapLocations || []).length; const best = Math.max(wdCount, fmCount);
  if (best > 0) return { count: best, estimated: true, source: "filming" };
  return { count: null, estimated: true, source: null };
}
function evalLocationCount(profile, filters, state, metatakeLocations, filmmapLocations) { if (filters.locationMin == null && filters.locationMax == null) return; const info = getLocationCount(profile, metatakeLocations, filmmapLocations); if (info.count === null) { state.unknown = true; state.reasons.push("Mekân sayısı: bilinmiyor"); return; } if (filters.locationMin != null && info.count < filters.locationMin) { state.match = false; state.reasons.push(`Mekân sayısı ${info.count} < ${filters.locationMin}`); } if (filters.locationMax != null && info.count > filters.locationMax) { state.match = false; state.reasons.push(`Mekân sayısı ${info.count} > ${filters.locationMax}`); } }
function evaluateSexDetails(profile, filterObj, state, includeUnknown) {
  if (!filterObj || (!filterObj.include?.length && !filterObj.exclude?.length)) return;

  const raw = profile.family_content?.sex_nudity?.details;
  const knownShape = Array.isArray(raw) || Array.isArray(raw?.include);
  if (!knownShape) {
    state.unknown = true;
    if (!includeUnknown) state.match = false;
    state.reasons.push("Cinsellik ve çıplaklık düzeyi: bilinmiyor");
    return;
  }

  const values = Array.isArray(raw)
    ? raw
    : raw.include;

  const normalizedValues = values.map(item =>
    item && typeof item === "object"
      ? String(item.id || item.label || "")
      : String(item || "")
  ).filter(Boolean);

  const result = matchSet(normalizedValues, filterObj);
  if (!result.match) state.match = false;
  if (result.unknown) {
    state.unknown = true;
    if (!includeUnknown) state.match = false;
  }
  if (result.conflict) state.conflicts = true;
  for (const reason of result.reasons) {
    state.reasons.push(`Cinsellik ve çıplaklık düzeyi ${reason}`);
  }
}

export function evaluateFilters(profile, filters, semanticVerdict, metatakeLocations, filmmapLocations, opts = {}) {
  const state = { match: true, reasons: [], unknown: false, conflicts: false };
  const skipTaxonomy = opts.skipTaxonomy === true;
  if (!passesLocalFilters(profile, filters)) { state.match = false; state.reasons.push("Kesin filtre uyuşmadı"); return state; }
  evaluateSexDetails(
    profile,
    filters.family_content?.sex_nudity?.details,
    state,
    filters.includeUnknown === true
  );
  const setChecks = [
    ["genres_ids", "genres", "Tür", "genres"],
    ["production_countries_ids", "production_countries", "Ülke", "production_countries"],
    ["story_locations", "story_locations", "Hikâye yeri", null], ["story_period", "story_period", "Dönem", null],
    ["story_geography", "story_geography", "Coğrafya", null], ["season", "season", "Mevsim", null],
    ["character_traits", "character_traits", "Karakter niteliği", null],
    ["narrative_style", "narrative_style", "Anlatım tarzı (yapı)", null],
    ["narrative_pace", "narrative_pace", "Anlatım temposu", null],
    ["production_category", "production_category", "Yapım kategorisi", null],
    ["cinema_approach", "cinema_approach", "Sinemasal akım/yaklaşım", null],
    ["technical_style", "technical_style", "Kamera kullanım tekniği", null],
    ["sound", "sound", "Ses ve müzik", null], ["reality", "reality", "Gerçeklik", null], ["story_dimensions", "story_dimensions", "Filmin diğer filmlerle ilgisi", null],
    ["color_style", "color_style", "Görsel renk stili", null],
    ["subgenres", "subgenres", "Alt tür", null],
    ["tropes", "tropes", "Anlatı motifi", null],
    ["themes", "themes", "Tema", null]
  ];
  for (const [pf, ff, label, altField] of setChecks) {
    const f = filters[ff]; if (!f) continue;
    if (skipTaxonomy && TAXONOMY_FIELDS.has(ff)) continue;
    const alt = altField ? profile[altField] : undefined;
    const res = matchSet(profile[pf], f, alt);
    if (!res.match) state.match = false;
    if (res.unknown) {
      state.unknown = true;
      if (filters.includeUnknown !== true) state.match = false;
    }
    if (res.conflict) state.conflicts = true;
    for (const r of res.reasons) state.reasons.push(`${label} ${r}`);
  }
  if (filters.aspect_ratio) {
    const res = matchAspectRatio(profile.aspect_ratio, filters.aspect_ratio);
    if (!res.match) state.match = false;
    if (res.unknown) { state.unknown = true; if (filters.includeUnknown !== true) state.match = false; }
    for (const r of res.reasons) state.reasons.push(`En-boy oranı ${r}`);
  }
  if (filters.keywords) { const res = matchIdSet(profile.keywords_ids, filters.keywords); if (!res.match) state.match = false; if (res.unknown) { state.unknown = true; if (filters.includeUnknown !== true) state.match = false; } }
  if (filters.filming_locations) { const res = evalFilmingLocations(profile, filters.filming_locations, metatakeLocations, filmmapLocations); if (!res.match) state.match = false; if (res.unknown) { state.unknown = true; if (filters.includeUnknown !== true) state.match = false; } if (res.reason) state.reasons.push(res.reason); }
  evalRatioFilters(profile, filters, state);
  evalLocationCount(profile, filters, state, metatakeLocations, filmmapLocations);
  if (filters.characterDensity) { const c = filters.characterDensity; const fc = profile.family_content || {}; evalRange(fc, "main_characters", c.mainMin, c.mainMax, "Ana karakter", state, false); evalRange(fc, "supporting_characters", c.supportMin, c.supportMax, "Yan karakter", state, false); evalRange(fc, "extras", c.extraMin, c.extraMax, "Figüran", state, false); }
  if (semanticVerdict && semanticVerdict.verdict === "no") { state.match = false; state.reasons.push(semanticVerdict.reason || "Semantik filtre uyuşmadı"); }
  else if (semanticVerdict && semanticVerdict.verdict === "unknown") {
    if (hasFamilyFilters(filters)) { state.match = false; state.reasons.push(semanticVerdict.reason || "Aile içeriği: bilinmiyor (elendi)"); }
    else { state.unknown = true; if (filters.includeUnknown !== true) state.match = false; if (semanticVerdict.reason) state.reasons.push(semanticVerdict.reason); }
  }
  return state;
}
