// Статическая копия сайта для предпросмотра (например, GitHub Pages).
// Нужен запущенный сервер (npm run serve). Запуск:
//   node scripts/export-static.mjs <папка> <адрес сайта, например https://name.github.io>
// В копии работают главная, блог, документы и демо. Форма заявки и кабинет требуют сервера.
// Копия закрыта от поисковиков (noindex), чтобы не мешать будущему основному домену.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../web");
const [out, site] = process.argv.slice(2);
if (!out || !site) { console.log("Нужно: node scripts/export-static.mjs <папка> <https://адрес>"); process.exit(1); }
const u = new URL(site);
const SRC = "http://localhost:" + (process.env.PORT || 3000);

async function page(route) {
  const r = await fetch(SRC + route, { headers: { "x-forwarded-host": u.host + BASE, "x-forwarded-proto": u.protocol.replace(":", "") } });
  let html = await r.text();
  // сервер убирает «/» из имени хоста, возвращаем адрес с подпапкой
  if (BASE) html = html.split(u.protocol + "//" + u.host + BASE.slice(1)).join(u.protocol + "//" + u.host + BASE);
  html = html.replace(/<meta name="robots"[^>]*>/g, "").replace("<head>", '<head>\n<meta name="robots" content="noindex, nofollow">');
  return html;
}
// Сайт в подпапке (GitHub Pages проекта): все ссылки от корня сдвигаем под неё.
const BASE = u.pathname.replace(/\/+$/, "");
const rebase = (t) => BASE ? t.replace(/(["'(=]\s*)\/(?!\/|api\/)/g, "$1" + BASE + "/") : t;
function write(rel, data) {
  if (typeof data === "string" || /\.(html|css|webmanifest)$/.test(rel)) data = rebase(data.toString());
  const p = path.join(out, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function copy(rel) {
  const from = path.join(WEB, rel);
  if (fs.statSync(from).isDirectory()) { for (const f of fs.readdirSync(from)) if (!f.startsWith("_")) copy(path.join(rel, f)); return; }
  write(rel, fs.readFileSync(from));
}

fs.mkdirSync(out, { recursive: true });
const pages = { "/": "index.html", "/blog": "blog/index.html", "/privacy": "privacy.html", "/consent": "consent.html", "/primer-otcheta": "primer-otcheta.html", "/demo": "demo.html", "/nope-404": "404.html" };
const posts = fs.readdirSync(path.join(WEB, "blog", "_posts")).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, ""));
for (const s of posts) pages["/blog/" + s] = "blog/" + s + ".html";
for (const [route, file] of Object.entries(pages)) { write(file, await page(route)); console.log("страница", route); }

for (const rel of ["fonts", "assets/example-call.wav", "assets/demo-call.json", "og.png", "favicon.ico", "favicon.svg", "favicon-32.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "site.webmanifest", "legal.css", "blog/blog.css", "blog/og"]) copy(rel);
write("robots.txt", "User-agent: *\nDisallow: /\n");
write(".nojekyll", "");
console.log("готово:", out);
