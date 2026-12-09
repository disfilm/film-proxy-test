import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { persistWithoutStopping } from '../research.js';

const backend = new URL('../research.js', import.meta.url);
const frontendRender = new URL('../../disfilm.github.io-main/app-render.js', import.meta.url);
const frontendSearch = new URL('../../disfilm.github.io-main/app-defs.js', import.meta.url);

test('D1 quota/write failure is recorded without throwing or stopping later research', async () => {
  const errors = [];
  const state = { attempted: 0, succeeded: 0 };
  let nextStepRan = false;
  const saved = await persistWithoutStopping(errors, 'field-rows-batch', async () => {
    throw new Error('D1_ERROR: daily row write limit exceeded');
  }, state);
  nextStepRan = true;
  assert.equal(saved, false);
  assert.equal(nextStepRan, true);
  assert.equal(errors.length, 1);
  assert.deepEqual(state, { attempted: 1, succeeded: 0 });
  assert.equal(errors[0].operation, 'field-rows-batch');
  assert.match(errors[0].error, /daily row write limit exceeded/);
});

test('successful persistence is reported as success and adds no error', async () => {
  const errors = [];
  const state = { attempted: 0, succeeded: 0 };
  let wrote = false;
  const saved = await persistWithoutStopping(errors, 'profile-row', async () => { wrote = true; }, state);
  assert.equal(saved, true);
  assert.equal(wrote, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(state, { attempted: 1, succeeded: 1 });
});

test('research and details write paths use non-blocking persistence wrappers', async () => {
  const source = await readFile(backend, 'utf8');
  const research = source.slice(source.indexOf('export async function handleResearchStream'), source.indexOf('export async function handleMovieDetails'));
  const details = source.slice(source.indexOf('export async function handleMovieDetails'));
  assert.match(research, /safePutFieldRowsBatch\(env, allCoveredFields\)/);
  assert.match(research, /safePutFieldRowsBatch\(env, subFields\)/);
  assert.match(research, /safePutVerdictsBatch\(env, newVerdicts, signature\)/);
  assert.match(research, /safePutProfileRowsBatch\(env, profileUpdates, forceRefresh\)/);
  assert.doesNotMatch(research, /await put(?:FieldRows|FieldRowsBatch|ProfileRowsBatch|VerdictsBatch|FilterCacheStat)\(/);
  assert.match(details, /safePutFieldRows\(env, movieId, \["streaming_custom_results"\]/);
  assert.match(details, /safePutProfileRow\(/);
  assert.doesNotMatch(details, /await put(?:FieldRows|ProfileRow)\(/);
  assert.match(details, /merged\._persistence_status = persistenceErrors\.length \? "not_saved" : persistenceState\.attempted \? "saved" : "not_needed"/);
});

test('SSE final payload carries temporary movie data and persistence result to frontend', async () => {
  const source = await readFile(backend, 'utf8');
  const frontend = await readFile(frontendSearch, 'utf8');
  assert.match(source, /send\(\{ type: "done", movies: results, persistence:/);
  assert.match(source, /result\._persistence_errors = persistenceErrors\.length \? persistenceErrors\.slice\(\) : null/);
  assert.match(frontend, /finalMovies = Array\.isArray\(msg\.movies\) \? msg\.movies : collected/);
});

test('film source details show persistence failures separately from source failures', async () => {
  const source = await readFile(frontendRender, 'utf8');
  assert.match(source, /movie\._persistence_errors/);
  assert.match(source, /source: "kalıcı kayıt"/);
  assert.match(source, /"_persistence_status","_persistence_errors"/);
});
