import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import type { User } from "./store.js";

/* ---------- API-ключи: CRM и телефония ходят в Таймкод с заголовком Authorization: Bearer tmk_... ---------- */
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const KEY_PREFIX = "tmk_";

export function createKey(user: User, name: string): { id: number; key: string } {
  if (user.role === "mgr") throw new UserError("Ключи создаёт владелец или руководитель");
  const label = name.trim().slice(0, 60) || "Ключ";
  const n = Number((store.db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE company_id = ? AND revoked = 0").get(user.company_id) as { n: number }).n);
  if (n >= 10) throw new UserError("Не больше 10 действующих ключей. Отзовите ненужные.");
  const key = KEY_PREFIX + crypto.randomBytes(24).toString("hex");
  const r = store.db.prepare("INSERT INTO api_keys (company_id, created_by, name, prefix, key_hash, created) VALUES (?, ?, ?, ?, ?, ?)")
    .run(user.company_id, user.id, label, key.slice(0, 8), sha(key), Date.now());
  return { id: Number(r.lastInsertRowid), key }; // сам ключ показывается один раз, в базе только хеш
}
export function listKeys(companyId: number) {
  return store.db.prepare("SELECT id, name, prefix, created, last_used FROM api_keys WHERE company_id = ? AND revoked = 0 ORDER BY created DESC").all(companyId);
}
export function revokeKey(user: User, id: number): boolean {
  if (user.role === "mgr") return false;
  return Number(store.db.prepare("UPDATE api_keys SET revoked = 1 WHERE id = ? AND company_id = ?").run(id, user.company_id).changes) > 0;
}
/** Ключ → пользователь, от имени которого он создан (его роль задаёт права ключа). Отключённый сотрудник ключ теряет. */
export function userByKey(header: string | undefined): User | null {
  const m = /^Bearer\s+(tmk_[0-9a-f]{48})$/.exec(header || "");
  if (!m) return null;
  const row = store.db.prepare(
    `SELECT k.id AS kid, u.id, u.company_id, u.email, u.name, u.role FROM api_keys k JOIN users u ON u.id = k.created_by
     WHERE k.key_hash = ? AND k.revoked = 0 AND u.active = 1 AND u.role != 'mgr'`
  ).get(sha(m[1]!)) as (User & { kid: number }) | undefined;
  if (!row) return null;
  store.db.prepare("UPDATE api_keys SET last_used = ? WHERE id = ?").run(Date.now(), row.kid);
  return { id: row.id, company_id: row.company_id, email: row.email, name: row.name, role: row.role };
}

/* ---------- как звонок выглядит снаружи ---------- */
type CallFull = NonNullable<ReturnType<typeof store.getCall>>;
export function callView(c: CallFull, full = false) {
  const x = c as unknown as Record<string, unknown>;
  return {
    id: x.id, external_id: x.external_id ?? null, status: x.status, error: x.error ?? null, filename: x.filename, created: x.created,
    manager: x.manager_name ?? null, kind: x.kind ?? "talk", duration: x.duration ?? null, score: x.score ?? null, loss_at: x.loss_at ?? null,
    findings: x.findings ?? [], ...(full ? { transcript: x.transcript ?? null } : {}),
  };
}
export function setExternalId(callId: number, externalId: string) {
  store.db.prepare("UPDATE calls SET external_id = ? WHERE id = ?").run(externalId.slice(0, 200), callId);
}
export function findByExternal(user: User, externalId: string) {
  const rows = store.db.prepare("SELECT id FROM calls WHERE company_id = ? AND external_id = ? ORDER BY created DESC LIMIT 20").all(user.company_id, externalId) as { id: number }[];
  return rows.map((r) => store.getCall(user, r.id)).filter((c): c is CallFull => !!c).map((c) => callView(c));
}
export function managerByEmail(companyId: number, email: string): number | null {
  const r = store.db.prepare("SELECT id FROM users WHERE company_id = ? AND lower(email) = ? AND active = 1").get(companyId, email.trim().toLowerCase()) as { id: number } | undefined;
  return r?.id ?? null;
}
export function crmSource(value: string): string {
  const source = value.trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(source)) throw new UserError("Укажите CRM: латинские буквы, цифры, _ или -");
  return source;
}
export function crmEmployeeId(value: string): string {
  const id = value.trim();
  if (!/^[a-zA-Z0-9._:-]{1,100}$/.test(id)) throw new UserError("Некорректный ID сотрудника CRM");
  return id;
}
export function crmCallId(value: string): string {
  const id = value.trim();
  if (!/^[a-zA-Z0-9._:=+-]{1,200}$/.test(id)) throw new UserError("Некорректный ID звонка CRM");
  return id;
}
export function managerByCrmId(companyId: number, source: string, employeeId: string): number | null {
  const r = store.db.prepare(`SELECT u.id FROM crm_manager_links l JOIN users u ON u.id=l.manager_id
    WHERE l.company_id=? AND l.crm_source=? AND l.crm_manager_id=? AND u.company_id=? AND u.role='mgr' AND u.active=1`)
    .get(companyId, source, employeeId, companyId) as { id: number } | undefined;
  return r?.id ?? null;
}
export function existingCrmCall(companyId: number, source: string, callId: string): number | null {
  const r = store.db.prepare("SELECT id FROM calls WHERE company_id=? AND crm_source=? AND external_id=?").get(companyId, source, callId) as { id: number } | undefined;
  return r?.id ?? null;
}
export function crmLinks(companyId: number) {
  const links = store.db.prepare(`SELECT l.crm_source source,l.crm_manager_id employeeId,l.manager_id managerId,u.name managerName
    FROM crm_manager_links l JOIN users u ON u.id=l.manager_id WHERE l.company_id=? ORDER BY l.crm_source,l.crm_manager_id`).all(companyId);
  const unknown = store.db.prepare(`SELECT c.crm_source source,c.crm_manager_id employeeId,COUNT(*) calls
    FROM calls c WHERE c.company_id=? AND c.crm_source IS NOT NULL AND c.crm_manager_id IS NOT NULL AND c.manager_id IS NULL
    GROUP BY c.crm_source,c.crm_manager_id ORDER BY calls DESC LIMIT 100`).all(companyId);
  return { links, unknown };
}
export function linkCrmManager(user: User, sourceRaw: string, employeeRaw: string, managerId: number) {
  if (user.role === "mgr") throw new UserError("Недостаточно прав");
  const source = crmSource(sourceRaw), employeeId = crmEmployeeId(employeeRaw);
  if (!Number.isInteger(managerId) || !store.db.prepare("SELECT 1 FROM users WHERE id=? AND company_id=? AND role='mgr' AND active=1").get(managerId, user.company_id)) throw new UserError("Выберите активного менеджера вашей компании");
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const old = store.db.prepare("SELECT manager_id id FROM crm_manager_links WHERE company_id=? AND crm_source=? AND crm_manager_id=?").get(user.company_id, source, employeeId) as { id: number } | undefined;
    store.db.prepare(`INSERT INTO crm_manager_links(company_id,crm_source,crm_manager_id,manager_id,created) VALUES(?,?,?,?,?)
      ON CONFLICT(company_id,crm_source,crm_manager_id) DO UPDATE SET manager_id=excluded.manager_id`).run(user.company_id, source, employeeId, managerId, Date.now());
    store.db.prepare("UPDATE calls SET manager_id=? WHERE company_id=? AND crm_source=? AND crm_manager_id=? AND (manager_id IS NULL OR manager_id=?)").run(managerId, user.company_id, source, employeeId, old?.id ?? -1);
    store.db.exec("COMMIT");
  } catch (e) { store.db.exec("ROLLBACK"); throw e; }
}

