// enrich.js — TMDB/OMDb zenginleştirme + OMDb Country/Language çapraz doğrulama + imdbID override.
// Faz 3: OMDb Language original_language'ı EZMEZ (TMDB korunur, sadece TMDB boşsa OMDb kullanılır).
//         OMDb Country TMDB'yi EZMEZ (union yapılır, bilgi kaybı yok).
import { tmdb, omdbBest, tavilySearchMany } from "./sources.js";
import { callLLMWithFallback } from "./llm.js";
import { fetchMDBListMovie } from "./mdblist.js";

export async function enrichClassic(env, movie, staleFields, outerSignal) {
  const need = new Set(staleFields); const updates = {}; const covered = new Set();
  const errors = [];
  const tmdbFields = new Set(["release_date","genres","genres_ids","spoken_languages","spoken_languages_ids","original_language","production_countries","production_countries_ids","runtime","adult","budget","revenue","watch_providers","production_companies","production_companies_ids","original_poster_path","poster_path","backdrop_path","overview","vote_average","vote_count","director","director_ids","writers","writers_ids","producers","cast","cast_ids","actor_count","keywords","keywords_ids","related_films","related_films_detail"]);
  if (movie.id && [...need].some(field => tmdbFields.has(field))) {
    try {
      const uiLanguage = String(movie._uiLanguage || "tr").toLowerCase();
      const tmdbLanguage = need.has("overview") ? (uiLanguage === "en" ? "en-US" : uiLanguage === "ar" ? "ar-SA" : "tr-TR") : "tr-TR";
      const detail = await tmdb(env, `/movie/${movie.id}`, { language: tmdbLanguage, append_to_response: "credits,images,keywords,external_ids,recommendations,similar" }, outerSignal);
      const genres = Array.isArray(detail.genres) ? detail.genres : [];
      if (need.has("genres") && genres.length) { updates.genres = genres.map(g => g.name); covered.add("genres"); }
      if (need.has("genres_ids") && genres.length) { updates.genres_ids = genres.map(g => g.id); covered.add("genres_ids"); }
      const langs = Array.isArray(detail.spoken_languages) ? detail.spoken_languages : [];
      if (need.has("spoken_languages")) { updates.spoken_languages = langs.map(l => l.name || l.english_name || l.iso_639_1); covered.add("spoken_languages"); }
      if (need.has("spoken_languages_ids")) { updates.spoken_languages_ids = langs.map(l => l.iso_639_1); covered.add("spoken_languages_ids"); }
      const originalLang = detail.original_language || "";
      const countries = Array.isArray(detail.production_countries) ? detail.production_countries : [];
      if (need.has("release_date")) { updates.release_date = detail.release_date || null; covered.add("release_date"); }
      if (need.has("overview")) {
        const overview = typeof detail.overview === "string" && detail.overview.trim() ? detail.overview.trim() : null;
        updates.overview = overview;
        if (overview) updates[`overview_${uiLanguage}`] = overview;
        covered.add("overview");
      }
      if (need.has("poster_path")) { updates.poster_path = detail.poster_path || null; covered.add("poster_path"); }
      if (need.has("backdrop_path")) { updates.backdrop_path = detail.backdrop_path || null; covered.add("backdrop_path"); }
      if (need.has("vote_average")) { updates.vote_average = Number.isFinite(Number(detail.vote_average)) ? Number(detail.vote_average) : null; covered.add("vote_average"); }
      if (need.has("vote_count")) { updates.vote_count = Number.isFinite(Number(detail.vote_count)) ? Number(detail.vote_count) : null; covered.add("vote_count"); }
      // === OMDb Country/Language çapraz doğrulaması ===
      let omdbCountry = null, omdbLanguage = null;
      if (need.has("production_countries") || need.has("original_language")) {
        try {
          const omdbData = await omdbBest(env, movie, outerSignal);
          omdbCountry = omdbData.Country && omdbData.Country !== "N/A" ? omdbData.Country : null;
          omdbLanguage = omdbData.Language && omdbData.Language !== "N/A" ? omdbData.Language : null;
        } catch (e) { /* OMDb hatası çapraz kontrolü engellemesin */ }
      }

      // === DÜZELTME: OMDb Country TMDB'yi EZMEZ, sadece UNION yapılır ===
      if (need.has("production_countries") || !countries.length) {
        const tmdbCountries = countries.map(c => c.name || c.iso_3166_1).filter(Boolean);
        const omdbCountries = omdbCountry ? omdbCountry.split(",").map(s => s.trim()).filter(Boolean) : [];
        const finalSet = new Set(tmdbCountries);
        for (const c of omdbCountries) finalSet.add(c);
        const finalCountries = [...finalSet];
        if (finalCountries.length) { updates.production_countries = finalCountries; covered.add("production_countries"); }
        if (tmdbCountries.length && omdbCountries.length) {
          const onlyOmdb = omdbCountries.filter(c => !tmdbCountries.some(t => t.toLowerCase() === c.toLowerCase()));
          if (onlyOmdb.length) console.log(`[enrich] production_countries birleştirildi (movie ${movie.id}): TMDB=[${tmdbCountries}] + OMDb ek=[${onlyOmdb}]`);
        }
      }
      if (need.has("production_countries_ids") && countries.length) { updates.production_countries_ids = countries.map(c => c.iso_3166_1); covered.add("production_countries_ids"); }

      // === DÜZELTME: OMDb Language TMDB original_language'ı EZMEZ ===
      if (need.has("original_language") || !originalLang) {
        let finalLang = originalLang;
        let conflict = null;
        if (omdbLanguage) {
          const omdbLangs = omdbLanguage.split(",").map(s => s.trim().toLowerCase());
          const langMap = { "english": "en", "spanish": "es", "french": "fr", "german": "de", "italian": "it", "portuguese": "pt", "russian": "ru", "japanese": "ja", "korean": "ko", "chinese": "zh", "turkish": "tr", "hindi": "hi", "arabic": "ar", "dutch": "nl", "swedish": "sv", "danish": "da", "norwegian": "no", "finnish": "fi", "polish": "pl", "czech": "cs", "greek": "el", "hebrew": "he", "persian": "fa", "thai": "th", "vietnamese": "vi", "indonesian": "id", "malay": "ms", "tagalog": "tl", "ukrainian": "uk", "romanian": "ro", "hungarian": "hu", "bulgarian": "bg", "croatian": "hr", "serbian": "sr", "slovak": "sk", "slovenian": "sl", "estonian": "et", "latvian": "lv", "lithuanian": "lt", "icelandic": "is", "irish": "ga", "welsh": "cy", "basque": "eu", "catalan": "ca", "galician": "gl", "maltese": "mt", "luxembourgish": "lb", "afrikaans": "af", "swahili": "sw", "amharic": "am", "bengali": "bn", "tamil": "ta", "telugu": "te", "malayalam": "ml", "kannada": "kn", "marathi": "mr", "gujarati": "gu", "punjabi": "pa", "urdu": "ur", "nepali": "ne", "sinhala": "si", "khmer": "km", "lao": "lo", "burmese": "my", "georgian": "ka", "armenian": "hy", "azerbaijani": "az", "kazakh": "kk", "uzbek": "uz", "kyrgyz": "ky", "tajik": "tg", "turkmen": "tk", "mongolian": "mn", "tibetan": "bo", "dzongkha": "dz", "pashto": "ps", "kurdish": "ku", "yiddish": "yi", "latin": "la" };
          const firstOmdbLang = omdbLangs[0];
          const mapped = langMap[firstOmdbLang] || firstOmdbLang;
          if (!finalLang) {
            // TMDB boş → OMDb kullan
            finalLang = mapped;
          } else if (mapped && finalLang !== mapped) {
            // TMDB dolu + OMDb farklı → çelişki, TMDB korunur
            conflict = { tmdb: finalLang, omdb: mapped };
          }
        }
        if (finalLang) { updates.original_language = finalLang; covered.add("original_language"); }
        if (conflict) console.warn(`[enrich] original_language çelişkisi (movie ${movie.id}): TMDB=${conflict.tmdb} OMDb=${conflict.omdb} — TMDB korundu`);
      }

      if (need.has("runtime")) { updates.runtime = Number(detail.runtime) || null; covered.add("runtime"); }
      if (need.has("adult")) { updates.adult = typeof detail.adult === "boolean" ? detail.adult : null; covered.add("adult"); }
      if (need.has("related_films") || need.has("related_films_detail")) {
        const recs = Array.isArray(detail.recommendations?.results) ? detail.recommendations.results : [];
        const sims = Array.isArray(detail.similar?.results) ? detail.similar.results : [];
        const seen = new Set();
        const related = [];
        for (const raw of [...recs, ...sims]) {
          const title = String(raw?.title || raw?.original_title || "").trim();
          if (!title) continue;
          const key = title.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          related.push({
            title,
            year: raw?.release_date ? Number(String(raw.release_date).slice(0, 4)) : null,
            tmdb_id: raw?.id ?? null
          });
          if (related.length >= 10) break;
        }
        if (related.length) {
          updates.related_films = related;
          updates.related_films_detail = related;
          covered.add("related_films");
          covered.add("related_films_detail");
        }
        }
      if (need.has("budget")) { updates.budget = Number(detail.budget) > 0 ? Number(detail.budget) : null; covered.add("budget"); }
      if (need.has("revenue")) { updates.revenue = Number(detail.revenue) > 0 ? Number(detail.revenue) : null; covered.add("revenue"); }
      if (need.has("watch_providers")) {
        try {
          const wp = await tmdb(env, `/movie/${movie.id}/watch/providers`, {}, outerSignal);
          const tr = wp.results?.TR || null;
          const all = tr ? [...(tr.flatrate || []), ...(tr.free || []), ...(tr.ads || []), ...(tr.rent || []), ...(tr.buy || [])] : [];
          const uniq = new Map();
          for (const x of all) if (x?.provider_id && !uniq.has(String(x.provider_id))) uniq.set(String(x.provider_id), { id: x.provider_id, name: x.provider_name, logo_path: x.logo_path || null, link: tr?.link || null, types: [ ...(tr?.flatrate || []).some(y => y.provider_id === x.provider_id) ? ["subscription"] : [], ...(tr?.free || []).some(y => y.provider_id === x.provider_id) ? ["free"] : [], ...(tr?.ads || []).some(y => y.provider_id === x.provider_id) ? ["ads"] : [], ...(tr?.rent || []).some(y => y.provider_id === x.provider_id) ? ["rent"] : [], ...(tr?.buy || []).some(y => y.provider_id === x.provider_id) ? ["buy"] : [] ] });
          updates.watch_providers = [...uniq.values()]; covered.add("watch_providers");
        } catch (e) { errors.push({ source: "tmdb_watch_providers", error: String(e.message || e) }); }
      }
      const companies = Array.isArray(detail.production_companies) ? detail.production_companies : [];
      if (need.has("production_companies")) { updates.production_companies = companies.map(c => c.name); covered.add("production_companies"); }
      if (need.has("production_companies_ids")) { updates.production_companies_ids = companies.map(c => c.id); covered.add("production_companies_ids"); }
      const isTurkishFilm = originalLang === "tr";
      const posters = detail.images?.posters || [];
      const trPosterPath = detail.poster_path || "";
      const detailPosterEntry = posters.find(p => p.file_path === trPosterPath);
      const detailPosterIsTurkish = detailPosterEntry?.iso_639_1 === "tr";
      const pickOriginalPoster = () => {
        if (isTurkishFilm) return posters.find(p => p.iso_639_1 === "tr") || posters.find(p => !p.iso_639_1) || (detailPosterIsTurkish ? { file_path: trPosterPath } : null) || (posters[0] ? { file_path: posters[0].file_path } : null);
        return posters.find(p => p.iso_639_1 === originalLang && p.iso_639_1 !== "tr") || posters.find(p => p.iso_639_1 === "en") || posters.find(p => !p.iso_639_1) || posters.find(p => p.iso_639_1 && p.iso_639_1 !== "tr");
      };
      if (need.has("original_poster_path")) {
        const op = pickOriginalPoster();
        if (op) { updates.original_poster_path = op.file_path; covered.add("original_poster_path"); }
        else if (isTurkishFilm) { updates.original_poster_path = null; covered.add("original_poster_path"); }
        else if (detailPosterIsTurkish) updates.poster_path = null;
      }
      const kw = detail.keywords?.keywords || [];
      if (need.has("keywords")) { updates.keywords = kw.map(k => k.name); covered.add("keywords"); }
      if (need.has("keywords_ids")) { updates.keywords_ids = kw.map(k => k.id); covered.add("keywords_ids"); }
      const credits = detail.credits;
      if (credits) {
        const crew = credits.crew || [];
        const sanitizePerson = (c) => {
          const name = typeof c?.name === "string" ? c.name.trim() : "";
          if (!name) return null;
          if (/^(nm|tt)\d+$/i.test(name) || /^\d+$/.test(name) || /^[QP]\d+$/.test(name) || /^\[object /i.test(name)) return null;
          return { name, profile_path: c.profile_path || null };
        };
        if (need.has("director")) { updates.director = crew.filter(c => c.job === "Director").map(sanitizePerson).filter(Boolean); covered.add("director"); }
        if (need.has("director_ids")) { updates.director_ids = crew.filter(c => c.job === "Director").map(c => c.id); covered.add("director_ids"); }
        if (need.has("writers")) { updates.writers = crew.filter(c => c.department === "Writing" || c.job === "Writer").map(sanitizePerson).filter(Boolean); covered.add("writers"); }
        if (need.has("writers_ids")) { updates.writers_ids = crew.filter(c => c.department === "Writing" || c.job === "Writer").map(c => c.id); covered.add("writers_ids"); }
        if (need.has("producers")) { updates.producers = crew.filter(c => c.job === "Producer").map(sanitizePerson).filter(Boolean); covered.add("producers"); }
        if (need.has("cast")) { updates.cast = (credits.cast || []).slice(0, 8).map(sanitizePerson).filter(Boolean); covered.add("cast"); }
        if (need.has("actor_count")) { updates.actor_count = (credits.cast || []).length; covered.add("actor_count"); }
        if (need.has("cast_ids")) { updates.cast_ids = (credits.cast || []).slice(0, 20).map(c => c.id); covered.add("cast_ids"); }
      }
      if (!movie.imdb_id && detail.imdb_id) movie.imdb_id = detail.imdb_id;
      if (!movie.imdb_id && detail.external_ids?.imdb_id) movie.imdb_id = detail.external_ids.imdb_id;
    } catch (e) { console.warn("tmdb detail enrich:", e.message); errors.push({ source: "tmdb", error: String(e.message || e) }); }
  }
  if (["imdbRating","imdbVotes","imdbID","omdb_directors","actors","rated","awards","metascore","boxOffice","omdb_poster","omdb_ratings"].some(f => need.has(f))) {
    try {
      const data = await omdbBest(env, movie, outerSignal);
      const clean = (v) => (v === "N/A" || v === "" || v === undefined || v === null ? null : v);
      if (need.has("imdbRating")) { updates.imdbRating = clean(data.imdbRating); covered.add("imdbRating"); }
      if (need.has("imdbVotes")) { updates.imdbVotes = clean(data.imdbVotes); covered.add("imdbVotes"); }
      if (need.has("imdbID")) {
        const v = clean(data.imdbID);
        updates.imdbID = v;
        if (v) updates.imdb_id = v;
        covered.add("imdbID");
        if (v) covered.add("imdb_id");
      }
      if (need.has("omdb_directors")) { updates.omdb_directors = clean(data.Director); covered.add("omdb_directors"); }
      if (need.has("actors")) { updates.actors = data.Actors && data.Actors !== "N/A" ? data.Actors.split(",").map(s => s.trim()).filter(Boolean) : []; covered.add("actors"); }
      if (need.has("rated")) { updates.rated = clean(data.Rated); covered.add("rated"); }
      if (need.has("awards")) { updates.awards = clean(data.Awards); covered.add("awards"); }
      if (need.has("metascore")) { updates.metascore = clean(data.Metascore); covered.add("metascore"); }
      // OMDb ratings are kept under their own provenance; only matching measures feed shared filters.
      const omdbRatings = Array.isArray(data.Ratings) ? data.Ratings : [];
      const rt = omdbRatings.find(x => /rotten tomatoes/i.test(String(x.Source||"")));
      const mc = omdbRatings.find(x => /metacritic/i.test(String(x.Source||"")));
      updates.omdb_ratings = {
        rotten_tomatoes_tomatometer: rt ? clean(rt.Value) : null,
        metacritic_metascore: clean(data.Metascore),
        source: "omdb", fetched_at: Math.floor(Date.now()/1000)
      };
      covered.add("omdb_ratings");
      if (need.has("boxOffice")) { updates.boxOffice = clean(data.BoxOffice); covered.add("boxOffice"); }
      if (need.has("omdb_poster")) { updates.omdb_poster = clean(data.Poster); covered.add("omdb_poster"); }
      // === OMDb'nin doğru imdbID'siyle TMDB'nin yanlış ID'sini ez ===
      if (data.imdbID && /^tt\d+$/i.test(String(data.imdbID).trim())) {
        const omdbId = String(data.imdbID).trim();
        if (movie.imdb_id !== omdbId) {
          console.warn(`[enrich] TMDB imdb_id (${movie.imdb_id || "yok"}) → OMDb doğru ID (${omdbId}) olarak düzeltildi (movie ${movie.id})`);
          movie.imdb_id = omdbId;
        }
        updates.imdb_id = omdbId;
        updates.imdbID = omdbId;
        covered.add("imdb_id");
        covered.add("imdbID");
      }
    } catch (e) { console.warn("omdb enrich:", e.message); errors.push({ source: "omdb", error: String(e.message || e) }); }
  }
  // MDBList: ayrı kaynak nesnesi olarak saklanır; boş MDBList alanları diğer kaynakları ezmez.
  const imdbId = movie.imdb_id || movie.imdbID || updates.imdb_id || updates.imdbID;
  const mdblistRatingFields = ["rotten_tomatoes_tomatometer","rotten_tomatoes_popcornmeter","metacritic_metascore","metacritic_user_score","letterboxd","trakt","rogerebert"];
  const mdblistRequested = need.has("mdblist") || need.has("mdblist_ratings") || need.has("parents_guide") || need.has("awards_won") || need.has("awards_nominated") || need.has("reviews") || need.has("formats") || need.has("justwatch") || need.has("release_dates_digital") || need.has("release_dates_physical") || need.has("actor_count") || need.has("awards") || mdblistRatingFields.some(field => need.has(field));
  if (mdblistRequested && !imdbId) errors.push({ source: "mdblist", error: "MDBList yenilemesi için IMDb ID bulunamadı." });
  if (imdbId && mdblistRequested) {
    try {
      const md = await fetchMDBListMovie(env, imdbId, outerSignal, { accountNo: movie._mdblistAccountNo });
      if (md) {
        const rawMDBListResponse = md.raw_data ?? null;
        delete md.raw_data; // Raw payload lives in snapshots, not duplicated in movie_profiles.
        updates.mdblist = md; covered.add("mdblist");
        // Preserve each MDBList field as an independent source snapshot. This is
        // additive: the existing normalized movie_profiles.mdblist object remains
        // the canonical read path and OMDb/TMDB fields are never overwritten.
        if (env.DB && movie.id != null) {
          const snapshotFields = {
            raw_response: rawMDBListResponse,
            ratings: md.ratings ?? null,
            parents_guide: md.parents_guide ?? null,
            actor_count: md.actor_count ?? null,
            awards: { won: md.awards_won ?? null, nominated: md.awards_nominated ?? null, text: md.awards_text ?? null },
            reviews: md.reviews ?? [],
            keywords: md.keywords ?? [],
            formats: md.formats ?? {},
            release_dates: md.release_dates ?? {},
            justwatch: md.justwatch ?? null
          };
          const fetchedAt = Number(md.fetched_at || Math.floor(Date.now() / 1000));
          for (const [sourceField, value] of Object.entries(snapshotFields)) {
            try {
              await env.DB.prepare(`INSERT INTO mdblist_source_snapshots
                (movie_id, source_field, source_name, value_json, fetched_at, updated_at, data_version)
                VALUES (?, ?, 'mdblist', ?, ?, ?, 1)
                ON CONFLICT(movie_id, source_field, source_name) DO UPDATE SET
                  value_json=excluded.value_json, fetched_at=excluded.fetched_at, updated_at=excluded.updated_at, data_version=excluded.data_version`)
                .bind(String(movie.id), sourceField, JSON.stringify(value), fetchedAt, fetchedAt).run();
            } catch (snapshotError) {
              console.warn(`[enrich] MDBList snapshot ${sourceField}:`, snapshotError.message);
            }
          }
        }
        const tmdbKeywords = Array.isArray(updates.keywords) ? updates.keywords : (Array.isArray(movie.keywords) ? movie.keywords : []);
        const mdKeywords = Array.isArray(md.keywords) ? md.keywords : [];
        if (tmdbKeywords.length || mdKeywords.length) {
          const seen = new Set();
          updates.keywords = [...tmdbKeywords, ...mdKeywords].filter(v => {
            const k = String(v).normalize("NFKC").trim().toLocaleLowerCase();
            if (!k || seen.has(k)) return false;
            seen.add(k);
            return true;
          });
          updates.keywords_by_source = { tmdb: [...tmdbKeywords], mdblist: [...mdKeywords] };
          covered.add("keywords");
        }
        if (updates.actor_count == null && md.actor_count != null) {
          updates.actor_count = md.actor_count;
          updates.actor_count_source = "mdblist";
          covered.add("actor_count");
        } else if (updates.actor_count == null && md.actor_count_tag_count != null) {
          updates.actor_count = md.actor_count_tag_count;
          updates.actor_count_source = "mdblist_keyword_tag";
          covered.add("actor_count");
        }
        if (updates.actor_count != null && md.actor_count_tag_count != null) {
          md.actor_count_validation = {
            tmdb_count: updates.actor_count_source === "mdblist" || updates.actor_count_source === "mdblist_keyword_tag" ? null : updates.actor_count,
            keyword_tag_count: md.actor_count_tag_count,
            matches: updates.actor_count_source === "mdblist" || updates.actor_count_source === "mdblist_keyword_tag" ? null : updates.actor_count === md.actor_count_tag_count
          };
        }
      } else {
        errors.push({ source: "mdblist", error: "MDBList bu film için veri döndürmedi." });
      }
    } catch (e) { errors.push({source:"mdblist",error:String(e.message||e)}); }
  }
  return { updates, covered, errors };
}
export function personNameFromObj(it) {
  if (!it || typeof it !== "object") return "";
  const candidates = [it.name, it.original_name, it.full_name, it.title, it.label];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const t = c.trim();
    if (!t) continue;
    if (/^(nm|tt)\d+$/i.test(t) || /^\d+$/.test(t) || /^[QP]\d+$/i.test(t) || /^id[\/_-]?\d+$/i.test(t) || /^\[object /i.test(t)) continue;
    return t;
  }
  return "";
}
export function sanitizePeopleField(val) {
  if (!Array.isArray(val)) return val;
  const out = [];
  for (const it of val) {
    if (it == null) continue;
    if (typeof it === "number" || typeof it === "boolean") continue;
    if (typeof it === "string") {
      let t = it.trim();
      if (!t) continue;
      if (/<a\b/i.test(t)) { const m = t.match(/>([^<>]+)</); if (m && m[1]) t = m[1].trim(); }
      t = t.replace(/\s*\((?:person|nm|tt|id)[\s\/_-]*\d+\)\s*$/i, "").trim();
      if (!t || /^(nm|tt)\d+$/i.test(t) || /^\d+$/.test(t) || /^[QP]\d+$/i.test(t) || /^person[\/_-]\d+$/i.test(t) || /^id[\/_-]?\d+$/i.test(t) || /^@\d+$/.test(t) || /^\[object /i.test(t) || /^\{/.test(t) || /^\[/.test(t) || /":\s*"/.test(t) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t)) continue;
      out.push({ name: t, profile_path: null });
    } else if (typeof it === "object") {
      const n = personNameFromObj(it);
      if (!n) continue;
      out.push({ name: n, profile_path: it.profile_path || null });
    }
  }
  return out;
      } 


export async function enrichCustomStreaming(env, movie, platformNames, useAI, outerSignal) {
  const platformMap = new Map();
  for (const raw of (Array.isArray(platformNames) ? platformNames : [])) {
    const name = String(raw || "").trim();
    if (name.length < 2) continue;
    const key = name.toLocaleLowerCase("tr");
    if (!platformMap.has(key)) platformMap.set(key, name);
  }
  const platforms = [...platformMap.values()];
  if (!platforms.length) return [];
  const original = movie.original_title || movie.title || "";
  const localized = movie.title || original;
  const year = String(movie.release_date || "").slice(0, 4) || String(movie.year || "");
  const out = [];
  for (const platform of platforms) {
    const queries = [...new Set([`${original} ${year} ${platform} watch stream`, `${localized} ${year} ${platform} izle`].map(x => x.trim()).filter(Boolean))];
    const allResults = [];
    let completedSearches = 0;
    let searchErrors = 0;
    try {
      // İki sorgu ayrı anahtarlara dağıtılır; boş sonuç dönen sorgu da
      // diğer kullanılabilir anahtarla bir kez daha denenebilir.
      const batch = await tavilySearchMany(env, queries, outerSignal, {
        retryEmptyResults: true,
        maxParallelQueries: 2,
      });
      completedSearches = (batch.queries || []).filter((item) => !item.error).length;
      searchErrors = (batch.queries || []).filter((item) => item.error).length;
      for (const item of batch.results || []) {
        if (item?.url && !allResults.some((x) => x.url === item.url)) {
          allResults.push({
            title: item.title || "",
            url: item.url,
            content: String(item.content || "").slice(0, 700),
          });
        }
      }
      if (searchErrors) {
        for (const failed of (batch.failedQueries || [])) {
          console.warn("custom streaming search:", platform, failed.error);
        }
      }
    } catch (e) {
      searchErrors = queries.length;
      console.warn("custom streaming search:", platform, e.message);
    }
    let match = null;
    let aiEvaluated = false;
    if (useAI && allResults.length) {
      try {
        const prompt = `Film: ${original} (${year}). Yerel adı: ${localized}. İzleme platformu: ${platform}.
Aşağıdaki arama sonuçları içinden yalnızca bu filmin bu platformda gerçekten izlenebildiğini açıkça destekleyen bir sonuç varsa eşleştir. Platformun ana sayfasını film sayfası gibi seçme. Kanıt yetersizse matched=false. URL olarak yalnızca verilen sonuç URL'lerinden birini aynen döndür. Sadece JSON: {"matched":true|false,"url":"verilen URL veya boş","reason":"kısa kanıt"}
SONUÇLAR: ${JSON.stringify(allResults).slice(0, 9000)}`;
        const raw = await callLLMWithFallback(env, prompt, 350, false, outerSignal, { method: "custom_streaming_match", hasSemantic: false, maxAttempts: 2, timeoutMs: 18000 });
        const m = String(raw || "").match(/\{[\s\S]*\}/);
        const parsed = m ? JSON.parse(m[0]) : null;
        if (parsed?.matched === false) {
          aiEvaluated = true;
        } else if (parsed?.matched === true && allResults.some(x => x.url === parsed.url)) {
          aiEvaluated = true;
          match = { url: parsed.url, reason: String(parsed.reason || "") };
        }
      } catch (e) {
        console.warn("custom streaming AI:", platform, e.message);
      }
    }
    const status = match
      ? "matched"
      : aiEvaluated && searchErrors === 0
        ? "not_matched"
        : completedSearches === 0
          ? "error"
          : searchErrors > 0 || allResults.length > 0 || aiEvaluated
            ? "inconclusive"
            : "no_results";
    out.push({ platform, matched: !!match, status, url: match?.url || null, reason: match?.reason || null,
      google_original: `https://www.google.com/search?q=${encodeURIComponent(`${original} ${year} ${platform}`.trim())}`,
      google_localized: `https://www.google.com/search?q=${encodeURIComponent(`${localized} ${year} ${platform}`.trim())}`,
      searched: completedSearches > 0, completed_searches: completedSearches, search_errors: searchErrors, ai_evaluated: aiEvaluated });
  }
  return out;
}
