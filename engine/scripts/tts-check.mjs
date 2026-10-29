// Проверка ключа озвучки: node scripts/tts-check.mjs [голос] [файл.mp3]
import fs from "node:fs";

const env = {};
for (const line of fs.readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m) env[m[1]] = m[2];
}
const voice = process.argv[2] || env.YANDEX_TTS_VOICE || "filipp";
const out = process.argv[3] || "tts-check.mp3";

const r = await fetch("https://tts.api.cloud.yandex.net/speech/v1/tts:synthesize", {
  method: "POST",
  headers: { Authorization: `Api-Key ${env.YANDEX_TTS_KEY}` },
  body: new URLSearchParams({
    text: "Здравствуйте. Я по поводу банкротства, хотел узнать, сколько это стоит.",
    lang: "ru-RU", voice, format: "mp3", folderId: env.YANDEX_FOLDER_ID,
  }),
});
if (!r.ok) {
  console.log("ОШИБКА", r.status, (await r.text()).slice(0, 300));
  process.exit(1);
}
const buf = Buffer.from(await r.arrayBuffer());
fs.writeFileSync(out, buf);
console.log(`OK: голос ${voice}, ${buf.length} байт -> ${out}`);
