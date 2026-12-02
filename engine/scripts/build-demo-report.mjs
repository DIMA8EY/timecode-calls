import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const demo = JSON.parse(fs.readFileSync(path.join(root, "web/assets/demo-call.json"), "utf8"));
const esc = (s) => String(s).replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

if (!demo.audio || !Array.isArray(demo.transcript) || !Array.isArray(demo.findings)) throw new Error("В демо-данных не хватает аудио, расшифровки или выводов");
const wavPath = path.join(root, "web", demo.audio.split("?")[0].replace(/^\//, ""));
const wav = fs.readFileSync(wavPath);
if (wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Демо-аудио не является WAV-файлом");
const dataBytes = wav.readUInt32LE(40), byteRate = wav.readUInt32LE(28);
const audioDuration = dataBytes / byteRate;
if (Math.abs(audioDuration - demo.duration) > 0.02) throw new Error(`Длительность WAV (${audioDuration}) расходится с assets/demo-call.json (${demo.duration})`);
for (const f of demo.findings) {
  if (!f.quote) continue;
  if (!demo.transcript.some((line) => line.text === f.quote && line.at === f.at)) throw new Error(`Цитата ${f.code} не совпадает с расшифровкой и таймкодом`);
}
const share = { ok: 1, warn: 0.5, bad: 0, na: 0 };
const scored = demo.findings.reduce((a, f) => {
  if (f.verdict !== "na") { a.max += f.weight; a.got += f.weight * share[f.verdict]; }
  const b = a.blocks.get(f.block) || { got: 0, max: 0 };
  if (f.verdict !== "na") { b.got += f.weight * share[f.verdict]; b.max += f.weight; }
  a.blocks.set(f.block, b);
  return a;
}, { got: 0, max: 0, blocks: new Map() });
const score = Math.round(scored.got / scored.max * 100);
if (score !== demo.score) throw new Error(`Итоговый балл (${score}) не совпадает с указанным (${demo.score})`);
const blockHtml = [...scored.blocks].map(([name, b]) => `<li><span>${esc(name)}</span><b>${b.max ? Math.round(b.got / b.max * 100) : 0}%</b></li>`).join("");
const findingsHtml = demo.findings.map((f) => {
  const [mark, color] = f.verdict === "ok" ? ["+", "#067647"] : f.verdict === "warn" ? ["~", "#b54708"] : ["−", "#b42318"];
  const quote = f.quote ? `<div class="q">«${esc(f.quote)}» <i>${mmss(f.at)}</i></div>` : "";
  return `<tr><td class="c">${esc(f.code)}</td><td><b>${esc(f.title)}</b><div class="n">${esc(f.why)}</div>${quote}</td><td class="v" style="color:${color}">${mark}</td></tr>`;
}).join("");
const linesHtml = demo.transcript.map((line) => `<div class="l${line.manager ? " m" : ""}"><i>${mmss(line.at)}</i><span>${esc(line.speaker)}</span><p>${esc(line.text)}</p></div>`).join("");
const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Разбор звонка — ${esc(demo.title)}</title>
<style>:root{--ink:#111827;--ink2:#4b5563;--ink3:#6b7280;--line:#e5e7eb;--bg:#f7f8fa;--acc:#2563eb}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,Segoe UI,Roboto,sans-serif}.w{max-width:860px;margin:0 auto;padding:28px 18px 60px}h1{font-size:22px;margin:0 0 4px}.sub{color:var(--ink3);font-size:13.5px;margin-bottom:22px}.card{background:#fff;border:1px solid var(--line);border-radius:12px;margin-bottom:16px;overflow:hidden}.card>h2{font-size:15px;margin:0;padding:15px 18px;border-bottom:1px solid var(--line)}.pad{padding:16px 18px}.big{font-size:44px;font-weight:700;letter-spacing:-.02em}.big span{font-size:17px;color:var(--ink3);font-weight:400}ul{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:7px}ul li{display:flex;justify-content:space-between;font-size:13.5px;border-bottom:1px solid #f1f2f4;padding-bottom:6px}table{width:100%;border-collapse:collapse}td{padding:11px 14px;border-bottom:1px solid #f1f2f4;vertical-align:top}tr:last-child td{border-bottom:0}.c{font:12px ui-monospace,monospace;color:var(--ink3);width:40px}.v{width:34px;text-align:center;font-size:19px;font-weight:700}.n{color:var(--ink2);font-size:13px;margin-top:3px}.q{margin-top:6px;font-size:13px;color:var(--ink2);border-left:2px solid var(--acc);padding-left:9px;font-style:italic}.q i{font-style:normal;font-family:ui-monospace,monospace;font-size:11.5px;color:var(--ink3)}.l{display:grid;grid-template-columns:48px 78px minmax(0,1fr);gap:10px;padding:7px 0;font-size:13.5px;border-bottom:1px solid #f6f7f8}.l i{font-style:normal;font-family:ui-monospace,monospace;font-size:12px;color:var(--ink3)}.l span{color:var(--ink3);font-size:12.5px}.l.m span{color:var(--acc);font-weight:600}.l p{margin:0}.note{font-size:12.5px;color:var(--ink3);padding:14px 18px;background:#fff;border:1px solid var(--line);border-radius:12}audio{width:100%;margin-top:16px}@media(max-width:560px){.l{grid-template-columns:44px minmax(0,1fr)}.l span{grid-column:2}.l p{grid-column:2}}</style></head>
<body><main class="w"><h1>Разбор звонка — ${esc(demo.title)}</h1><div class="sub">Длительность ${mmss(Math.round(demo.duration))} · пример демонстрационного разговора</div>
<section class="card"><div class="pad"><div class="big">${score}<span> из 100</span></div><p style="margin:10px 0 0;color:#b42318">Разговор перестал двигаться к сделке на ${mmss(demo.lossAt)}.</p><ul>${blockHtml}</ul><audio controls preload="none" src="${esc(demo.audio)}">Ваш браузер не поддерживает воспроизведение аудио.</audio></div></section>
<section class="card"><h2>Оценочная карта</h2><table><tbody>${findingsHtml}</tbody></table></section>
<section class="card"><h2>Расшифровка</h2><div class="pad">${linesHtml}</div></section>
<p class="note">Демонстрационный пример. Оценка считается по фиксированным весам оценочной карты. Цитаты и таймкоды привязаны к расшифровке; пункт с «·» означает, что по записи судить нельзя.</p></main></body></html>`;
fs.writeFileSync(path.join(root, "demo/primer-otcheta.html"), html);
console.log(`Демо-отчёт обновлён: ${score}/100, ${mmss(Math.round(demo.duration))}, ${demo.transcript.length} реплик, цитаты и таймкоды проверены.`);
