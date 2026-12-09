// Vercel/Node ve Cloudflare Worker ortamları için Cloudflare D1 REST adaptörü.
// D1 erişimi yalnızca backend'de yapılır; API token istemciye aktarılmaz.
const API_BASE = "https://api.cloudflare.com/client/v4";

function normalizeResult(payload, label = "D1 sorgusu") {
  if (!payload || payload.success !== true) {
    const detail = (payload?.errors || []).map(x => x?.message || x?.code).filter(Boolean).join("; ");
    const error = new Error(detail || `${label} başarısız oldu.`);
    error.status = 502;
    throw error;
  }
  const item = Array.isArray(payload.result) ? payload.result[0] : payload.result;
  if (!item) return { results: [], success: true, meta: { changes: 0, duration: 0, last_row_id: null } };
  if (item.success === false) {
    const error = new Error((item.errors || []).map(x => x?.message || x?.code).filter(Boolean).join("; ") || `${label} başarısız oldu.`);
    error.status = 502;
    throw error;
  }
  return {
    results: Array.isArray(item.results) ? item.results : [],
    success: true,
    meta: {
      ...(item.meta || {}),
      changes: Number(item.meta?.changes ?? item.meta?.rows_written ?? 0),
      rows_written: Number(item.meta?.rows_written ?? item.meta?.changes ?? 0),
      rows_written_exact: item.meta?.rows_written != null,
      duration: Number(item.meta?.duration ?? 0),
      last_row_id: item.meta?.last_row_id ?? null
    }
  };
}


function serializeStatement(sql, values) {
  const args = Array.isArray(values) ? values : [];
  const params = [];
  let output = "";
  let index = 0;
  let nextAnonymousIndex = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1] || "";
    if (lineComment) {
      output += char;
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      output += char;
      if (char === "*" && next === "/") { output += next; i++; blockComment = false; }
      continue;
    }
    if (quote) {
      output += char;
      if (char === quote) {
        if (next === quote) { output += next; i++; }
        else quote = null;
      } else if (char === "\\" && quote === "'") {
        output += next;
        i++;
      }
      continue;
    }
    if (char === "-" && next === "-") { output += char + next; i++; lineComment = true; continue; }
    if (char === "/" && next === "*") { output += char + next; i++; blockComment = true; continue; }
    if (char === "'" || char === '"' || char === "`") { quote = char; output += char; continue; }
    if (char === "[") { quote = "]"; output += char; continue; }
    if (char !== "?") { output += char; continue; }

    let digits = "";
    while (/\d/.test(sql[i + 1] || "")) { digits += sql[++i]; }
    index = digits ? Number(digits) - 1 : nextAnonymousIndex++;
    if (digits) nextAnonymousIndex = Math.max(nextAnonymousIndex, index + 1);
    const value = args[index];
    if (value === undefined) throw new TypeError(`D1 REST sorgusunda ${index + 1}. parametre eksik.`);
    if (value === null) output += "NULL";
    else { output += "?"; params.push(value); }
  }
  if (args.length > nextAnonymousIndex) {
    // Fazladan bind parametresi çoğu zaman çağıran tarafta SQL/parametre sırası hatasıdır.
    throw new TypeError(`D1 REST sorgusuna ${nextAnonymousIndex} parametre gerekirken ${args.length} parametre bağlandı.`);
  }
  return { sql: output, params };
}

function assertNoGlobalArchiveWrite(sql) {
  const text = String(sql || "").replace(/--[^\n]*/g, " ").trim();
  if (/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO|CREATE|DROP|ALTER)\b/i.test(text) &&
      /\bglobal_movies\b/i.test(text)) {
    throw new Error("Geçici çift veritabanı modunda global_movies arşivine yazma/silme yasaktır; arşiv Turso'da salt okunur tutulur.");
  }
}

