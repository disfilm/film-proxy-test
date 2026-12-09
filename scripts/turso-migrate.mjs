
import { createClient } from "@libsql/client";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { splitSql } from "./sql-splitter.mjs";

const url = process.env.TEST_TURSO_DATABASE_URL;
const authToken = process.env.TEST_TURSO_AUTH_TOKEN;
const apply = process.env.APPLY_MIGRATIONS === "true";
const allowTursoWrites = process.env.ALLOW_TURSO_WRITES === "true";
const MIGRATIONS_DIR = "migrations";
if (apply && !allowTursoWrites) {
  throw new Error("Turso geçici olarak salt okunur. Migration uygulamak için yalnızca Turso yazma kotası ve geri dönüş planı doğrulandıktan sonra ALLOW_TURSO_WRITES=true açıkça verilmelidir.");
}

const BASELINE = [
  {
    version: "0043",
    filename: "migrations/0043_admin_tasks.sql",
    checksum: "ba0674a65fbcf8808d4b04586e2f4a129446daa65ccc779b23a994506a612cc1"
  },
  {
    version: "0044",
    filename: "migrations/0044_rating_only.sql",
    checksum: "7570220eca55fbe735cabea064282a35e2b076535a7e9177416c6fe680276f19"
  }
];

if (!url || !authToken) {
  throw new Error("TEST_TURSO_DATABASE_URL veya TEST_TURSO_AUTH_TOKEN eksik.");
}

const client = createClient({ url, authToken });

const hash = value =>
  createHash("sha256").update(value, "utf8").digest("hex");

async function tableExists(name) {
  const r = await client.execute({
    sql: "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    args: [name]
  });

  return r.rows.length > 0;
}

async function readRegistry(version) {
  const r = await client.execute({
    sql: "SELECT version, filename, checksum FROM schema_migrations WHERE version=?",
    args: [version]
  });

  return r.rows[0] || null;
}

async function main() {
  console.log("======================================");
  console.log("TURSO MIGRATION KONTROLÜ");
  console.log("Mod:", apply ? "APPLY" : "DRY-RUN");
  console.log("Korunan sürümler: 0001–0044");
  console.log("İzin verilen yeni sürümler: 0045+");
  console.log("======================================");

  if (!(await tableExists("schema_migrations"))) {
    throw new Error(
      "schema_migrations bulunamadı. Baseline doğrulanmadan işlem yapılamaz."
    );
  }

  for (const expected of BASELINE) {
    const row = await readRegistry(expected.version);

    if (!row) {
      throw new Error(
        `${expected.version} kayıtlı değil; işlem durduruldu.`
      );
    }

    if (row.checksum !== expected.checksum) {
      throw new Error(
        `${expected.version} checksum uyuşmazlığı; işlem durduruldu.`
      );
    }

    if (
      expected.version === "0043" &&
      row.filename !== expected.filename
    ) {
      throw new Error(
        "0043 dosya adı uyuşmazlığı; işlem durduruldu."
      );
    }

    console.log(
      `${expected.version} doğrulandı; yeniden çalıştırılmayacak.`
    );
  }

  const names = await readdir(MIGRATIONS_DIR);

  const items = names
    .map(name => {
      const m = /^(\d{4})_[a-z0-9_-]+\.sql$/i.exec(name);

      return m
        ? {
            version: m[1],
            filename: `${MIGRATIONS_DIR}/${name}`
          }
        : null;
    })
    .filter(x => x && Number(x.version) >= 45)
    .sort(
      (a, b) => Number(a.version) - Number(b.version)
    );

  if (!items.length) {
    console.log(
      "0045+ migration dosyası bulunamadı; değişiklik yok."
    );
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const expectedVersion = String(45 + i).padStart(4, "0");

    if (items[i].version !== expectedVersion) {
      throw new Error(
        `Migration sıra boşluğu: ${expectedVersion} beklenirken ${items[i].version} bulundu.`
      );
    }
  }

  // Önce bütün yeni migration dosyalarını ve mevcut kayıtlarını doğrula.
  // Böylece örneğin 0045 uygulanıp 0046 checksum hatası verdiği için
  // çalıştırıcının kendi tespit edebileceği bir hata yüzünden yarım zincir
  // bırakılması önlenir.
  const plan = [];

  for (const item of items) {
    const sql = await readFile(
      join(
        MIGRATIONS_DIR,
        item.filename.split("/").at(-1)
      ),
      "utf8"
    );

    const checksum = hash(sql);
    const statements = splitSql(sql);

    if (!statements.length) {
      throw new Error(`${item.filename} boş.`);
    }

    const existing = await readRegistry(item.version);

    if (existing && (
      existing.filename !== item.filename ||
      existing.checksum !== checksum
    )) {
      throw new Error(
        `${item.version} kayıt/checksum uyuşmazlığı; işlem durduruldu.`
      );
    }

    plan.push({ ...item, checksum, statements, alreadyApplied: Boolean(existing) });
  }

  console.log("Ön kontrol tamamlandı; tüm 0045+ dosyaları ve kayıtları tutarlı.");

  // Ön kontrol tamamlandıktan sonra DRY-RUN raporu veya gerçek uygulama başlar.
  for (const item of plan) {
    if (item.alreadyApplied) {
      console.log(
        `${item.version} zaten uygulanmış; checksum eşleşiyor, atlandı.`
      );
      continue;
    }

    console.log(`Hazır: ${item.filename}`);
    console.log(
      "SHA-256:",
      item.checksum,
      "| SQL komutu:",
      item.statements.length
    );

    if (!apply) {
      console.log("DRY-RUN: uygulanmadı.");
      continue;
    }

    // Ön kontrol ile uygulama arasında başka bir çalıştırma yapmış olabilir.
    const recheck = await readRegistry(item.version);

    if (recheck) {
      if (
        recheck.filename !== item.filename ||
        recheck.checksum !== item.checksum
      ) {
        throw new Error(
          `${item.version} eşzamanlı kayıt çakışması; işlem durduruldu.`
        );
      }

      console.log(
        `${item.version} başka işlemce uygulanmış; atlandı.`
      );
      continue;
    }

    const batch = item.statements.map(statement => ({
      sql: statement,
      args: []
    }));

    batch.push({
      sql: "INSERT INTO schema_migrations (version, filename, checksum) VALUES (?, ?, ?)",
      args: [item.version, item.filename, item.checksum]
    });

    await client.batch(batch, "write");

    console.log(
      `${item.version} başarıyla uygulandı ve kaydedildi.`
    );
  }

  console.log(
    "Migration kontrolü tamamlandı. 0001–0044 çalıştırılmadı."
  );
}

try {
  await main();
} finally {
  client.close();
}
