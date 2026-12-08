import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { Blob } from "node:buffer";
import { csvImportedProfileFields } from "../admin-task-queue.js";
import { normalizeRemoteUrl, assertPublicAddress, authHeaders } from "../remote-csv.js";

const frontendRoot = new URL("../../disfilm.github.io-main/", import.meta.url);
async function getUIInternal() {
  const source = await readFile(new URL("user-ui2.js", frontendRoot), "utf8");
  const window = { FILM_OPTIONS: { api: { baseUrl: "https://example.test" } }, UserUI: {}, ARTICLE_MOVIE: new WeakMap() };
  const context = { window, document: {}, console, crypto: webcrypto, TextDecoder, TextEncoder, Blob, Uint8Array, DataView, BigInt, atob, setInterval, clearInterval };
  vm.runInNewContext(source, context, { filename: "user-ui2.js" });
  return window.UserUI._internal;
}

test("local CSV header scan and streaming row iterator preserve quoted commas and newlines", async () => {
  const I = await getUIInternal();
  const content = 'Const,Original Title,Year,cast_names,writers,overview\r\ntt0000001,"The, Film",2001,"Jane Doe, John Smith","Jane Doe","Line one\nLine two"\r\ntt0000002,Second Film,2002,"Alex Kim","Sam Lee",Short';
  const file = Object.assign(new Blob([content]), { name: "sample.csv" });
  const headers = await I.readCSVHeader(file);
  assert.deepEqual(Array.from(headers), ["Const", "Original Title", "Year", "cast_names", "writers", "overview"]);
  const scanned = await I.scanAdminCSVFile(file);
  assert.equal(scanned.totalRows, 2);
  assert.match(scanned.hash, /^[a-f0-9]{64}$/);
  const rows = [];
  for await (const row of I.iterateAdminCSVRows(file)) rows.push(row);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]["Original Title"], "The, Film");
  assert.equal(rows[0].overview, "Line one\nLine two");
});

test("remote CSV scanner and iterator process byte ranges without materializing the whole file", async () => {
  const I = await getUIInternal();
  const bytes = new TextEncoder().encode('Const,Original Title,Year\n"tt1","A, Movie",2001\n"tt2","Second",2002');
  const rangeSize = 30;
  const fetchRange = async (start, end) => {
    const part = bytes.slice(start, end + 1);
    return { start, end: start + part.length - 1, dataBase64: Buffer.from(part).toString("base64") };
  };
  const headers = await I.readRemoteCSVHeader(fetchRange, bytes.length, rangeSize);
  assert.deepEqual(Array.from(headers), ["Const", "Original Title", "Year"]);
  const scanned = await I.scanRemoteCSV(fetchRange, bytes.length, rangeSize, "url-id", '"etag"');
  assert.equal(scanned.totalRows, 2);
  assert.match(scanned.hash, /^[a-f0-9]{64}$/);
  const rows = [];
  for await (const row of I.iterateRemoteCSVRows(fetchRange, bytes.length, rangeSize)) rows.push(row);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]["Original Title"], "A, Movie");
});

test("the twelve CSV extra fields map to real profile fields without fabricated person or taxonomy IDs", () => {
  const mapped = csvImportedProfileFields({
    original_language: "fr", spoken_languages: ["English", "French"],
    writers: ["Jane Doe"], cast_names: ["Alex Kim"], overview: "A synopsis",
    keywords: ["coming of age", "road movie"], production_companies: ["Example Films"],
    budget: 1000, revenue: 2000, adult: false, poster_path: "/poster.jpg", backdrop_path: "/backdrop.jpg"
  });
  assert.equal(mapped.original_language, "fr");
  assert.deepEqual(mapped.spoken_languages, ["English", "French"]);
  assert.deepEqual(mapped.writers, [{ name: "Jane Doe", profile_path: null }]);
  assert.deepEqual(mapped.cast, [{ name: "Alex Kim", profile_path: null }]);
  assert.deepEqual(mapped.keywords, ["coming of age", "road movie"]);
  assert.deepEqual(mapped.production_companies, ["Example Films"]);
  assert.equal(mapped.budget, 1000);
  assert.equal(mapped.revenue, 2000);
  assert.equal(mapped.adult, false);
  assert.equal(mapped.poster_path, "/poster.jpg");
  assert.equal(mapped.backdrop_path, "/backdrop.jpg");
  assert.equal("id" in mapped.cast[0], false);
  assert.equal("id" in mapped.writers[0], false);
});

test("remote CSV URL validation blocks insecure, credential-bearing and private network targets", () => {
  assert.throws(() => normalizeRemoteUrl("http://example.com/data.csv"), /HTTPS/);
  assert.throws(() => normalizeRemoteUrl("https://user:pass@example.com/data.csv"), /URL içine/);
  assert.throws(() => normalizeRemoteUrl("https://localhost/data.csv"), /Yerel/);
  assert.throws(() => assertPublicAddress("127.0.0.1"), /genel erişime/);
  assert.throws(() => assertPublicAddress("10.2.3.4"), /genel erişime/);
  assert.throws(() => assertPublicAddress("169.254.169.254"), /genel erişime/);
  assert.throws(() => assertPublicAddress("fec0::1"), /genel erişime/);
  assert.throws(() => assertPublicAddress("2001:db8::1"), /genel erişime/);
  assert.throws(() => assertPublicAddress("2002::1"), /genel erişime/);
  assert.doesNotThrow(() => assertPublicAddress("8.8.8.8"));
  const hf = normalizeRemoteUrl("https://huggingface.co/VefaEser/film-kesif-data/blob/main/films.csv");
  assert.equal(hf.pathname, "/VefaEser/film-kesif-data/resolve/main/films.csv");
});

test("remote auth supports Basic/Bearer and Hugging Face user tokens with server-secret fallback", () => {
  const hfUrl = new URL("https://huggingface.co/datasets/VefaEser/film-kesif-data/resolve/main/films.csv");
  assert.equal(authHeaders({ HF_TOKEN: "server-secret" }, hfUrl, { mode: "bearer", token: "user-secret" }).Authorization, "Bearer user-secret");
  assert.equal(authHeaders({}, hfUrl, { hfToken: "user-secret" }).Authorization, "Bearer user-secret");
  assert.equal(authHeaders({ HF_TOKEN: "server-secret" }, hfUrl, { mode: "none" }, true).Authorization, "Bearer server-secret");
  const generic = new URL("https://data.example.org/films.csv");
  assert.equal(authHeaders({}, generic, { mode: "basic", username: "user", password: "pass" }).Authorization, `Basic ${Buffer.from("user:pass").toString("base64")}`);
  assert.equal(authHeaders({}, generic, { mode: "bearer", token: "generic-secret" }).Authorization, "Bearer generic-secret");
});
