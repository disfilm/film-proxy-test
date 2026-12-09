import test from 'node:test';
import assert from 'node:assert/strict';
import { handleImages } from '../sources.js';

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });

test('images are returned for temporary UI display when D1 visual-sample writes hit the daily quota', async () => {
  const quota = new Error("Your account has exceeded D1's free tier daily row write limit.");
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return null; },
        async run() { throw quota; },
        async all() { return { results: [] }; }
      };
    },
    async batch() { throw quota; }
  };
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === 'api.crawlora.net') {
      return new Response(JSON.stringify({ data: { id: 'tt1234567', images: [{
        id: 'still-1', url: 'https://m.media-amazon.com/images/I/test.jpg',
        width: 1280, height: 720, type: 'still_frame', position: 1
      }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.hostname.includes('themoviedb.org') || url.hostname.includes('api.themoviedb.org')) {
      return new Response(JSON.stringify({ backdrops: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.hostname.includes('wikimedia.org') || url.hostname.includes('wikipedia.org') || url.hostname.includes('wikidata.org')) {
      return new Response(JSON.stringify({ results: { bindings: [] }, query: { pages: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const result = await handleImages({ DB: db, CRAWLORA_API_KEY: 'test-crawlora-key' }, new URL('https://api.example.test/images?id=123&title=Sample&imdb_id=tt1234567'));
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].source, 'crawlora');
  assert.equal(result.images[0].thumbnailPath.includes('image/thumbnail'), true);
  assert.equal(result.persistence.status, 'not_saved');
  assert.match(result.persistence.error, /daily row write limit/i);
});