/* ---------- вебхук: Таймкод сообщает CRM, что разбор готов ---------- */
export function getWebhook(companyId: number) {
  return store.db.prepare("SELECT url, secret, enabled, last_status, last_at FROM webhooks WHERE company_id = ?").get(companyId) as
    { url: string; secret: string; enabled: number; last_status: string | null; last_at: number | null } | undefined;
}

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:");
}
/**
 * Адрес вебхука задаёт клиент: не даём превратить сервер в сканер внутренней сети.
 * IP резолвится один раз здесь же и используется для соединения — повторный DNS-запрос
 * в момент отправки мог бы вернуть другой (внутренний) адрес (DNS rebinding).
 */
export async function checkWebhookUrl(raw: string): Promise<{ url: URL; ip: string }> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UserError("Некорректный адрес вебхука"); }
  const allowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE === "1"; // только для разработки и тестов
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:")) throw new UserError("Адрес вебхука должен начинаться с https://");
  if (u.username || u.password) throw new UserError("Адрес вебхука не должен содержать логин и пароль");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let ip = host;
  if (net.isIP(host)) {
    if (!allowPrivate && isPrivateIp(host)) throw new UserError("Адрес вебхука ведёт во внутреннюю сеть, так нельзя");
  } else {
    const addrs = await dns.lookup(host, { all: true }).catch(() => []);
    if (!addrs.length) throw new UserError("Адрес вебхука не найден в DNS");
    if (!allowPrivate && addrs.some((a) => isPrivateIp(a.address))) throw new UserError("Адрес вебхука ведёт во внутреннюю сеть, так нельзя");
    ip = addrs[0]!.address;
  }
  return { url: u, ip };
}
export async function setWebhook(user: User, url: string, enabled: boolean): Promise<{ secret: string }> {
  if (user.role !== "owner") throw new UserError("Вебхук настраивает владелец");
  await checkWebhookUrl(url);
  const cur = getWebhook(user.company_id);
  const secret = cur?.secret ?? "whsec_" + crypto.randomBytes(24).toString("hex");
  store.db.prepare(
    "INSERT INTO webhooks (company_id, url, secret, enabled) VALUES (?, ?, ?, ?) ON CONFLICT(company_id) DO UPDATE SET url = excluded.url, enabled = excluded.enabled"
  ).run(user.company_id, url, secret, enabled ? 1 : 0);
  return { secret };
}
export function deleteWebhook(user: User) {
  if (user.role !== "owner") throw new UserError("Вебхук настраивает владелец");
  store.db.prepare("DELETE FROM webhooks WHERE company_id = ?").run(user.company_id);
}

