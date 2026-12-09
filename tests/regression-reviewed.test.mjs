import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { evaluateFilters, semanticSignature } from '../filters.js';
import { findStaleFields } from '../db.js';
import { enrichCustomStreaming } from '../enrich.js';
import { fetchSubtitleDensity } from '../sources.js';

const root = new URL('../', import.meta.url);
const frontendRoot = resolve(process.env.DISFILM_FRONTEND_DIR || '../disfilm.github.io-main');
const readFrontend = (file) => readFile(resolve(frontendRoot, file), 'utf8');

test('yetişkin filtresi Var/Yok kesin ve nötr durum kısıtsız', () => {
  assert.equal(evaluateFilters({ adult: true }, { adult: true }, null, null, null).match, true);
  assert.equal(evaluateFilters({ adult: false }, { adult: true }, null, null, null).match, false);
  assert.equal(evaluateFilters({ adult: false }, { adult: false }, null, null, null).match, true);
  assert.equal(evaluateFilters({ adult: true }, { adult: false }, null, null, null).match, false);
  assert.equal(evaluateFilters({ adult: true }, {}, null, null, null).match, true);
});

test('yetişkin false seçimi frontend hasFilters içinde aktif sayılır', async () => {
  const source = await readFrontend('app-2.js');
  assert.match(source, /typeof v === "boolean"\) return k === "adult" \|\| v/);
});

test('TMDB aday havuzu adult true ile açılır; yetişkin filtresi ikinci tıklamada temizlenebilir', async () => {
  const defs = await readFrontend('app-defs.js');
  const app = await readFrontend('app-2.js');
  assert.match(defs, /params\.set\("include_adult", "true"\)/);
  assert.match(app, /params\.set\("include_adult", "true"\)/);
  assert.match(defs, /name="adult_filter" value="true"/);
  assert.match(defs, /name="adult_filter" value="false"/);
  assert.match(defs.match(/const adultExtras =([\s\S]*?) : "";/)?.[1] || '', /data-radio="1"/);
});

test('v6 altyazı cache kaydı v7 için bir kez geçersiz; v7 kaydı taze', () => {
  const now = Math.floor(Date.now() / 1000);
  const profile = { dialogue_density_subtitle: 37 };
  const oldRows = [{ field: 'dialogue_density_subtitle', source: 'subsource+subdl', fetched_at: now }];
  const newRows = [{ field: 'dialogue_density_subtitle', source: 'subtitles-v7:subsource+subdl', fetched_at: now }];
  assert.ok(findStaleFields(profile, oldRows, false).includes('dialogue_density_subtitle'));
  assert.ok(!findStaleFields(profile, newRows, false).includes('dialogue_density_subtitle'));
});

test('özel talimat hash farklıysa semantik karar cache imzası da farklı', () => {
  const filters = {};
  assert.notEqual(
    semanticSignature(filters, { instructionHash: 'first' }),
    semanticSignature(filters, { instructionHash: 'second' })
  );
});

