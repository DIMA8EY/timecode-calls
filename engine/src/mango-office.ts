import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { managerByCrmId } from "./integrations.js";
import { syncActor } from "./crm-connectors.js";
import type { User } from "./store.js";

const now = () => Date.now();
const KEY = () => {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!raw || raw.length < 32) throw new UserError("Подключение телефонии пока не настроено на сервере. Напишите в поддержку.");
  return crypto.createHash("sha256").update(raw).digest();
};
function seal(value: string) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", KEY(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
function unseal(value: string) {
  try {
    const [iv, tag, body] = value.split(".");
    const d = crypto.createDecipheriv("aes-256-gcm", KEY(), Buffer.from(iv!, "base64url"));
    d.setAuthTag(Buffer.from(tag!, "base64url"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(body!, "base64url")), d.final()]).toString("utf8")) as MangoCredentials;
  } catch { throw new UserError("Не удалось прочитать настройки Mango Office. Подключите интеграцию заново."); }
}
type MangoCredentials = { apiKey: string; apiSalt: string };
type MangoConnection = { company_id: number; endpoint_id: string; config: string; status: string };
export type MangoEvent = { entry_id?: string; product_id?: number; user_id?: number; timestamp?: number; recording_id?: string };

function connection(companyId: number) {
  return store.db.prepare("SELECT company_id,endpoint_id,config,status FROM mango_connections WHERE company_id=?")
    .get(companyId) as MangoConnection | undefined;
}
function safeEqual(a: string, b: string) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function signature(apiKey: string, json: string, apiSalt: string) {
  return crypto.createHash("sha256").update(apiKey + json + apiSalt, "utf8").digest("hex");
}

export function connectionSummary(companyId: number, baseUrl = "") {
  const c = connection(companyId);
  const details = c ? store.db.prepare("SELECT last_sync,last_error FROM mango_connections WHERE company_id=?").get(companyId) as {last_sync:number|null;last_error:string|null} : null;
  return c ? { connected: c.status === "connected", status: c.status, callbackUrl: `${baseUrl.replace(/\/$/, "")}/api/integrations/mango/events/${c.endpoint_id}`, lastSync: details?.last_sync ?? null, lastError: details?.last_error ?? null }
    : { connected: false, status: "disconnected", callbackUrl: "", lastSync: null, lastError: null };
}

