import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildGlobalMovieSearch } from '../users.js';

 test('global catalogue title search uses bounded prefix predicates and bound values', () => {
  const { sql, params } = buildGlobalMovieSearch({}, 'matrix');
  assert.match(sql, /title_original LIKE \? COLLATE NOCASE/);
  assert.match(sql, /title_tr LIKE \? COLLATE NOCASE/);
  assert.doesNotMatch(sql, /LIKE '%/);
  const contains = buildGlobalMovieSearch({}, 'matrix', { contains: true });
  assert.deepEqual(contains.params, ['%matrix%', '%matrix%', 'matrix', '%matrix%']);
  assert.deepEqual(params, ['matrix%', 'matrix%', 'matrix', 'matrix%']);
  assert.match(sql, /ORDER BY imdb_votes DESC, imdb_rating DESC LIMIT \?/);
});

test('global catalogue filters remain parameterized and capped by supported dimensions', () => {
  const { sql, params } = buildGlobalMovieSearch({
    yearMin: 1980, yearMax: 2020, runtimeMin: 80, imdbMin: 6,
    imdbVotesMin: 1000,
    genres: { include: ['Drama', 'Thriller', 'Crime', 'Ignored'] },
    director: { include: ['Nolan', 'Villeneuve', 'Ignored'] }
  }, 'dune');
  assert.match(sql, /year >= \?/);
  assert.match(sql, /runtime >= \?/);
  assert.match(sql, /genres LIKE \?/);
  assert.match(sql, /directors LIKE \?/);
  assert.deepEqual(params, [1980, 2020, 80, 6, 1000, '%Drama%', '%Thriller%', '%Crime%', '%Nolan%', '%Villeneuve%', 'dune%', 'dune%', 'dune', 'dune%']);
});

test('frontend starts global archive search before awaiting TMDB pools', async () => {
  const frontendRoot = process.env.DISFILM_FRONTEND_DIR || '../disfilm.github.io-main';
  const source = await readFile(resolve(frontendRoot, 'app-2.js'), 'utf8');
  const start = source.indexOf('globalSearchPromise = searchGlobalMovies(');
  const tmdb = source.indexOf('fetchBothPools(', start);
  const awaitGlobal = source.indexOf('const globalResult = await globalSearchPromise;', tmdb);
  assert.ok(start >= 0, 'global archive request should be launched');
  assert.ok(tmdb > start, 'TMDB scanning should continue while global search runs');
  assert.ok(awaitGlobal > tmdb, 'global results should be merged after TMDB scan begins');
});
