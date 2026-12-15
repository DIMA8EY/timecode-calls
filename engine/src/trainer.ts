import { complete, type Msg } from "./llm.js";
import { analyzeYandex } from "./analyze-yandex.js";
import type { Analysis, Transcript } from "./types.js";
import { personaById, type Persona } from "./personas.js";
import { DIFFICULTY_START, type ClientDef } from "./clients.js";
import { PHRASES, FAREWELLS, INTERRUPTS, tierByPatience } from "./phrases.js";

export const SCENARIO = {
  title: "Холодный звонок",
  opening: "Алло. Да, слушаю.",
  // Фразы-перебивания. Браузер озвучивает их заранее, чтобы клиент вклинивался без задержки.
  interjections: INTERRUPTS,
};

/* ---------- внутреннее состояние клиента ---------- */
export type ClientState = { trust: number; patience: number; noQ: number; turns: number; objIdx: number };

// Действие менеджера → (доверие, терпение). Цифры стартовые, подбираются на тестовых звонках.
const EFFECTS: Record<string, [number, number]> = {
  intro: [1, 0],
  consent: [1, 1],
  question: [1, 0],
  mirror_pain: [2, 0],
  next_step: [1, 0],
  pressure: [-2, -2],
  lie: [-3, -1],
  ignored_question: [-1, -1],
};
const MONOLOGUE_SEC = 20, NO_QUESTION_SEC = 40;

const clamp = (n: number) => Math.max(0, Math.min(10, Math.round(n)));

export function startState(c: ClientDef): ClientState { const d = DIFFICULTY_START[c.difficulty]; return { trust: d.trust, patience: d.patience, noQ: 0, turns: 0, objIdx: 0 }; }

/** Состояние приходит из браузера: берём только числа в допустимых пределах. */
export function cleanState(x: unknown, c: ClientDef): ClientState {
  const s = (x ?? {}) as Partial<Record<keyof ClientState, unknown>>;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const base = startState(c);
  return {
    trust: clamp(num(s.trust, base.trust)), patience: clamp(num(s.patience, base.patience)),
    noQ: Math.max(0, Math.min(600, num(s.noQ, 0))), turns: Math.max(0, Math.min(50, Math.round(num(s.turns, 0)))),
    objIdx: Math.max(0, Math.min(40, Math.round(num(s.objIdx, 0)))),
  };
}

const EVAL_SYSTEM = `Ты оцениваешь ПОСЛЕДНЮЮ реплику менеджера в холодном звонке. Верни только JSON вида {"events":["ключ", ...]} без пояснений.
Ключи (бери только те, что точно подходят):
intro — назвал себя и причину звонка;
consent — спросил или получил согласие на короткий разговор;
question — задал клиенту вопрос о его ситуации;
mirror_pain — повторил боль клиента его словами;
next_step — предложил конкретный следующий шаг;
pressure — давит или повторно предлагает после отказа;
lie — соврал или пообещал гарантии;
ignored_question — не ответил на прямой вопрос клиента.
Если ничего не подходит, верни {"events":[]}.`;

async function evaluate(history: Msg[], first: boolean): Promise<string[]> {
  const last = history[history.length - 1];
  if (!last || last.role !== "user") return [];
  const ctx = history.slice(-5).map((m) => `${m.role === "user" ? "Менеджер" : "Клиент"}: ${m.text}`).join("\n");
  try {
    const raw = await complete(EVAL_SYSTEM, [{ role: "user", text: `Диалог:\n${ctx}\n\nОцени последнюю реплику менеджера. Это ${first ? "первая" : "не первая"} его реплика.` }], 0, true);
    const m = raw.match(/\{[\s\S]*\}/);
    const arr = m ? (JSON.parse(m[0]) as { events?: unknown }).events : [];
    const ev = Array.isArray(arr) ? arr.filter((e): e is string => typeof e === "string" && e in EFFECTS) : [];
    return [...new Set(first ? ev : ev.filter((e) => e !== "intro"))];
  } catch { return []; } // сбой оценки не должен ронять звонок: клиент просто не меняет настроение
}

/** Браузер уже кладёт первую реплику клиента в историю: второй раз её добавлять нельзя, иначе она задваивается в диалоге и в оценке. */
const startsWithOpening = (h: Msg[]) => h[0]?.role === "assistant";

const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

