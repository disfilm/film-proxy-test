function normalizeValue(value) {
  if (typeof value === "bigint") return Number(value);
  return value;
}

function normalizeRow(row) {
  if (!row) return row;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = normalizeValue(value);
  }
  return out;
}

function normalizeResult(result) {
  return {
    results: (result.rows || []).map(normalizeRow),
    success: true,
    meta: {
      duration: result?.stats?.durationMs ?? 0,
      changes: Number(result?.rowsAffected ?? 0),
      last_row_id: result?.lastInsertRowid == null
        ? null
        : normalizeValue(result.lastInsertRowid)
    }
  };
}

export function createTursoAdapterWithClient(env, useTest, createClient, options = {}) {
  const readOnly = options.readOnly === true;
  const assertReadable = sql => {
    if (!readOnly) return;
    const normalized = String(sql || "").replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
    if (!/^(?:SELECT|EXPLAIN)\b/i.test(normalized) || /;\s*\S/.test(normalized)) {
      throw new Error("Turso salt okunur modda: yalnızca tek SELECT/EXPLAIN sorgusuna izin verilir.");
    }
  };
  const url = String(
    useTest
      ? env.TEST_TURSO_DATABASE_URL || ""
      : env.TURSO_DATABASE_URL || ""
  ).trim();

  const authToken = String(
    useTest
      ? env.TEST_TURSO_AUTH_TOKEN || ""
      : env.TURSO_AUTH_TOKEN || ""
  ).trim();

  if (!url || !authToken) {
    throw new Error(
      useTest
        ? "Test Turso credentials are missing. Live database fallback is disabled."
        : "Live Turso credentials are missing."
    );
  }

  const client = createClient({ url, authToken });

  function prepare(sql) {
    if (typeof sql !== "string" || !sql.trim()) {
      throw new TypeError("SQL sorgusu boş veya geçersiz.");
    }

    assertReadable(sql);
    let args = [];
    const statement = {
      get sql() { return sql; },
      get args() { return args; },
      bind(...values) {
        args = values;
        return statement;
      },
      async first(column) {
        const result = await client.execute({ sql, args });
        const row = result.rows?.[0];
        if (!row) return null;
        const normalized = normalizeRow(row);
        return column ? normalized[column] : normalized;
      },
      async all() {
        const result = await client.execute({ sql, args });
        return normalizeResult(result);
      },
      async run() {
        const result = await client.execute({ sql, args });
        return normalizeResult(result);
      }
    };
    return statement;
  }

  async function batch(statements) {
    if (!Array.isArray(statements)) {
      throw new TypeError("batch() bir ifade dizisi bekler.");
    }

    const queries = statements.map((statement, index) => {
      if (typeof statement === "string") {
        if (!statement.trim()) {
          throw new TypeError(
            `batch() içindeki ${index + 1}. SQL ifadesi boş.`
          );
        }
        assertReadable(statement);
        return { sql: statement, args: [] };
      }

      if (
        !statement ||
        typeof statement.sql !== "string" ||
        !statement.sql.trim()
      ) {
        throw new TypeError(
          `batch() içindeki ${index + 1}. hazırlanmış ifade geçerli SQL içermiyor.`
        );
      }

      assertReadable(statement.sql);
      return {
        sql: statement.sql,
        args: Array.isArray(statement.args) ? [...statement.args] : []
      };
    });

    if (!queries.length) return [];
    const results = await client.batch(queries, readOnly ? "read" : "write");
    return results.map(normalizeResult);
  }

  return {
    prepare,
    batch,
    async exec(sql) {
      assertReadable(sql);
      return client.execute(sql);
    }
  };
}
