import Anthropic from "@anthropic-ai/sdk";
import { fetchRetry } from "./retry.js";

export type Msg = { role: "user" | "assistant"; text: string };

const YA_URL = "https://llm.api.cloud.yandex.net/foundationModels/v1/completion";

export function llmName(): "claude" | "yandex" | null {
  if (process.env.ANTHROPIC_API_KEY) return "claude";
  if ((process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY) && process.env.YANDEX_FOLDER_ID) return "yandex";
  return null;
}

/** Один вызов модели: тот же выбор провайдера, что и у разбора звонка. */
export async function complete(system: string, messages: Msg[], temperature = 0.7, fast = false): Promise<string> {
  const which = llmName();
  if (which === "claude") {
    const res = await new Anthropic().messages.create({
      model: fast ? "claude-haiku-5-5" : "claude-opus-5-5",
      max_tokens: 600,
      system,
      messages: messages.map((m) => ({ role: m.role, content: m.text })),
    });
    const b = res.content.find((x) => x.type === "text");
    return b && b.type === "text" ? b.text.trim() : "";
  }
  if (which === "yandex") {
    const key = (process.env.YANDEX_GPT_KEY || process.env.YANDEX_API_KEY)!;
    const folder = process.env.YANDEX_FOLDER_ID!;
    const model = fast ? process.env.YANDEX_GPT_FAST_MODEL || "yandexgpt-lite" : process.env.YANDEX_GPT_MODEL || "yandexgpt";
    const res = await fetchRetry(YA_URL, {
      method: "POST",
      headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json", "x-folder-id": folder },
      body: JSON.stringify({
        modelUri: `gpt://${folder}/${model}/latest`,
        completionOptions: { stream: false, temperature, maxTokens: "400" },
        messages: [{ role: "system", text: system }, ...messages],
      }),
    }, { timeoutMs: 30000 });
    const data = (await res.json()) as { result?: { alternatives?: { message?: { text?: string } }[] }; error?: { message?: string } };
    if (!res.ok) throw new Error(`YandexGPT: ${data.error?.message ?? res.status}`);
    return data.result?.alternatives?.[0]?.message?.text?.trim() ?? "";
  }
  throw new Error("Нет ключа модели: задайте YANDEX_GPT_KEY + YANDEX_FOLDER_ID или ANTHROPIC_API_KEY");
}
