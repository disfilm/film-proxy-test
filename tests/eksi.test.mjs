import test from "node:test";
import assert from "node:assert/strict";
import { parseEksiTopicPage, calculateEksiTargetCount, _eksiInternals } from "../eksi.js";

const entry = (id, author, content, date = "01.01.2020 12:00", fav = 25) => `
<li data-id="${id}" data-author="${author}" data-favorite-count="${fav}">
  <div class="content"><p>${content}</p></div>
  <footer><div class="info"><a class="entry-date permalink" href="/entry/${id}">${date}</a></div><a class="entry-author" href="/biri/${author}">${author}</a></footer>
</li>`;

test("Ekşi topic parser extracts ID, author, original text and date", () => {
  const html = `<div id="topic"><h1 id="title">the big short</h1><a class="entry-count">1.234 entry</a><ul id="entry-item-list">${entry("57741069", "royalslayer", "orijinal entry metni burada", "02.03.2016 10:20")}</ul></div>`;
  const parsed = parseEksiTopicPage(html);
  assert.equal(parsed.title, "the big short");
  assert.equal(parsed.totalCount, 1234);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].id, "57741069");
  assert.equal(parsed.entries[0].author, "royalslayer");
  assert.equal(parsed.entries[0].dateYear, 2016);
  assert.equal(parsed.entries[0].entryUrl, "https://eksisozluk.com/entry/57741069");
});

test("Ekşi title matcher prefers explicit film topics over plain homonyms", () => {
  const candidates = _eksiInternals.parseTopicCandidates(`
    <li><a href="/the-big-short--111">the big short</a><span>12 entry</span></li>
    <li><a href="/the-big-short-film--222">the big short (film)</a><span>1,2b entry</span></li>`);
  assert.equal(candidates.length, 2);
  const ranked = candidates.map(candidate => ({ ...candidate, score: _eksiInternals.scoreTopic(candidate, "The Big Short") })).sort((a,b)=>b.score-a.score);
  assert.equal(ranked[0].id, "222");
  assert.equal(ranked[0].entryCount, 1200);
});

test("Ekşi proportional selection keeps at least one entry outside the topic", () => {
  assert.equal(calculateEksiTargetCount(1), 0);
  assert.equal(calculateEksiTargetCount(8), 7);
  assert.equal(calculateEksiTargetCount(100), 10);
  assert.equal(calculateEksiTargetCount(300), 15);
  assert.equal(calculateEksiTargetCount(2000), 50);
});

test("Ekşi Turkish compact entry counts are parsed", () => {
  assert.equal(_eksiInternals.parseCountLabel("10,1b"), 10100);
  assert.equal(_eksiInternals.parseCountLabel("1.234"), 1234);
});
