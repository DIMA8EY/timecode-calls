// Собирает пример звонка для главной страницы голосами Яндекса.
// Запуск: node scripts/make-example-call.mjs
// Результат: web/assets/example-call.wav и тайминги реплик в консоль.
import fs from "node:fs";

const env = {};
for (const line of fs.readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m) env[m[1]] = m[2];
}
if (!env.YANDEX_TTS_KEY) { console.log("Нет YANDEX_TTS_KEY в .env"); process.exit(1); }

const VOICES = { m: { voice: "alena", speed: "1.0" }, c: { voice: "filipp", speed: "0.95" } };
const LINES = [
  ["m", "Алло."],
  ["c", "Здравствуйте. Я по поводу банкротства, хотел узнать, сколько это стоит."],
  ["m", "Банкротство под ключ у нас от ста двадцати тысяч."],
  ["c", "Ого. А это сразу всё платить?"],
  ["m", "Можно в рассрочку, на год."],
  ["c", "А по времени сколько занимает?"],
  ["m", "От шести до десяти месяцев, зависит от суда."],
  ["c", "Понятно. Дороговато, конечно. Я подумаю."],
  ["m", "Хорошо, думайте."],
  ["c", "Спасибо."],
  ["m", "Всего доброго."],
];
const RATE = 16000, GAP = 0.28, LEAD = 0.2;

async function say(who, text) {
  const v = VOICES[who];
  const r = await fetch("https://tts.api.cloud.yandex.net/speech/v1/tts:synthesize", {
    method: "POST",
    headers: { Authorization: `Api-Key ${env.YANDEX_TTS_KEY}` },
    body: new URLSearchParams({ text, lang: "ru-RU", voice: v.voice, speed: v.speed, format: "lpcm", sampleRateHertz: String(RATE), folderId: env.YANDEX_FOLDER_ID }),
  });
  if (!r.ok) throw new Error(`TTS ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return trim(Buffer.from(await r.arrayBuffer()));
}

// Срезаем тишину по краям, оставляя по 60 мс.
function trim(buf) {
  const n = buf.length >> 1, pad = Math.round(RATE * 0.06);
  let a = 0, b = n - 1;
  while (a < n && Math.abs(buf.readInt16LE(a * 2)) < 300) a++;
  while (b > a && Math.abs(buf.readInt16LE(b * 2)) < 300) b--;
  return buf.subarray(Math.max(0, a - pad) * 2, Math.min(n, b + pad + 1) * 2);
}

const silence = (s) => Buffer.alloc(Math.round(RATE * s) * 2);
const parts = [silence(LEAD)];
let t = LEAD;
const timings = [];
for (const [who, text] of LINES) {
  const pcm = await say(who, text);
  const dur = pcm.length / 2 / RATE;
  timings.push({ who, start: +t.toFixed(2), end: +(t + dur).toFixed(2), text });
  parts.push(pcm, silence(GAP));
  t += dur + GAP;
}
const data = Buffer.concat(parts);

const head = Buffer.alloc(44);
head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
head.write("data", 36); head.writeUInt32LE(data.length, 40);

const out = new URL("../../web/assets/example-call.wav", import.meta.url);
fs.writeFileSync(out, Buffer.concat([head, data]));
console.log(JSON.stringify({ duration: +(data.length / 2 / RATE).toFixed(2), lines: timings }, null, 1));
