import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Блог без сборки: статья — один файл web/blog/_posts/<адрес>.html.
 * В начале файла комментарий с полями (title, h1, description, date, updated, tag, order),
 * дальше — тело статьи. Макет, оглавление, время чтения, разметка для поисковиков
 * и список статей собираются при запросе.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const BLOG = path.resolve(here, "../../web/blog");
const POSTS = path.join(BLOG, "_posts");

export type Post = {
  slug: string; title: string; h1: string; description: string; tag: string;
  date: string; updated: string; order: number; body: string; minutes: number;
  toc: { id: string; text: string }[];
};

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const stripTags = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
export const humanDate = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return `${d} ${MONTHS[(m || 1) - 1]} ${y}`; };

function parse(slug: string, raw: string): Post | null {
  const m = raw.match(/^\s*<!--([\s\S]*?)-->/);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^\s*([a-z][a-z0-9]*)\s*:\s*(.+?)\s*$/);
    if (kv) meta[kv[1]!] = kv[2]!;
  }
  const body = raw.slice(m[0].length).trim();
  const toc = [...body.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g)].map((x) => ({ id: x[1]!, text: stripTags(x[2]!) }));
  const words = stripTags(body).split(" ").length;
  return {
    slug, body, toc,
    title: meta.title || slug, h1: meta.h1 || meta.title || slug, description: meta.description || "",
    tag: meta.tag || "", date: meta.date || "2026-01-01", updated: meta.updated || meta.date || "2026-01-01",
    order: Number(meta.order || 0), minutes: Math.max(2, Math.round(words / 170)),
  };
}

export function listPosts(): Post[] {
  if (!fs.existsSync(POSTS)) return [];
  return fs.readdirSync(POSTS)
    .filter((f) => /^[a-z0-9-]+\.html$/.test(f))
    .map((f) => parse(f.replace(/\.html$/, ""), fs.readFileSync(path.join(POSTS, f), "utf8")))
    .filter((p): p is Post => !!p)
    .sort((a, b) => (b.date.localeCompare(a.date)) || (a.order - b.order));
}

export function getPost(slug: string): Post | null {
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  const f = path.join(POSTS, slug + ".html");
  return fs.existsSync(f) ? parse(slug, fs.readFileSync(f, "utf8")) : null;
}

function card(p: Post): string {
  return `<a class="card" href="/blog/${p.slug}"><span class="card-tag">${esc(p.tag)}</span>` +
    `<span class="card-title">${esc(p.h1)}</span><span class="card-desc">${esc(p.description)}</span>` +
    `<span class="card-meta">${p.minutes} мин чтения</span></a>`;
}

/** Блок «Из блога» для главной страницы. */
export function latestCards(n: number): string {
  return listPosts().slice(0, n).map(card).join("\n");
}

function ogImage(slug: string): string {
  return fs.existsSync(path.join(BLOG, "og", slug + ".png")) ? `/blog/og/${slug}.png` : "/og.png";
}

export function renderPost(slug: string): string | null {
  const p = getPost(slug);
  if (!p) return null;
  const layout = fs.readFileSync(path.join(BLOG, "_layout.html"), "utf8");
  const others = listPosts().filter((x) => x.slug !== slug);
  const related = others.slice(0, 3).map(card).join("\n");
  const toc = p.toc.length ? `<ol>${p.toc.map((t) => `<li><a href="#${esc(t.id)}">${esc(t.text)}</a></li>`).join("")}</ol>` : "";
  const ld = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BlogPosting", "@id": `{{SITE_URL}}/blog/${p.slug}#article`,
        headline: p.h1, description: p.description, inLanguage: "ru-RU",
        datePublished: p.date, dateModified: p.updated,
        mainEntityOfPage: `{{SITE_URL}}/blog/${p.slug}`, image: `{{SITE_URL}}${ogImage(p.slug)}`,
        author: { "@type": "Organization", name: "Редакция Таймкода", url: "{{SITE_URL}}/" },
        publisher: { "@type": "Organization", name: "Таймкод", logo: { "@type": "ImageObject", url: "{{SITE_URL}}/icon-512.png" } },
        keywords: p.tag, wordCount: stripTags(p.body).split(" ").length,
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Главная", item: "{{SITE_URL}}/" },
          { "@type": "ListItem", position: 2, name: "Блог", item: "{{SITE_URL}}/blog" },
          { "@type": "ListItem", position: 3, name: p.h1, item: `{{SITE_URL}}/blog/${p.slug}` },
        ],
      },
    ],
  };
  return layout
    .replaceAll("{{TITLE}}", esc(p.title)).replaceAll("{{DESCRIPTION}}", esc(p.description))
    .replaceAll("{{PATH}}", `/blog/${p.slug}`).replaceAll("{{H1}}", esc(p.h1)).replaceAll("{{TAG}}", esc(p.tag))
    .replaceAll("{{DATE_ISO}}", p.date).replaceAll("{{DATE}}", humanDate(p.date))
    .replaceAll("{{UPDATED_ISO}}", p.updated).replaceAll("{{UPDATED}}", humanDate(p.updated))
    .replaceAll("{{MINUTES}}", String(p.minutes)).replaceAll("{{OG_IMAGE}}", ogImage(p.slug))
    .replace("{{JSONLD}}", () => JSON.stringify(ld).replace(/</g, "\\u003c"))
    .replace("{{TOC}}", () => toc).replace("{{RELATED}}", () => related)
    .replace("{{CONTENT}}", () => p.body);
}

export function renderIndex(): string {
  const tpl = fs.readFileSync(path.join(BLOG, "_index.html"), "utf8");
  const posts = listPosts();
  const ld = {
    "@context": "https://schema.org", "@type": "Blog", "@id": "{{SITE_URL}}/blog#blog",
    name: "Блог Таймкода", url: "{{SITE_URL}}/blog", inLanguage: "ru-RU",
    blogPost: posts.map((p) => ({ "@type": "BlogPosting", headline: p.h1, url: `{{SITE_URL}}/blog/${p.slug}`, datePublished: p.date })),
  };
  return tpl.replace("{{POSTS}}", () => posts.map(card).join("\n")).replace("{{JSONLD}}", () => JSON.stringify(ld).replace(/</g, "\\u003c"));
}

/** Для sitemap: адрес и дата последнего изменения. */
export function sitemapEntries(): { loc: string; lastmod: string }[] {
  const posts = listPosts();
  const newest = posts.reduce((m, p) => (p.updated > m ? p.updated : m), "2026-01-01");
  return [{ loc: "/blog", lastmod: newest }, ...posts.map((p) => ({ loc: `/blog/${p.slug}`, lastmod: p.updated }))];
}
