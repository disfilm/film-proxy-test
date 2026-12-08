import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeRemoteUrl } from '../remote-csv.js';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('Hugging Face dataset blob URL normalizes to resolve URL', () => {
  const url = normalizeRemoteUrl('  https://huggingface.co/datasets/VefaEser/film-kesif-data/blob/main/imdb_tmdb_tam_arsiv.csv  ');
  assert.equal(url.href, 'https://huggingface.co/datasets/VefaEser/film-kesif-data/resolve/main/imdb_tmdb_tam_arsiv.csv');
});

test('remote CSV rejects empty and non-HTTPS URLs with a clear validation error', () => {
  assert.throws(() => normalizeRemoteUrl(''), /Geçerli bir CSV URL adresi/);
  assert.throws(() => normalizeRemoteUrl('http://example.com/a.csv'), /yalnızca HTTPS/);
});

test('pinned DNS lookup supports Node all:true callback contract', async () => {
  const source = await read('../remote-csv.js');
  assert.match(source, /if \(options\?\.all\) callback\(null, \[\{ address: selected\.address, family: selected\.family \}\]\)/);
  assert.match(source, /else callback\(null, selected\.address, selected\.family\)/);
});

test('remote endpoints accept URL aliases but reject a missing URL explicitly', async () => {
  const source = await read('../remote-csv.js');
  assert.match(source, /body\?\.url \?\? body\?\.remoteUrl \?\? body\?\.remote_url/);
  assert.match(source, /URL alanı sunucuya ulaşmadı veya boş/);
});

test('field refresh bundles IMDb and TMDB score plus vote count', async () => {
  const source = await read('../../disfilm.github.io-main/app-render.js');
  assert.match(source, /imdb_rating_bundle" \? \["imdbRating", "imdbVotes"\]/);
  assert.match(source, /tmdb_rating_bundle" \? \["vote_average", "vote_count"\]/);
  assert.match(source, /refreshIcon\(\"imdb_rating_bundle\"/);
  assert.match(source, /refreshIcon\(\"tmdb_rating_bundle\"/);
});

test('refresh controls are outside score badges and detail labels', async () => {
  const source = await read('../../disfilm.github.io-main/app-render.js');
  assert.match(source, /rating-badge-wrap[\s\S]*?rating-refresh/);
  assert.match(source, /<span class="label">\$\{esc\(labelText\)\} \$\{refresh\}/);
  assert.match(source, /family-guide-item[\s\S]*?data-field-refresh="family_content"/);
});

test('hidden MDBList detail rows are not rendered; overview AI fallback is spoiler-free and capped', async () => {
  const render = await read('../../disfilm.github.io-main/app-render.js');
  const research = await read('../research.js');
  for (const label of ['Parents Guide kaynakları', 'Dijital yayın tarihi', 'Fiziksel yayın tarihi', 'Ödül kazanımları', 'Ödül adaylıkları', 'Nitelikli değerlendirmeler', 'JustWatch']) {
    assert.equal(render.includes(` ["${label}"`), false, `${label} must not be rendered`);
  }
  assert.match(research, /Maximum 360 characters/);
  assert.match(research, /spoiler-free plot synopsis/);
  assert.match(research, /synopsis\.slice\(0, 360\)/);
});

test('search appends new cards and keeps discovery order unless user selects a numeric sort', async () => {
  const source = await read('../../disfilm.github.io-main/app-2.js');
  assert.match(source, /const existing = new Set\(\[\.\.\.listEl\.querySelectorAll\("\.film-card"\)\]/);
  assert.match(source, /listEl\.appendChild\(card\)/);
  assert.match(source, /option value="discovery">Bulunma sırası/);
  assert.match(source, /imdb_rating\.desc/);
});


test('IMDb badge and refresh control stay in one nowrap group; year and runtime share a row', async () => {
  const render = await read('../../disfilm.github.io-main/app-render.js');
  const css = await read('../../disfilm.github.io-main/styles.css');
  assert.match(render, /rating-badge-wrap imdb-rating-wrap[\s\S]*?imdb_rating_bundle/);
  assert.match(render, /const yearHtml[\s\S]*?film-year/);
  assert.match(render, /const runtimeHtml[\s\S]*?film-runtime/);
  assert.match(render, /film-year-runtime\">\$\{yearHtml\}\$\{runtimeHtml\}/);
  assert.match(css, /\.film-meta-line \{ display: flex; flex-direction:row; flex-wrap:wrap; align-items:center;/);
  assert.match(css, /\.imdb-rating-wrap\{flex:0 0 auto;\}/);
  assert.match(css, /\.film-year-runtime\{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;flex:0 0 auto;\}/);
});
