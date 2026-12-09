import test from "node:test";
import assert from "node:assert/strict";
import { reserveGroqModelRequest } from "../llm.js";

function createCounterDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async run() {
          assert.match(sql, /INSERT INTO groq_model_usage/);
          const [model, minuteBucket, day, , rpm, rpd] = values;
          const prior = rows.get(model) || { minute_bucket: minuteBucket, minute_count: 0, day_utc: day, day_count: 0 };
          const minuteCount = prior.minute_bucket === minuteBucket ? prior.minute_count : 0;
          const dayCount = prior.day_utc === day ? prior.day_count : 0;
          if (minuteCount >= rpm || dayCount >= rpd) return { meta: { changes: 0 } };
          rows.set(model, {
            minute_bucket: minuteBucket,
            minute_count: minuteCount + 1,
            day_utc: day,
            day_count: dayCount + 1
          });
          return { meta: { changes: 1 } };
        }
      };
      return statement;
    }
  };
}

test("Groq request budget is shared per model across API keys", async () => {
  const env = { DB: createCounterDb() };
  const effectiveAt = Date.parse("2026-12-14T00:00:00Z");
  for (let i = 0; i < 10; i++) assert.equal(await reserveGroqModelRequest(env, "openai/gpt-oss-120b", effectiveAt + i * 1000), true);
  assert.equal(await reserveGroqModelRequest(env, "openai/gpt-oss-120b", effectiveAt + 10000), false);
  assert.equal(await reserveGroqModelRequest(env, "openai/gpt-oss-20b", effectiveAt + 11000), true);
});

test("Groq request budget fails closed if shared database is unavailable", async () => {
  assert.equal(await reserveGroqModelRequest({}, "openai/gpt-oss-120b"), false);
});

test("Groq's announced 10 RPM / 100 RPD limits do not activate before 14 Dec 2026 UTC", async () => {
  const env = { DB: createCounterDb() };
  const before = Date.parse("2026-12-13T23:59:00Z");
  for (let i = 0; i < 12; i++) assert.equal(await reserveGroqModelRequest(env, "openai/gpt-oss-120b", before + i * 1000), true);
});