test('özel talimat, semantik aşamayı tek başına ve stage2b ile birlikte tetikler', async () => {
  const source = await readFile(new URL('research.js', root), 'utf8');
  assert.match(source, /hasSemanticFilters\(filters\) \|\| hasUnresolvedKeywords \|\| !!aiInstruction/);
  assert.match(source, /if \(useStage2b\) \{/);
  assert.match(source, /if \(useStage1 && afterLocal\.length\) \{/);
  assert.doesNotMatch(source, /else if \(useStage1 && afterLocal\.length\)/);
  assert.match(source, /Kullanıcının özel talimatına göre değerlendir:/);
});

test('tek karakterlik özel platform adı hiçbir dış arama başlatmaz', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  try {
    const result = await enrichCustomStreaming({}, { id: 1, title: 'Film' }, ['x'], true);
    assert.deepEqual(result, []);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('v7 altyazı yoğunluğunda başarılı kaynakların en yüksek oranını seçer', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.subsource.net/api/v1/search')) return new Response(JSON.stringify({ subtitles: [{ download_url: 'https://cdn.test/subsource.srt' }] }), { headers: { 'content-type': 'application/json' } });
    if (u.includes('api.subdl.com/api/v1/subtitles')) return new Response(JSON.stringify({ subtitles: [{ url: 'https://cdn.test/subdl.srt' }] }), { headers: { 'content-type': 'application/json' } });
    if (u.includes('api.opensubtitles.com/api/v1/subtitles')) return new Response(JSON.stringify({ data: [{ attributes: { download_count: 10, files: [{ file_id: 11 }] } }] }), { headers: { 'content-type': 'application/json' } });
    if (u.includes('api.opensubtitles.com/api/v1/login')) return new Response(JSON.stringify({ token: 'test-token' }), { headers: { 'content-type': 'application/json' } });
    if (u.includes('api.opensubtitles.com/api/v1/download')) return new Response(JSON.stringify({ link: 'https://cdn.test/opensubtitles.srt' }), { headers: { 'content-type': 'application/json' } });
    if (u.includes('cdn.test/subsource')) return new Response('a'.repeat(1000), { headers: { 'content-type': 'text/plain' } });
    if (u.includes('cdn.test/subdl')) return new Response('b'.repeat(2000), { headers: { 'content-type': 'text/plain' } });
    if (u.includes('cdn.test/opensubtitles')) return new Response('c'.repeat(3000), { headers: { 'content-type': 'text/plain' } });
    throw new Error(`Beklenmeyen test URL'si: ${u}`);
  };
  try {
    const result = await fetchSubtitleDensity({
      SUBSOURCE_API_KEY: 's', SUBDL_API_KEY: 'd', OPENSUBTITLES_API_KEY: 'o',
      OPENSUBTITLES_USERNAME: 'u', OPENSUBTITLES_PASSWORD: 'p'
    }, { id: 10, imdb_id: 'tt1234567', runtime: 100 });
    assert.equal(result.sourceCount, 3);
    assert.deepEqual(result.perSource.map(x => x.density), [1, 2, 3]);
    assert.equal(result.density, 3);
    assert.equal(result.source, 'opensubtitles');
    assert.equal(result.perSource.reduce((best, item) => Math.max(best, item.density), 0), result.density);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('altyazı hesaplamasına zenginleştirilmiş runtime ve IMDb kimliği aktarılır', async () => {
  const source = await readFile(new URL('research.js', root), 'utf8');
  assert.match(source, /runtime: Number\(p\.profile\.runtime\) > 0 \? p\.profile\.runtime/);
  assert.match(source, /runtime: Number\(profile\.runtime\) > 0 \? profile\.runtime/);
  assert.match(source, /p\.staleDeterministic\.includes\("dialogue_density_subtitle"\)/);
});

test('Daha fazla eksik kart detaylarını yükler; ? yalnızca seçilen alanı yeniler', async () => {
  const research = await readFile(new URL('research.js', root), 'utf8');
  const render = await readFrontend('app-render.js');
  assert.match(research, /function mergeRelatedFilmLists\(/);
  assert.match(research, /related_films_detail: mergeRelatedFilmLists\(/);
  assert.match(render, /function relatedFilmEntries\(/);
  assert.match(render, /card\?\.querySelector\("\.film-details"\)/);
  const detailsStart = render.indexOf('if (btn.dataset.toggle === "details")');
  const detailsEnd = render.indexOf('if (btn.dataset.imagesId)', detailsStart);
  assert.notEqual(detailsStart, -1, 'Daha fazla click handler bulunmalı');
  assert.notEqual(detailsEnd, -1, 'Daha fazla handler sınırı bulunmalı');
  const detailsBlock = render.slice(detailsStart, detailsEnd);
  assert.match(detailsBlock, /DETAILS_FETCHED\.set\(card, \{ status: "loading"/);
  assert.match(detailsBlock, /Ek detaylar yükleniyor/);
  assert.match(detailsBlock, /fetchMovieDetails\(movie, false, undefined, searchState\.aiInstruction \|\| ""\)/,
    'Daha fazla forceAll=false ile kartın eksik ek detaylarını yüklemeli');
  assert.doesNotMatch(detailsBlock, /fetchMovieDetails\(movie,\s*true/,
    'Daha fazla tam/zorunlu kart yenilemesi başlatmamalı');
  assert.match(detailsBlock, /loadEksiReviews/);

  const fieldStart = render.indexOf('const fieldRefreshBtn = e.target.closest("[data-field-refresh]")');
  const fieldEnd = render.indexOf('const sourceBtn = e.target.closest("[data-source-info]")', fieldStart);
  assert.notEqual(fieldStart, -1, 'Alan bazlı ? click handler bulunmalı');
  assert.notEqual(fieldEnd, -1, 'Alan bazlı ? handler sınırı bulunmalı');
  const fieldBlock = render.slice(fieldStart, fieldEnd);
  assert.match(fieldBlock, /const field = String\(fieldRefreshBtn\.dataset\.fieldRefresh \|\| ""\)/);
  assert.match(fieldBlock, /fetchMovieDetails\(movie, false, undefined, searchState\.aiInstruction \|\| "", \[field\], fieldOptions\)/,
    '? isteği yalnızca tıklanan alanı onlyFields=[field] ile istemeli');
  assert.doesNotMatch(fieldBlock, /fetchMovieDetails\(movie,\s*false,\s*undefined,\s*searchState\.aiInstruction \|\| ""\s*\)/,
    '? handler içinde tüm kart detaylarını isteyen ikinci bir istek bulunmamalı');
  assert.match(fieldBlock, /ARTICLE_MOVIE\.set\(newCard, merged\)/);
  assert.match(fieldBlock, /card\.replaceWith\(newCard\)/,
    'alan yenileme yeni film verisini tüm kart görünümüne uygulamalı');
  assert.match(render, /data-field-refresh/);
});

test('altyazı kaynağı runtime alanı 0 ise runtime_minutes yedeğini kullanır ve nested IMDb kimliğini tanır', async () => {
  const originalFetch = globalThis.fetch;
  let requestedImdb = '';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.subsource.net/api/v1/search')) {
      requestedImdb = new URL(u).searchParams.get('imdb');
      return new Response(JSON.stringify({ subtitles: [{ download_url: 'https://cdn.test/fallback.srt' }] }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('cdn.test/fallback.srt')) {
      return new Response('x'.repeat(1000), { headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`Beklenmeyen test URL'si: ${u}`);
  };
  try {
    const result = await fetchSubtitleDensity(
      { SUBSOURCE_API_KEY: 'test-key' },
      { id: 20, runtime: 0, runtime_minutes: 100, external_ids: { imdb_id: 'tt7654321' } }
    );
    assert.equal(requestedImdb, '7654321');
    assert.equal(result.density, 1);
    assert.equal(result.perSource[0].runtime, 100);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('kaynak hataları ayrı ve güvenli DOM alanında gösterilir; stilleri tanımlıdır', async () => {
  const render = await readFrontend('app-render.js');
  const css = await readFrontend('styles.css');
  assert.match(render, /id="sourceInfoErrors" class="source-info-errors"/);
  assert.match(render, /message\.textContent = String\(item\?\.error/);
  assert.match(css, /\.source-info-error-message\{/);
  assert.match(css, /\.source-info-errors\[hidden\]/);
});

test('özel talimat her iki backend girişinde try kapsamından önce normalize edilir', async () => {
  const source = await readFile(new URL('research.js', root), 'utf8');
  assert.match(source, /function normalizeAiInstruction\(body\)/);
  assert.match(source, /handleResearchStream\(env, body, controller, signal\) \{\s*\n\s*const aiInstruction = normalizeAiInstruction\(body\);\s*\n\s*const enc/);
  assert.match(source, /handleMovieDetails\(env, body, signal\) \{[\s\S]{0,300}const aiInstruction = normalizeAiInstruction\(body\);/);
});

test('yapım ülkeleri türlerden ayrı ikinci meta satırında gösterilir', async () => {
  const render = await readFrontend('app-render.js');
  assert.match(render, /const countriesRow = countries \? `<div class="film-meta-line film-meta-line-countries">/);
  assert.doesNotMatch(render, /topRows\.push\(`<span class="film-countries">/);
  assert.match(render, /\$\{countriesRow\}/);
  assert.match(render, /const cardInfo = card\.querySelector\("\.film-info"\); const newInfo = newCard\?\.querySelector\("\.film-info"\)/);
});
