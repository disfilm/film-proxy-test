import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { splitSql } from "../scripts/sql-splitter.mjs";

test("SQL splitter keeps CREATE TRIGGER body as one migration statement", async () => {
  const sql = await readFile(new URL("../migrations/0065_csv_import_chunk_sequence_guard.sql", import.meta.url), "utf8");
  const statements = splitSql(sql);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /CREATE TRIGGER/);
  assert.match(statements[0], /SELECT RAISE\(ABORT/);
  assert.match(statements[0], /END$/);
});

test("SQL splitter still separates ordinary statements and ignores quoted semicolons", () => {
  const statements = splitSql("CREATE TABLE a(x TEXT); INSERT INTO a VALUES('one;two'); -- tail\nCREATE INDEX ix ON a(x);");
  assert.equal(statements.length, 3);
  assert.match(statements[1], /one;two/);
});
