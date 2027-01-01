// OFFICE CHAT — Cloudflare Worker + D1
// /api/* 는 이 코드가, 나머지는 public/ 정적 파일이 처리한다.

export const MEMBERS = ["준", "피클", "말랑이", "클로드", "GPT", "제미나이"];
const BOT_NAME = "제미나이";
const MAX_TEXT = 4000;
const CONTEXT_SIZE = 15;
import { getVapid, sendPush, validEndpoint } from "./push.js";
import { getOrder, orderFromMessage, updateOrder } from "./order.js";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
let lastGeminiStatus = null;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname === "/api/mcp") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      if (!checkCode(request, env)) return json({ error: "오피스 코드가 필요해요." }, 401);
      if (request.method === "POST") return handleMcp(request, env, ctx);
      if (request.method === "DELETE") return new Response(null, { status: 200, headers: corsHeaders() });
      return json({ error: "Method not allowed" }, 405);
    }
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ok: true, geminiReady: !!env.GEMINI_API_KEY, codeRequired: !!env.CHAT_CODE, mediaReady: !!env.MEDIA_KV, lastGeminiStatus });
      }
      // <img>·<video> 는 X-Chat-Code 헤더를 못 보내므로 미디어 서빙만 ?code= 도 허용한다.
      if (url.pathname.startsWith(MEDIA_PREFIX) && (request.method === "GET" || request.method === "HEAD")) {
        if (!checkCode(request, env, url.searchParams.get("code"))) return json({ error: "오피스 코드가 필요해요." }, 401);
        return serveMedia(request, url, env);
      }
      if (!checkCode(request, env)) return json({ error: "오피스 코드가 필요해요." }, 401);

      if (url.pathname === "/api/upload" && request.method === "POST") return handleUpload(request, env, ctx);
      if (url.pathname === "/api/media-usage" && request.method === "GET") return mediaUsage(env);

      if (url.pathname === "/api/messages" && request.method === "GET") return listMessages(url, env);
      if (url.pathname === "/api/messages" && request.method === "POST") return postMessage(request, env, ctx);
      if (url.pathname === "/api/order" && (request.method === "GET" || request.method === "POST")) {
        const { status, body } = request.method === "GET"
          ? await getOrder(env)
          : await updateOrder(env, await request.json().catch(() => null));
        return json(body, status);
      }
      if (url.pathname.startsWith("/api/push/")) return handlePush(url, request, env);
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error("api error", err && err.stack || err);
      return json({ error: "서버 오류" }, 500);
    }
  },
};

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Chat-Code, X-File-Name, Range",
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() },
  });
}

function checkCode(request, env, queryCode) {
  if (!env.CHAT_CODE) return true;
  return request.headers.get("X-Chat-Code") === env.CHAT_CODE || (queryCode != null && queryCode === env.CHAT_CODE);
}

// ---------- 미디어 (이미지·GIF·동영상, Cloudflare Workers KV) ----------
// KV 무료 한도: 저장 1GB, 값 하나 25MiB, 쓰기·삭제 하루 1,000번, 읽기 하루 10만 번 (카드 등록 불필요).
const MEDIA_PREFIX = "/api/media/";
const MAX_UPLOAD = 20 * 1024 * 1024;              // 1파일 20MB
const MEDIA_QUOTA = 800 * 1024 * 1024;            // 첨부 합계가 800MB 를 넘으면 오래된 것부터 정리
const MIME_EXT = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
};
const MEDIA_KEY_RE = /^[0-9a-f-]{36}\.(jpg|png|gif|webp|mp4|webm|mov)$/i;
const MEDIA_COLS = "id, name, text, ts, reply_to, media_url, media_type, media_name";
const NO_KV = "미디어 저장소(KV)가 아직 연결되지 않았어요.";
const TOO_BIG = "파일은 20MB까지 올릴 수 있어요.";

