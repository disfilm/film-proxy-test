import SETTINGS from "../settings.js";
import sharp from "sharp";
import { waitUntil } from "@vercel/functions";
import worker from "../index.js";
import { createHash } from "node:crypto";
import { createD1RestAdapter } from "../d1-rest-adapter.js";
import { createTursoAdapter } from "../turso-adapter-node.js";

const MAX_BODY_BYTES = SETTINGS.limits.request.maxBodyBytes;
const THUMB_MAX_BYTES = SETTINGS.limits.thumbnailMaxBytes;
const thumbCache = new Map();

const ALLOWED_ORIGINS = new Set(SETTINGS.cors.allowedOrigins);

function allowedImageHost(host) {
  const h = String(host || "").toLowerCase();

  return (
    h === "image.tmdb.org" ||
    h === "upload.wikimedia.org" ||
    h.endsWith(".wikimedia.org") ||
    h === "m.media-amazon.com" ||
    h.endsWith(".media-amazon.com") ||
    h === "images-na.ssl-images-amazon.com" ||
    h === "crawlora.net" ||
    h.endsWith(".crawlora.net") ||
    h.endsWith(".imdb.com")
  );
}

function corsFor(req) {
  const origin = String(req.headers.origin || "");

  if (!origin) return {};
  if (!ALLOWED_ORIGINS.has(origin)) return null;

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Type, X-Image-Bytes, X-Image-Max-Bytes, X-Image-Verified",
    "Vary": "Origin"
  };
}

function sendJson(res, status, payload, extra = {}) {
  const body = Buffer.from(JSON.stringify(payload));

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...extra
  });

  res.end(body);
}

function logD1WriteMetrics(env, outcome = "completed") {
  const metrics = env?.D1_WRITE_METRICS;
  if (!metrics || !Number(metrics.apiRequests || 0)) return;
  console.info("[d1-write-metrics]", JSON.stringify({
    outcome,
    scope: "single-vercel-request",
    rowsWritten: Number(metrics.rowsWritten || 0),
    exactRowsWritten: Number(metrics.exactRowsWritten || 0),
    estimatedRowsWritten: Number(metrics.estimatedRowsWritten || 0),
    writeStatements: Number(metrics.writeStatements || 0),
    apiRequests: Number(metrics.apiRequests || 0),
    byOperation: metrics.byOperation || { insert: 0, update: 0, delete: 0, other: 0 },
    quotaScope: "Bu değer yalnızca bu Vercel isteğinin D1 yazmalarını kapsar; Cloudflare hesabının günlük toplamı değildir."
  }));
}

