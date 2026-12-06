import { fetchRetry } from "./retry.js";

export type Msg = { role: "user" | "assistant"; text: string };

const YA_URL = "https://llm.api.cloud.yandex.net/foundationModels/v1/completion";

export function llmName(): "yandex" | null {
  if ((process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY) && process.env.YANDEX_FOLDER_ID) return "yandex";
  return null;
}

/** Один вызов модели: тот же выбор провайдера, что и у разбора звонка. */
export async function complete(system: string, messages: Msg[], temperature = 0.7, fast = false): Promise<string> {
  return completeWithLimit(system, messages, temperature, fast, 400);
}

/** Изолированный лимит токенов для структурированных академических оценок; обычный анализ не меняется. */
export async function completeWithLimit(system: string, messages: Msg[], temperature = 0.7, fast = false, maxTokens = 400): Promise<string> {
  const which = llmName();
  if (which === "yandex") {
    const key = (process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY)!;
    const folder = process.env.YANDEX_FOLDER_ID!;
    const model = fast ? process.env.YANDEX_GPT_FAST_MODEL || "yandexgpt-lite" : process.env.YANDEX_GPT_MODEL || "yandexgpt";
    const res = await fetchRetry(YA_URL, {
      method: "POST",
      headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json", "x-folder-id": folder },
      body: JSON.stringify({
        modelUri: `gpt://${folder}/${model}/latest`,
        completionOptions: { stream: false, temperature, maxTokens: String(Math.max(100, Math.min(8000, Math.trunc(maxTokens)))) },
        messages: [{ role: "system", text: system }, ...messages],
      }),
    }, { timeoutMs: 30000 });
    const data = (await res.json()) as { result?: { alternatives?: { message?: { text?: string } }[] }; error?: { message?: string } };
    if (!res.ok) throw new Error(`YandexGPT: ${data.error?.message ?? res.status}`);
    return data.result?.alternatives?.[0]?.message?.text?.trim() ?? "";
  }
  throw new Error("Нет ключа модели: задайте YANDEX_GPT_KEY и YANDEX_FOLDER_ID");
}

/** Оценивание заданий Академии требует структурированного JSON; оставляем остальные LLM-вызовы без изменений. */
export async function completeStructuredJson(system: string, messages: Msg[], schema: Record<string, unknown>, modelName?: string, maxTokens = 2500): Promise<string> {
  const key = process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY;
  const folder = process.env.YANDEX_FOLDER_ID;
  if (!key || !folder) throw new Error("Нет ключа модели: задайте YANDEX_GPT_KEY и YANDEX_FOLDER_ID");
  const model = modelName || process.env.YANDEX_GPT_MODEL || "yandexgpt";
  // The legacy model alias needs an explicit latest revision in the Chat Completions URI.
  const modelPath = model === "yandexgpt" ? "yandexgpt/latest" : model;
  const response = await fetchRetry("https://ai.api.cloud.yandex.net/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json", "OpenAI-Project": folder },
    body: JSON.stringify({
      model: `gpt://${folder}/${modelPath}`,
      messages: [{ role: "system", content: system }, ...messages.map((message) => ({ role: message.role, content: message.text }))],
      max_tokens: Math.max(100, Math.min(8000, Math.trunc(maxTokens))),
      temperature: 0.1,
      stream: false,
      response_format: { type: "json_schema", json_schema: { name: "academy_assignment_grade", description: "Проверяемая оценка учебного задания Timecode Academy", strict: true, schema } },
    }),
  }, { timeoutMs: 30000 });
  const data = await response.json() as { choices?: { message?: { content?: string; refusal?: string } }[]; error?: { message?: string } };
  if (!response.ok) throw new Error(`YandexGPT: ${data.error?.message ?? response.status}`);
  const choice = data.choices?.[0]?.message;
  if (choice?.refusal) throw new Error("Модель не смогла проверить этот ответ");
  if (typeof choice?.content !== "string" || !choice.content.trim()) throw new Error("Модель не вернула результат проверки");
  return choice.content.trim();
}
