import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { managerByCrmId } from "./integrations.js";
import { rememberCrmEmployee, syncActor } from "./crm-connectors.js";
import type { User } from "./store.js";

const SOURCE = "uis";
const now = () => Date.now();
type Brand = "uis" | "comagic";
type Credentials = { brand: Brand; accessToken: string };
type Connection = { company_id: number; config: string; status: string };
export type SyncProgress = { scanned: number; imported: number; skipped: number; duplicates: number; errors: number };
export type Importer = (stream: IncomingMessage, user: User, filename: string, managerId: number | null, externalId: string | undefined,
  crm: { source: string; employeeId: string; callId: string }) => Promise<number>;

function encryptionKey() {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!raw || raw.length < 32) throw new UserError("Подключение телефонии пока не настроено на сервере. Напишите в поддержку.");
  return crypto.createHash("sha256").update(raw).digest();
}
function seal(value: Credentials) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}
function unseal(value: string): Credentials {
  try {
    const [iv, tag, body] = value.split("."), decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv!, "base64url"));
    decipher.setAuthTag(Buffer.from(tag!, "base64url"));
    const result = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body!, "base64url")), decipher.final()]).toString("utf8")) as Credentials;
    if (!result.accessToken || !["uis", "comagic"].includes(result.brand)) throw new Error("invalid credentials");
    return result;
  } catch { throw new UserError("Не удалось прочитать настройки UIS / CoMagic. Подключите интеграцию заново."); }
}
function connection(companyId: number) {
  return store.db.prepare("SELECT company_id,config,status FROM uis_connections WHERE company_id=?").get(companyId) as Connection | undefined;
}
export function connectionSummary(companyId: number) {
  const c = connection(companyId);
  const details = c ? store.db.prepare("SELECT last_sync,last_error FROM uis_connections WHERE company_id=?").get(companyId) as { last_sync: number | null; last_error: string | null } : null;
  let brand: Brand = "uis";
  if (c) { try { brand = unseal(c.config).brand; } catch { /* не раскрываем состояние секретов в сводке */ } }
  return c ? { connected: c.status === "connected", brand, lastSync: details?.last_sync ?? null, lastError: details?.last_error ?? null }
    : { connected: false, brand, lastSync: null, lastError: null };
}
function apiUrl(brand: Brand) { return brand === "comagic" ? "https://dataapi.comagic.ru/v2.0" : "https://dataapi.uiscom.ru/v2.0"; }
async function request(credentials: Credentials, method: string, params: Record<string, unknown>) {
  const response = await fetch(apiUrl(credentials.brand), {
    method: "POST", headers: { "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "timecode-" + crypto.randomUUID(), method, params: { access_token: credentials.accessToken, ...params } }),
    redirect: "error", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new UserError(`UIS / CoMagic вернул ошибку HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 10 * 1048576) throw new UserError("UIS / CoMagic вернул слишком большой ответ.");
  let payload: any;
  try { payload = JSON.parse(text); } catch { throw new UserError("UIS / CoMagic вернул некорректный ответ API."); }
  if (payload?.error) throw new UserError("UIS / CoMagic не принял ключ или права доступа: " + String(payload.error.message || payload.error.data?.mnemonic || "проверьте API-доступ").slice(0, 180));
  return payload?.result?.data ?? payload?.result ?? null;
}
function reportParams(credentials: Credentials, days: number, limit: number, offset = 0) {
  const end = new Date(now()), start = new Date(end.getTime() - days * 86400000);
  const stamp = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
  return {
    date_from: stamp(start), date_till: stamp(end), limit, offset,
    fields: ["id", "start_time", "full_record_file_link", "call_records", "last_talked_employee_id", "last_talked_employee_full_name", "first_talked_employee_id", "first_talked_employee_full_name", "last_answered_employee_id", "last_answered_employee_full_name", "employees"],
    sort: [{ field: "start_time", order: "desc" }],
  };
}
function rowsFrom(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.calls)) return data.calls;
  return [];
}
function safeRecordUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "media.comagic.ru" && !url.username && !url.password ? url : null;
  } catch { return null; }
}
async function downloadRecord(raw: unknown) {
  const url = safeRecordUrl(raw);
  if (!url) throw new UserError("UIS / CoMagic вернул ссылку на запись с неожиданного адреса.");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(90000) });
  if (!response.ok || !response.body) throw new UserError(`Не удалось скачать запись UIS / CoMagic (HTTP ${response.status})`);
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType && !contentType.startsWith("audio/")) throw new UserError("UIS / CoMagic вернул ответ без аудиозаписи.");
  if (Number(response.headers.get("content-length") || 0) > 500 * 1048576) throw new UserError("Запись UIS / CoMagic превышает допустимый размер 500 МБ.");
  return response;
}
export async function testCredentials(user: User, brandRaw: string, tokenRaw: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  const brand = brandRaw === "comagic" ? "comagic" : brandRaw === "uis" ? "uis" : null;
  const accessToken = tokenRaw.trim();
  if (!brand) throw new UserError("Выберите портал UIS или CoMagic.");
  if (accessToken.length < 16 || accessToken.length > 512 || /[\r\n]/.test(accessToken)) throw new UserError("Проверьте постоянный ключ API.");
  const credentials: Credentials = { brand, accessToken };
  await request(credentials, "get.calls_report", reportParams(credentials, 1, 1));
  const previous = connection(user.company_id), stamp = now();
  store.db.prepare(`INSERT INTO uis_connections(company_id,config,status,created,updated) VALUES(?,?,'connected',?,?)
    ON CONFLICT(company_id) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, seal(credentials), stamp, stamp);
  return { connected: true, wasConnected: !!previous, brand };
}
export function disconnect(user: User) {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  store.db.prepare("DELETE FROM uis_connections WHERE company_id=?").run(user.company_id);
}
export async function syncRecent(companyId: number, actor: User, days: number, maxNew: number, importer: Importer, onProgress: (progress: SyncProgress) => void) {
  const c = connection(companyId);
  if (!c || c.status !== "connected") throw new UserError("Сначала подключите UIS / CoMagic");
  const verifiedActor = syncActor(companyId);
  if (!verifiedActor) throw new UserError("Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
  const credentials = unseal(c.config), limit = Math.max(1, Math.min(50, Math.trunc(maxNew) * 3));
  const records = rowsFrom(await request(credentials, "get.calls_report", reportParams(credentials, Math.max(1, Math.min(30, days)), limit))).slice(0, limit);
  const progress: SyncProgress = { scanned: 0, imported: 0, skipped: 0, duplicates: 0, errors: 0 };
  for (const row of records) {
    if (progress.imported >= maxNew) break;
    progress.scanned++;
    const callId = String(row.id ?? row.communication_id ?? "").trim();
    if (!/^\d{1,32}$/.test(callId)) { progress.skipped++; onProgress({ ...progress }); continue; }
    if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source=? AND external_id=?").get(companyId, SOURCE, callId)) { progress.duplicates++; onProgress({ ...progress }); continue; }
    const employeeId = String(row.last_talked_employee_id ?? row.first_talked_employee_id ?? row.last_answered_employee_id ?? "").trim();
    const employeeName = String(row.last_talked_employee_full_name ?? row.first_talked_employee_full_name ?? row.last_answered_employee_full_name ?? "").trim().slice(0, 120);
    const recordUrl = row.full_record_file_link;
    if (!employeeId || !recordUrl) { progress.skipped++; onProgress({ ...progress }); continue; }
    try {
      rememberCrmEmployee(companyId, SOURCE, employeeId, employeeName);
      const response = await downloadRecord(recordUrl);
      const type = (response.headers.get("content-type") || "").toLowerCase();
      const extension = type.includes("wav") ? ".wav" : type.includes("ogg") ? ".ogg" : type.includes("mp4") ? ".m4a" : ".mp3";
      const managerId = managerByCrmId(companyId, SOURCE, employeeId);
      const stamp = new Date(now()).toISOString().replace(/[^0-9]/g, "").slice(0, 14);
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
      await importer(stream, verifiedActor, `uis-${employeeId}-${stamp}-${callId}${extension}`, managerId, undefined, { source: SOURCE, employeeId, callId });
      progress.imported++;
    } catch (error) {
      progress.errors++;
      const detail = error instanceof Error ? error.message : "Не удалось загрузить запись UIS / CoMagic";
      store.db.prepare("UPDATE uis_connections SET last_error=?,updated=? WHERE company_id=?").run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 250), now(), companyId);
    }
    onProgress({ ...progress });
  }
  const stamp = now();
  store.db.prepare("UPDATE uis_connections SET last_sync=?,last_error=?,status='connected',updated=? WHERE company_id=?")
    .run(stamp, progress.errors ? `Не удалось скачать ${progress.errors} записей из этой партии` : null, stamp, companyId);
  return progress;
}
export function recordFailure(companyId: number, error: unknown) {
  const detail = error instanceof Error ? error.message : "Ошибка синхронизации UIS / CoMagic";
  store.db.prepare("UPDATE uis_connections SET last_error=?,updated=? WHERE company_id=?").run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 300), now(), companyId);
}