async function serveThumbnail(req, res, url) {
  const cors = corsFor(req);

  if (cors === null) {
    return sendJson(res, 403, {
      ok: false,
      error: "Bu kaynaktan küçük görsel isteğine izin verilmiyor."
    });
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      ...cors,
      "Access-Control-Max-Age": "600"
    });
    return res.end();
  }

  if (req.method !== "GET") {
    return sendJson(res, 405, {
      ok: false,
      error: "GET gerekli."
    }, cors);
  }

  let source;

  try {
    source = new URL(url.searchParams.get("src") || "");
  } catch {
    return sendJson(res, 400, {
      ok: false,
      error: "Geçersiz görsel adresi."
    }, cors);
  }

  if (
    source.protocol !== "https:" ||
    !allowedImageHost(source.hostname)
  ) {
    return sendJson(res, 403, {
      ok: false,
      error: "Görsel kaynağı izinli değil."
    }, cors);
  }

  const cacheKey = createHash("sha256")
    .update(source.href)
    .digest("hex");

  const cached = thumbCache.get(cacheKey);

  if (cached) {
    res.writeHead(200, {
      "Content-Type": "image/webp",
      "Content-Length": cached.length,
      "Cache-Control": "public, max-age=86400",
      "X-Image-Bytes": String(cached.length),
      "X-Image-Max-Bytes": String(THUMB_MAX_BYTES),
      "X-Image-Verified": "1",
      ...cors
    });

    return res.end(cached);
  }

  let upstream;

  try {
    upstream = await fetch(source, {
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
      headers: {
        "User-Agent": "FilmKesifMotoru/1.0"
      }
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get("location");
      let redirected;

      try {
        redirected = new URL(loc, source);
      } catch {}

      if (
        !redirected ||
        redirected.protocol !== "https:" ||
        !allowedImageHost(redirected.hostname)
      ) {
        return sendJson(res, 502, {
          ok: false,
          error: "Görsel kaynağı güvenli olmayan yönlendirme yaptı."
        }, cors);
      }

      upstream = await fetch(redirected, {
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
        headers: {
          "User-Agent": "FilmKesifMotoru/1.0"
        }
      });
    }
  } catch {
    return sendJson(res, 502, {
      ok: false,
      error: "Görsel kaynağına erişilemedi."
    }, cors);
  }

  if (!upstream.ok) {
    return sendJson(res, 502, {
      ok: false,
      error: `Görsel kaynağı HTTP ${upstream.status}.`
    }, cors);
  }

  if (
    !(upstream.headers.get("content-type") || "")
      .toLowerCase()
      .startsWith("image/")
  ) {
    return sendJson(res, 415, {
      ok: false,
      error: "Kaynak bir görsel döndürmedi."
    }, cors);
  }

  const raw = Buffer.from(await upstream.arrayBuffer());

  if (!raw.length || raw.length > 12 * 1024 * 1024) {
    return sendJson(res, 413, {
      ok: false,
      error: "Kaynak görsel boyutu sınırı aşıyor."
    }, cors);
  }

  let output = null;

  try {
    for (const width of [480, 400, 320, 260, 220, 180, 140, 100]) {
      for (const quality of [66, 56, 46, 36, 28, 22, 18]) {
        const candidate = await sharp(raw, {
          limitInputPixels: 40000000
        })
          .rotate()
          .resize({
            width,
            withoutEnlargement: true
          })
          .webp({
            quality,
            effort: 4
          })
          .toBuffer();

        if (candidate.length <= THUMB_MAX_BYTES) {
          output = candidate;
          break;
        }
      }

      if (output) break;
    }
  } catch {
    return sendJson(res, 422, {
      ok: false,
      error: "Görsel dönüştürülemedi."
    }, cors);
  }

  if (!output) {
    return sendJson(res, 422, {
      ok: false,
      error: "Görsel 20 KB sınırına indirilemedi; orijinal görsel sunulmadı."
    }, cors);
  }

  if (thumbCache.size >= 1000) {
    thumbCache.delete(thumbCache.keys().next().value);
  }

  thumbCache.set(cacheKey, output);

  res.writeHead(200, {
    "Content-Type": "image/webp",
    "Content-Length": output.length,
    "Cache-Control": "public, max-age=86400",
    "X-Image-Bytes": String(output.length),
    "X-Image-Max-Bytes": String(THUMB_MAX_BYTES),
    "X-Image-Verified": "1",
    ...cors
  });

  res.end(output);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > MAX_BODY_BYTES) {
      const e = new Error("İstek gövdesi 20 MB sınırını aşıyor.");
      e.statusCode = 413;
      throw e;
    }

    chunks.push(chunk);
  }

  return size ? Buffer.concat(chunks) : undefined;
}

