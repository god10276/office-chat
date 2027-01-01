// 한 줄 발주 · 상단 진행바 상태. 활성 발주 1건만 D1 settings 의 active_order 키에 JSON 으로 둔다.
// 이 파일은 상태만 기록한다. 발행·제출·결제 같은 외부 작업은 하지 않고, '승인'은 준만 바꿀 수 있다.

const KEY = "active_order";
const STAGES = ["fact", "draft", "media", "review", "approve"];
const STATES = ["todo", "doing", "done"];
const KINDS = { "블로그": "blog", "릴스": "reels", "캠페인": "campaign" };
const KIND_IDS = ["blog", "reels", "campaign", "etc"];
const ORDER_WRITERS = ["준", "피클"];
const APPROVER = "준";

const fail = (status, error) => ({ status, body: { error } });
const clean = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);

// "[발주] 종류 · 주제 · 마감" → { kind, title, due, source }, 발주가 아니면 null.
// 주제 안에 가운뎃점이 있어도 되도록 첫 칸은 종류, 마지막 칸은 마감으로 본다.
export function parseOrderLine(text) {
  const line = String(text || "").trim().split("\n")[0];
  const m = /^\[발주\]\s*(.+)$/.exec(line);
  if (!m) return null;
  const parts = m[1].split(/\s*[·ㆍ・•]\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const due = parts.length > 2 ? parts.pop() : "";
  return { kind: KINDS[parts[0]] || "etc", title: parts.slice(1).join(" · "), due, source: line };
}

let tableReady = false;
async function load(env) {
  if (!tableReady) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
    tableReady = true;
  }
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(KEY).first();
  const raw = row ? row.value : null;
  let order = null;
  try { order = raw && JSON.parse(raw); } catch { /* 깨진 값은 발주 없음으로 본다 */ }
  return { raw, order: order && !order.archived ? order : null };
}

// 읽은 뒤 다른 요청이 먼저 바꿨으면 덮어쓰지 않고 false.
async function save(env, order, prevRaw) {
  const res = await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value = ?`
  ).bind(KEY, JSON.stringify(order), prevRaw).run();
  return res.meta.changes > 0;
}

function newOrder(src) {
  return {
    id: crypto.randomUUID(),
    kind: KIND_IDS.includes(src.kind) ? src.kind : KINDS[src.kind] || "etc",
    title: clean(src.title, 120),
    due: clean(src.due, 40),
    source: clean(src.source, 300),
    stages: Object.fromEntries(STAGES.map((s) => [s, "todo"])),
    owner: "",
    link: "",
    updated_at: Math.floor(Date.now() / 1000),
    archived: false,
  };
}

// 채팅의 [발주] 한 줄. 준·피클이 쓴 것만 인식하고, 진행 중이던 발주는 새 발주로 바뀐다.
export async function orderFromMessage(env, name, text) {
  const parsed = ORDER_WRITERS.includes(name) ? parseOrderLine(text) : null;
  if (!parsed) return;
  const order = newOrder(parsed);
  for (let i = 0; i < 3; i++) {
    if (await save(env, order, (await load(env)).raw)) return;
  }
  throw new Error("active_order 저장 충돌");
}

export async function getOrder(env) {
  return { status: 200, body: { order: (await load(env)).order } };
}

// id 없이 title 이 오면 생성, id 가 오면 그 발주를 갱신·완료한다.
export async function updateOrder(env, body) {
  if (!body || typeof body !== "object") return fail(400, "JSON 본문이 필요해요.");
  const name = String(body.name || "").trim();
  if (!ORDER_WRITERS.includes(name)) return fail(403, "발주는 " + ORDER_WRITERS.join("·") + "만 바꿀 수 있어요. (name 필요)");

  const { raw, order: current } = await load(env);
  let next;
  if (body.id) {
    if (!current || current.id !== body.id) return fail(409, "진행 중인 발주가 아니에요. GET /api/order 로 다시 확인해 주세요.");
    next = { ...current, stages: { ...current.stages } };
    if (body.title !== undefined) next.title = clean(body.title, 120);
    if (body.due !== undefined) next.due = clean(body.due, 40);
  } else {
    if (current && body.replace !== true) return fail(409, "이미 진행 중인 발주가 있어요. 바꾸려면 replace: true 를 넣어 주세요.");
    next = newOrder(body);
  }
  if (!next.title) return fail(400, "title(발주명)이 필요해요.");

  if (body.stages !== undefined) {
    if (!body.stages || typeof body.stages !== "object") return fail(400, "stages 형식이 올바르지 않아요.");
    for (const [stage, state] of Object.entries(body.stages)) {
      if (!STAGES.includes(stage) || !STATES.includes(state)) {
        return fail(400, `stages 는 ${STAGES.join("·")} 에 ${STATES.join("·")} 만 쓸 수 있어요.`);
      }
      if (next.stages[stage] === state) continue;
      if (stage === "approve" && name !== APPROVER) return fail(403, "승인 단계는 준만 바꿀 수 있어요.");
      next.stages[stage] = state;
      next.owner = ""; // 단계가 바뀌면 이전 담당 표시는 지우고 단계별 기본 담당으로 돌아간다
    }
    if (next.stages.approve === "done" && STAGES.some((s) => next.stages[s] !== "done")) {
      return fail(409, "앞 단계가 모두 끝나야 승인할 수 있어요.");
    }
  }
  if (body.owner !== undefined) next.owner = clean(body.owner, 40);
  if (body.link !== undefined) {
    const link = String(body.link || "").trim();
    if (link && (link.length > 1000 || !/^https?:\/\/\S+$/i.test(link))) return fail(400, "link 는 http(s):// 주소여야 해요.");
    next.link = link;
  }
  if (body.archived === true) {
    if (next.stages.approve !== "done" && name !== APPROVER) return fail(403, "승인 전 발주는 준만 닫을 수 있어요.");
    next.archived = true;
  }
  next.updated_at = Math.floor(Date.now() / 1000);

  if (!(await save(env, next, raw))) return fail(409, "방금 다른 곳에서 발주가 바뀌었어요. 다시 시도해 주세요.");
  return { status: body.id ? 200 : 201, body: { order: next.archived ? null : next } };
}
