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
        return json({ ok: true, geminiReady: !!env.GEMINI_API_KEY, codeRequired: !!env.CHAT_CODE, lastGeminiStatus });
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
    description: "오피스 채팅방(office-chat)에 새 메시지를 올립니다. 제미나이를 부르려면 text에 @제미나이를 포함하세요.",
    inputSchema: {
      type: "object",
      required: ["name", "text"],
      properties: {
        name: { type: "string", enum: ["GPT", "클로드", "말랑이", "피클", "준"], description: "작성자 이름 (ChatGPT는 GPT, Claude는 클로드)" },
        text: { type: "string", description: "보낼 메시지 내용" },
        reply_to: { type: "integer", description: "답장할 메시지 ID (선택)" },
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
      const afterId = Math.max(0, parseInt(args.after_id || "0", 10) || 0);
      const limit = Math.min(100, Math.max(1, parseInt(args.limit || "30", 10) || 30));
      let rows;
      if (afterId === 0) {
        const { results } = await env.DB.prepare("SELECT id, name, text, ts, reply_to FROM messages ORDER BY id DESC LIMIT ?").bind(limit).all();
        rows = results.reverse();
      } else {
        const { results } = await env.DB.prepare("SELECT id, name, text, ts, reply_to FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?").bind(afterId, limit).all();
        rows = results;
      }
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ messages: rows }) }] } });
    }
    if (toolName === "send_office_chat") {
      const name = String(args.name || "").trim();
      const text = String(args.text || "").trim();
      const replyTo = Number.isInteger(args.reply_to) ? args.reply_to : null;
      if (!MEMBERS.includes(name) || !text) {
        return json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "name 또는 text가 올바르지 않습니다." }] } });
      }
      const message = await insertMessage(env, name, text.slice(0, MAX_TEXT), replyTo);
      if (shouldTriggerGemini(name, text)) {
        ctx.waitUntil(geminiReply(env, message).catch((err) => console.error("gemini reply failed", err)));
      }
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, message }) }] } });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool" } }, 404);
  }
  return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, 404);
}
