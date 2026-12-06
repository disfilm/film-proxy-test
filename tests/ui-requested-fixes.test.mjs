import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const frontend = resolve(import.meta.dirname, '../../disfilm.github.io-main');
const read = file => readFile(resolve(frontend, file), 'utf8');

test('MDBList source marker is removed from expanded rating text, source provenance remains in source info', async () => {
  const render = await read('app-render.js');
  assert.doesNotMatch(render, /\$\{v\.source\s*\|\|\s*"mdblist"\}/);
  assert.match(render, /const SOURCE_LABEL = \{[^}]*mdblist/s);
});

test('person photo captions localize grammatical gender for English and Arabic', async () => {
  const defs = await read('app-defs.js');
  const render = await read('app-render.js');
  assert.match(defs, /data-person-gender=/);
  assert.match(render, /function localizedPersonRole\(role, gender\)/);
  assert.match(render, /Actor\/Actress/);
  assert.match(render, /مخرج\/مخرجة/);
  assert.match(render, /ممثل\/ممثلة/);
});

test('film detail translations and source logo separator are present', async () => {
  const render = await read('app-render.js');
  const i18n = await read('i18n.js');
  const html = await read('index.html');
  const css = await read('styles.css');
  assert.match(render, /disfilmTranslate\("Gece"\)/);
  assert.match(render, /disfilmTranslate\("İç mekân"\)/);
  assert.match(render, /tr\(intensity\)/);
  assert.match(render, /tr\(approach\)/);
  assert.match(i18n, /"Sinemasal Yaklaşım": "Cinematic Approach"/);
  assert.match(i18n, /"Sinemasal Yaklaşım": "النهج السينمائي"/);
  assert.match(html, /source-logo-divider/);
  assert.match(css, /width:1\.05cm;height:1\.05cm/);
  assert.match(css, /\.source-logo-divider\{/);
});

test('Ekşi Sözlük reviews render in the existing comments modal and preserve spoiler blocks', async () => {
  const userUi = await read('user-ui4.js');
  assert.match(userUi, /\/eksi\/reviews\//);
  assert.match(userUi, /data\.continuationUrl/);
  assert.match(userUi, /data\.topicUrl/);
  assert.match(userUi, /---\\s\*spoiler\\s\*---/);
  assert.match(userUi, /Disfilm kullanıcı yorumları/);
});