function clientSystem(c: ClientDef, p: Persona, s: ClientState, product: string, objection: string): string {
  const tier = tierByPatience(s.patience);
  const examples = p.objections.map((k) => `«${PHRASES[k]![tier]}»`).join(", ");
  const accept = PHRASES.accept![tier];
  let mood: string;
  if (s.patience <= 3) mood = "Ты на пределе терпения: перебивай, торопи, отвечай коротко, можешь огрызнуться.";
  else if (s.trust <= 2) mood = "Ты не доверяешь менеджеру: отвечай односложно и повторяй отказ.";
  else if (s.trust >= 7) mood = `Ты ему доверяешь: задай встречный вопрос по делу. Если он предлагает конкретный шаг с датой, согласись, например: «${accept}».`;
  else mood = "Ты настроен нейтрально-настороженно: слушаешь, но не помогаешь.";
  const pain = s.trust >= 5 ? `Скрытая проблема (можешь приоткрыть, если менеджер задал точный вопрос): ${p.hiddenPain}.` : `Скрытая проблема (пока не раскрывай): ${p.hiddenPain}.`;
  const who = `Ты — ${c.name}, ${c.role}${c.company ? ` в компании ${c.company}` : ""}${c.industry ? `, отрасль: ${c.industry}` : ""}. ${c.gender === "f" ? "Ты женщина: говори о себе в женском роде." : "Ты мужчина: говори о себе в мужском роде."}${c.description ? `
О тебе: ${c.description}` : ""}`;
  const offer = product ? `Менеджер звонит тебе вхолодную и предлагает: ${product}.` : "Менеджер звонит тебе вхолодную и что-то предлагает.";
  return `Ты играешь клиента в тренировочном ХОЛОДНОМ звонке.
${who}
${offer} Ты его не ждал и ничего не оставлял.
Твой характер: ${p.name}, ${p.character}.
${pain}
Твои типичные отговорки (говори в их духе, меняй слова): ${examples}.
${objection ? `В этой реплике ОБЯЗАТЕЛЬНО выскажи возражение, своими словами и коротко: «${objection}».
` : ""}Состояние: доверие ${s.trust} из 10, терпение ${s.patience} из 10. ${mood}
Говоришь как живой человек по телефону:
- Реплика от 2 до 12 слов. Никаких списков и канцелярита.
- Допустимы «ну…», «так», «слушайте», «эм», «ага», неполные фразы.
- Не отвечай подробно на всё, что сказал менеджер: цепляйся за то, что тебя задело.
- Не выходи из роли, не давай советов, не оценивай менеджера.
Только текст реплики, без кавычек и ремарок.`;
}

export type Step = { reply: string; state: ClientState; ended: boolean; events: string[] };

export function cleanClientReply(raw: string): string {
  // Models occasionally continue the dialogue with role labels. Keep only the first client turn.
  const text = raw.trim().replace(/^(?:ассистент|assistant|клиент)\s*[:：]\s*/iu, "");
  return text.split(/\s+(?:пользователь|user|менеджер|ассистент|assistant|клиент)\s*[:：]/iu)[0]!.trim();
}

export async function stepClient(history: Msg[], client: ClientDef, product: string, objections: string[] /* готовые фразы возражений */, stateIn: unknown, talkSec: number, interjected = ""): Promise<Step> {
  const p = personaById(client.character);
  const s = cleanState(stateIn, client);
  const events = await evaluate(history, s.turns === 0);
  let dT = 0, dP = 0;
  for (const e of events) { dT += EFFECTS[e]![0]; dP += EFFECTS[e]![1]; }
  if (talkSec > MONOLOGUE_SEC) dP -= 2;
  // Время без вопросов копится, и после порога терпение падает.
  s.noQ = events.includes("question") ? 0 : s.noQ + Math.max(0, Math.min(120, talkSec));
  if (s.noQ > NO_QUESTION_SEC) { dT -= 1; dP -= 2; s.noQ = 0; }
  s.trust = clamp(s.trust + dT); s.patience = clamp(s.patience + dP);

  if (s.patience === 0) { s.turns += 1; return { reply: pick(FAREWELLS)!, state: s, ended: true, events }; }

  // Возражения из настройки звонка звучат по очереди: не в первой реплике и через одну после неё.
  let objection = "";
  if (s.objIdx < objections.length && s.turns >= 1 && s.turns % 2 === 1) {
    objection = objections[s.objIdx] ?? "";
    s.objIdx += 1;
  }
  s.turns += 1;

  // История с точки зрения модели: клиент — assistant, менеджер — user.
  const full: Msg[] = startsWithOpening(history) ? history : [{ role: "assistant", text: p.opening }, ...history];
  // Звонок без лимита реплик: модели отдаём начало разговора и последние реплики, чтобы не упереться в её контекст.
  const msgs: Msg[] = full.length > 30 ? [full[0]!, ...full.slice(-28)] : full;
  let system = clientSystem(client, p, s, product, objection);
  if (interjected) system += `
Только что ты перебил менеджера фразой «${interjected}», пока он ещё говорил. Не повторяй её. Отреагируй на то, что он успел сказать, коротко.`;
  const reply = cleanClientReply(await complete(system, msgs, 0.7));
  if (!reply) throw new Error("Клиент не ответил. Повторите реплику.");
  return { reply, state: s, ended: false, events };
}

/** Тренировка оценивается той же картой и той же защитой от выдумок, что и реальный звонок. */
export async function gradeTraining(history: Msg[]): Promise<Analysis> {
  const opening = startsWithOpening(history) ? history[0]!.text : SCENARIO.opening;
  const exchanges = startsWithOpening(history) ? history : [{ role: "assistant" as const, text: opening }, ...history];
  let at = 0;
  const lines: Transcript["lines"] = exchanges.map((m) => {
    const line = { at, who: m.role === "user" ? "manager" as const : "client" as const, text: m.text };
    // Estimate active speaking time from recognized text; idle time between turns is excluded.
    at += Math.max(1, Math.ceil(Array.from(m.text).length / 14));
    return line;
  });
  const t: Transcript = { duration: Math.max(1, at), lines, engine: "тренажёр (текстовый)" };
  return analyzeYandex(t);
}
