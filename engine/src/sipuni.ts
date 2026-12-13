import crypto from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import * as store from "./store.js";
import { UserError } from "./errors.js";
import { managerByCrmId } from "./integrations.js";
import { syncActor, rememberCrmEmployee } from "./crm-connectors.js";
import type { User } from "./store.js";

const now = () => Date.now();
const SOURCE = "sipuni";
const API = "https://sipuni.com/api/statistic";
type Credentials = { user: string; secret: string };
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
    const [iv, tag, body] = value.split(".");
    const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv!, "base64url"));
    decipher.setAuthTag(Buffer.from(tag!, "base64url"));
    const result = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body!, "base64url")), decipher.final()]).toString("utf8")) as Credentials;
    if (!result.user || !result.secret) throw new Error("empty credentials");
    return result;
  } catch { throw new UserError("Не удалось прочитать настройки SIPuni. Подключите интеграцию заново."); }
}

export function pilotCompanyId() {
  const id = Number(process.env.SIPUNI_PILOT_COMPANY_ID || 0);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
export function isPilotCompany(companyId: number) { return pilotCompanyId() === companyId; }
function assertPilot(companyId: number) {
  if (!isPilotCompany(companyId)) throw new UserError("SIPuni сейчас доступен только в пилотном кабинете.");
}
function connection(companyId: number) {
  assertPilot(companyId);
  return store.db.prepare("SELECT company_id,config,status FROM sipuni_connections WHERE company_id=?")
    .get(companyId) as Connection | undefined;
}
export function connectionSummary(companyId: number) {
  const c = connection(companyId);
  const details = c ? store.db.prepare("SELECT last_sync,last_error FROM sipuni_connections WHERE company_id=?")
    .get(companyId) as { last_sync: number | null; last_error: string | null } : null;
  return c ? { connected: c.status === "connected", lastSync: details?.last_sync ?? null, lastError: details?.last_error ?? null }
    : { connected: false, lastSync: null, lastError: null };
}

function signature(values: string[], secret: string) {
  return crypto.createHash("md5").update(values.concat(secret).join("+"), "utf8").digest("hex");
}
async function postCsv(path: string, params: Record<string, string>, fieldsInSignature: string[], secret: string) {
  const form = new URLSearchParams(params);
  form.set("hash", signature(fieldsInSignature.map((key) => params[key] || ""), secret));
  const response = await fetch(`${API}/${path}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/csv,text/plain,*/*" },
    body: form, redirect: "error", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new UserError(`SIPuni вернул ошибку HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 10 * 1048576) throw new UserError("SIPuni вернул слишком большой список. Ограничьте размер выгрузки.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder("windows-1251").decode(bytes); }
  text = text.replace(/^\uFEFF/, "").trim();
  if (!text || /(?:invalid|incorrect|wrong|error|ошиб|неверн|не авториз|access denied)/i.test(text.slice(0, 500))) {
    throw new UserError("SIPuni не принял доступ или не вернул CSV. Проверьте номер и ключ API статистики.");
  }
  return text;
}

export async function testCredentials(user: User, userNumber: string, secret: string) {
  if (user.role === "mgr") throw new UserError("Подключение настраивает владелец или РОП");
  assertPilot(user.company_id);
  const account = userNumber.trim(), key = secret.trim();
  if (!/^\d{3,32}$/.test(account)) throw new UserError("Введите номер SIPuni из кабинета интеграции API");
  if (key.length < 8 || key.length > 512 || /[\r\n]/.test(key)) throw new UserError("Проверьте секретный ключ SIPuni");
  // Проверяем именно включённый в SIPuni доступ к статистике, не сохраняя секрет до ответа.
  await postCsv("operators", { user: account }, ["user"], key);
  const previous = connection(user.company_id), stamp = now();
  store.db.prepare(`INSERT INTO sipuni_connections(company_id,config,status,created,updated)
    VALUES(?,?,'connected',?,?) ON CONFLICT(company_id) DO UPDATE SET config=excluded.config,status='connected',last_error=NULL,updated=excluded.updated`)
    .run(user.company_id, seal({ user: account, secret: key }), stamp, stamp);
  return { connected: true, wasConnected: !!previous };
}

export function disconnect(user: User) {
  if (user.role === "mgr") throw new UserError("Отключить интеграцию может владелец или РОП");
  assertPilot(user.company_id);
  store.db.prepare("DELETE FROM sipuni_connections WHERE company_id=?").run(user.company_id);
}

function parseRow(line: string, separator: string) {
  const cells: string[] = [];
  let cell = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === separator && !quoted) { cells.push(cell.trim()); cell = ""; }
    else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}
function parseCsv(text: string) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() && !/^sep=/i.test(line.trim()));
  if (!lines.length) throw new UserError("SIPuni вернул пустой список записей.");
  const first = lines[0]!;
  let separator = ";", top = -1;
  for (const candidate of [";", ",", "\t"]) {
    let count = 0, quoted = false;
    for (const ch of first) { if (ch === '"') quoted = !quoted; else if (ch === candidate && !quoted) count++; }
    if (count > top) { top = count; separator = candidate; }
  }
  return lines.map((line) => parseRow(line, separator));
}
const normalizeHeader = (s: string) => s.toLocaleLowerCase("ru-RU").replace(/[ё]/g, "е").replace(/[^a-zа-я0-9]+/g, "");
function findExportColumns(text: string) {
  const rows = parseCsv(text);
  let headerRow = -1, idIndex = -1, employeeIdIndex = -1, employeeNameIndex = -1;
  for (let r = 0; r < Math.min(rows.length, 8); r++) {
    const headers = rows[r]!.map(normalizeHeader);
    const candidateId = headers.findIndex((h) => ["id", "ид", "recordid", "recordingid", "recording", "идзаписи", "идзаписиразговора", "idзаписи"].includes(h)
      || /(?:record|recording|запис).*(?:id|ид)|(?:id|ид).*(?:record|recording|запис)/.test(h));
    if (candidateId < 0) continue;
    headerRow = r; idIndex = candidateId;
    employeeIdIndex = headers.findIndex((h) => /(?:employee|operator|сотрудник|оператор).*(?:id|номер|добавоч|extension)|(?:внутреннийномер|добавочный)/.test(h));
    employeeNameIndex = headers.findIndex((h) => /^(?:employee|operator|сотрудник|оператор|фиосотрудника|имясотрудника|сотрудникфио|операторфио)$/.test(h)
      || /(?:employee|operator|сотрудник|оператор).*(?:name|фио|имя)|(?:фиосотрудника|имясотрудника)/.test(h));
    if (employeeNameIndex < 0 && employeeIdIndex < 0) {
      employeeNameIndex = headers.findIndex((h) => /(?:numbersinvolved|ктораговаривал|кторазговаривал|сотрудник|оператор)/.test(h));
    }
    break;
  }
  if (headerRow < 0) throw new UserError("Не удалось прочитать заголовок CSV SIPuni и найти ID записи.");
  return rows.slice(headerRow + 1).map((cells) => {
    const callId = (cells[idIndex] || "").trim();
    const externalEmployeeId = employeeIdIndex >= 0 ? (cells[employeeIdIndex] || "").trim() : "";
    const employeeName = employeeNameIndex >= 0 ? (cells[employeeNameIndex] || "").trim() : "";
    const employeeId = (externalEmployeeId || employeeName).replace(/\s+/g, " ").slice(0, 100);
    return { callId, employeeId, employeeName: employeeName.slice(0, 120) };
  }).filter((row) => row.callId && row.callId.length <= 200);
}

