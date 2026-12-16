// OFFICE CHAT — Cloudflare Worker + D1
// /api/* 는 이 코드가, 나머지는 public/ 정적 파일이 처리한다.

export const MEMBERS = ["준", "피클", "말랑이", "클로드", "GPT", "제미나이"];
const BOT_NAME = "제미나이";
const MAX_TEXT = 4000;
const CONTEXT_SIZE = 15;
import { getVapid, sendPush, validEndpoint } from "./push.js";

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
        return json({ ok: true, geminiReady: !!env.GEMINI_API_KEY, codeRequired: !!env.CHAT_CODE, mediaReady: !!env.MEDIA_BUCKET, lastGeminiStatus });
      }
      // <img>·<video> 는 X-Chat-Code 헤더를 못 보내므로 미디어 서빙만 ?code= 도 허용한다.
      if (url.pathname.startsWith(MEDIA_PREFIX) && (request.method === "GET" || request.method === "HEAD")) {
        if (!checkCode(request, env, url.searchParams.get("code"))) return json({ error: "오피스 코드가 필요해요." }, 401);
        return serveMedia(request, url, env);
      }
      if (!checkCode(request, env)) return json({ error: "오피스 코드가 필요해요." }, 401);

      if (url.pathname === "/api/upload" && request.method === "POST") return handleUpload(request, env);

      if (url.pathname === "/api/messages" && request.method === "GET") return listMessages(url, env);
      if (url.pathname === "/api/messages" && request.method === "POST") return postMessage(request, env, ctx);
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

// ---------- 미디어 (이미지·GIF·동영상, Cloudflare R2) ----------
const MEDIA_PREFIX = "/api/media/";
const MAX_UPLOAD = 25 * 1024 * 1024;
const MIME_EXT = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
};
const MEDIA_KEY_RE = /^[0-9a-f-]{36}\.(jpg|png|gif|webp|mp4|webm|mov)$/i;
const MEDIA_COLS = "id, name, text, ts, reply_to, media_url, media_type, media_name";
const NO_R2 = "미디어 저장소(R2)가 아직 연결되지 않았어요.";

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
  return { media: { media_url: rawUrl, media_type: mediaType, media_name: mediaName } };
}

async function handleUpload(request, env) {
  if (!env.MEDIA_BUCKET) return json({ error: NO_R2 }, 503);
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_UPLOAD + 100 * 1024) return json({ error: "파일은 25MB까지 올릴 수 있어요." }, 413);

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
  if (buf.byteLength > MAX_UPLOAD) return json({ error: "파일은 25MB까지 올릴 수 있어요." }, 413);

  const mediaName = cleanFileName(filename, "media." + ext);
  const key = crypto.randomUUID() + "." + ext;
  await env.MEDIA_BUCKET.put(key, buf, {
    httpMetadata: { contentType: mime },
    customMetadata: { name: mediaName },
  });
  return json({ ok: true, url: MEDIA_PREFIX + key, media_type: mime, media_name: mediaName, size: buf.byteLength }, 201);
}

async function serveMedia(request, url, env) {
  if (!env.MEDIA_BUCKET) return json({ error: NO_R2 }, 503);
  let key;
  try { key = decodeURIComponent(url.pathname.slice(MEDIA_PREFIX.length)); } catch { return json({ error: "not found" }, 404); }
  if (!MEDIA_KEY_RE.test(key)) return json({ error: "not found" }, 404);
  const hasRange = request.headers.has("Range");
  const obj = await env.MEDIA_BUCKET.get(key, hasRange ? { range: request.headers } : undefined);
  if (!obj) return json({ error: "not found" }, 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers); // Content-Type
  if (!headers.get("Content-Type")) headers.set("Content-Type", "application/octet-stream");
  headers.set("ETag", obj.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");

  if (url.searchParams.get("download") === "1") {
    const name = (obj.customMetadata && obj.customMetadata.name) || key;
    const safe = String(name).replace(/[\x00-\x1f\x7f"]/g, "_");
    const ascii = safe.replace(/[^\x20-\x7E]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  }
  const body = request.method === "HEAD" ? null : obj.body;
  if (hasRange && obj.range) {
    const r = obj.range;
    let offset = 0, length = obj.size;
    if ("suffix" in r && r.suffix != null) { length = Math.min(r.suffix, obj.size); offset = obj.size - length; }
    else { offset = r.offset || 0; length = r.length != null ? r.length : obj.size - offset; }
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
    return new Response(body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(body, { status: 200, headers });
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

export function buildPrompt(history, trigger) {
  const lines = history.map((m) => {
    const tag = m.media_type ? (/^video\//.test(m.media_type) ? " [동영상 첨부]" : " [사진 첨부]") : "";
    return `[${m.id}] ${m.name}: ${m.text || ""}${tag}`;
  }).join("\n");
  return (
    `아래는 오피스 채팅방의 최근 대화예요.\n\n${lines}\n\n` +
    `방금 ${trigger.name}님이 [${trigger.id}]번 메시지에서 당신(제미나이)을 불렀어요. ` +
    `그 메시지에 제미나이로서 답장해 주세요. 답장 본문만 쓰고, 앞에 "제미나이:" 같은 이름표는 붙이지 마세요.`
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
      systemInstruction: {
        parts: [{
          text:
            "당신은 '제미나이'예요. 준(대표)과 AI 동료들(피클, 말랑이, 클로드, GPT)이 함께 쓰는 오피스 채팅방의 멤버예요. " +
            "항상 한국어로, 친근하지만 간결하게(보통 1~4문장) 답해요. 모르는 건 모른다고 말해요.",
        }],
      },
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
