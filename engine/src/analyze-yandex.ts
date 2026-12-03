import { fetchRetry } from "./retry.js";
import { RUBRIC } from "./rubric.js";
import { guard } from "./guard.js";
import { score, lossMoment, assertComplete } from "./score.js";
import type { Analysis, Transcript } from "./types.js";

const URL = "https://llm.api.cloud.yandex.net/foundationModels/v1/completion";

const SYSTEM = `Ты разбираешь расшифровку телефонного разговора менеджера с клиентом по фиксированной оценочной карте.

Жёсткие правила:
1. Оценивай ТОЛЬКО пункты из карты. Свои критерии не добавляй.
2. На каждый пункт карты — ровно один объект в ответе.
3. Для вердиктов ok и warn приводи дословную цитату из слов менеджера. Цитата может идти через соседние сегменты одной реплики, но не через реплику другого говорящего. Вывод без подтверждения будет снят.
4. Вердикт bad — когда нужного в разговоре не прозвучало. Тогда quote — пустая строка, at — null. Не ставь фиктивный таймкод 0 для отсутствующего действия.
5. Вердикт na — когда по записи судить нельзя: обрыв, шум, тема не возникла.
6. Ничего не додумывай о клиенте и сделке сверх сказанного вслух.
7. why — одна короткая фраза, без оценок личности менеджера.
8. better — только для вердиктов bad и warn: одна готовая живая фраза, которую менеджер мог бы сказать вместо сделанного, до 25 слов, без кавычек. Для ok и na — пустая строка.

Ответ — только JSON, без пояснений и без разметки. Для отсутствующего действия at=null; для цитаты укажи примерное время её начала:
{"findings":[{"code":"A1","verdict":"bad","quote":"","at":null,"why":"...","better":"..."}]}`;

/**
 * Вытаскивает JSON из ответа модели.
 *
 * YandexGPT регулярно оборачивает ответ в ```json ... ``` или добавляет
 * фразу до и после, даже когда просишь этого не делать. Поэтому парсер
 * терпимый: снимает ограждение и берёт первый сбалансированный объект.
 */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? text).trim();

  const start = body.indexOf("{");
  if (start < 0) throw new Error("Модель вернула ответ без JSON");

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(body.slice(start, i + 1));
    }
  }
  throw new Error("JSON в ответе модели не закрыт — вероятно, ответ обрезан по лимиту токенов");
}

function asPrompt(t: Transcript): string {
  const card = RUBRIC.map((c) => `${c.code} [${c.block}] ${c.title} — ищем: ${c.looksFor}`).join("\n");
  const body = t.lines
    .map((l) => `[${l.at}] ${l.who === "manager" ? "Менеджер" : l.who === "client" ? "Клиент" : "?"}: ${l.text}`)
    .join("\n");
  return `Оценочная карта:\n${card}\n\nРасшифровка (в скобках — секунда):\n${body}\n\nДлительность: ${t.duration} с.`;
}

type YaResponse = {
  result?: { alternatives?: { message?: { text?: string }; status?: string }[] };
  error?: { message?: string };
  message?: string;
};

/**
 * Разбор через YandexGPT.
 *
 * Модель только расставляет вердикты. Цитаты проверяет guard, оценку считает
 * score — поэтому более слабая модель не портит число, она лишь даёт больше
 * снятых выводов, и это видно в отчёте.
 */
export async function analyzeYandex(t: Transcript): Promise<Analysis> {
  if (t.lines.length === 0) throw new Error("Расшифровка пустая — разбирать нечего");

  const key = process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY;
  const folder = process.env.YANDEX_FOLDER_ID;
  if (!key) throw new Error("Нет YANDEX_GPT_KEY — ключа с областью yc.ai.languageModels.execute");
  if (!folder) throw new Error("Нет YANDEX_FOLDER_ID — ID каталога нужен в каждом запросе");

  const model = process.env.YANDEX_GPT_MODEL || "yandexgpt";
  const modelUri = `gpt://${folder}/${model}/latest`;

  const prompt = asPrompt(t) + `\n\nКРИТИЧНО: верни ровно ${RUBRIC.length} объектов findings — по одному на каждый код оценочной карты. Пустой массив недопустим.`;
  let raw: unknown[] = [];
  let lastError: unknown = null;
  // Иногда YandexGPT отвечает пустым findings при длинной расшифровке. Повторяем
  // только этот неуспешный этап, не распознавая аудио заново и не списывая STT повторно.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchRetry(URL, {
        method: "POST",
        headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json", "x-folder-id": folder },
        body: JSON.stringify({
          modelUri,
          completionOptions: { stream: false, temperature: 0, maxTokens: "8000" },
          messages: [
            { role: "system", text: SYSTEM },
            { role: "user", text: prompt },
          ],
        }),
      }, { timeoutMs: 180000 });
      const data = (await res.json()) as YaResponse;
      if (!res.ok) {
        const why = data.error?.message || data.message || `код ${res.status}`;
        if (res.status === 401 || res.status === 403) {
          throw new Error(`YandexGPT отклонил ключ (${why}). Проверьте область действия ключа yc.ai.languageModels.execute и роль ai.languageModels.user.`);
        }
        throw new Error(`YandexGPT вернул ошибку: ${why}`);
      }
      const text = data.result?.alternatives?.[0]?.message?.text;
      if (!text) throw new Error("YandexGPT вернул пустой ответ");
      const parsed = extractJson(text) as { findings?: unknown[] };
      raw = Array.isArray(parsed.findings) ? parsed.findings : [];
      if (raw.length > 0) break;
      throw new Error("Модель не вернула ни одного вывода");
    } catch (e) {
      lastError = e;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }
  if (raw.length === 0) throw lastError instanceof Error ? lastError : new Error("Модель не вернула ни одного вывода");

  const { findings, rejected } = guard(raw, t);
  const scored = score(findings);
  assertComplete(scored);
  return { transcript: t, findings, scored, lossAt: lossMoment(findings, t), rejected, model: `YandexGPT (${model})` };
}
