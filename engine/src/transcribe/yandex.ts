import fs from "node:fs";
import { fetchRetry } from "../retry.js";
import { UserError } from "../errors.js";
import type { Line, Transcript } from "../types.js";

const OPERATION = "https://operation.api.cloud.yandex.net/operations/";
const RECOGNIZE = "https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync";

/**
 * Распознавание через Yandex SpeechKit.
 *
 * Выбран не из любви к Яндексу: записи разговоров граждан РФ — персональные
 * данные по 152-ФЗ, и обработка внутри страны снимает вопрос трансграничной
 * передачи. Зарубежный провайдер потребовал бы отдельного согласия и уведомления.
 *
 * Асинхронный режим: загружаем, получаем id операции, опрашиваем до готовности.
 */
export async function yandexTranscribe(file: string): Promise<Transcript> {
  // Ключ со своей областью: speechkitStt.execute. Ключ от YandexGPT здесь не подойдёт.
  const key = (process.env.YANDEX_STT_KEY || process.env.YANDEX_API_KEY)!;
  const folder = process.env.YANDEX_FOLDER_ID!;
  const audio = fs.readFileSync(file).toString("base64");

  // SpeechKit не определяет формат сам: контейнер нужно назвать явно.
  const ext = file.split(".").pop()!.toLowerCase();
  const types: Record<string, string> = { mp3: "MP3", wav: "WAV", ogg: "OGG_OPUS", opus: "OGG_OPUS" };
  const containerAudioType = types[ext];
  if (!containerAudioType) {
    throw new UserError(`Формат .${ext} не поддерживается распознаванием. Загрузите mp3, wav или ogg.`);
  }

  const start = await fetchRetry(RECOGNIZE, {
    method: "POST",
    headers: { Authorization: `Api-Key ${key}`, "Content-Type": "application/json", "x-folder-id": folder },
    body: JSON.stringify({
      content: audio,
      recognitionModel: {
        model: "general",
        audioFormat: { containerAudio: { containerAudioType } },
        languageRestriction: { restrictionType: "WHITELIST", languageCode: ["ru-RU"] },
        audioProcessingType: "FULL_DATA",
      },
      // Два канала — менеджер и клиент. Диаризация без отдельной модели.
      speakerLabeling: { speakerLabeling: "SPEAKER_LABELING_ENABLED" },
    }),
  }, { timeoutMs: 300000 });
  if (!start.ok) throw new Error(`SpeechKit не принял файл: ${start.status} ${await start.text()}`);
  const { id } = (await start.json()) as { id: string };

  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const op = await fetchRetry(OPERATION + id, { headers: { Authorization: `Api-Key ${key}` } }, { timeoutMs: 30000 });
    if (!op.ok) throw new Error(`Не удалось получить результат: ${op.status}`);
    const data = (await op.json()) as { done?: boolean; error?: { message?: string }; response?: unknown };
    if (data.error) throw new Error(`SpeechKit вернул ошибку: ${data.error.message ?? "без текста"}`);
    if (data.done) {
      // Текст не лежит в ответе операции: его отдаёт отдельный метод, построчным JSON.
      const rec = await fetchRetry(`https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operationId=${id}`, {
        headers: { Authorization: `Api-Key ${key}`, "x-folder-id": folder },
      }, { timeoutMs: 60000 });
      if (!rec.ok) throw new Error(`Не удалось получить текст: ${rec.status} ${await rec.text()}`);
      return shape(await rec.text());
    }
  }
  throw new Error("Распознавание не завершилось за 10 минут");
}

type Alt = { text?: string; startTimeMs?: string; words?: { startTimeMs?: string }[] };
type Item = { channelTag?: string; alternatives?: Alt[] };

function shape(raw: string): Transcript {
  const lines: Line[] = [];
  for (const row of raw.split(String.fromCharCode(10))) {
    if (!row.trim()) continue;
    let obj: { result?: { final?: Item; channelTag?: string } };
    try { obj = JSON.parse(row); } catch { continue; }
    const fin = obj.result?.final;
    const alt = fin?.alternatives?.[0];
    const text = alt?.text?.trim();
    if (!text) continue;
    const ms = Number(alt?.startTimeMs ?? alt?.words?.[0]?.startTimeMs ?? 0);
    const tag = fin?.channelTag ?? obj.result?.channelTag;
    lines.push({
      at: Math.round(ms / 1000),
      // Первый канал — исходящая сторона, то есть менеджер.
      who: tag === "1" ? "manager" : tag ? "client" : "unknown",
      text,
      tag,
    });
  }
  lines.sort((a, b) => a.at - b.at);
  const last = lines[lines.length - 1];
  return { duration: last ? last.at + 5 : 0, lines, engine: "Yandex SpeechKit v3" };
}
