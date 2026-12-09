import test from 'node:test';
import assert from 'node:assert/strict';
import { tmdb } from '../sources.js';

const originalFetch = globalThis.fetch;

test.afterEach(() => { globalThis.fetch = originalFetch; });

test('non-quota provider-state database errors are not silently ignored', async () => {
  const brokenDb = {
    prepare() {
      return {
        bind() { return this; },
        async first() { const error = new Error('database connection unavailable'); error.status = 400; throw error; }
      };
    }
  };
  await assert.rejects(
    tmdb({ DB: brokenDb, TMDB_API_KEY: 'quota-fallback-nonquota-key' }, '/search/movie', { query: 'test' }),
    /database connection unavailable/
  );
});

test('TMDB search continues with in-memory key rotation when D1 daily write quota is exhausted', async () => {
  let rotationWrites = 0;
  let usageWrites = 0;
  const quotaDb = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          rotationWrites++;
          throw new Error("Your account has exceeded D1's free tier daily row write limit.");
        },
        async run() {
          usageWrites++;
          throw new Error("Your account has exceeded D1's free tier daily row write limit.");
        }
      };
    }
  };
  const usedKeys = [];
  globalThis.fetch = async url => {
    usedKeys.push(new URL(url).searchParams.get('api_key'));
    return new Response(JSON.stringify({ results: [{ id: 42 }], total_pages: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const env = {
    DB: quotaDb,
    TMDB_API_KEY: 'quota-fallback-key-a',
    TMDB_API_KEY_2: 'quota-fallback-key-b'
  };
  const first = await tmdb(env, '/search/movie', { query: 'test', page: 1 });
  const second = await tmdb(env, '/search/movie', { query: 'test', page: 2 });

  assert.equal(first.results[0].id, 42);
  assert.equal(second.results[0].id, 42);
  assert.equal(usedKeys.length, 2);
  assert.ok(usedKeys.every(key => key === 'quota-fallback-key-a' || key === 'quota-fallback-key-b'));
  assert.equal(rotationWrites, 1, 'quota exhaustion is detected once per UTC day and isolate');
  assert.equal(usageWrites, 0, 'after detection, D1 usage writes are skipped');
});

