import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import SETTINGS from "../settings.js";
import { normalizeAdminCsvRow, getAdminCsvHeaderReview } from "../admin.js";

const root = new URL("../../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

test("twelve extra CSV fields are explicitly configured with target, converter and preserve policies", () => {
  const expected = {
    original_language: ["original_language", "text"],
    spoken_languages: ["spoken_languages", "list"],
    writers: ["writers", "list"],
    cast_names: ["cast", "list"],
    overview: ["overview", "text"],
    keywords: ["keywords", "list"],
    production_companies: ["production_companies", "list"],
    budget: ["budget", "number"],
    revenue: ["revenue", "number"],
    adult: ["adult", "boolean"],
    poster_path: ["poster_path", "image_path"],
    backdrop_path: ["backdrop_path", "image_path"]
  };
  const fields = new Map(SETTINGS.csvImport.admin.fields.map(field => [field.key, field]));
  for (const [key, [target, converter]] of Object.entries(expected)) {
    const field = fields.get(key);
    assert.ok(field, `${key} exists in settings.js`);
    assert.equal(field.target, target);
    assert.equal(field.source, "csv");
    assert.equal(field.converter, converter);
    assert.equal(field.emptyPolicy, "preserve_existing");
    assert.equal(field.invalidPolicy, "preserve_existing");
    assert.equal(field.required, false);
    assert.ok(field.description?.length > 10);
  }
});

test("CSV converter preserves multiword lists, false booleans and safe image paths; invalid fields are omitted", () => {
  const normalized = normalizeAdminCsvRow({ _raw_csv: {
    original_language: "fr", spoken_languages: "English, French", writers: "Jane Doe, Sam Lee",
    cast_names: "Alex Kim, Taylor Jones", overview: "A complete overview", keywords: "coming of age, road movie",
    production_companies: "Example Films, Another Studio", budget: "1,000,000", revenue: "2,500,000",
    adult: "false", poster_path: "/poster.jpg", backdrop_path: "https://image.tmdb.org/t/p/original/backdrop.jpg"
  } });
  assert.equal(normalized.original_language, "fr");
  assert.deepEqual(normalized.spoken_languages, ["English", "French"]);
  assert.deepEqual(normalized.writers, ["Jane Doe", "Sam Lee"]);
  assert.deepEqual(normalized.cast_names, ["Alex Kim", "Taylor Jones"]);
  assert.deepEqual(normalized.keywords, ["coming of age", "road movie"]);
  assert.deepEqual(normalized.production_companies, ["Example Films", "Another Studio"]);
  assert.equal(normalized.budget, 1000000);
  assert.equal(normalized.revenue, 2500000);
  assert.equal(normalized.adult, false);
  assert.equal(normalized.poster_path, "/poster.jpg");
  assert.equal(normalized.backdrop_path, "https://image.tmdb.org/t/p/original/backdrop.jpg");
  const invalid = normalizeAdminCsvRow({ _raw_csv: { budget: "not-a-number", adult: "maybe", poster_path: "javascript:alert(1)", backdrop_path: "../escape.jpg" } });
  for (const field of ["budget", "adult", "poster_path", "backdrop_path"]) assert.equal(Object.hasOwn(invalid, field), false);
  assert.equal(invalid._csv_errors.length, 4);
});

test("the shared header validator classifies exact, missing and unknown columns", () => {
  const exact = getAdminCsvHeaderReview(["Original Title", "Year", "Const"]);
  assert.deepEqual(exact.matching, ["Original Title", "Year", "Const"]);
  assert.equal(exact.unknown.length, 0);
  const partial = getAdminCsvHeaderReview(["Original Title", "unexpected_column"]);
  assert.deepEqual(partial.matching, ["Original Title"]);
  assert.deepEqual(partial.unknown, ["unexpected_column"]);
  assert.ok(partial.missing.length > 0);
  const caseMismatch = getAdminCsvHeaderReview(["original title"]);
  assert.deepEqual(caseMismatch.matching, []);
  assert.deepEqual(caseMismatch.unknown, ["original title"]);
});

test("TMDB rating filters use a 0–100 UI scale and convert once for TMDB's 0–10 API", async () => {
  const [options, defs, ui, filters] = await Promise.all([
    read("frontend/options.js"), read("frontend/app-defs.js"), read("frontend/app-2.js"), read("backend/filters.js")
  ]);
  assert.match(options, /tmdbMin: \{ min: 0, max: 100, step: 1/);
  assert.match(options, /tmdbMax: \{ min: 0, max: 100, step: 1, value: 100/);
  assert.match(ui, /\["tmdbMin","tmdbMax","TMDB puanı",0,100\]/);
  assert.match(defs, /vote_average\.gte", String\(filters\.tmdbMin \/ 10\)/);
  assert.match(defs, /vote_average\.lte", String\(filters\.tmdbMax \/ 10\)/);
  assert.match(filters, /toNum\(profile\.vote_average\) \* 10/);
  assert.match(filters, /filters\.tmdbMax < 100/);
});

test("rating strip uses direct TMDB vote_average and bullet separators, with no MDBList TMDB substitution", async () => {
  const render = await read("frontend/app-render.js");
  const mdblist = await read("backend/mdblist.js");
  assert.match(render, /const tmdbRaw = m\.vote_average == null \? null : Number\(m\.vote_average\)/);
  assert.match(render, /Math\.round\(tmdbRaw \* 10\)/);
  assert.doesNotMatch(render, /mdblist\?\.ratings\?\.tmdb/);
  assert.match(render, /TMDB<\/span><span class="rating-separator">•<\/span>/);
  assert.match(render, /ratingBadge\("rotten_tomatoes_tomatometer"/);
  assert.match(render, /ratingBadge\("rotten_tomatoes_popcornmeter"/);
  assert.match(render, /ratingBadge\("metacritic_metascore"/);
  assert.match(render, /ratingBadge\("metacritic_user_score"/);
  assert.match(render, /ratingBadge\("letterboxd"/);
  assert.match(render, /ratingBadge\("trakt"/);
  assert.match(render, /ratingBadge\("rogerebert"/);
  assert.match(render, /border:3px solid #39B54A/);
  assert.match(render, /rating-votes-missing/);
  assert.match(render, /IMDb • \?/);
  assert.match(render, /rating-separator">•<\/span>/);
  assert.match(render, /const sourceKnown = hasRecord \|\| m\._field_sources\?\.\[key\] === "mdblist"/);
  assert.match(render, /Ayrıntılı site puanları":"mdblist_ratings"/);
  assert.match(render, /Dijital yayın tarihi":"release_dates_digital"/);
  assert.match(mdblist, /votes:num\(r\.votes\?\?r\.vote_count\)/);
  assert.match(render, /data-field-refresh="vote_average"/);
  assert.match(render, /data-field-refresh="imdbRating"/);
  assert.match(render, /data-field-refresh="\$\{esc\(key\)\}"/);
  const research = await read("backend/research.js");
  assert.match(research, /requestedMDBFields/);
  assert.match(research, /release_dates_digital/);
  assert.match(research, /rotten_tomatoes_tomatometer/);
  assert.match(render, /data-field-refresh="dialogue_density_subtitle"/);
});

test("Daha fazla kartın eksik ek detaylarını yükler; ? yalnızca tıklanan alanı yeniler", async () => {
  const render = await read("frontend/app-render.js");
  const detailsStart = render.indexOf('if (btn.dataset.toggle === "details")');
  const detailsEnd = render.indexOf('if (btn.dataset.imagesId)', detailsStart);
  assert.notEqual(detailsStart, -1);
  assert.notEqual(detailsEnd, -1);
  const details = render.slice(detailsStart, detailsEnd);
  assert.match(details, /DETAILS_FETCHED\.set\(card, \{ status: "loading"/);
  assert.match(details, /Ek detaylar yükleniyor/);
  assert.match(details, /fetchMovieDetails\(movie, false, undefined, searchState\.aiInstruction \|\| ""\)/,
    'Daha fazla kartın eksik detaylarını forceAll=false ile getirmeli');
  assert.doesNotMatch(details, /fetchMovieDetails\(movie,\s*true/,
    'Daha fazla tüm kartı zorla yenilememeli');
  assert.match(details, /loadEksiReviews/);

  const fieldStart = render.indexOf('const fieldRefreshBtn = e.target.closest("[data-field-refresh]")');
  const fieldEnd = render.indexOf('const sourceBtn = e.target.closest("[data-source-info]")', fieldStart);
  assert.notEqual(fieldStart, -1, '? alan yenileme handler bulunmalı');
  assert.notEqual(fieldEnd, -1);
  const field = render.slice(fieldStart, fieldEnd);
  assert.match(field, /const field = String\(fieldRefreshBtn\.dataset\.fieldRefresh \|\| ""\)/);
  assert.match(field, /fetchMovieDetails\(movie, false, undefined, searchState\.aiInstruction \|\| "", \[field\], fieldOptions\)/,
    "? isteği yalnızca [field] göndermeli");
  assert.doesNotMatch(field, /fetchMovieDetails\(movie,\s*false,\s*undefined,\s*searchState\.aiInstruction \|\| ""\s*\)/,
    '? handler genel kart detay isteği başlatmamalı');
  assert.match(field, /fieldOptions/);
  assert.match(field, /const currentMovie = ARTICLE_MOVIE\.get\(card\) \|\| movie/);
  assert.match(field, /ARTICLE_MOVIE\.set\(newCard, merged\)/);
  assert.match(field, /card\.replaceWith\(newCard\)/,
    'yenilenen alanın güncel değeri yeni kart görünümüne uygulanmalı');
  assert.match(render, /runResearch\(\[movie\], filters, \{ refresh: true, forceAll: !!forceAll \}\)/);
  assert.match(render, /fetch\(\`\$\{API_BASE\}\/images\?/,
    'genel kart yenilemesi görsel kaynaklarını da yeniden sorgulamalı');
});

test("Ekşi iframe and external fallback are only attached after explicit interactions", async () => {
  const [render, ui4, index] = await Promise.all([read("frontend/app-render.js"), read("frontend/user-ui4.js"), read("frontend/index.html")]);
  assert.match(render, /attachEksiTopicFrame\(detEl, data\)/);
  assert.match(render, /if \(btn\.dataset\.toggle === "details"\)/);
  assert.match(ui4, /showCommentsModal/);
  assert.match(ui4, /iframe title="Ekşi Sözlük film başlığı"/);
  assert.match(ui4, /target="_blank" rel="noopener noreferrer"/);
  assert.match(index, /frame-src[^;]*https:\/\/eksisozluk\.com/);
});

test("footer keeps two centered logo-only source groups and Arabic text alignment avoids rating badges", async () => {
  const [html, css] = await Promise.all([read("frontend/index.html"), read("frontend/styles.css")]);
  assert.match(html, /Veri Kaynakları/);
  assert.match(html, /Veri Analiz Kaynakları/);
  assert.match(css, /\.source-logo-section\{margin:30px auto 36px/);
  assert.match(css, /body\[data-language="ar"\].*\.rating-strip-badge \{ direction:ltr/);
  assert.doesNotMatch(css, /body\[data-language="ar"\] :is\(span:not\(\.icon\)/);
});

test("legacy chunk import has persistent header confirmation, idempotent chunks and no unknown total chunks", async () => {
  const [admin, migration, ui] = await Promise.all([read("backend/admin.js"), read("backend/migrations/0059_idempotent_admin_import_chunks.sql"), read("frontend/user-ui3.js")]);
  assert.match(admin, /source_total_chunks/);
  assert.match(admin, /header_confirmed/);
  assert.match(admin, /import_job_chunks/);
  assert.match(admin, /chunk_hash/);
  assert.match(admin, /getAdminCsvHeaderReview\(chunkHeaders\)/);
  assert.match(admin, /invalid_fields=invalid_fields\+\?/);
  assert.match(admin, /csvErrors\.push/);
  assert.match(migration, /PRIMARY KEY \(job_id, chunk_index\)/);
  assert.match(migration, /ALTER TABLE csv_import_sessions[\s\S]*invalid_fields/);
  assert.match(admin, /Aynı chunkIndex farklı içerikle yeniden gönderildi/);
  assert.match(ui, /hf-headers/);
  assert.match(ui, /Geçersiz eski job/);
});

test("local and remote file import share the validator, expose progress and preserve the user-list CSV path", async () => {
  const [admin, ui3, ui2] = await Promise.all([read("backend/admin.js"), read("frontend/user-ui3.js"), read("frontend/user-ui2.js")]);
  assert.match(admin, /getAdminCsvHeaderReview\(headers\)/);
  assert.match(admin, /getAdminCsvHeaderReview\(chunkHeaders\)/);
  assert.match(admin, /invalid_fields=invalid_fields\+\?/);
  assert.match(admin, /csvErrors\.push/);
  assert.match(ui3, /I\.readCSVHeader\(file\)/);
  assert.match(ui3, /I\.scanAdminCSVFile\(file\)/);
  assert.match(ui3, /I\.iterateAdminCSVRows\(file\)/);
  assert.match(ui3, /hf-import\/remote\/inspect/);
  assert.match(ui3, /hf-import\/remote\/range/);
  assert.match(ui3, /Son başarılı parça/);
  assert.match(ui3, /skipped_rows/);
  assert.match(ui2, /async function readCSVFile\(file\)/);
  assert.match(ui2, /async function\* iterateAdminCSVRows\(file\)/);
});
