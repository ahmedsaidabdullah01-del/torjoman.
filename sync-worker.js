/**
 * Worker المزامنة لمركز ترجمان القرآن.
 * يعمل مع قاعدة Cloudflare D1 المرتبطة بالاسم DB.
 *
 * كلمة سر المزامنة: يجب أن تطابق قيمة SYNC_KEY في ملف index.html حرفياً.
 * يفضّل ضبطها كسر (secret) بالأمر:  wrangler secret put SYNC_KEY
 * وإن لم تُضبط يستخدم القيمة الافتراضية أدناه.
 */
const DEFAULT_SYNC_KEY = "tarjuman-2026";

const SYNC_COLLECTIONS = new Set([
  "tq-teachers",
  "tq-circles",
  "tq-students",
  "tq-secretaries",
  "tq-admin-profile",
  "tq-center-settings",
  "tq-daily-records",
  "tq-test-records",
  "tq-monthly-reports",
  "tq-sard-records",
]);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,x-sync-key",
  "access-control-max-age": "86400",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS,
    },
  });

async function ensureSyncSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS sync_records (
      collection TEXT NOT NULL,
      record_id TEXT NOT NULL,
      data_json TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (collection, record_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sync_operations (
      operation_id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )`),
  ]);
}

async function handleSync(request, env) {
  if (!env || !env.DB) return json({ error: "D1 binding DB is not configured" }, 503);

  const expectedKey = env.SYNC_KEY || DEFAULT_SYNC_KEY;
  if (request.headers.get("x-sync-key") !== expectedKey) {
    return json({ error: "Invalid sync key" }, 401);
  }

  await ensureSyncSchema(env.DB);
  const url = new URL(request.url);

  if (request.method === "GET") {
    const collection = url.searchParams.get("collection") || "";
    if (!SYNC_COLLECTIONS.has(collection)) return json({ error: "Unknown collection" }, 400);
    const result = await env.DB.prepare(
      "SELECT record_id AS recordId, data_json AS dataJson, deleted, revision, updated_at AS updatedAt FROM sync_records WHERE collection = ? ORDER BY updated_at ASC"
    )
      .bind(collection)
      .all();
    const records = result.results.map((row) => ({
      recordId: row.recordId,
      data: row.dataJson ? JSON.parse(row.dataJson) : null,
      deleted: Boolean(row.deleted),
      revision: row.revision,
      updatedAt: row.updatedAt,
    }));
    return json({ collection, initialized: records.length > 0, records });
  }

  if (request.method === "POST") {
    const length = Number(request.headers.get("content-length") || 0);
    if (length > 2_000_000) return json({ error: "Payload is too large" }, 413);
    const payload = await request.json().catch(() => ({}));
    const operations = Array.isArray(payload.operations) ? payload.operations.slice(0, 150) : [];
    const initializingCollections = new Set(
      operations.filter((operation) => operation && operation.recordId === "__collection__").map((operation) => operation.collection)
    );
    const accepted = [];

    for (const operation of operations) {
      if (
        !operation ||
        typeof operation.operationId !== "string" ||
        !SYNC_COLLECTIONS.has(operation.collection) ||
        typeof operation.recordId !== "string"
      )
        continue;

      if (operation.recordId !== "__collection__" && !initializingCollections.has(operation.collection)) {
        const initialized = await env.DB.prepare("SELECT record_id FROM sync_records WHERE collection = ? LIMIT 1")
          .bind(operation.collection)
          .first();
        if (!initialized) continue;
      }

      const seen = await env.DB.prepare("SELECT operation_id FROM sync_operations WHERE operation_id = ?")
        .bind(operation.operationId)
        .first();
      if (seen) {
        accepted.push(operation.operationId);
        continue;
      }

      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO sync_records (collection, record_id, data_json, deleted, revision, updated_at)
           VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT(collection, record_id) DO UPDATE SET
             data_json = excluded.data_json,
             deleted = excluded.deleted,
             revision = sync_records.revision + 1,
             updated_at = excluded.updated_at`
        ).bind(
          operation.collection,
          operation.recordId,
          operation.data === null ? null : JSON.stringify(operation.data),
          operation.data === null ? 1 : 0,
          now
        ),
        env.DB.prepare("INSERT INTO sync_operations (operation_id, applied_at) VALUES (?, ?)").bind(operation.operationId, now),
      ]);
      accepted.push(operation.operationId);
    }
    return json({ accepted, serverTime: Date.now() });
  }

  return json({ error: "Method not allowed" }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/api/sync") return handleSync(request, env);
    return json({ ok: true, service: "tarjuman-sync" });
  },
};