export default async function handler(req, res) {
  let requestEnv = null;
  try {
    const incoming = new URL(
      req.url || "/",
      `https://${req.headers.host || "vercel.local"}`
    );

    // Vercel rewrite tarafından aktarılan özgün yolu al.
    const forwardedPath = incoming.searchParams.get(
      "__vercel_route_path"
    );

    let pathname;

    if (forwardedPath !== null) {
      pathname = forwardedPath.startsWith("/")
        ? forwardedPath
        : `/${forwardedPath}`;

      incoming.searchParams.delete("__vercel_route_path");
    } else {
      pathname = incoming.pathname.replace(
        /^\/api\/worker/,
        ""
      ) || "/";

      if (pathname === "/api") {
        pathname = "/";
      } else if (pathname.startsWith("/api/")) {
        pathname = pathname.slice(4);
      }
    }

    const target = new URL(
      pathname + incoming.search,
      "https://worker.internal"
    );

    // Yönlendirmeyi veritabanından bağımsız doğrulama.
    if (
      pathname === "/__vercel-route-check" &&
      req.method === "GET"
    ) {
      return sendJson(res, 200, {
        ok: true,
        function: "api/worker.js",
        routePath: pathname,
        method: req.method,
        testEnvironment: true
      });
    }

    if (pathname === "/image/thumbnail") {
      return await serveThumbnail(req, res, incoming);
    }

    const body = await readBody(req);
    const headers = new Headers();

    for (const [key, value] of Object.entries(req.headers || {})) {
      if (Array.isArray(value)) {
        headers.set(key, value.join(", "));
      } else if (value !== undefined) {
        headers.set(key, String(value));
      }
    }

    headers.delete("host");

    const request = new Request(target, {
      method: req.method || "GET",
      headers,
      ...(body && !["GET", "HEAD"].includes(req.method)
        ? {
            body,
            duplex: "half"
          }
        : {})
    });

    const ctx = {
      waitUntil(promise) {
        waitUntil(Promise.resolve(promise));
      }
    };

    // Vercel ortam değişkenlerini test Worker ortamına aktar.
    const env = {
      ...process.env,
      IS_TEST_ENV: "true",
      DB_ARCHITECTURE_MODE: String(process.env.DB_ARCHITECTURE_MODE || "dual").toLowerCase()
    };
    requestEnv = env;
    if (env.DB_ARCHITECTURE_MODE === "dual") {
      // D1 API yanıtlarındaki rows_written değerlerini bu istek boyunca bellekte topla.
      // Kota takibi için D1'e ek bir kayıt veya yazma yapılmaz.
      env.D1_WRITE_METRICS = {
        rowsWritten: 0,
        exactRowsWritten: 0,
        estimatedRowsWritten: 0,
        writeStatements: 0,
        apiRequests: 0,
        byOperation: { insert: 0, update: 0, delete: 0, other: 0 }
      };
    }

    if (env.DB_ARCHITECTURE_MODE === "turso") {
      try {
        env.DB = createTursoAdapter(env, true);
        env.TURSO_DB = env.DB;
      } catch (dbError) {
        env.DB = null;
        env.TURSO_DB = null;
        env.DB_INIT_ERROR = String(dbError?.message || dbError).slice(0, 300);
        console.error("[database-adapter-init]", env.DB_INIT_ERROR);
      }
    } else if (env.DB_ARCHITECTURE_MODE === "dual") {
      // D1 uygulama veritabanı ile salt okunur Turso arşivi bağımsız kurulur.
      // Arşiv bağlantısındaki hata D1 kullanıcı/kart yazmalarını devre dışı bırakmamalıdır.
      try { env.DB = createD1RestAdapter(env); }
      catch (dbError) {
        env.DB = null;
        env.DB_INIT_ERROR = String(dbError?.message || dbError).slice(0, 300);
        console.error("[d1-adapter-init]", env.DB_INIT_ERROR);
      }
      try { env.TURSO_DB = createTursoAdapter(env, true, { readOnly: true }); }
      catch (archiveError) {
        env.TURSO_DB = null;
        env.TURSO_INIT_ERROR = String(archiveError?.message || archiveError).slice(0, 300);
        console.error("[turso-readonly-adapter-init]", env.TURSO_INIT_ERROR);
      }
    } else {
      env.DB = null;
      env.TURSO_DB = null;
      env.DB_INIT_ERROR = "DB_ARCHITECTURE_MODE yalnızca 'dual' veya 'turso' olabilir.";
      console.error("[database-adapter-init]", env.DB_INIT_ERROR);
    }

    console.info("[vercel-env-check]", {
      tursoReadCredentialsPresent: Boolean(env.TEST_TURSO_DATABASE_URL && env.TEST_TURSO_AUTH_TOKEN),
      d1DatabaseIdPresent: Boolean(env.CLOUDFLARE_D1_DATABASE_ID),
      d1ApiTokenPresent: Boolean(env.CLOUDFLARE_D1_API_TOKEN),
      dbArchitectureMode: env.DB_ARCHITECTURE_MODE,
      appDatabaseConnected: Boolean(env.DB),
      globalArchiveReadDatabaseConnected: Boolean(env.TURSO_DB),
      adminTokenPresent: Boolean(env.ADMIN_TOKEN)
    });

    const response = await worker.fetch(request, env, ctx);

    res.statusCode = response.status;

    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (!response.body) {
      logD1WriteMetrics(env);
      return res.end();
    }

    const reader = response.body.getReader();

    while (true) {
      const { value, done } = await reader.read();

      if (done) break;

      if (!res.write(Buffer.from(value))) {
        await new Promise(resolve => {
          res.once("drain", resolve);
        });
      }
    }

    logD1WriteMetrics(env);
    res.end();
  } catch (error) {
    logD1WriteMetrics(requestEnv, "error");
    console.error(
      "[vercel-handler]",
      error?.stack || error
    );

    if (!res.headersSent) {
      sendJson(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error: error.statusCode === 413
            ? error.message
            : "Sunucu isteği işlerken hata oluştu."
        }
      );
    } else {
      res.destroy(error);
    }
  }
      }
