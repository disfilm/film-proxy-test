import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import SETTINGS from '../settings.js';
import { normalizeAdminCsvRow, getAdminCsvHeaderReview, _upsertGlobalRows } from '../admin.js';

const frontend = new URL('../../disfilm.github.io-main/user-ui3.js', import.meta.url);

test('admin CSV schema is centralized and contains all twelve requested extra columns', () => {
  const fields = SETTINGS.csvImport.admin.fields;
  const keys = new Set(fields.map(field => field.key));
  for (const key of ['original_language','spoken_languages','writers','cast_names','overview','keywords','production_companies','budget','revenue','adult','poster_path','backdrop_path']) assert.ok(keys.has(key), key);
  assert.equal(SETTINGS.csvImport.admin.maxChunkRows, 10000);
  assert.equal(SETTINGS.csvImport.admin.maxTotalRows, undefined);
});

test('header validator accepts exact configured names only and separates unknown/missing', () => {
  const result = getAdminCsvHeaderReview(['Const','original_language','Original title','year']);
  assert.deepEqual(result.matching, ['Const','original_language','year']);
  assert.deepEqual(result.unknown, ['Original title']);
  assert.ok(result.missing.some(field => field.key === 'spoken_languages'));
});


test('TMDB rating/votes aliases and cast column are recognized and converted to canonical fields', async () => {
  const headers = getAdminCsvHeaderReview(['tmdb_rating', 'tmdb_votes', 'cast']);
  assert.deepEqual(headers.matching, ['tmdb_rating', 'tmdb_votes', 'cast']);
  assert.deepEqual(headers.unknown, []);
  const row = normalizeAdminCsvRow({ _raw_csv: {
    tmdb_rating: '7.8', tmdb_votes: '125000', cast: 'Actor One, Actor Two'
  }});
  assert.equal(row.vote_average, 7.8);
  assert.equal(row.vote_count, 125000);
  assert.deepEqual(row.cast_names, ['Actor One', 'Actor Two']);
  const taskQueue = await readFile(new URL('../admin-task-queue.js', import.meta.url), 'utf8');
  assert.match(taskQueue, /"vote_average", "vote_count"/);
  assert.match(taskQueue, /data\?\.cast_names[\s\S]*?out\.cast/);
});

test('CSV adapters split lists on commas only, preserve multiword terms and order', () => {
  const row = normalizeAdminCsvRow({ _raw_csv: {
    spoken_languages: 'English, Brazilian Portuguese, Japanese',
    writers: 'Jane Doe, John Smith',
    keywords: 'virtual reality, time travel',
    cast_names: 'Actor One, Actor Two',
    adult: 'TRUE', budget: '1200000', revenue: '0',
    original_language: 'en', overview: 'A film summary', poster_path: '/p.jpg', backdrop_path: '/b.jpg'
  }});
  assert.deepEqual(row.spoken_languages, ['English','Brazilian Portuguese','Japanese']);
  assert.deepEqual(row.writers, ['Jane Doe','John Smith']);
  assert.deepEqual(row.keywords, ['virtual reality','time travel']);
  assert.deepEqual(row.cast_names, ['Actor One','Actor Two']);
  assert.equal(row.adult, true);
  assert.equal(row.budget, 1200000);
  assert.equal(row.revenue, 0);
  assert.equal(row.poster_path, '/p.jpg');
});

test('blank and invalid CSV fields are omitted so they cannot erase trusted values', () => {
  const row = normalizeAdminCsvRow({ _raw_csv: { overview: '', budget: 'not-a-number', adult: 'unknown', keywords: ', ,', revenue: '500' } });
  assert.equal(Object.hasOwn(row, 'overview'), false);
  assert.equal(Object.hasOwn(row, 'budget'), false);
  assert.equal(Object.hasOwn(row, 'adult'), false);
  assert.equal(Object.hasOwn(row, 'keywords'), false);
  assert.equal(row.revenue, 500);
  assert.deepEqual(row._raw_csv, { revenue: '500' });
});

test('invalid CSV values produce a safe, actionable field-error record', () => {
  const row = normalizeAdminCsvRow({ _raw_csv: { budget: 'not-a-number' } });
  assert.equal(row._csv_errors.length, 1);
  assert.deepEqual(row._csv_errors[0], {
    field: 'budget', header: 'budget', reason: 'invalid_value', expectedType: 'number',
    safeValue: 'not-a-number', action: 'preserved_existing'
  });
});

test('field-error endpoint maps chunk offsets to CSV row numbers and UI renders detail report', async () => {
  const backend = await readFile(new URL('../admin.js', import.meta.url), 'utf8');
  const ui = await readFile(frontend, 'utf8');
  assert.match(backend, /\/hf-import\/file\/errors/);
  assert.match(backend, /rowNumber: Number\(chunk\.start_row \|\| 0\) \+ Number\(error\.rowOffset \|\| 0\) \+ 2/);
  assert.match(backend, /csvColumn: String\(error\.header/);
  assert.match(backend, /mappedField: String\(error\.field/);
  assert.match(ui, /Ayrıntılı alan hata raporu/);
  assert.match(ui, /Güvenli değer/);
});

test('global CSV upsert merges JSON and does not write blank raw fields', async () => {
  const calls = [];
  const db = {
    prepare(sql) { return { bind(...args) { return { sql, args }; } }; },
    async batch(statements) { calls.push(...statements); }
  };
  await _upsertGlobalRows({ DB: db, DB_ARCHITECTURE_MODE: "turso" }, [{
    imdb_id: 'tt1234567', title_original: 'Example', year: '2020',
    overview: '', budget: 'invalid', _raw_csv: { overview: '', budget: 'invalid', adult: 'FALSE', keywords: 'virtual reality, time travel' }
  }], 'test.csv', 'rev1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /data_json = json_patch\(COALESCE\(global_movies\.data_json/);
  const payload = JSON.parse(calls[0].args[14]);
  assert.equal(Object.hasOwn(payload, 'overview'), false);
  assert.equal(Object.hasOwn(payload._raw_csv, 'overview'), false);
  assert.equal(payload.adult, false);
  assert.deepEqual(payload.keywords, ['virtual reality','time travel']);
});

test('global CSV archive upsert is paused in D1/Turso read-only mode', async () => {
  const db = { prepare() { throw new Error("DB write must not be reached"); } };
  await assert.rejects(
    _upsertGlobalRows({ DB: db, DB_ARCHITECTURE_MODE: "dual" }, [{ imdb_id: "tt1234567" }], "test.csv", "rev1"),
    /salt okunur.*CSV arşiv aktarımı duraklatıldı/
  );
});

test('legacy chunk import rejects missing total chunk count rather than creating 0/? jobs', async () => {
  const source = await readFile(new URL('../admin.js', import.meta.url), 'utf8');
  assert.match(source, /totalChunks = Number\(body\.totalChunks\)/);
  assert.match(source, /totalChunks pozitif ve güvenli bir tam sayı olmalı/);
  const ui = await readFile(frontend, 'utf8');
  assert.match(ui, /Number\.isSafeInteger\(body\.totalChunks\)/);
});

test('admin upload UI obtains accepted headers from the backend schema instead of a private list', async () => {
  const ui = await readFile(frontend, 'utf8');
  assert.match(ui, /ui\.API\("\/admin\/hf-import\/schema"\)/);
  assert.match(ui, /headerParams\.append\("header", header\)/);
  assert.match(ui, /headerResult\.headerReview/);
  assert.match(ui, /confirmMatchingOnly: source\.confirmMatchingOnly === true/);
  assert.doesNotMatch(ui, /const accepted = new Set\(\["Const"/);
});