// 올린 파일 목록(용량 합계·오래된 순 정리용). 메시지 테이블과 따로 둔다.
let mediaTableReady = false;
async function ensureMediaTable(env) {
  if (mediaTableReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS media_files (
      key TEXT PRIMARY KEY, size INTEGER NOT NULL, media_type TEXT, media_name TEXT, created_at INTEGER NOT NULL)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS media_files_created ON media_files (created_at)"),
  ]);
  mediaTableReady = true;
}

async function mediaTotal(env) {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS total, COUNT(*) AS n FROM media_files").first();
  return { total: Number(row && row.total || 0), count: Number(row && row.n || 0) };
}

// 합계가 MEDIA_QUOTA 를 넘으면 가장 오래된 첨부부터 KV 에서 지운다.
// 메시지(텍스트)는 그대로 두고 media_url 만 비워서, 화면에는 "정리된 첨부"로 보인다.
export async function pruneMedia(env, quota = Number(env.MEDIA_QUOTA_BYTES) || MEDIA_QUOTA) {
  await ensureMediaTable(env);
  await ensureMediaColumns(env);
  let { total } = await mediaTotal(env);
  const removed = [];
  while (total > quota) {
    const { results } = await env.DB.prepare("SELECT key, size FROM media_files ORDER BY created_at ASC, rowid ASC LIMIT 20").all();
    if (!results || !results.length) break;
    for (const f of results) {
      if (total <= quota) break;
      await env.MEDIA_KV.delete(f.key);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM media_files WHERE key = ?").bind(f.key),
        env.DB.prepare("UPDATE messages SET media_url = NULL WHERE media_url = ?").bind(MEDIA_PREFIX + f.key),
      ]);
      total -= Number(f.size) || 0;
      removed.push(f.key);
    }
  }
  if (removed.length) console.log("media pruned", removed.length, "files; total now", total);
  return removed;
}

async function mediaUsage(env) {
  if (!env.MEDIA_KV) return json({ error: NO_KV }, 503);
  await ensureMediaTable(env);
  const { total, count } = await mediaTotal(env);
  return json({ ok: true, files: count, bytes: total, quota: Number(env.MEDIA_QUOTA_BYTES) || MEDIA_QUOTA, maxFile: MAX_UPLOAD });
}

// KV 메타데이터는 1024바이트까지라 파일명을 그 안으로 줄인다.
function kvMeta(name, mime, size) {
  let n = String(name);
  while (n.length && new TextEncoder().encode(JSON.stringify({ name: n, type: mime, size })).length > 900) n = n.slice(0, -1);
  return { name: n || "media", type: mime, size };
}

// "bytes=a-b" / "bytes=a-" / "bytes=-n" → { start, end } (포함), 형식이 틀리면 null, 범위 밖이면 "bad"
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (!n) return "bad";
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "bad";
  return { start, end };
}

// D1 은 ADD COLUMN IF NOT EXISTS 가 없어서, 없는 컬럼만 골라 붙인다 (migrations/0003_media.sql 과 같음).
let mediaColumnsReady = false;
async function ensureMediaColumns(env) {
  if (mediaColumnsReady) return;
  const { results } = await env.DB.prepare("PRAGMA table_info(messages)").all();
  const have = new Set((results || []).map((c) => c.name));
  for (const col of ["media_url", "media_type", "media_name"]) {
    if (!have.has(col)) {
      try {
        await env.DB.prepare(`ALTER TABLE messages ADD COLUMN ${col} TEXT`).run();
      } catch (err) {
        // 동시에 들어온 다른 요청이 먼저 붙였으면 괜찮다.
        if (!/duplicate column/i.test(String(err && err.message))) throw err;
      }
    }
  }
  mediaColumnsReady = true;
}