export const signature = (secret: string, ts: string, body: string) => "sha256=" + crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");

/** POST на уже проверенный IP: Host и SNI — исходный домен, сам TCP/TLS идёт на запиненный адрес. Редиректы не читаются. */
function postPinned(url: URL, ip: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<{ ok: boolean; status: number }> {
  const https_ = url.protocol === "https:";
  const mod = https_ ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      method: "POST",
      hostname: ip,
      port: url.port || (https_ ? 443 : 80),
      path: url.pathname + url.search,
      headers: { ...headers, Host: url.host },
      ...(https_ ? { servername: url.hostname } : {}),
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve({ ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, status: res.statusCode ?? 0 });
    });
    req.on("timeout", () => req.destroy(new Error("Таймаут")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
async function postPinnedRetry(url: URL, ip: string, headers: Record<string, string>, body: string, opt: { timeoutMs: number; retries: number }): Promise<{ ok: boolean; status: number }> {
  let last: unknown;
  for (let i = 0; i <= opt.retries; i++) {
    try {
      const r = await postPinned(url, ip, headers, body, opt.timeoutMs);
      if ((r.status === 429 || r.status >= 500) && i < opt.retries) { /* повтор */ } else return r;
    } catch (e) { last = e; if (i === opt.retries) throw e; }
    await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
  }
  throw last instanceof Error ? last : new Error("Запрос не удался");
}

/** Отправка события с подписью. До трёх попыток; результат последней записывается, чтобы его было видно в кабинете. */
export async function sendEvent(companyId: number, event: string, data: unknown): Promise<string> {
  const w = getWebhook(companyId);
  if (!w || !w.enabled) return "off";
  let status = "";
  try {
    const { url, ip } = await checkWebhookUrl(w.url);
    const body = JSON.stringify({ event, created: Date.now(), data });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = {
      "Content-Type": "application/json", "User-Agent": "Timecode-Webhook/1", "X-Timecode-Event": event,
      "X-Timecode-Timestamp": ts, "X-Timecode-Signature": signature(w.secret, ts, body),
      "Content-Length": String(Buffer.byteLength(body)),
    };
    const res = await postPinnedRetry(url, ip, headers, body, { timeoutMs: 10000, retries: 2 });
    status = res.ok ? "ok " + res.status : "ошибка " + res.status;
  } catch (e) { status = "ошибка: " + (e instanceof UserError ? e.message : "сеть"); }
  store.db.prepare("UPDATE webhooks SET last_status = ?, last_at = ? WHERE company_id = ?").run(status.slice(0, 120), Date.now(), companyId);
  return status;
}

/** Вызывается после обработки звонка: готов или с ошибкой. */
export async function notifyCall(callId: number): Promise<void> {
  const r = store.db.prepare("SELECT company_id, status FROM calls WHERE id = ?").get(callId) as { company_id: number; status: string } | undefined;
  if (!r || (r.status !== "done" && r.status !== "error") || !getWebhook(r.company_id)?.enabled) return;
  const owner = store.db.prepare("SELECT id, company_id, email, name, role FROM users WHERE company_id = ? AND role = 'owner' ORDER BY id LIMIT 1").get(r.company_id) as User | undefined;
  const c = owner ? store.getCall(owner, callId) : null;
  if (c) await sendEvent(r.company_id, r.status === "done" ? "call.done" : "call.error", callView(c));
}
