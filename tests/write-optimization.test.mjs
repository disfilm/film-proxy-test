import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { saveVisualSamples } from '../sources.js';

const read = (file) => readFile(resolve(import.meta.dirname, '..', file), 'utf8');

test('visual sample persistence skips DELETE/INSERT when the stored set is identical', async () => {
  const image = { url: 'https://example.test/still.webp', source_id: 'still-1', source: 'crawlora', license: 'CC', attribution: 'source', position: 1 };
  let batches = 0;
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          assert.match(sql, /SELECT source_url, source_id/);
          return { results: [{ source_url: image.url, source_id: image.source_id, source_name: image.source, license: image.license, attribution: image.attribution, match_confidence: 0.95, image_hash: null, sample_timestamp: 1 }] };
        }
      };
    },
    async batch() { batches++; }
  };
  const saved = await saveVisualSamples({ DB: db }, '123', [image]);
  assert.equal(saved, false);
  assert.equal(batches, 0);
});

test('visual sample persistence still replaces a changed set', async () => {
  let batches = 0;
  let statementCount = 0;
  const db = {
    prepare(sql) {
      return {
        bind() { statementCount++; return this; },
        async all() { return { results: [] }; }
      };
    },
    async batch(statements) { batches++; assert.equal(statements.length, 2); }
  };
  const saved = await saveVisualSamples({ DB: db }, '123', [{ url: 'https://example.test/new.webp', source_id: 'new', source: 'tmdb', position: 1 }]);
  assert.equal(saved, true);
  assert.equal(batches, 1);
  assert.equal(statementCount, 3);
});

test('user and MDBList writes contain no-op guards; profile updates are combined', async () => {
  const users = await read('users.js');
  const mdblist = await read('mdblist.js');
  assert.match(users, /user_list_settings\.is_public IS NOT excluded\.is_public/);
  assert.match(users, /rating_visibility = COALESCE\(\?, rating_visibility\)/);
  assert.match(users, /user_votes\.value_json IS NOT excluded\.value_json/);
  assert.match(users, /tmdb_id IS NOT \?/);
  assert.match(mdblist, /mdblist_account_state\.cooldown_until IS NOT excluded\.cooldown_until/);
  assert.match(mdblist, /mdblist_account_state\.api_daily_remaining IS NOT excluded\.api_daily_remaining/);
});

test('admin card/profile updates only touch rows when values differ', async () => {
  const index = await read('index.js');
  assert.match(index, /tmdb_id IS NOT \?/);
  assert.match(index, /data_json IS NOT \?/);
});