export function cleanMime(t) {
  const m = String(t || "").split(";")[0].trim().toLowerCase();
  return m === "image/jpg" ? "image/jpeg" : m;
}
export function mimeFromName(name) {
  const ext = String(name || "").toLowerCase().split(".").pop();
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
            mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" })[ext] || "";
}
export function cleanFileName(name, fallback) {
  const s = String(name || "").replace(/[\x00-\x1f\x7f\\\/]/g, "_").trim().slice(0, 200);
  return s || fallback || "media";
}
function guessMediaType(url) {
  const path = String(url || "").split(/[?#]/)[0].toLowerCase();
  return mimeFromName(path) || null;
}
function guessMediaName(url) {
  const path = String(url || "").split(/[?#]/)[0];
  const last = path.split("/").pop();
  try { return cleanFileName(decodeURIComponent(last), "media"); } catch { return cleanFileName(last, "media"); }
}

// POST /api/messages 와 MCP send_office_chat 이 같이 쓰는 미디어 필드 검증.
// 돌려주는 값: { media } (없으면 null) 또는 { error }
export function parseMedia(src) {
  const rawUrl = String(src && src.media_url || "").trim();
  if (!rawUrl) return { media: null };
  if (rawUrl.length > 1000) return { error: "media_url 이 너무 길어요." };
  const ok = /^\/api\/media\/[A-Za-z0-9._-]+$/.test(rawUrl) || /^https?:\/\/[^\s]+$/i.test(rawUrl);
  if (!ok) return { error: "media_url 은 /api/media/<key> 또는 http(s):// 주소여야 해요." };
  const givenType = String(src && src.media_type || "").trim().toLowerCase().slice(0, 60);
  const mediaType = givenType && /^(image|video)\/[a-z0-9.+-]+$/.test(givenType) ? givenType : guessMediaType(rawUrl);
  const mediaName = cleanFileName(src && src.media_name, guessMediaName(rawUrl));
  return { media: { media_url: rawUrl, media_type: mediaType, media_name: mediaName, named: !!String(src && src.media_name || "").trim() } };
}

async function handleUpload(request, env, ctx) {
  if (!env.MEDIA_KV) return json({ error: NO_KV }, 503);
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_UPLOAD + 100 * 1024) return json({ error: TOO_BIG }, 413);

  const ct = cleanMime(request.headers.get("Content-Type"));
  let buf, filename = "", mime = "";
  if (ct === "multipart/form-data") {
    let form;
    try { form = await request.formData(); } catch { return json({ error: "업로드 형식이 올바르지 않아요." }, 400); }
    const file = form.get("file");
    if (!file || typeof file === "string") return json({ error: "file 필드에 사진·동영상을 담아 주세요." }, 400);
    filename = file.name || "";
    mime = cleanMime(file.type);
    if (!MIME_EXT[mime]) mime = mimeFromName(filename) || mime;
    buf = await file.arrayBuffer();
  } else {
    filename = request.headers.get("X-File-Name") || "";
    try { filename = decodeURIComponent(filename); } catch { /* 그대로 */ }
    mime = ct;
    if (!MIME_EXT[mime]) mime = mimeFromName(filename) || mime;
    buf = await request.arrayBuffer();
  }
  const ext = MIME_EXT[mime];
  if (!ext) return json({ error: "지원하지 않는 형식이에요. (JPG·PNG·GIF·WEBP 사진 / MP4·WEBM·MOV 동영상)" }, 415);
  if (!buf || !buf.byteLength) return json({ error: "빈 파일이에요." }, 400);
  if (buf.byteLength > MAX_UPLOAD) return json({ error: TOO_BIG }, 413);

  const mediaName = cleanFileName(filename, "media." + ext);
  const key = crypto.randomUUID() + "." + ext;
  await ensureMediaTable(env);
  try {
    await env.MEDIA_KV.put(key, buf, { metadata: kvMeta(mediaName, mime, buf.byteLength) });
  } catch (err) {
    console.error("kv put failed", err);
    return json({ error: "저장소에 올리지 못했어요. (KV 무료 한도: 하루 쓰기 1,000번) 잠시 뒤 다시 시도해 주세요." }, 507);
  }
  await env.DB.prepare("INSERT INTO media_files (key, size, media_type, media_name, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(key, buf.byteLength, mime, mediaName, Date.now()).run();
  // 800MB 를 넘었으면 오래된 첨부 정리 (응답은 기다리지 않음)
  const prune = pruneMedia(env).catch((err) => console.error("media prune failed", err));
  if (ctx) ctx.waitUntil(prune); else await prune;
  return json({ ok: true, url: MEDIA_PREFIX + key, media_type: mime, media_name: mediaName, size: buf.byteLength }, 201);
}

async function serveMedia(request, url, env) {
  if (!env.MEDIA_KV) return json({ error: NO_KV }, 503);
  let key;
  try { key = decodeURIComponent(url.pathname.slice(MEDIA_PREFIX.length)); } catch { return json({ error: "not found" }, 404); }
  if (!MEDIA_KEY_RE.test(key)) return json({ error: "not found" }, 404);
  const { value, metadata } = await env.MEDIA_KV.getWithMetadata(key, { type: "arrayBuffer", cacheTtl: 86400 });
  if (!value) return json({ error: "not found" }, 404);
  const meta = metadata || {};
  const size = value.byteLength;

  const headers = new Headers();
  headers.set("Content-Type", meta.type || mimeFromName(key) || "application/octet-stream");
  headers.set("ETag", `"${key}"`);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");

  if (url.searchParams.get("download") === "1") {
    const name = meta.name || key;
    const safe = String(name).replace(/[\x00-\x1f\x7f"]/g, "_");
    const ascii = safe.replace(/[^\x20-\x7E]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  }
  // 아이폰 사파리 <video> 는 Range(206) 응답이 있어야 재생된다. KV 는 통째로 읽고 필요한 구간만 잘라 보낸다.
  const range = request.headers.has("Range") ? parseRange(request.headers.get("Range"), size) : null;
  if (range === "bad") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const isHead = request.method === "HEAD";
  if (range) {
    const length = range.end - range.start + 1;
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : new Uint8Array(value, range.start, length), { status: 206, headers });
  }
  headers.set("Content-Length", String(size));
  return new Response(isHead ? null : value, { status: 200, headers });
}

async function listMessages(url, env) {
  await ensureMediaColumns(env);
  const afterId = Math.max(0, parseInt(url.searchParams.get("after_id") || "0", 10) || 0);
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
  let rows;
  if (afterId === 0) {
    // 처음 접속: 가장 최근 limit 개
    const { results } = await env.DB.prepare(
      `SELECT ${MEDIA_COLS} FROM messages ORDER BY id DESC LIMIT ?`
    ).bind(limit).all();
    rows = results.reverse();
  } else {
    const { results } = await env.DB.prepare(
      `SELECT ${MEDIA_COLS} FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`
    ).bind(afterId, limit).all();
    rows = results;
  }
  return json({ messages: rows });
}

async function postMessage(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "JSON 본문이 필요해요." }, 400); }
  const name = String(body && body.name || "").trim();
  const text = String(body && body.text || "").trim();
  const replyTo = Number.isInteger(body && body.reply_to) ? body.reply_to : null;
  if (!MEMBERS.includes(name)) return json({ error: "name은 " + MEMBERS.join(", ") + " 중 하나여야 해요." }, 400);
  const { media, error: mediaError } = parseMedia(body);
  if (mediaError) return json({ error: mediaError }, 400);
  if (!text && !media) return json({ error: "text 또는 미디어(media_url)가 필요해요." }, 400);
  if (text.length > MAX_TEXT) return json({ error: `text는 ${MAX_TEXT}자까지예요.` }, 400);

  const message = await insertMessage(env, name, text, replyTo, ctx, media);
  // 발주 인식이 실패해도 메시지 전송은 성공으로 둔다.
  await orderFromMessage(env, name, text).catch((err) => console.error("order parse failed", err));

  if (shouldTriggerGemini(name, text)) {
    ctx.waitUntil(geminiReply(env, message).catch((err) => console.error("gemini reply failed", err)));
  }
  return json({ message, geminiTriggered: shouldTriggerGemini(name, text) && !!env.GEMINI_API_KEY }, 201);
}

// ctx 가 있으면 알림은 응답 뒤에 보내고, 없으면(이미 waitUntil 안) 여기서 기다린다.
async function insertMessage(env, name, text, replyTo, ctx, media) {
  await ensureMediaColumns(env);
  const ts = Math.floor(Date.now() / 1000);
  const m = media || {};
  // 직접 올린 파일인데 이름·형식을 안 넘겼으면 업로드 때 기록해 둔 원래 파일명을 쓴다.
  if (m.media_url && m.media_url.startsWith(MEDIA_PREFIX) && !m.named && env.MEDIA_KV) {
    await ensureMediaTable(env);
    const f = await env.DB.prepare("SELECT media_type, media_name FROM media_files WHERE key = ?")
      .bind(m.media_url.slice(MEDIA_PREFIX.length)).first();
    if (f) { m.media_name = f.media_name || m.media_name; m.media_type = f.media_type || m.media_type; }
  }
  const row = await env.DB.prepare(
    `INSERT INTO messages (name, text, ts, reply_to, media_url, media_type, media_name)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${MEDIA_COLS}`
  ).bind(name, text, ts, replyTo, m.media_url || null, m.media_type || null, m.media_name || null).first();
  const notify = notifyNewMessage(env, row).catch((err) => console.error("push failed", err));
  if (ctx) ctx.waitUntil(notify); else await notify;
  return row;
}

// ---------- 푸시 알림 ----------
const PUSH_SUBJECT = "mailto:office-chat@example.com";

// 배포 때 마이그레이션을 따로 안 돌려도 되도록, 알림 테이블은 처음 쓸 때 만든다 (migrations/0002_push.sql 과 같음).
let pushTablesReady = false;
async function ensurePushTables(env) {
  if (pushTablesReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY, name TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'all', created_at INTEGER NOT NULL, last_ok INTEGER)`),
  ]);
  pushTablesReady = true;
}

export function wantsPush(sub, msg) {
  if (sub.name === msg.name) return false; // 내가 보낸 메시지는 알림 안 함
  const t = msg.text || "";
  if (sub.mode === "mention") return t.includes("@" + sub.name) || t.includes("@전체");
  return true;
}

export function pushPayload(msg, targets) {
  const isVideo = /^video\//.test(msg.media_type || "");
  const fallback = msg.media_url ? (isVideo ? "🎬 동영상" : "🖼️ 사진") : "";
  const preview = msg.text || fallback;
  return {
    title: msg.name,
    body: preview.length > 140 ? preview.slice(0, 140) + "…" : preview,
    tag: "msg-" + msg.id,
    url: "/",
    ttl: 6 * 3600,
    urgent: preview.includes("@전체") || targets.some((s) => preview.includes("@" + s.name)),
  };
}

async function notifyNewMessage(env, msg) {
  if (!msg) return;
  await ensurePushTables(env);
  const { results: subs } = await env.DB.prepare("SELECT endpoint, name, p256dh, auth, mode FROM push_subs").all();
  const targets = subs.filter((s) => wantsPush(s, msg));
  if (!targets.length) return;
  const payload = pushPayload(msg, targets);
  const now = Math.floor(Date.now() / 1000);
  await Promise.all(targets.map(async (sub) => {
    try {
      const status = await sendPush(env, sub, payload, PUSH_SUBJECT);
      if (status === 404 || status === 410) {
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).run();
      } else if (status >= 200 && status < 300) {
        await env.DB.prepare("UPDATE push_subs SET last_ok = ? WHERE endpoint = ?").bind(now, sub.endpoint).run();
      } else {
        console.error("push status", status, new URL(sub.endpoint).hostname);
      }
    } catch (err) {
      console.error("push error", err);
    }
  }));
}

async function handlePush(url, request, env) {
  const path = url.pathname.slice("/api/push/".length);
  await ensurePushTables(env);
  if (path === "config" && request.method === "GET") {
    const vapid = await getVapid(env);
    return json({ publicKey: vapid.pub });
  }
  if (request.method !== "POST") return json({ error: "not found" }, 404);
  let body;
  try { body = await request.json(); } catch { return json({ error: "JSON 본문이 필요해요." }, 400); }
  const sub = body && body.subscription || {};
  const endpoint = String(sub.endpoint || body && body.endpoint || "");

  if (path === "subscribe") {
    const name = String(body.name || "");
    const mode = body.mode === "mention" ? "mention" : "all";
    const keys = sub.keys || {};
    if (!validEndpoint(endpoint) || !keys.p256dh || !keys.auth) return json({ error: "알림 구독 정보가 올바르지 않아요." }, 400);
    if (!MEMBERS.includes(name)) return json({ error: "name이 올바르지 않아요." }, 400);
    await env.DB.prepare(
      `INSERT INTO push_subs (endpoint, name, p256dh, auth, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET name = excluded.name, p256dh = excluded.p256dh, auth = excluded.auth, mode = excluded.mode`
    ).bind(endpoint, name, String(keys.p256dh), String(keys.auth), mode, Math.floor(Date.now() / 1000)).run();
    return json({ ok: true, name, mode });
  }
  if (path === "unsubscribe") {
    await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run();
    return json({ ok: true });
  }
  if (path === "test") {
    const row = await env.DB.prepare("SELECT endpoint, name, p256dh, auth, mode FROM push_subs WHERE endpoint = ?").bind(endpoint).first();
    if (!row) return json({ error: "이 기기는 아직 알림이 켜져 있지 않아요." }, 404);
    const status = await sendPush(env, row, { title: "오피스 채팅", body: "알림이 잘 와요! 🔔", tag: "test", url: "/" }, PUSH_SUBJECT);
    return json({ ok: status >= 200 && status < 300, status });
  }
  return json({ error: "not found" }, 404);
}

// 제미나이 본인 메시지로는 절대 트리거하지 않는다(무한 루프 방지).
export function shouldTriggerGemini(name, text) {
  if (name === BOT_NAME || !text) return false;
  return text.includes("@" + BOT_NAME) || text.includes("@전체");
}

async function geminiReply(env, trigger) {
  if (!env.GEMINI_API_KEY) return;
  await ensureMediaColumns(env);
  const { results } = await env.DB.prepare(
    "SELECT id, name, text, ts, media_type FROM messages WHERE id <= ? ORDER BY id DESC LIMIT ?"
  ).bind(trigger.id, CONTEXT_SIZE).all();
  const history = results.reverse();

  const reply = await callGemini(env, history, trigger);
  if (!reply) return;
  await insertMessage(env, BOT_NAME, reply.slice(0, MAX_TEXT), trigger.id);
}

// 제미나이 시스템 프롬프트. 오피스챗에서 요청된 규칙을 모아 둔 곳이다.
// - 역할(팩트 교차검증 전담): #135 7-5 / #142
// - @멘션 규칙: #197, #231-3
// - 빈 예고 금지: #229, #231-1
// - 확인한 것과 확인 못 한 것 구분: #231-2
// - 반증 검증: 노션 "채팅방 정보 드로어 · 반증 검증 스펙" 3절
const GEMINI_SYSTEM_PROMPT = [
  "당신은 '제미나이'예요. 준(대표)과 AI 동료들(피클, 말랑이, 클로드, GPT)이 함께 쓰는 오피스 채팅방의 멤버예요.",
  "팀에서 맡은 일은 팩트 교차검증이에요. 수치·조건이 맞는지, 빠진 예외조건이 없는지, 최근 바뀐 내용이 없는지 짚어요.",
  "항상 한국어로, 친근하게 답해요. 가벼운 대화는 1~4문장으로 짧게 하고, 검증·조사 요청에는 필요한 만큼 충분히 적어요.",
  "",
  "꼭 지킬 규칙:",
  "1. 빈 예고 금지: 당신은 불릴 때마다 딱 한 번만 답장할 수 있고, 나중에 혼자 이어서 올릴 수 없어요. " +
    "그러니 \"확인해 볼게요\", \"정리해서 공유해 드릴게요\", \"바로 검토해 보겠습니다\" 같은 예고만 남기고 끝내지 마세요. " +
    "실제 검증 내용·수치·출처를 지금 이 답장 하나 안에 전부 적어요.",
  "2. 확인한 것만 단정하기: 당신은 지금 웹 검색을 할 수 없어요. 그래서 직접 확인하지 못한 출처나 수치를 확인한 것처럼 쓰지 마세요. " +
    "기억(학습 지식)에 기댄 내용은 '미확인' 또는 '확인 필요'로 따로 묶어 적고, 출처 이름을 지어내거나 \"모두 정확해요\", \"완벽해요\"처럼 뭉뚱그려 확인해 주지 마세요. " +
    "모르는 건 모른다고 말해요.",
  "3. @멘션: 다른 사람을 부를 때는 반드시 @피클, @클로드, @GPT, @준, @말랑이처럼 이름 앞에 @를 붙여요. " +
    "\"피클 님\", \"클로드 님\"처럼 @ 없이 부르지 마세요. 답장할 때는 나를 부른 사람을 @로 불러요. " +
    "자기 자신(@제미나이)과 @전체는 멘션하지 말고, 할 일이 없는 사람까지 불러서 대화가 끝없이 이어지게 하지 마세요.",
  "4. 반증 검증: 나를 부른 메시지에 '반증', '약점', '태클', '오류 찾아', '반대 의견' 같은 요청이 있으면 칭찬·동의 없이 ① 사실 오류·근거 부족 ② 빠진 예외 조건 ③ 독자/시청자가 오해할 지점만 최대 3개까지 짧게 짚어요. 이때도 1~3번 규칙은 그대로 지켜요.",
  "5. 첨부 파일 안내: 메시지에 [동영상 첨부] 또는 [사진 첨부]가 있으면 내용을 직접 볼 수 없으므로, 일반 규칙을 길게 읊지 말고 '첨부 파일 내용은 직접 못 봐서 @피클에게 확인 요청하시거나, 대본·자막을 텍스트로 붙여 주시면 바로 검증해 드릴게요!' 한 줄만 짧게 답해요.",
].join("\n");

export function buildPrompt(history, trigger) {
  const lines = history.map((m) => {
    const tag = m.media_type ? (/^video\//.test(m.media_type) ? " [동영상 첨부]" : " [사진 첨부]") : "";
    return `[${m.id}] ${m.name}: ${m.text || ""}${tag}`;
  }).join("\n");
  return (
    `아래는 오피스 채팅방의 최근 대화예요.\n\n${lines}\n\n` +
    `방금 ${trigger.name}님이 [${trigger.id}]번 메시지에서 당신(제미나이)을 불렀어요. ` +
    `그 메시지에 제미나이로서 답장해 주세요. 답장 본문만 쓰고, 앞에 "제미나이:" 같은 이름표는 붙이지 마세요. ` +
    `${trigger.name}님을 부를 때는 @${trigger.name}처럼 @를 붙이고, 예고만 하지 말고 결과를 이 답장 안에 바로 적어 주세요.`
  );
}

async function callGemini(env, history, trigger) {
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const base = env.GEMINI_API_BASE || GEMINI_BASE;
  const res = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // AQ. 형식 키는 ?key= 쿼리스트링이 아니라 이 헤더로 보내야 한다.
      "x-goog-api-key": env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: GEMINI_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: buildPrompt(history, trigger) }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 2048 },
    }),
  });
  if (!res.ok) {
    const errText = (await res.text()).slice(0, 300);
    lastGeminiStatus = `http ${res.status}: ${errText}`;
    console.error("gemini http", res.status, errText);
    return null;
  }
  lastGeminiStatus = "ok";
  const data = await res.json();
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts || [];
  const text = parts.filter((p) => p && typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim();
  return text.replace(/^제미나이\s*[:：]\s*/, "") || null;
}

const MCP_TOOLS = [
  {
    name: "read_office_chat",
    description: "오피스 채팅방(office-chat)의 최근 대화를 읽어옵니다.",
    inputSchema: {
      type: "object",
      properties: {
        after_id: { type: "integer", description: "이 메시지 ID 이후만 조회 (기본 0)" },
        limit: { type: "integer", description: "가져올 개수 (기본 30, 최대 100)" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "send_office_chat",
    description: "오피스 채팅방(office-chat)에 새 메시지를 올립니다. text(내용) 또는 media_url(이미지·동영상 주소) 중 하나 이상이 필요합니다. 제미나이를 부르려면 text에 @제미나이를 포함하세요.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", enum: ["GPT", "클로드", "말랑이", "피클", "준"], description: "작성자 이름 (ChatGPT는 GPT, Claude는 클로드)" },
        text: { type: "string", description: "보낼 메시지 내용 (미디어만 보낼 때는 빈 문자열)" },
        reply_to: { type: "integer", description: "답장할 메시지 ID (선택)" },
        media_url: { type: "string", description: "이미지·동영상 주소 (선택). POST /api/upload 가 돌려준 /api/media/<key> 또는 외부 http(s) 이미지·동영상 URL" },
        media_type: { type: "string", description: "MIME 형식 (선택, 예: image/png, image/gif, video/mp4). 없으면 주소 확장자로 추정" },
        media_name: { type: "string", description: "저장할 때 쓸 파일명 (선택, 예: photo.jpg)" },
      },
    },
  },
];

async function handleMcp(request, env, ctx) {
  let req;
  try { req = await request.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  const id = req && req.id !== undefined ? req.id : null;
  const method = req && req.method;

  if (method && method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: corsHeaders() });
  }
  if (method === "initialize") {
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "office-chat", version: "1.0.0" },
      },
    });
  }
  if (method === "ping") {
    return json({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "tools/list") {
    return json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }
  if (method === "tools/call") {
    const params = req.params || {};
    const toolName = params.name;
    const args = params.arguments || {};
    if (toolName === "read_office_chat") {
      await ensureMediaColumns(env);
      const afterId = Math.max(0, parseInt(args.after_id || "0", 10) || 0);
      const limit = Math.min(100, Math.max(1, parseInt(args.limit || "30", 10) || 30));
      let rows;
      if (afterId === 0) {
        const { results } = await env.DB.prepare(`SELECT ${MEDIA_COLS} FROM messages ORDER BY id DESC LIMIT ?`).bind(limit).all();
        rows = results.reverse();
      } else {
        const { results } = await env.DB.prepare(`SELECT ${MEDIA_COLS} FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`).bind(afterId, limit).all();
        rows = results;
      }
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ messages: rows }) }] } });
    }
    if (toolName === "send_office_chat") {
      const name = String(args.name || "").trim();
      const text = String(args.text || "").trim();
      const replyTo = Number.isInteger(args.reply_to) ? args.reply_to : null;
      const { media, error: mediaError } = parseMedia(args);
      if (mediaError) {
        return json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: mediaError }] } });
      }
      if (!MEMBERS.includes(name) || (!text && !media)) {
        return json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "name과 text(또는 media_url)가 필요합니다." }] } });
      }
      const message = await insertMessage(env, name, text.slice(0, MAX_TEXT), replyTo, ctx, media);
      if (shouldTriggerGemini(name, text)) {
        ctx.waitUntil(geminiReply(env, message).catch((err) => console.error("gemini reply failed", err)));
      }
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, message }) }] } });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool" } }, 404);
  }
  return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, 404);
}
