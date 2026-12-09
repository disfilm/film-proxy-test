import test from "node:test";
import assert from "node:assert/strict";
import { splitRemoteCsvRecords, authHeaders, normalizeRemoteUrl } from "../remote-csv.js";
import { readFile } from "node:fs/promises";

const root = new URL("../../disfilm.github.io-main/", import.meta.url);

test("server-side remote CSV record splitter preserves quoted commas, escaped quotes and embedded newlines across byte steps", () => {
  const first = splitRemoteCsvRecords('Const,Original Title,overview\r\n tt1,"A, Film","Line one\nLine', false);
  assert.deepEqual(first.records, [["Const", "Original Title", "overview"]]);
  assert.equal(first.remainder, ' tt1,"A, Film","Line one\nLine');
  const second = splitRemoteCsvRecords(first.remainder + ' two with ""quotes"""\r\n tt2,Second,Short', true);
  assert.deepEqual(second.records, [
    [" tt1", "A, Film", 'Line one\nLine two with "quotes"'],
    [" tt2", "Second", "Short"]
  ]);
  assert.equal(second.remainder, "");
});

test("server-side remote import UI calls metadata/progress endpoints and does not download remote CSV ranges", async () => {
  const source = await readFile(new URL("user-ui3.js", root), "utf8");
  assert.match(source, /\/admin\/hf-import\/remote\/headers/);
  assert.match(source, /\/admin\/hf-import\/remote\/import\/start/);
  assert.match(source, /\/admin\/hf-import\/remote\/import\/step/);
  assert.doesNotMatch(source, /\/admin\/hf-import\/remote\/range/);
  assert.doesNotMatch(source, /I\.scanRemoteCSV\(fetchRange/);
  assert.doesNotMatch(source, /I\.iterateRemoteCSVRows\(fetchRange/);
  const backend = await readFile(new URL("../admin.js", import.meta.url), "utf8");
  assert.doesNotMatch(backend, /path === \"\/hf-import\/remote\/range\"/);
  assert.match(backend, /\/hf-import\/remote\/import\/step/);
  assert.match(backend, /\/hf-import\/remote\/import\/stop/);
  assert.match(backend, /lease_token/);
  assert.match(backend, /chunkHash/);
  assert.match(source, /Durdur ve kaydet/);
});

test("Hugging Face private token is used only by the server-side request helper", () => {
  const url = normalizeRemoteUrl("  https://huggingface.co/datasets/VefaEser/film-kesif-data/blob/main/films.csv  ");
  assert.equal(url.pathname, "/datasets/VefaEser/film-kesif-data/resolve/main/films.csv");
  assert.equal(authHeaders({}, url, { hfToken: "hf-private-token" }).Authorization, "Bearer hf-private-token");
  assert.equal(authHeaders({ HF_TOKEN: "server-token" }, url, { hfToken: "user-token" }, true).Authorization, "Bearer server-token");
});
