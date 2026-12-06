import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupMDBListSourceSnapshots } from '../admin-task-queue.js';
import SETTINGS from '../settings.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');

test('MDBList snapshot cleanup uses centralized 30-day retention and bounded batches', async () => {
  let sql = '', values = [];
  const env = { DB: { prepare(statement) { sql = statement; return { bind(...args) { values = args; return { async run() { return { meta: { changes: 7 } }; } }; } }; } } };
  const result = await cleanupMDBListSourceSnapshots(env);
  assert.match(sql, /DELETE FROM mdblist_source_snapshots/);
  assert.match(sql, /fetched_at < \?/);
  assert.equal(values[1], SETTINGS.retention.mdblistSnapshotCleanupBatchSize);
  assert.equal(result.retentionDays, SETTINGS.retention.fieldDays.mdblist);
  assert.equal(result.deleted, 7);
});

test('release dates render from the MDBList source object and source panel uses image assets', async () => {
  const render = await readFile(resolve(root, 'disfilm.github.io-main/app-render.js'), 'utf8');
  const html = await readFile(resolve(root, 'disfilm.github.io-main/index.html'), 'utf8');
  assert.match(render, /m\.mdblist\?\.release_dates\?\.digital/);
  assert.match(render, /m\.mdblist\?\.release_dates\?\.physical/);
  assert.match(html, /themoviedb\.org\/assets\/v4\/logos/);
  assert.match(html, /Special:FilePath\/IMDb_Logo_Rectangle\.svg/);
  assert.match(html, /assets\/source-logos\/mdblist\.svg/);
  assert.match(html, /upload\.wikimedia\.org\/wikipedia\/commons\/7\/79\/Wiki-commons\.png/);
  assert.match(html, /static\.opensubtitles\.org\/gfx\/logo\.gif/);
  assert.match(html, /subsource\.net\/images\/small\/logo_full\.webp/);
  assert.match(html, /tavily\.com\/logos\/tavily-full\.svg/);
  const styles = await readFile(resolve(root, 'disfilm.github.io-main/styles.css'), 'utf8');
  assert.match(styles, /width:1\.05cm;height:1\.05cm/);
  assert.doesNotMatch(html, /source-logo-list"><span>/);
});
