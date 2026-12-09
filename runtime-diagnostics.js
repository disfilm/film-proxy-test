import { getMDBListAccountStatus } from "./mdblist.js";
import { getSharedKeyHealth } from "./sources.js";

const REQUIRED_TABLES = [
  "users",
  "user_movies",
  "movie_profiles",
  "global_movies",
  "csv_import_sessions",
  "csv_import_session_chunks",
  "remote_csv_import_jobs",
  "admin_tasks",
  "admin_task_items",
  "mdblist_account_state",
  "mdblist_worker_leases",
  "mdblist_source_snapshots",
  "provider_key_usage",
  "provider_key_rotation",
  "cloudflare_ai_daily_usage",
  "groq_model_usage"
];
const EXPECTED_MIGRATION = 65;
const countKeys = (env, names) => names.filter(name => String(env?.[name] || "").trim()).length;

function addCheck(checks, id, label, status, detail, extra = {}) {
  checks.push({ id, label, status, detail, ...extra });
}

export async function collectRuntimeDiagnostics(env = {}) {
  const checks = [];
  const now = Math.floor(Date.now() / 1000);
  let tableNames = new Set();
  let dbAvailable = false;
  let queue = null;
  let accounts = [];
  let providerState = null;

  try {
    if (!env.DB) throw new Error("D1 uygulama veritabanı yapılandırılmamış.");
    const ping = await env.DB.prepare("SELECT 1 AS ok").first();
    if (Number(ping?.ok) !== 1) throw new Error("D1 yanıtı doğrulanamadı.");
    dbAvailable = true;
    addCheck(checks, "d1", "D1 uygulama veritabanı", "ok", "D1 sorgusu başarılı.");
  } catch {
    addCheck(checks, "d1", "D1 uygulama veritabanı", "error", "D1 veritabanına erişilemiyor veya bağlantı yapılandırılmamış.");
  }

  try {
    if (!env.TURSO_DB) throw new Error("Turso salt okunur arşiv bağlantısı yapılandırılmamış.");
    const ping = await env.TURSO_DB.prepare("SELECT 1 AS ok").first();
    if (Number(ping?.ok) !== 1) throw new Error("Turso yanıtı doğrulanamadı.");
    addCheck(checks, "turso-archive", "Turso global arşiv kaynağı", "ok", "Turso salt okunur bağlantısı başarılı.");
  } catch {
    addCheck(checks, "turso-archive", "Turso global arşiv kaynağı", "error", "Turso salt okunur arşivine erişilemiyor.");
  }

  if (dbAvailable) {
    try {
      const result = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      tableNames = new Set((result?.results || []).map(row => String(row.name)));
      const missing = REQUIRED_TABLES.filter(name => !tableNames.has(name));
      addCheck(checks, "schema-tables", "Şema tabloları", missing.length ? "error" : "ok",
        missing.length ? `Eksik tablolar: ${missing.join(", ")}` : `${REQUIRED_TABLES.length} zorunlu tablo mevcut.`,
        { missingTables: missing });
    } catch {
      addCheck(checks, "schema-tables", "Şema tabloları", "error", "Tablo listesi okunamadı.");
    }

    if (tableNames.has("d1_migrations")) {
      try {
        const applied = await env.DB.prepare("SELECT name FROM d1_migrations").all();
        const versions = (applied?.results || []).map(row => Number(/^([0-9]{4})_/.exec(String(row.name || ""))?.[1] || 0)).filter(Boolean);
        const version = Math.max(0, ...versions);
        const status = version >= EXPECTED_MIGRATION ? "ok" : "warning";
        addCheck(checks, "migration-version", "D1 migration sürümü", status,
          `Son uygulanan: ${String(version).padStart(4, "0")} · Beklenen en az: ${String(EXPECTED_MIGRATION).padStart(4, "0")}`,
          { currentVersion: version || null, expectedVersion: EXPECTED_MIGRATION });
      } catch {
        addCheck(checks, "migration-version", "D1 migration sürümü", "error", "D1 migration geçmişi okunamadı.");
      }
    } else {
      addCheck(checks, "migration-version", "D1 migration sürümü", "error", "d1_migrations tablosu bulunamadı.");
    }

    if (tableNames.has("admin_tasks") && tableNames.has("admin_task_items")) {
      try {
        const [taskRows, itemRows] = await Promise.all([
          env.DB.prepare("SELECT status, COUNT(*) AS count FROM admin_tasks GROUP BY status").all(),
          env.DB.prepare("SELECT status, COUNT(*) AS count FROM admin_task_items GROUP BY status").all()
        ]);
        const toCounts = rows => Object.fromEntries((rows?.results || []).map(row => [String(row.status), Number(row.count || 0)]));
        queue = { tasks: toCounts(taskRows), items: toCounts(itemRows) };
        addCheck(checks, "task-queue", "D1 yönetim görev kuyruğu", "ok",
          `Görevler: ${Object.entries(queue.tasks).map(([k,v]) => `${k} ${v}`).join(" · ") || "0"}; öğeler: ${Object.entries(queue.items).map(([k,v]) => `${k} ${v}`).join(" · ") || "0"}.`);
      } catch {
        addCheck(checks, "task-queue", "D1 yönetim görev kuyruğu", "error", "Görev kuyruğu tabloları okunamadı.");
      }
    } else {
      addCheck(checks, "task-queue", "D1 yönetim görev kuyruğu", "error", "admin_tasks veya admin_task_items tablosu eksik.");
    }

    if (tableNames.has("mdblist_worker_leases")) {
      try {
        const active = await env.DB.prepare("SELECT COUNT(*) AS count FROM mdblist_worker_leases WHERE lease_until > ?").bind(now).first();
        addCheck(checks, "mdblist-leases", "MDBList worker kilitleri", "ok", `Aktif worker kilidi: ${Number(active?.count || 0)}.`);
      } catch {
        addCheck(checks, "mdblist-leases", "MDBList worker kilitleri", "error", "Worker kilitleri okunamadı.");
      }
    }

    if (tableNames.has("mdblist_source_snapshots")) {
      try {
        const snapshots = await env.DB.prepare("SELECT COUNT(*) AS count FROM mdblist_source_snapshots").first();
        addCheck(checks, "mdblist-snapshots", "MDBList kaynak kayıtları", "ok", `Saklanan kaynak snapshot'ı: ${Number(snapshots?.count || 0)}.`);
      } catch {
        addCheck(checks, "mdblist-snapshots", "MDBList kaynak kayıtları", "error", "Kaynak snapshot tablosu okunamadı.");
      }
    }

    if (tableNames.has("mdblist_account_state")) {
      try {
        accounts = await getMDBListAccountStatus(env);
        const configured = accounts.filter(account => account.configured).length;
        const status = configured === 3 ? "ok" : configured > 0 ? "warning" : "error";
        addCheck(checks, "mdblist-accounts", "MDBList bağımsız hesap havuzu", status,
          `${configured}/3 API anahtarı yapılandırılmış; hesap durumları ve kota kayıtları okundu.`,
          { accounts: accounts.map(({ account, configured: isConfigured, cooldownUntil, dailyCount, windowCount, lastStatus, apiDailyRemaining }) => ({ account, configured: isConfigured, cooldownUntil, dailyCount, windowCount, lastStatus, apiDailyRemaining })) });
      } catch {
        addCheck(checks, "mdblist-accounts", "MDBList bağımsız hesap havuzu", "error", "Hesap/kota durumları okunamadı.");
      }
    }

    if (tableNames.has("provider_key_usage") && tableNames.has("provider_key_rotation")) {
      try {
        providerState = await getSharedKeyHealth(env);
        const sharedOk = providerState?.shared?.enabled && !providerState?.shared?.error;
        addCheck(checks, "provider-shared-state", "TMDB / OMDb ortak anahtar durumu", sharedOk ? "ok" : "warning",
          sharedOk ? "Anahtar kullanım ve round-robin durumu D1 üzerinden okunuyor." : "Ortak anahtar durumu etkin değil veya okunamadı.");
      } catch {
        addCheck(checks, "provider-shared-state", "TMDB / OMDb ortak anahtar durumu", "error", "Ortak anahtar durumu okunamadı.");
      }
    } else {
      addCheck(checks, "provider-shared-state", "TMDB / OMDb ortak anahtar durumu", "error", "Ortak kota tabloları eksik.");
    }
  }

  const providers = [
    { id: "tmdb-keys", label: "TMDB anahtarları", names: ["TMDB_API_KEY", "TMDB_API_KEY_2", "TMDB_API_KEY_3"], expected: 3 },
    { id: "omdb-keys", label: "OMDb anahtarları", names: ["OMDB_API_KEY", "OMDB_API_KEY_2", "OMDB_API_KEY_3"], expected: 3 },
    { id: "gemini-keys", label: "Gemini anahtarları", names: ["GEMINI_API_KEY_1", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3", "GEMINI_API_KEY_4"], expected: 4 },
    { id: "cloudflare-ai", label: "Cloudflare Workers AI", names: ["CFWAI_API_KEY_1", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"], expected: 3 },
    { id: "d1-database", label: "Cloudflare D1", names: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_D1_DATABASE_ID", "CLOUDFLARE_D1_API_TOKEN"], expected: 3 },
    { id: "groq-keys", label: "Groq anahtarları", names: ["GROQ_API_KEY_1", "GROQ_API_KEY_2", "GROQ_API_KEY_3"], expected: 3 },
    { id: "tavily-keys", label: "Tavily anahtarları", names: ["TAVILY_API_KEY", "TAVILY_API_KEY_2", "TAVILY_API_KEY_3"], expected: 3 }
  ];
  for (const provider of providers) {
    const configured = countKeys(env, provider.names);
    addCheck(checks, provider.id, provider.label, configured === provider.expected ? "ok" : configured ? "warning" : "error",
      `${configured}/${provider.expected} anahtar yapılandırılmış. Anahtar değerleri hiçbir zaman döndürülmez.`, { configured, expected: provider.expected });
  }

  const optionalSources = [
    ["opensubtitles", "OpenSubtitles", "OPENSUBTITLES_API_KEY"],
    ["subsource", "SubSource", "SUBSOURCE_API_KEY"],
    ["subdl", "SubDL", "SUBDL_API_KEY"]
  ];
  for (const [id, label, name] of optionalSources) {
    const configured = Boolean(String(env[name] || "").trim());
    addCheck(checks, id, label, configured ? "ok" : "warning", configured ? "API anahtarı yapılandırılmış." : "API anahtarı yapılandırılmamış; bu kaynak devre dışı olabilir.");
  }

  const errors = checks.filter(check => check.status === "error").length;
  const warnings = checks.filter(check => check.status === "warning").length;
  return {
    ok: errors === 0,
    generatedAt: new Date().toISOString(),
    environment: env.IS_TEST_ENV ? "test" : "production",
    summary: { total: checks.length, passed: checks.filter(check => check.status === "ok").length, warnings, errors },
    checks,
    queue,
    providerState: providerState ? {
      tmdb: providerState.tmdb,
      omdb: providerState.omdb,
      shared: providerState.shared ? { enabled: Boolean(providerState.shared.enabled), error: Boolean(providerState.shared.error) } : null
    } : null
  };
}
