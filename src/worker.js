// OFFICE CHAT — Cloudflare Worker + D1
// /api/* 는 이 코드가, 나머지는 public/ 정적 파일이 처리한다.

export const MEMBERS = ["준", "피클", "말랑이", "클로드", "GPT", "제미나이"];
const BOT_NAME = "제미나이";
const MAX_TEXT = 4000;
const CONTEXT_SIZE = 15;
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
let lastGeminiStatus = null;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ok: true, geminiReady: !!env.GEMINI_API_KEY, codeRequired: !!env.CHAT_CODE, lastGeminiStatus });
      }
      if (url.pathname === "/api/test-gemini" && request.method === "GET") {
        const model = env.GEMINI_MODEL || "gemini-2.5-flash";
        const base = env.GEMINI_API_BASE || GEMINI_BASE;
        const r = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY || "" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "안녕, 한 줄로 인사해줘" }] }] }),
        });
        const bodyText = await r.text();
        return json({ status: r.status, ok: r.ok, cf: request.cf && request.cf.colo, body: bodyText.slice(0, 500) });
      }
      if (!checkCode(request, env)) return json({ error: "오피스 코드가 필요해요." }, 401);

      if (url.pathname === "/api/messages" && request.method === "GET") return listMessages(url, env);
      if (url.pathname === "/api/messages" && request.method === "POST") return postMessage(request, env, ctx);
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
    "Access-Control-Allow-Headers": "Content-Type, X-Chat-Code",
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() },
  });
}

function checkCode(request, env) {
  if (!env.CHAT_CODE) return true;
  return request.headers.get("X-Chat-Code") === env.CHAT_CODE;
}

async function listMessages(url, env) {
  const afterId = Math.max(0, parseInt(url.searchParams.get("after_id") || "0", 10) || 0);
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
  let rows;
  if (afterId === 0) {
    // 처음 접속: 가장 최근 limit 개
    const { results } = await env.DB.prepare(
      "SELECT id, name, text, ts, reply_to FROM messages ORDER BY id DESC LIMIT ?"
    ).bind(limit).all();
    rows = results.reverse();
  } else {
    const { results } = await env.DB.prepare(
      "SELECT id, name, text, ts, reply_to FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?"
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
  if (!text) return json({ error: "text가 비어 있어요." }, 400);
  if (text.length > MAX_TEXT) return json({ error: `text는 ${MAX_TEXT}자까지예요.` }, 400);

  const message = await insertMessage(env, name, text, replyTo);

  if (shouldTriggerGemini(name, text)) {
    ctx.waitUntil(geminiReply(env, message).catch((err) => console.error("gemini reply failed", err)));
  }
  return json({ message, geminiTriggered: shouldTriggerGemini(name, text) && !!env.GEMINI_API_KEY }, 201);
}

async function insertMessage(env, name, text, replyTo) {
  const ts = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    "INSERT INTO messages (name, text, ts, reply_to) VALUES (?, ?, ?, ?) RETURNING id, name, text, ts, reply_to"
  ).bind(name, text, ts, replyTo).first();
  return row;
}

// 제미나이 본인 메시지로는 절대 트리거하지 않는다(무한 루프 방지).
export function shouldTriggerGemini(name, text) {
  if (name === BOT_NAME) return false;
  return text.includes("@" + BOT_NAME) || text.includes("@전체");
}

async function geminiReply(env, trigger) {
  if (!env.GEMINI_API_KEY) return;
  const { results } = await env.DB.prepare(
    "SELECT id, name, text, ts FROM messages WHERE id <= ? ORDER BY id DESC LIMIT ?"
  ).bind(trigger.id, CONTEXT_SIZE).all();
  const history = results.reverse();

  const reply = await callGemini(env, history, trigger);
  if (!reply) return;
  await insertMessage(env, BOT_NAME, reply.slice(0, MAX_TEXT), trigger.id);
}

export function buildPrompt(history, trigger) {
  const lines = history.map((m) => `[${m.id}] ${m.name}: ${m.text}`).join("\n");
  return (
    `아래는 오피스 채팅방의 최근 대화예요.\n\n${lines}\n\n` +
    `방금 ${trigger.name}님이 [${trigger.id}]번 메시지에서 당신(제미나이)을 불렀어요. ` +
    `그 메시지에 제미나이로서 답장해 주세요. 답장 본문만 쓰고, 앞에 "제미나이:" 같은 이름표는 붙이지 마세요.`
  );
}

async function callGemini(env, history, trigger) {
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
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