async function fetchRecording(credentials: Credentials, recordingId: string) {
  const fields = { id: recordingId, user: credentials.user };
  const form = new URLSearchParams({ ...fields, hash: signature([recordingId, credentials.user], credentials.secret) });
  const response = await fetch(`${API}/record`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "audio/mpeg,audio/*,*/*" },
    body: form, redirect: "error", signal: AbortSignal.timeout(90000),
  });
  if (!response.ok || !response.body) throw new UserError(`SIPuni не выдал запись (HTTP ${response.status})`);
  const type = (response.headers.get("content-type") || "").toLowerCase();
  if (type && !type.startsWith("audio/")) {
    await response.body.cancel().catch(() => undefined);
    throw new UserError("SIPuni вернул ответ без аудиозаписи. Проверьте, что у звонка есть запись.");
  }
  const length = Number(response.headers.get("content-length") || 0);
  if (length > 500 * 1048576) {
    await response.body.cancel().catch(() => undefined);
    throw new UserError("Запись SIPuni превышает допустимый размер 500 МБ.");
  }
  return response;
}

function safeFilename(value: string) {
  return value.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 70) || "call";
}

export async function syncRecent(companyId: number, actor: User, maxNew: number, importer: Importer, onProgress: (progress: SyncProgress) => void) {
  const c = connection(companyId);
  if (!c || c.status !== "connected") throw new UserError("Сначала подключите SIPuni");
  if (!isPilotCompany(companyId)) throw new UserError("SIPuni сейчас доступен только в пилотном кабинете.");
  const verifiedActor = syncActor(companyId);
  if (!verifiedActor) throw new UserError("Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
  const credentials = unseal(c.config), limit = Math.max(1, Math.min(20, Math.trunc(maxNew) * 2));
  const csv = await postCsv("export/all", { user: credentials.user, limit: String(limit), order: "desc", page: "1" }, ["limit", "order", "page", "user"], credentials.secret);
  const records = findExportColumns(csv).slice(0, limit);
  const progress: SyncProgress = { scanned: 0, imported: 0, skipped: 0, duplicates: 0, errors: 0 };
  for (const row of records) {
    if (progress.imported >= maxNew) break;
    progress.scanned++;
    if (store.db.prepare("SELECT 1 FROM calls WHERE company_id=? AND crm_source=? AND external_id=?").get(companyId, SOURCE, row.callId)) {
      progress.duplicates++; onProgress({ ...progress }); continue;
    }
    try {
      if (row.employeeId) {
        const label = row.employeeName || (/^\d+$/.test(row.employeeId) ? `Сотрудник ${row.employeeId}` : row.employeeId);
        rememberCrmEmployee(companyId, SOURCE, row.employeeId, label);
      }
      const response = await fetchRecording(credentials, row.callId);
      const extension = (response.headers.get("content-type") || "").toLowerCase().includes("wav") ? ".wav"
        : (response.headers.get("content-type") || "").toLowerCase().includes("ogg") ? ".ogg"
          : (response.headers.get("content-type") || "").toLowerCase().includes("mp4") ? ".m4a" : ".mp3";
      const stamp = new Date(now()).toISOString().replace(/[^0-9]/g, "").slice(0, 14);
      const managerId = row.employeeId ? managerByCrmId(companyId, SOURCE, row.employeeId) : null;
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) as unknown as IncomingMessage;
      await importer(stream, verifiedActor, `sipuni-${safeFilename(row.employeeId || "unassigned")}-${stamp}-${safeFilename(row.callId)}${extension}`,
        managerId, undefined, { source: SOURCE, employeeId: row.employeeId, callId: row.callId });
      progress.imported++;
    } catch (error) {
      progress.errors++;
      const detail = error instanceof Error ? error.message : "Не удалось загрузить запись SIPuni";
      store.db.prepare("UPDATE sipuni_connections SET last_error=?,updated=? WHERE company_id=?")
        .run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 250), now(), companyId);
    }
    onProgress({ ...progress });
    if (progress.imported < maxNew) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const stamp = now();
  store.db.prepare("UPDATE sipuni_connections SET last_sync=?,last_error=?,status='connected',updated=? WHERE company_id=?")
    .run(stamp, progress.errors ? `Не удалось скачать ${progress.errors} записей из этой партии` : null, stamp, companyId);
  return progress;
}

export function recordFailure(companyId: number, error: unknown) {
  const detail = error instanceof Error ? error.message : "Ошибка синхронизации SIPuni";
  store.db.prepare("UPDATE sipuni_connections SET last_error=?,updated=? WHERE company_id=?")
    .run(detail.replace(/https?:\/\/\S+/g, "[ссылка скрыта]").slice(0, 250), now(), companyId);
}