export function saveConnection(user: User, apiKey: string, apiSalt: string, baseUrl = "") {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  const key = apiKey.trim(), salt = apiSalt.trim();
  if (key.length < 8 || key.length > 256 || !/^[A-Za-z0-9._-]+$/.test(key)) throw new UserError("Проверьте API Key Mango Office");
  if (salt.length < 8 || salt.length > 256 || !/^[A-Za-z0-9._-]+$/.test(salt)) throw new UserError("Проверьте API Salt Mango Office");
  const current = connection(user.company_id), endpointId = current?.endpoint_id || crypto.randomUUID(), stamp = now();
  store.db.prepare(`INSERT INTO mango_connections(company_id,endpoint_id,config,status,created,updated)
    VALUES(?,?,?,'connected',?,?) ON CONFLICT(company_id) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, endpointId, seal(JSON.stringify({ apiKey: key, apiSalt: salt })), stamp, stamp);
  return { connected: true, callbackUrl: `${baseUrl.replace(/\/$/, "")}/api/integrations/mango/events/${endpointId}` };
}

export function disconnect(user: User) {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  store.db.prepare("DELETE FROM mango_connections WHERE company_id=?").run(user.company_id);
}

/** Подпись Mango: SHA-256(api_key + исходная строка json + api_salt). */
export function verifyEvent(endpointId: string, apiKey: string, sign: string, json: string): { companyId: number; event: MangoEvent } | null {
  const c = store.db.prepare("SELECT company_id,config,status FROM mango_connections WHERE endpoint_id=?")
    .get(endpointId) as { company_id: number; config: string; status: string } | undefined;
  if (!c || c.status !== "connected" || json.length > 60000 || apiKey.length > 256 || sign.length !== 64) return null;
  try {
    const credentials = unseal(c.config), expected = signature(credentials.apiKey, json, credentials.apiSalt);
    if (!safeEqual(credentials.apiKey, apiKey) || !safeEqual(expected, sign.toLowerCase())) return null;
    const event = JSON.parse(json) as MangoEvent;
    if (!event || typeof event !== "object" || typeof event.recording_id !== "string" || !event.recording_id || event.recording_id.length > 128
      || !Number.isInteger(event.user_id) || Number(event.user_id) < -1
      || (event.timestamp !== undefined && (!Number.isInteger(event.timestamp) || Math.abs(now() / 1000 - Number(event.timestamp)) > 7 * 86400))) return null;
    return { companyId: c.company_id, event };
  } catch { return null; }
}

function audioExtension(contentType: string) {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  return ({ "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/aac": ".aac" } as Record<string, string>)[type] || ".mp3";
}

async function recordingResponseOnce(credentials: MangoCredentials, recordingId: string) {
  const json = JSON.stringify({ recording_id: recordingId, action: "download" });
  const form = new URLSearchParams({ vpbx_api_key: credentials.apiKey, sign: signature(credentials.apiKey, json, credentials.apiSalt), json });
  const response = await fetch("https://app.mango-office.ru/vpbx/queries/recording/post", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "audio/mpeg" }, body: form,
    redirect: "manual", signal: AbortSignal.timeout(30000),
  });
  if (response.status === 200) {
    const type = response.headers.get("content-type") || "";
    if (type && !type.toLowerCase().startsWith("audio/")) throw new UserError("Mango Office вернул ответ без аудиозаписи");
    return response;
  }
  if (response.status !== 301 && response.status !== 302 && response.status !== 303 && response.status !== 307 && response.status !== 308) {
    throw new UserError(`Mango Office не выдал запись (HTTP ${response.status})`);
  }
  const location = response.headers.get("location");
  if (!location) throw new UserError("Mango Office не вернул временный адрес аудиофайла");
  let url: URL;
  try { url = new URL(location, "https://app.mango-office.ru"); } catch { throw new UserError("Mango Office вернул некорректный адрес аудиофайла"); }
  if (url.protocol !== "https:" || (url.hostname !== "mango-office.ru" && !url.hostname.endsWith(".mango-office.ru")) || url.username || url.password) {
    throw new UserError("Mango Office вернул аудиофайл с неожиданного адреса");
  }
  const file = await fetch(url, { headers: { accept: "audio/mpeg" }, redirect: "error", signal: AbortSignal.timeout(120000) });
  if (!file.ok || !file.body) throw new UserError(`Не удалось скачать запись Mango Office (HTTP ${file.status})`);
  const type = file.headers.get("content-type") || "";
  if (type && !type.toLowerCase().startsWith("audio/")) throw new UserError("Mango Office вернул ответ без аудиозаписи");
  const length = Number(file.headers.get("content-length") || 0);
  if (length > 500 * 1048576) throw new UserError("Запись Mango Office превышает допустимый размер 500 МБ");
  return file;
}

async function recordingResponse(credentials: MangoCredentials, recordingId: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await recordingResponseOnce(credentials, recordingId); }
    catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : "";
      if (attempt === 3 || !/HTTP (?:404|429|5\d\d)|не выдал запись|не вернул временный адрес/i.test(message)) break;
      await new Promise((resolve) => setTimeout(resolve, 750 * (2 ** attempt)));
    }
  }
  throw lastError;
}

export async function importRecording(companyId: number, employeeIdRaw: number, recordingId: string,
  importAudio: (stream: IncomingMessage, user: User, filename: string, managerId: number | null, externalId: string | undefined, crm: { source: string; employeeId: string; callId: string }) => Promise<number>) {
  const c = connection(companyId);
  if (!c || c.status !== "connected") throw new UserError("Подключение Mango Office отключено");
  if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source='mango' AND external_id=?").get(companyId, recordingId)) return { duplicate: true };
  const actor = store.companyIsBlocked(companyId) ? null : syncActor(companyId);
  if (!actor) throw new UserError("Для компании пока нет активного пользователя, который может принять запись");
  const credentials = unseal(c.config), employeeId = String(employeeIdRaw);
  const employeeName = store.db.prepare("SELECT display_name FROM crm_employees WHERE company_id=? AND source='mango' AND employee_id=?")
    .get(companyId, employeeId) as { display_name: string } | undefined;
  store.db.prepare(`INSERT INTO crm_employees(company_id,source,employee_id,display_name,updated) VALUES(?,'mango',?,?,?)
    ON CONFLICT(company_id,source,employee_id) DO UPDATE SET updated=excluded.updated`).run(companyId, employeeId, employeeName?.display_name || "", now());
  const response = await recordingResponse(credentials, recordingId);
  const extension = audioExtension(response.headers.get("content-type") || "audio/mpeg");
  const stamp = new Date(now()).toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  const filename = `mango-${employeeId}-${stamp}-${crypto.randomBytes(3).toString("hex")}${extension}`;
  const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
  const managerId = managerByCrmId(companyId, "mango", employeeId);
  const id = await importAudio(stream, actor, filename, managerId, undefined, { source: "mango", employeeId, callId: recordingId });
  store.db.prepare("UPDATE mango_connections SET last_sync=?,last_error=NULL,status='connected',updated=? WHERE company_id=?").run(now(), now(), companyId);
  return { id, duplicate: false };
}

export function recordFailure(companyId: number, error: unknown) {
  const detail = error instanceof Error ? error.message : "Ошибка получения записи Mango Office";
  store.db.prepare("UPDATE mango_connections SET last_error=?,updated=? WHERE company_id=?")
    .run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 300), now(), companyId);
}
