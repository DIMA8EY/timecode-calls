import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { checkWebhookUrl, managerByCrmId } from "./integrations.js";
import type { User } from "./store.js";

const now = () => Date.now();
const KEY = () => {
  const raw = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (!raw || raw.length < 32) throw new UserError("Подключение CRM пока не настроено на сервере. Напишите в поддержку.");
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
    return Buffer.concat([d.update(Buffer.from(body!, "base64url")), d.final()]).toString("utf8");
  } catch { throw new UserError("Не удалось прочитать сохранённые настройки CRM. Переподключите интеграцию."); }
}
function row(companyId: number, source: string) {
  return store.db.prepare("SELECT config,status,last_sync,last_error FROM crm_connections WHERE company_id=? AND source=?")
    .get(companyId, source) as { config: string; status: string; last_sync: number | null; last_error: string | null } | undefined;
}
export function connectionSummary(companyId: number, baseUrl = "") {
  const out: Record<string, unknown> = {};
  for (const source of ["bitrix24", "amocrm"]) {
    const r = row(companyId, source);
    out[source] = r ? { connected: true, status: r.status, lastSync: r.last_sync, lastError: r.last_error } : { connected: false, status: "disconnected", lastSync: null, lastError: null };
  }
  return { configured: !!process.env.INTEGRATION_ENCRYPTION_KEY && process.env.INTEGRATION_ENCRYPTION_KEY.length >= 32, connections: out,
    bitrixEvent: bitrixEventInfo(companyId, baseUrl) };
}
export function bitrixEventInfo(companyId: number, baseUrl = "") {
  if(row(companyId,"bitrix24")) store.db.prepare("INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)").run(companyId,crypto.randomUUID(),now(),now());
  const event = store.db.prepare("SELECT endpoint_id,application_token_hash FROM bitrix_event_endpoints WHERE company_id=?").get(companyId) as {endpoint_id:string;application_token_hash:string|null}|undefined;
  return event ? { url: baseUrl.replace(/\/$/, "") + "/api/integrations/bitrix24/events/" + event.endpoint_id, configured: !!event.application_token_hash } : null;
}
export async function saveBitrixWebhook(user: User, value: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  const raw = value.trim();
  let url: URL;
  try { url = new URL(raw); } catch { throw new UserError("Вставьте полный адрес входящего вебхука Битрикс24"); }
  if (!/^\/rest\/\d+\/[A-Za-z0-9]+\/?$/.test(url.pathname)) throw new UserError("В адресе должен быть входящий вебхук Битрикс24 из раздела разработчика");
  if (url.search || url.hash) throw new UserError("Удалите параметры после адреса входящего вебхука");
  await checkWebhookUrl(url.toString());
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  await bitrixRequest(url.toString(), "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": new Date(now() - 86400000).toISOString() }, SORT: "ID", ORDER: "DESC", start: 0 });
  const t = now();
  store.db.prepare(`INSERT INTO crm_connections(company_id,source,config,status,created,updated)
    VALUES(?,'bitrix24',?,'connected',?,?) ON CONFLICT(company_id,source) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, seal(url.toString()), t, t);
  store.db.prepare(`INSERT OR IGNORE INTO bitrix_event_endpoints(company_id,endpoint_id,created,updated) VALUES(?,?,?,?)`)
    .run(user.company_id, crypto.randomUUID(), t, t);
  return { connected: true };
}
export function setBitrixEventToken(user: User, token: string) {
  if (user.role === "mgr") throw new UserError("Настройку выполняет владелец или РОП");
  const value = token.trim();
  if (value.length < 16 || value.length > 200) throw new UserError("Вставьте Application token из настроек исходящего вебхука Bitrix24");
  const changed = store.db.prepare("UPDATE bitrix_event_endpoints SET application_token_hash=?,updated=? WHERE company_id=?")
    .run(crypto.createHash("sha256").update(value).digest("hex"), now(), user.company_id).changes;
  if (!changed) throw new UserError("Сначала подключите Битрикс24");
  return { configured: true };
}
export function verifyBitrixEvent(endpointId: string, token: string) {
  const row = store.db.prepare(`SELECT e.company_id,e.application_token_hash FROM bitrix_event_endpoints e
    JOIN crm_connections c ON c.company_id=e.company_id AND c.source='bitrix24' AND c.status IN ('connected','error')
    WHERE e.endpoint_id=?`).get(endpointId) as {company_id:number;application_token_hash:string|null}|undefined;
  if (!row?.application_token_hash || token.length < 16 || token.length > 200) return null;
  const expected=Buffer.from(row.application_token_hash,"hex"), actual=Buffer.from(crypto.createHash("sha256").update(token).digest("hex"),"hex");
  return expected.length===actual.length && crypto.timingSafeEqual(expected,actual) ? row.company_id : null;
}
export function connectedBitrixCompanyIds() {
  return (store.db.prepare("SELECT company_id FROM crm_connections WHERE source='bitrix24' AND status IN ('connected','error') ORDER BY company_id").all() as {company_id:number}[]).map(x=>x.company_id);
}
export function syncActor(companyId: number): User | null {
  if (store.companyIsBlocked(companyId) || !store.hasDataBasisAcknowledgement(companyId)) return null;
  if(store.companyAccess(companyId).state==="expired" || store.quota(companyId).left<=0) return null;
  const users=store.listUsers(companyId) as Array<User & {active:number}>;
  const actor=users.filter(u=>(u.role==="owner"||u.role==="rop")&&u.active&&store.isEmailVerified(u.id)).sort((a,b)=>(a.role==="owner"?-1:1)-(b.role==="owner"?-1:1))[0];
  return actor ? {id:actor.id,company_id:companyId,email:actor.email,name:actor.name,role:actor.role} : null;
}
function saveCrmEmployee(companyId:number, employeeId:string, displayName:string) {
  if (!employeeId) return;
  rememberCrmEmployee(companyId, "bitrix24", employeeId, displayName);
}
export function rememberCrmEmployee(companyId:number, source:string, employeeId:string, displayName:string) {
  if (!employeeId) return;
  const name=displayName.trim().replace(/\s+/g," ").slice(0,120) || "";
  store.db.prepare(`INSERT INTO crm_employees(company_id,source,employee_id,display_name,updated) VALUES(?,?,?,?,?)
    ON CONFLICT(company_id,source,employee_id) DO UPDATE SET display_name=CASE WHEN excluded.display_name!='' THEN excluded.display_name ELSE crm_employees.display_name END,updated=excluded.updated`)
    .run(companyId,source,employeeId,name,now());
}
export function listCrmEmployees(companyId:number) {
  return store.db.prepare(`SELECT c.crm_source source,c.crm_manager_id employeeId,
      COALESCE(NULLIF(e.display_name,''),c.crm_manager_id) name,COUNT(*) calls,
      l.manager_id managerId,u.name managerName
    FROM calls c LEFT JOIN crm_employees e ON e.company_id=c.company_id AND e.source=c.crm_source AND e.employee_id=c.crm_manager_id
    LEFT JOIN crm_manager_links l ON l.company_id=c.company_id AND l.crm_source=c.crm_source AND l.crm_manager_id=c.crm_manager_id
    LEFT JOIN users u ON u.id=l.manager_id AND u.company_id=c.company_id
    WHERE c.company_id=? AND c.crm_source IS NOT NULL AND c.crm_manager_id IS NOT NULL
    GROUP BY c.crm_source,c.crm_manager_id ORDER BY calls DESC LIMIT 200`).all(companyId);
}
export function disconnect(user: User, source: "bitrix24" | "amocrm") {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  store.db.prepare("DELETE FROM crm_connections WHERE company_id=? AND source=?").run(user.company_id, source);
}

type BitrixCall = {
  ID?: string; CALL_ID?: string; EXTERNAL_CALL_ID?: string | null; PORTAL_USER_ID?: string;
  CALL_START_DATE?: string; CALL_DURATION?: string; CALL_RECORD_URL?: string | null;
  CALL_CATEGORY?: string; CALL_FAILED_CODE?: string;
};
async function bitrixRequest(endpoint: string, method: string, params: Record<string, unknown>) {
  const url = new URL(method + ".json", endpoint.endsWith("/") ? endpoint : endpoint + "/");
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => null) as { result?: unknown; error?: string; error_description?: string; next?: number } | null;
  if (!response.ok || !data || data.error) throw new UserError(`Битрикс24: ${data?.error_description || data?.error || `ошибка ${response.status}`}`);
  return data;
}
function safeRecordingUrl(raw: string, portalHost: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UserError("Битрикс24 вернул некорректную ссылку на запись"); }
  const isPortalRecording = u.hostname.toLowerCase() === portalHost.toLowerCase();
  const isTimecodeSample = u.hostname.toLowerCase() === "timecode-calls.ru" && u.pathname === "/assets/example-call.wav";
  if (u.protocol !== "https:" || (!isPortalRecording && !isTimecodeSample) || u.username || u.password) throw new UserError("Битрикс24 вернул ссылку на запись с неожиданного адреса");
  return u;
}
function fileExtension(url: URL, contentType: string) {
  const pathExt = url.pathname.match(/\.(mp3|wav|ogg|m4a|aac|webm)$/i)?.[0]?.toLowerCase();
  if (pathExt) return pathExt;
  const type = contentType.split(";")[0]!.toLowerCase();
  return ({ "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/webm": ".webm" } as Record<string, string>)[type] || ".mp3";
}
export type BitrixSyncProgress = { scanned: number; imported: number; skipped: number; duplicates: number; truncated?: boolean };
export async function syncBitrix(user: User, days: number, importAudio: (stream: IncomingMessage, user: User, filename: string, managerId: number | null, externalId: string | undefined, crm: { source: string; employeeId: string; callId: string }) => Promise<number>, progress: (value: BitrixSyncProgress) => void = () => {}) {
  if (user.role === "mgr") throw new UserError("Синхронизацию запускает владелец или РОП");
  const saved = row(user.company_id, "bitrix24");
  if (!saved) throw new UserError("Сначала подключите Битрикс24");
  const endpoint = unseal(saved.config), portal = new URL(endpoint);
  const since = new Date(now() - Math.max(1, Math.min(30, Math.floor(days) || 7)) * 86400000).toISOString();
  let start = 0, scanned = 0, imported = 0, skipped = 0, duplicates = 0;
  const lookedUpEmployees=new Set<string>();
  try {
    while (start < 500) {
      const data = await bitrixRequest(endpoint, "voximplant.statistic.get", { FILTER: { ">=CALL_START_DATE": since }, SORT: "ID", ORDER: "ASC", start });
      const calls = Array.isArray(data.result) ? data.result as BitrixCall[] : [];
      scanned += calls.length;
      progress({ scanned, imported, skipped, duplicates });
      for (const call of calls) {
        const crmEmployeeId=String(call.PORTAL_USER_ID || "");
        if (crmEmployeeId && !lookedUpEmployees.has(crmEmployeeId)) {
          lookedUpEmployees.add(crmEmployeeId);
          const known=store.db.prepare("SELECT display_name,updated FROM crm_employees WHERE company_id=? AND source='bitrix24' AND employee_id=?").get(user.company_id,crmEmployeeId) as {display_name:string;updated:number}|undefined;
          if(!known || !known.display_name && known.updated<now()-86400000) {
            try {
              const users=await bitrixRequest(endpoint,"user.get",{FILTER:{ID:crmEmployeeId},SELECT:["ID","NAME","LAST_NAME","SECOND_NAME"]});
              const employee=Array.isArray(users.result)?(users.result as Array<{ID?:string;NAME?:string;LAST_NAME?:string;SECOND_NAME?:string}>)[0]:undefined;
              saveCrmEmployee(user.company_id,crmEmployeeId,employee?([employee.NAME,employee.LAST_NAME].filter(Boolean).join(" ") || [employee.LAST_NAME,employee.NAME,employee.SECOND_NAME].filter(Boolean).join(" ")):"");
            } catch { saveCrmEmployee(user.company_id,crmEmployeeId,""); /* ретраим user_brief не чаще раза в сутки */ }
          }
        }
        const callId = String(call.ID || call.CALL_ID || call.EXTERNAL_CALL_ID || "");
        if (!callId || !call.CALL_RECORD_URL || call.CALL_FAILED_CODE && call.CALL_FAILED_CODE !== "200") { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source='bitrix24' AND external_id=?").get(user.company_id, callId)) { duplicates++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const recording = safeRecordingUrl(call.CALL_RECORD_URL, portal.hostname);
        const response = await fetch(recording, { headers: { "user-agent": "TimecodeCalls/1.0", accept: "*/*", "accept-language": "ru-RU,ru;q=0.9,en;q=0.8", referer: portal.origin + "/" }, redirect: "manual", signal: AbortSignal.timeout(120000) });
        if (!response.ok || !response.body) { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const length = Number(response.headers.get("content-length") || 0);
        if (length > 500 * 1048576) { skipped++; progress({ scanned, imported, skipped, duplicates }); continue; }
        const ext = fileExtension(recording, response.headers.get("content-type") || "");
        const stamp = String(call.CALL_START_DATE || "").replace(/[^0-9]/g, "").slice(0, 14);
        const filename = `bitrix24-${callId}-${stamp || Date.now()}${ext}`;
        const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
        const managerId = managerByCrmId(user.company_id, "bitrix24", crmEmployeeId);
        await importAudio(stream, user, filename, managerId, undefined, { source: "bitrix24", employeeId: crmEmployeeId, callId });
        imported++;
        progress({ scanned, imported, skipped, duplicates });
      }
      if (calls.length < 50 || !calls.length || data.next == null) break;
      start = data.next;
    }
    const truncated = start >= 500;
    store.db.prepare("UPDATE crm_connections SET last_sync=?,last_error=NULL,status='connected',updated=? WHERE company_id=? AND source='bitrix24'").run(now(), now(), user.company_id);
    return { scanned, imported, skipped, duplicates, ...(truncated ? { truncated: true } : {}) };
  } catch (e) {
    const message = (e instanceof Error ? e.message : "Ошибка синхронизации").replaceAll(endpoint, "[адрес Битрикс24 скрыт]").replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 300);
    store.db.prepare("UPDATE crm_connections SET last_error=?,status='error',updated=? WHERE company_id=? AND source='bitrix24'").run(message, now(), user.company_id);
    throw new UserError(message);
  }
}