export function createD1RestAdapter(env) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.CLOUDFLARE_D1_DATABASE_ID || "").trim();
  const token = String(env.CLOUDFLARE_D1_API_TOKEN || "").trim();
  if (!accountId || !databaseId || !token) {
    throw new Error("D1 bağlantısı için CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID ve CLOUDFLARE_D1_API_TOKEN gereklidir.");
  }
  const endpoint = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  const encodeParams = values => (values || []).map(value => {
    if (value === undefined) throw new TypeError("D1 REST parametresinde undefined kullanılamaz.");
    if (value === null) return null;
    if (typeof value === "boolean") return value ? "1" : "0";
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError("D1 REST parametresi sonlu bir sayı olmalıdır.");
      return String(value);
    }
    if (typeof value === "bigint") return String(value);
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) throw new TypeError("D1 REST adaptörü ikili BLOB parametrelerini desteklemiyor; metin/JSON alanları kullanılmalıdır.");
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  });

  function recordUsage(body, payload) {
    const metrics = env.D1_WRITE_METRICS;
    if (!metrics || typeof metrics !== "object") return;

    const items = Array.isArray(payload?.result)
      ? payload.result
      : (payload?.result ? [payload.result] : []);
    const statements = Array.isArray(body?.batch)
      ? body.batch
      : [{ sql: body?.sql || "" }];

    metrics.apiRequests = Number(metrics.apiRequests || 0) + 1;
    for (let index = 0; index < items.length; index++) {
      const meta = items[index]?.meta || {};
      const exact = meta.rows_written != null;
      const rows = Number(exact ? meta.rows_written : (meta.changes || 0));
      if (!Number.isFinite(rows) || rows <= 0) continue;

      const sql = String(statements[index]?.sql || statements[0]?.sql || "").trim();
      const operation = /^\s*(?:INSERT|REPLACE)\b/i.test(sql) ? "insert"
        : /^\s*UPDATE\b/i.test(sql) ? "update"
        : /^\s*DELETE\b/i.test(sql) ? "delete"
        : "other";

      metrics.rowsWritten = Number(metrics.rowsWritten || 0) + rows;
      metrics.writeStatements = Number(metrics.writeStatements || 0) + 1;
      metrics.byOperation ||= { insert: 0, update: 0, delete: 0, other: 0 };
      metrics.byOperation[operation] = Number(metrics.byOperation[operation] || 0) + rows;
      if (exact) metrics.exactRowsWritten = Number(metrics.exactRowsWritten || 0) + rows;
      else metrics.estimatedRowsWritten = Number(metrics.estimatedRowsWritten || 0) + rows;
    }
  }

  async function request(body) {
    let response;
    let text;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000)
      });
      text = await response.text();
      if (response.status !== 429 || attempt === 1) break;
      const retryAfter = Number(response.headers.get("Retry-After"));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(5000, retryAfter * 1000) : 500;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    let payload;
    try { payload = JSON.parse(text); }
    catch {
      const error = new Error(`Cloudflare D1 geçersiz yanıt verdi (HTTP ${response.status}).`);
      error.status = response.status || 502;
      throw error;
    }
    if (!response.ok || payload?.success !== true) {
      const detail = (payload?.errors || []).map(x => x?.message || x?.code).filter(Boolean).join("; ");
      const error = new Error(detail || `Cloudflare D1 HTTP ${response.status}.`);
      error.status = response.status || 502;
      throw error;
    }
    recordUsage(body, payload);
    return payload;
  }

  function prepare(sql) {
    if (typeof sql !== "string" || !sql.trim()) throw new TypeError("SQL sorgusu boş veya geçersiz.");
    assertNoGlobalArchiveWrite(sql);
    let args = [];
    const statement = {
      get sql() { return sql; },
      get args() { return args; },
      bind(...values) { args = values; return statement; },
      async first(column) {
        const serialized = serializeStatement(sql, args);
        const result = normalizeResult(await request({ sql: serialized.sql, params: encodeParams(serialized.params) }));
        const row = result.results[0] || null;
        return row && column ? row[column] : row;
      },
      async all() {
        const serialized = serializeStatement(sql, args);
        return normalizeResult(await request({ sql: serialized.sql, params: encodeParams(serialized.params) }));
      },
      async run() {
        const serialized = serializeStatement(sql, args);
        return normalizeResult(await request({ sql: serialized.sql, params: encodeParams(serialized.params) }));
      }
    };
    return statement;
  }

  async function batch(statements) {
    if (!Array.isArray(statements)) throw new TypeError("batch() bir ifade dizisi bekler.");
    const batch = statements.map((statement, index) => {
      const sql = typeof statement === "string" ? statement : statement?.sql;
      const params = typeof statement === "string" ? [] : (Array.isArray(statement?.args) ? statement.args : []);
      if (typeof sql !== "string" || !sql.trim()) throw new TypeError(`batch() içindeki ${index + 1}. SQL ifadesi geçersiz.`);
      assertNoGlobalArchiveWrite(sql);
      const serialized = serializeStatement(sql, params);
      return { sql: serialized.sql, params: encodeParams(serialized.params) };
    });
    if (!batch.length) return [];
    const payload = await request({ batch });
    if (!Array.isArray(payload.result)) throw new Error("D1 batch yanıtı beklenen biçimde değil.");
    return payload.result.map((item, index) => normalizeResult({ success: true, result: [item] }, `D1 batch ${index + 1}`));
  }

  return {
    prepare,
    batch,
    async exec(sql) {
      if (typeof sql !== "string" || !sql.trim()) throw new TypeError("SQL sorgusu boş veya geçersiz.");
      assertNoGlobalArchiveWrite(sql);
      return request({ sql });
    }
  };
}
