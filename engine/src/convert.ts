import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { UserError } from "./errors.js";

/** Форматы, которые SpeechKit принимает как есть. */
export const NATIVE_EXT = new Set(["mp3", "wav", "ogg", "opus"]);
/** Форматы, которые мы переводим в mp3 через ffmpeg: телефоны и диктофоны пишут именно так. */
export const CONVERTIBLE_EXT = new Set(["amr", "awb", "m4a", "aac", "3gp", "wma", "flac", "mp4", "webm", "mka", "caf"]);

/** Путь к ffmpeg: FFMPEG_PATH из окружения или встроенный бинарник пакета ffmpeg-static. Нет ни того ни другого — null. */
export function ffmpegPath(): string | null {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { return (createRequire(import.meta.url)("ffmpeg-static") as string | null) || null; } catch { return null; }
}

export const canConvert = () => ffmpegPath() !== null;

/** Reads the container duration before sending audio to paid recognition. */
export function probeDuration(src: string): Promise<number> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new UserError("Не удалось проверить длительность файла: ffmpeg не установлен."));
  return new Promise((ok, fail) => execFile(bin, ["-hide_banner", "-i", src], { timeout: 30_000, windowsHide: true }, (_err, _out, stderr) => {
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr));
    if (!m) return fail(new UserError("Не удалось определить длительность аудио. Проверьте файл и попробуйте снова."));
    ok(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  }));
}

/** Переводит запись в mp3. Каналы сохраняются: по двум каналам распознавание отделяет менеджера от клиента. */
export function toMp3(src: string, dest: string): Promise<void> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new UserError("Этот формат на сервере не поддерживается. Загрузите mp3, wav или ogg."));
  return new Promise((ok, fail) => {
    execFile(bin, ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vn", "-c:a", "libmp3lame", "-b:a", "96k", dest],
      { timeout: 5 * 60000, windowsHide: true }, (err, _out, stderr) => {
        if (err) { console.error("ffmpeg", String(stderr).slice(0, 500)); fail(new UserError("Не удалось прочитать запись: файл повреждён или это не аудио.")); }
        else ok();
      });
  });
}
