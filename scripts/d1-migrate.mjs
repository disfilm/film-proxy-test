import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { splitSql } from "./sql-splitter.mjs";

const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const databaseId = String(process.env.CLOUDFLARE_D1_DATABASE_ID || "").trim();
const token = String(process.env.CLOUDFLARE_D1_API_TOKEN || "").trim();
const apply = process.env.APPLY_D1_MIGRATIONS === "true";
const phase = String(process.env.D1_MIGRATION_PHASE || "core").trim().toLowerCase();
const dir = "migrations";
const PHASES = {
  core: { from: 43, to: 44, requiresThrough: 42, label: "D1 çekirdek şema (0043–0044)" },
  schema: { from: 45, to: 61, requiresThrough: 44, label: "D1 ortak şema devamı (0045–0061)" },
  features: { from: 62, to: null, requiresThrough: 61, label: "D1 yeni özellik tabloları (0062+)" }
};
const selectedPhase = PHASES[phase];

if (!accountId || !databaseId || !token) {
  throw new Error("CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID ve CLOUDFLARE_D1_API_TOKEN gerekli.");
}
if (!selectedPhase) {
  throw new Error("D1_MIGRATION_PHASE yalnızca core, schema veya features olabilir.");
}
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

async function query(body) {
  let response;
  let text;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });
    text = await response.text();
    if (response.status !== 429 || attempt === 1) break;
    const retryAfter = Number(response.headers.get("Retry-After"));
    const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(5000, retryAfter * 1000) : 500;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  let payload;
  try { payload = JSON.parse(text); }
  catch { throw new Error(`D1 API geçersiz yanıt verdi (HTTP ${response.status}).`); }
  if (!response.ok || payload?.success !== true) {
    const detail = (payload?.errors || []).map(x => x?.message || x?.code).filter(Boolean).join("; ");
    throw new Error(detail || `D1 API HTTP ${response.status}.`);
  }
  return payload.result;
}

async function main() {
  console.log("D1 MIGRATION KONTROLÜ", apply ? "APPLY" : "DRY-RUN");
  console.log("Aşama:", selectedPhase.label);
  const registry = await query({ sql: "SELECT name FROM d1_migrations ORDER BY id ASC" });
  const appliedNames = (registry?.[0]?.results || []).map(row => String(row.name || ""));
  const applied = new Set(appliedNames);
  const appliedVersions = appliedNames.map(name => /^(\d{4})_/.exec(name)).filter(Boolean).map(match => Number(match[1]));
  const maxApplied = Math.max(0, ...appliedVersions);

  if (!applied.has("0042_import_jobs.sql")) {
    throw new Error("D1 migration geçmişinde 0042_import_jobs.sql bulunamadı. Başlangıç sürümü doğrulanamadığı için hiçbir migration uygulanmadı.");
  }
  if (maxApplied < 42) {
    throw new Error(`D1 migration geçmişi beklenmeyen sürümde (${maxApplied}); işlem durduruldu.`);
  }
  const versionCounts = new Map();
  for (const name of appliedNames) {
    const match = /^(\d{4})_/.exec(name);
    if (!match) throw new Error(`D1 migration kaydı sürüm numarası taşımıyor: ${name}`);
    const version = Number(match[1]);
    versionCounts.set(version, (versionCounts.get(version) || 0) + 1);
  }
  for (const [version, count] of versionCounts) {
    if (count !== 1) throw new Error(`D1 migration geçmişinde ${String(version).padStart(4, "0")} sürümüne ait birden fazla kayıt var.`);
  }
  const versionSet = new Set(appliedVersions);
  for (let version = 1; version <= maxApplied; version++) {
    if (!versionSet.has(version)) throw new Error(`D1 migration geçmişinde ${String(version).padStart(4, "0")} sürüm boşluğu var.`);
  }

  const names = (await readdir(dir)).filter(name => /^\d{4}_[a-z0-9_-]+\.sql$/i.test(name)).sort();
  const allMigrations = names.map(name => ({ name, version: Number(name.slice(0, 4)) }));
  const latestSourceVersion = Math.max(0, ...allMigrations.map(item => item.version));
  const byVersion = new Map(allMigrations.map(item => [item.version, item]));
  if (byVersion.size !== allMigrations.length) throw new Error("Aynı sürüm numarasını kullanan birden fazla migration dosyası var.");
  for (let version = 1; version <= latestSourceVersion; version++) {
    if (!byVersion.has(version)) throw new Error(`Kaynak migration dosyası eksik: ${String(version).padStart(4, "0")}`);
  }
  if (latestSourceVersion < 65) throw new Error("0062+ özellik migration zinciri henüz tamamlanmamış.");
  selectedPhase.to = phase === "features" ? latestSourceVersion : selectedPhase.to;
  for (const name of appliedNames) {
    const match = /^(\d{4})_/.exec(name);
    const version = Number(match[1]);
    const expected = byVersion.get(version);
    if (!expected || expected.name !== name) {
      throw new Error(`D1 migration kaydı kaynak dosyayla uyuşmuyor: ${name}; beklenen: ${expected?.name || "yok"}`);
    }
  }

  if (maxApplied < selectedPhase.requiresThrough) {
    throw new Error(`${selectedPhase.label} başlatılamaz. Önce ${String(selectedPhase.requiresThrough).padStart(4, "0")} sürümüne kadar önceki aşamalar tamamlanmalı; D1'in son kayıtlı sürümü ${String(maxApplied).padStart(4, "0")}.`);
  }
  for (let version = 1; version <= selectedPhase.requiresThrough; version++) {
    if (!versionSet.has(version)) throw new Error(`Ön koşul eksik: ${String(version).padStart(4, "0")} migration'ı kayıtlı değil.`);
  }

  const migrations = allMigrations.filter(item => item.version >= selectedPhase.from && item.version <= selectedPhase.to);
  if (migrations.length !== selectedPhase.to - selectedPhase.from + 1) {
    throw new Error(`${selectedPhase.label} dosya zinciri eksik; işlem durduruldu.`);
  }

  for (const item of migrations) {
    if (applied.has(item.name)) {
      console.log(`${item.name}: zaten uygulanmış; atlandı.`);
      continue;
    }
    if ([...applied].some(name => name.startsWith(`${String(item.version).padStart(4, "0")}_`))) {
      throw new Error(`${item.version} sürümünde farklı bir migration adı zaten kayıtlı.`);
    }
    const sql = await readFile(join(dir, item.name), "utf8");
    const statements = splitSql(sql);
    if (!statements.length) throw new Error(`${item.name} boş.`);
    console.log(`${item.name}: ${statements.length} SQL komutu ${apply ? "uygulanacak" : "hazır"}.`);
    if (!apply) continue;

    const batch = statements.map(statement => ({ sql: statement, params: [] }));
    batch.push({ sql: "INSERT INTO d1_migrations (name) VALUES (?)", params: [item.name] });
    const results = await query({ batch });
    if (!Array.isArray(results) || results.length !== batch.length || results.some(result => result?.success === false)) {
      throw new Error(`${item.name} batch sonucu doğrulanamadı.`);
    }
    applied.add(item.name);
    console.log(`${item.name}: uygulandı.`);
  }
  console.log(apply ? `${selectedPhase.label} tamamlandı.` : `DRY-RUN tamamlandı; ${selectedPhase.label} veritabanına yazılmadı.`);
}

await main();
