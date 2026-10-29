// Картинки для соцсетей к статьям блога (1200×630).
// Запуск: node scripts/make-blog-og.mjs   — нужен установленный Chrome или Edge.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../web");
const POSTS = path.join(WEB, "blog", "_posts");
const OUT = path.join(WEB, "blog", "og");
fs.mkdirSync(OUT, { recursive: true });

const browser = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].find((p) => fs.existsSync(p));
if (!browser) { console.log("Не найден Chrome или Edge"); process.exit(1); }

// Шрифты копируются во временную папку: путь к проекту с кириллицей браузер в file:// читает ненадёжно.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moment-og-"));
// fs.cpSync в Node 22 на Windows падает на путях с кириллицей, поэтому копируем по одному файлу.
fs.mkdirSync(path.join(tmp, "fonts"));
for (const f of fs.readdirSync(path.join(WEB, "fonts"))) fs.copyFileSync(path.join(WEB, "fonts", f), path.join(tmp, "fonts", f));

const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const meta = (raw, key) => (raw.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, "m")) || [])[1] || "";

for (const f of fs.readdirSync(POSTS).filter((x) => x.endsWith(".html"))) {
  const slug = f.replace(/\.html$/, "");
  const raw = fs.readFileSync(path.join(POSTS, f), "utf8");
  const h1 = meta(raw, "h1"), tag = meta(raw, "tag");
  const size = h1.length > 72 ? 60 : h1.length > 52 ? 70 : 82;
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
@font-face { font-family: CG; src: url("fonts/cormorant-garamond-normal-cyrillic.woff2"); font-weight: 400 800; unicode-range: U+0400-045F, U+2116; }
@font-face { font-family: CG; src: url("fonts/cormorant-garamond-normal-latin.woff2"); font-weight: 400 800; }
@font-face { font-family: JB; src: url("fonts/jetbrains-mono-cyrillic.woff2"); font-weight: 400 800; unicode-range: U+0400-045F; }
@font-face { font-family: JB; src: url("fonts/jetbrains-mono-latin.woff2"); font-weight: 400 800; }
* { margin: 0; box-sizing: border-box; }
html, body { width: 1200px; height: 630px; overflow: hidden; background: #0b0a09; color: #ece7df; font-family: CG, Georgia, serif; }
.glow { position: absolute; left: 50%; bottom: -360px; width: 1500px; height: 640px; transform: translateX(-50%); background: radial-gradient(ellipse 50% 50% at 50% 50%, rgba(255,130,60,.55), rgba(255,90,30,.2) 40%, transparent 72%); filter: blur(12px); }
.top { position: absolute; left: 72px; right: 72px; top: 60px; display: flex; align-items: center; justify-content: space-between; }
.brand { display: flex; align-items: center; gap: 16px; font-size: 38px; font-weight: 600; }
.brand i { width: 44px; height: 44px; border-radius: 50%; border: 1.5px solid rgba(236,231,223,.25); display: grid; place-items: center; }
.tag { font-family: JB, monospace; font-size: 17px; letter-spacing: .16em; text-transform: uppercase; color: #ff6a2b; }
h1 { position: absolute; left: 72px; right: 90px; top: 170px; font-size: ${size}px; line-height: 1.02; font-weight: 500; letter-spacing: -.015em; }
.line { position: absolute; left: 72px; right: 72px; bottom: 80px; height: 1px; background: rgba(236,231,223,.18); }
.line b { position: absolute; left: 0; top: -1px; height: 3px; width: 22%; background: linear-gradient(90deg, #ffd9a8, #ff6a2b); box-shadow: 0 0 16px rgba(255,106,43,.9); }
.foot { position: absolute; left: 72px; bottom: 34px; font-family: JB, monospace; font-size: 16px; letter-spacing: .12em; text-transform: uppercase; color: #a39c91; }
</style></head><body>
<div class="glow"></div>
<div class="top"><div class="brand"><i><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ff6a2b" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l2.5-7 4 14 2.5-9 1.8 4H21"/></svg></i>Таймкод</div><div class="tag">${esc(tag)}</div></div>
<h1>${esc(h1)}</h1>
<div class="line"><b></b></div>
<div class="foot">Блог о контроле качества звонков</div>
</body></html>`;
  const page = path.join(tmp, slug + ".html");
  fs.writeFileSync(page, html);
  const png = path.join(OUT, slug + ".png");
  execFileSync(browser, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    "--window-size=1200,630", "--virtual-time-budget=3000", `--screenshot=${png}`, "file:///" + page.replace(/\\/g, "/")], { stdio: "ignore" });
  console.log("OK", slug);
}
fs.rmSync(tmp, { recursive: true, force: true });
