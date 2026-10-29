import { complete } from "./llm.js";
import type { Transcript } from "./types.js";

/** Чем закончилась попытка дозвона. Звонок без разговора с человеком, который решает, в статистику не идёт. */
export const NO_CONTACT_REASONS: Record<string, string> = {
  secretary: "Секретарь не пропустил к ЛПР",
  voicemail: "Автоответчик или голосовая почта",
  wrong_number: "Ошибся номером или не тот человек",
  no_answer: "Не взяли трубку или сразу сбросили",
};

const SYSTEM = `Ты определяешь, состоялся ли в записи холодного звонка разговор с человеком, который принимает решение (ЛПР).
Ответь только JSON: {"outcome":"talk"} или {"outcome":"no_contact","reason":"secretary|voicemail|wrong_number|no_answer"}.
no_contact ставь ТОЛЬКО если менеджер так и не поговорил по существу с тем, кто решает:
- secretary: говорил секретарь или ассистент, к руководителю не соединили;
- voicemail: автоответчик, голосовая почта, IVR;
- wrong_number: не тот номер или человек не имеет отношения к теме и не может помочь;
- no_answer: трубку сразу бросили или никто не говорил.
Если собеседник выслушал предложение, задавал вопросы, возражал по существу или договаривался о шаге, это talk, даже если он отказался.
Если сомневаешься, ставь talk.`;

export type Outcome = { kind: "talk" } | { kind: "no_contact"; reason: string };

export async function classifyOutcome(t: Transcript): Promise<Outcome> {
  const text = t.lines.map((l) => `${l.who === "manager" ? "Менеджер" : l.who === "client" ? "Собеседник" : "?"}: ${l.text}`).join("\n").slice(0, 6000);
  if (!text.trim()) return { kind: "talk" };
  try {
    const raw = await complete(SYSTEM, [{ role: "user", text: `Расшифровка:\n${text}` }], 0, true);
    const m = raw.match(/\{[\s\S]*\}/);
    const j = m ? (JSON.parse(m[0]) as { outcome?: unknown; reason?: unknown }) : {};
    if (j.outcome === "no_contact" && typeof j.reason === "string" && j.reason in NO_CONTACT_REASONS) return { kind: "no_contact", reason: j.reason };
  } catch { /* сбой определения не должен ронять разбор: считаем звонок разговором */ }
  return { kind: "talk" };
}
