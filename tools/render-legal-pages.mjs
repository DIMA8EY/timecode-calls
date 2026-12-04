import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = "2026-12-04";
const documents = [
  { source: "service-agreement.md", output: "service-agreement.html", slug: "service-agreement", description: "Публичная оферта Timecode Calls для клиентов." },
  { source: "tariff-specification.md", output: "tariff-specification.html", slug: "tariff-specification", description: "Цены, лимиты и правила тарифов Timecode Calls." },
  { source: "data-processing-agreement.md", output: "data-processing-agreement.html", slug: "data-processing-agreement", description: "Поручение на обработку персональных данных Timecode Calls." },
];
const publicLinks = new Map([
  ["service-agreement.md", "/service-agreement"],
  ["tariff-specification.md", "/tariff-specification"],
  ["data-processing-agreement.md", "/data-processing-agreement"],
]);

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function inline(value) {
  let text = escapeHtml(value);
  text = text.replace(/`([^`]+)`/g, "<code>$1</code>");
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, href) => {
    const target = publicLinks.get(href) || href;
    return `<a href="${escapeHtml(target)}">${label}</a>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
  return text;
}

function renderMarkdown(markdown) {
  const lines = markdown.replace(/\r/g, "").split("\n");
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) { i++; continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = Math.min(Number(heading[1].length), 3);
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`); i++; continue;
    }
    if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|?\s*:?-{3,}/.test(lines[i + 1].trim())) {
      const cells = (value) => value.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      const headers = cells(line); i += 2;
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) { rows.push(cells(lines[i])); i++; }
      html.push(`<div class="legal-table-wrap"><table><thead><tr>${headers.map((cell) => `<th scope="col">${inline(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${headers.map((_cell, index) => `<td>${inline(row[index] || "")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    const list = /^(\s*)([-*+]|\d+\.)\s+(.+)$/.exec(lines[i]);
    if (list) {
      const ordered = /\d+\./.test(list[2]);
      const tag = ordered ? "ol" : "ul";
      const items = [];
      while (i < lines.length) {
        const item = /^(\s*)([-*+]|\d+\.)\s+(.+)$/.exec(lines[i]);
        if (!item || (item[2].endsWith(".") !== ordered)) break;
        items.push(`<li>${inline(item[3])}</li>`); i++;
      }
      html.push(`<${tag}>${items.join("")}</${tag}>`); continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) { quote.push(inline(lines[i].trim().replace(/^>\s?/, ""))); i++; }
      html.push(`<blockquote>${quote.join(" ")}</blockquote>`); continue;
    }
    if (/^---+$/.test(line)) { html.push("<hr>"); i++; continue; }
    const paragraph = [line]; i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,6})\s+/.test(lines[i].trim()) && !/^\|.*\|$/.test(lines[i].trim()) && !/^(\s*)([-*+]|\d+\.)\s+/.test(lines[i]) && !/^>\s?/.test(lines[i].trim()) && !/^---+$/.test(lines[i].trim())) {
      paragraph.push(lines[i].trim()); i++;
    }
    html.push(`<p>${inline(paragraph.join(" "))}</p>`);
  }
  return html.join("\n");
}

for (const document of documents) {
  const source = fs.readFileSync(path.join(root, "docs/legal", document.source), "utf8");
  const page = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(document.description)} — Таймкод</title>
<meta name="description" content="${escapeHtml(document.description)}">
<meta name="legal-version" content="${version}">
<link rel="canonical" href="{{SITE_URL}}/${document.slug}">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/fonts/fonts.css">
<link rel="stylesheet" href="/legal.css">
{{METRIKA}}
</head>
<body>
<header><a class="back" href="/">← На главную</a></header>
<main data-legal-version="${version}">
${renderMarkdown(source)}
</main>
</body>
</html>
`;
  fs.writeFileSync(path.join(root, "web", document.output), page, "utf8");
}
