import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { managerByCrmId } from "./integrations.js";
import { rememberCrmEmployee, syncActor } from "./crm-connectors.js";
import type { User } from "./store.js";

const SOURCE = "zadarma";
const API = "https://api.zadarma.com";
const now = () => Date.now();
type Credentials = { apiKey: string; apiSecret: string };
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
    if (!result.apiKey || !result.apiSecret) throw new Error("empty credentials");
    return result;
  } catch { throw new UserError("Не удалось прочитать настройки Zadarma. Подключите интеграцию заново."); }
}
function connection(companyId: number) {
  return store.db.prepare("SELECT company_id,config,status FROM zadarma_connections WHERE company_id=?").get(companyId) as Connection | undefined;
}
export function connectionSummary(companyId: number) {
  const c = connection(companyId);
  const details = c ? store.db.prepare("SELECT last_sync,last_error FROM zadarma_connections WHERE company_id=?").get(companyId) as { last_sync: number | null; last_error: string | null } : null;
  return c ? { connected: c.status === "connected", lastSync: details?.last_sync ?? null, lastError: details?.last_error ?? null }
    : { connected: false, lastSync: null, lastError: null };
}
function phpEncode(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, "+");
}
function queryString(params: Record<string, string>) {
  return Object.keys(params).sort().map((key) => phpEncode(key) + "=" + phpEncode(params[key]!)).join("&");
}
function authorization(path: string, params: Record<string, string>, credentials: Credentials) {
  const query = queryString(params);
  // Zadarma's PHP example base64-encodes the default hexadecimal HMAC string,
  // not the raw 20-byte digest.
  const digest = crypto.createHmac("sha1", credentials.apiSecret).update(path + query + crypto.createHash("md5").update(query).digest("hex")).digest("hex");
  const signature = Buffer.from(digest, "ascii").toString("base64");
  return { query, header: credentials.apiKey + ":" + signature };
}
async function apiGet<T>(path: string, params: Record<string, string>, credentials: Credentials): Promise<T> {
  const auth = authorization(path, params, credentials);
  const response = await fetch(API + path + (auth.query ? "?" + auth.query : ""), { headers: { authorization: auth.header, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new UserError(`Zadarma вернул ошибку HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 10 * 1048576) throw new UserError("Zadarma вернул слишком большой ответ.");
  let payload: any;
  try { payload = JSON.parse(text); } catch { throw new UserError("Zadarma вернул некорректный ответ API."); }
  if (payload?.status !== "success") throw new UserError("Zadarma не принял ключ или запрос: " + String(payload?.message || "проверьте API-доступ").slice(0, 180));
  return payload as T;
}
function dates(days: number) {
  const end = new Date(now()), start = new Date(end.getTime() - days * 86400000);
  const stamp = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
  return { start: stamp(start), end: stamp(end) };
}
async function getStats(credentials: Credentials, days: number, limit: number) {
  const range = dates(days);
  const result = await apiGet<{ stats?: any[] }>("/v1/statistics/pbx/", { start: range.start, end: range.end, version: "2", limit: String(limit), skip: "0" }, credentials);
  return Array.isArray(result.stats) ? result.stats : [];
}
export async function testCredentials(user: User, apiKeyRaw: string, apiSecretRaw: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  const apiKey = apiKeyRaw.trim(), apiSecret = apiSecretRaw.trim();
  if (apiKey.length < 8 || apiKey.length > 256 || /[\r\n]/.test(apiKey)) throw new UserError("Проверьте API Key Zadarma.");
  if (apiSecret.length < 8 || apiSecret.length > 512 || /[\r\n]/.test(apiSecret)) throw new UserError("Проверьте Secret Key Zadarma.");
  const credentials = { apiKey, apiSecret };
  await getStats(credentials, 1, 1);
  const previous = connection(user.company_id), stamp = now();
  store.db.prepare(`INSERT INTO zadarma_connections(company_id,config,status,created,updated) VALUES(?,?,'connected',?,?)
    ON CONFLICT(company_id) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, seal(credentials), stamp, stamp);
  return { connected: true, wasConnected: !!previous };
}
export function disconnect(user: User) {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  store.db.prepare("DELETE FROM zadarma_connections WHERE company_id=?").run(user.company_id);
}
async function recordingResponse(credentials: Credentials, callId: string) {
  const result = await apiGet<{ link?: string; links?: string[] }>("/v1/pbx/record/request/", { call_id: callId, lifetime: "1800" }, credentials);
  const raw = result.link || result.links?.[0];
  if (!raw) throw new UserError("Zadarma не вернул запись для этого звонка.");
  let url: URL;
  try { url = new URL(raw); } catch { throw new UserError("Zadarma вернул некорректную ссылку на запись."); }
  if (url.protocol !== "https:" || url.hostname !== "api.zadarma.com" || url.username || url.password) throw new UserError("Zadarma вернул ссылку на запись с неожиданного адреса.");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(90000) });
  if (!response.ok || !response.body) throw new UserError(`Не удалось скачать запись Zadarma (HTTP ${response.status})`);
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (type && !type.startsWith("audio/")) throw new UserError("Zadarma вернул ответ без аудиозаписи.");
  if (Number(response.headers.get("content-length") || 0) > 500 * 1048576) throw new UserError("Запись Zadarma превышает допустимый размер 500 МБ.");
  return response;
}
export async function syncRecent(companyId: number, actor: User, days: number, maxNew: number, importer: Importer, onProgress: (progress: SyncProgress) => void) {
  const c = connection(companyId);
  if (!c || c.status !== "connected") throw new UserError("Сначала подключите Zadarma");
  const verifiedActor = syncActor(companyId);
  if (!verifiedActor) throw new UserError("Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
  const credentials = unseal(c.config), records = await getStats(credentials, Math.max(1, Math.min(30, days)), Math.max(1, Math.min(100, maxNew * 3)));
  const progress: SyncProgress = { scanned: 0, imported: 0, skipped: 0, duplicates: 0, errors: 0 };
  for (const row of records) {
    if (progress.imported >= maxNew) break;
    progress.scanned++;
    const callId = String(row.call_id ?? "").trim();
    if (!/^[0-9.]{1,64}$/.test(callId)) { progress.skipped++; onProgress({ ...progress }); continue; }
    if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source=? AND external_id=?").get(companyId, SOURCE, callId)) { progress.duplicates++; onProgress({ ...progress }); continue; }
    if (!(row.is_recorded === true || row.is_recorded === 1 || row.is_recorded === "true")) { progress.skipped++; onProgress({ ...progress }); continue; }
    try {
      const employeeId = String(row.sip ?? row.destination ?? "").trim().slice(0, 100);
      if (employeeId) rememberCrmEmployee(companyId, SOURCE, employeeId, employeeId);
      const response = await recordingResponse(credentials, callId);
      const type = (response.headers.get("content-type") || "").toLowerCase();
      const extension = type.includes("wav") ? ".wav" : type.includes("ogg") ? ".ogg" : type.includes("mp4") ? ".m4a" : ".mp3";
      const managerId = employeeId ? managerByCrmId(companyId, SOURCE, employeeId) : null;
      const stamp = new Date(now()).toISOString().replace(/[^0-9]/g, "").slice(0, 14);
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
      await importer(stream, verifiedActor, `zadarma-${employeeId || "unassigned"}-${stamp}-${callId.replace(/\./g, "-")}${extension}`, managerId, undefined, { source: SOURCE, employeeId, callId });
      progress.imported++;
    } catch (error) {
      progress.errors++;
      const detail = error instanceof Error ? error.message : "Не удалось загрузить запись Zadarma";
      store.db.prepare("UPDATE zadarma_connections SET last_error=?,updated=? WHERE company_id=?").run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 250), now(), companyId);
    }
    onProgress({ ...progress });
  }
  const stamp = now();
  store.db.prepare("UPDATE zadarma_connections SET last_sync=?,last_error=?,status='connected',updated=? WHERE company_id=?")
    .run(stamp, progress.errors ? `Не удалось скачать ${progress.errors} записей из этой партии` : null, stamp, companyId);
  return progress;
}
export function recordFailure(companyId: number, error: unknown) {
  const detail = error instanceof Error ? error.message : "Ошибка синхронизации Zadarma";
  store.db.prepare("UPDATE zadarma_connections SET last_error=?,updated=? WHERE company_id=?").run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 300), now(), companyId);
}
