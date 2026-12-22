import http from "node:http";
import crypto from "node:crypto";
import { sendMail, smtpConfigured } from "./mailer.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { pickTranscriber } from "./transcribe/index.js";
import { analyzeYandex } from "./analyze-yandex.js";
import { RUBRIC } from "./rubric.js";
import { llmName, complete } from "./llm.js";
import { stepClient, gradeTraining, SCENARIO } from "./trainer.js";
import * as store from "./store.js";
import { adminAlertSummary, startAdminTelegram, telegramConfigured } from "./telegram-alerts.js";
import * as clientTelegram from "./client-telegram.js";
import { historyCutoff, clearHistoryView } from "./payment-history.js";
import { forwardShiftLead, shiftOrigin } from "./shift-leads.js";
import { ASSISTANT_QUESTIONS, salesAssistant } from "./sales-assistant.js";
import { UserError, userMsg } from "./errors.js";
import { NATIVE_EXT, CONVERTIBLE_EXT, canConvert, toMp3, probeDuration } from "./convert.js";
import { VOICES, FEMALE_VOICES, cleanVoice } from "./voices.js";
import { BUILTIN_CLIENTS, OBJECTIONS, INDUSTRIES, DEFAULT_OBJECTIONS, DIFFICULTY_NAME, DIFFICULTY_START, builtinClient, objectionById, type ClientDef } from "./clients.js";
import { PERSONAS } from "./personas.js";
import { classifyOutcome } from "./outcome.js";
import * as blog from "./blog.js";
import { buildCompanyExport, cleanupStaleExports } from "./data-export.js";
import type { Transcript } from "./types.js";
import { createCheckout, syncPending, handleWebhook, planView, billingConfigured, checkoutEnabled, legalVersions, listPayments, listRefundablePayments, pendingPayment, prepareRefund, executeRefund, syncRefund, listRefunds } from "./billing.js";
import * as integ from "./integrations.js";
import * as crmConnectors from "./crm-connectors.js";
import * as mangoOffice from "./mango-office.js";
import * as sipuni from "./sipuni.js";
import * as uis from "./uis.js";
import * as zadarma from "./zadarma.js";
import { BILLING_PERIODS, planPeriodQuote, PLANS } from "./plans.js";
import { checkNpd } from "./npd.js";
import * as academy from "./academy.js";
import * as academyAssessment from "./academy-assessment.js";
import * as academyCertificate from "./academy-certificate.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../web");
const DEMO = path.resolve(here, "../../demo");
const PARTNER_MATERIALS = path.resolve(process.env.PARTNER_MATERIALS_DIR || path.resolve(here, fs.existsSync(path.resolve(here, "../package.json")) ? "../data/partner-materials" : "../../data/partner-materials"));
const PORT = Number(process.env.PORT || 3000);
// Automated retention runs on new-policy data only. Pre-existing rows remain on hold until inventory approval.
function runDailyMaintenance() {
  try {
    const result = store.runRetentionSweep();
    if (result.errors) console.error("retention sweep had failures", result.errors);
    const integrity=store.storageIntegrityInventory();
    if(integrity.missingReferences||integrity.orphanFiles) console.error("audio storage integrity mismatch",{missingReferences:integrity.missingReferences,orphanFiles:integrity.orphanFiles,references:integrity.references,audioFiles:integrity.audioFiles});
  } catch { console.error("daily maintenance failed"); }
}
runDailyMaintenance();
const retentionTimer = setInterval(runDailyMaintenance, 24 * 60 * 60 * 1000);
retentionTimer.unref();
const MAX = 500 * 1048576;
const bitrixSyncJobs = new Map<number, { id: string; status: "running" | "done" | "error"; progress: crmConnectors.BitrixSyncProgress; result?: crmConnectors.BitrixSyncProgress; error?: string; updated: number }>();
const sipuniSyncJobs = new Map<number, { id: string; status: "running" | "done" | "error"; progress: sipuni.SyncProgress; result?: sipuni.SyncProgress; error?: string; updated: number }>();
const uisSyncJobs = new Map<number, { id: string; status: "running" | "done" | "error"; progress: uis.SyncProgress; result?: uis.SyncProgress; error?: string; updated: number }>();
const zadarmaSyncJobs = new Map<number, { id: string; status: "running" | "done" | "error"; progress: zadarma.SyncProgress; result?: zadarma.SyncProgress; error?: string; updated: number }>();
const mangoImports = new Set<string>();
function launchBitrixSync(companyId: number, actor: store.User, days: number) {
  const running=bitrixSyncJobs.get(companyId);
  if(running?.status==="running") return running;
  const job={id:crypto.randomUUID(),status:"running" as const,progress:{scanned:0,imported:0,skipped:0,duplicates:0},updated:Date.now()};
  bitrixSyncJobs.set(companyId,job);
  const importer=(stream:http.IncomingMessage, owner:store.User, filename:string, managerId:number|null, externalId:string|undefined, crm:{source:string;employeeId:string;callId:string})=>acceptUpload(stream,owner,filename,managerId,externalId,crm,true);
  void crmConnectors.syncBitrix(actor,days,importer,(progress)=>{
    const current=bitrixSyncJobs.get(companyId); if(current?.id===job.id) bitrixSyncJobs.set(companyId,{...current,progress,updated:Date.now()});
  }).then((result)=>{
    console.info("Bitrix sync completed",result);
    const current=bitrixSyncJobs.get(companyId); if(current?.id===job.id) bitrixSyncJobs.set(companyId,{...current,status:"done",progress:result,result,updated:Date.now()});
  }).catch((error)=>{
    const detail=(error instanceof Error?(error.stack||error.message):"Unknown sync error").replace(/https?:\/\/\S+/g,"[URL скрыта]").slice(0,1200);
    console.error("Bitrix sync failed",detail);
    const current=bitrixSyncJobs.get(companyId); if(current?.id===job.id) bitrixSyncJobs.set(companyId,{...current,status:"error",error:"Не удалось синхронизировать звонки. Проверьте вебхук, права и почту владельца.",updated:Date.now()});
  });
  return job;
}
function launchSipuniSync(companyId: number, actor: store.User, maxNew: number) {
  const running = sipuniSyncJobs.get(companyId);
  if (running?.status === "running") return running;
  const job = { id: crypto.randomUUID(), status: "running" as const, progress: { scanned: 0, imported: 0, skipped: 0, duplicates: 0, errors: 0 }, updated: Date.now() };
  sipuniSyncJobs.set(companyId, job);
  const importer = (stream: http.IncomingMessage, owner: store.User, filename: string, managerId: number | null, externalId: string | undefined,
    crm: { source: string; employeeId: string; callId: string }) => acceptUpload(stream, owner, filename, managerId, externalId, crm, true);
  void sipuni.syncRecent(companyId, actor, maxNew, importer, (progress) => {
    const current = sipuniSyncJobs.get(companyId);
    if (current?.id === job.id) sipuniSyncJobs.set(companyId, { ...current, progress, updated: Date.now() });
  }).then((result) => {
    console.info("SIPuni sync completed", result);
    const current = sipuniSyncJobs.get(companyId);
    if (current?.id === job.id) sipuniSyncJobs.set(companyId, { ...current, status: "done", progress: result, result, updated: Date.now() });
  }).catch((error) => {
    sipuni.recordFailure(companyId, error);
    console.error("SIPuni sync failed", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[URL скрыта]").slice(0, 400) : "unknown error");
    const current = sipuniSyncJobs.get(companyId);
    if (current?.id === job.id) sipuniSyncJobs.set(companyId, { ...current, status: "error", error: userMsg(error, "Не удалось синхронизировать SIPuni"), updated: Date.now() });
  });
  return job;
}
function launchUisSync(companyId: number, actor: store.User, days: number, maxNew: number) {
  const running=uisSyncJobs.get(companyId); if(running?.status==="running") return running;
  const job={id:crypto.randomUUID(),status:"running" as const,progress:{scanned:0,imported:0,skipped:0,duplicates:0,errors:0},updated:Date.now()}; uisSyncJobs.set(companyId,job);
  const importer=(stream:http.IncomingMessage,owner:store.User,filename:string,managerId:number|null,externalId:string|undefined,crm:{source:string;employeeId:string;callId:string})=>acceptUpload(stream,owner,filename,managerId,externalId,crm,true);
  void uis.syncRecent(companyId,actor,days,maxNew,importer,(progress)=>{const current=uisSyncJobs.get(companyId);if(current?.id===job.id)uisSyncJobs.set(companyId,{...current,progress,updated:Date.now()});})
    .then((result)=>{const current=uisSyncJobs.get(companyId);if(current?.id===job.id)uisSyncJobs.set(companyId,{...current,status:"done",progress:result,result,updated:Date.now()});})
    .catch((error)=>{uis.recordFailure(companyId,error);const current=uisSyncJobs.get(companyId);if(current?.id===job.id)uisSyncJobs.set(companyId,{...current,status:"error",error:userMsg(error,"Не удалось синхронизировать UIS / CoMagic"),updated:Date.now()});});
  return job;
}
function launchZadarmaSync(companyId: number, actor: store.User, days: number, maxNew: number) {
  const running=zadarmaSyncJobs.get(companyId); if(running?.status==="running") return running;
  const job={id:crypto.randomUUID(),status:"running" as const,progress:{scanned:0,imported:0,skipped:0,duplicates:0,errors:0},updated:Date.now()}; zadarmaSyncJobs.set(companyId,job);
  const importer=(stream:http.IncomingMessage,owner:store.User,filename:string,managerId:number|null,externalId:string|undefined,crm:{source:string;employeeId:string;callId:string})=>acceptUpload(stream,owner,filename,managerId,externalId,crm,true);
  void zadarma.syncRecent(companyId,actor,days,maxNew,importer,(progress)=>{const current=zadarmaSyncJobs.get(companyId);if(current?.id===job.id)zadarmaSyncJobs.set(companyId,{...current,progress,updated:Date.now()});})
    .then((result)=>{const current=zadarmaSyncJobs.get(companyId);if(current?.id===job.id)zadarmaSyncJobs.set(companyId,{...current,status:"done",progress:result,result,updated:Date.now()});})
    .catch((error)=>{zadarma.recordFailure(companyId,error);const current=zadarmaSyncJobs.get(companyId);if(current?.id===job.id)zadarmaSyncJobs.set(companyId,{...current,status:"error",error:userMsg(error,"Не удалось синхронизировать Zadarma"),updated:Date.now()});});
  return job;
}
function launchMangoImport(companyId: number, employeeId: number, recordingId: string) {
  const key = companyId + ":" + recordingId;
  if (mangoImports.has(key)) return;
  mangoImports.add(key);
  const importer=(stream:http.IncomingMessage, owner:store.User, filename:string, managerId:number|null, externalId:string|undefined, crm:{source:string;employeeId:string;callId:string})=>acceptUpload(stream,owner,filename,managerId,externalId,crm,true);
  void mangoOffice.importRecording(companyId, employeeId, recordingId, importer)
    .catch((error) => {
      mangoOffice.recordFailure(companyId, error);
      console.error("Mango Office recording import failed", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[URL скрыта]").slice(0, 400) : "unknown error");
    })
    .finally(() => mangoImports.delete(key));
}
function pollConnectedBitrix(){
  const companies=crmConnectors.connectedBitrixCompanyIds();let started=0;
  for(const companyId of companies) {
    if(bitrixSyncJobs.get(companyId)?.status==="running") continue;
    const actor=crmConnectors.syncActor(companyId);
    if(actor){launchBitrixSync(companyId,actor,3);started++;}
  }
  if(companies.length)console.info("Bitrix scheduled poll",{connections:companies.length,started});
}
const bitrixPollTimer=setInterval(pollConnectedBitrix,180000);
bitrixPollTimer.unref();

async function bitrixEventPayload(req:http.IncomingMessage) {
  const raw=(await body(req,65536)).toString("utf8");
  if((req.headers["content-type"]||"").includes("application/json")) {
    try { return JSON.parse(raw) as Record<string,any>; } catch { throw new HttpError(400,"Некорректное событие Bitrix24"); }
  }
  const form=new URLSearchParams(raw), auth:Record<string,string>={}, data:Record<string,string>={};
  for(const [key,value] of form) {
    const a=key.match(/^auth\[([^\]]+)\]$/), d=key.match(/^data\[([^\]]+)\]$/);
    if(a) auth[a[1]!]=value; else if(d) data[d[1]!]=value;
  }
  return {event:form.get("event")||"",auth,data};
}

function loadEnv() {
  if (process.env.SKIP_DOTENV) return; // тесты не должны подхватывать боевые ключи из .env
  const f = path.resolve(here, "../.env");
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    const k = m?.[1], v = m?.[2];
    if (k && v && !process.env[k]) process.env[k] = v;
  }
}
loadEnv();
const bitrixInitialPoll=setTimeout(pollConnectedBitrix,5000);
bitrixInitialPoll.unref();
cleanupStaleExports();
store.failStuckCalls();

/* ---------- утилиты ---------- */
class HttpError extends Error {
  constructor(public code: number, msg: string) { super(msg); }
}

/** Тело запроса пишется прямо в файл: запись на сотни мегабайт не оседает в памяти. */
function bodyToFile(req: http.IncomingMessage, dest: string, limit = MAX): Promise<number> {
  return new Promise((ok, fail) => {
    const out = fs.createWriteStream(dest);
    let n = 0, failed = false;
    const abort = (e: unknown) => { if (failed) return; failed = true; out.destroy(); fs.rmSync(dest, { force: true }); fail(e); };
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > limit) { abort(new HttpError(413, "Файл слишком большой")); req.destroy(); return; }
      if (!out.write(c)) { req.pause(); out.once("drain", () => req.resume()); }
    });
    req.on("end", () => { if (!failed) out.end(() => ok(n)); });
    req.on("error", abort);
    req.on("aborted", () => abort(new HttpError(400, "Загрузка прервана")));
    out.on("error", abort);
  });
}

/** Очередь обработки: одновременно не больше MAX_JOBS записей, остальные ждут (иначе параллельные разборы съедают память и платные вызовы). */
const MAX_JOBS = Math.max(1, Number(process.env.CALL_CONCURRENCY || 2));
let activeJobs = 0;
const jobQueue: (() => void)[] = [];
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  return new Promise((ok, fail) => {
    const run = () => { activeJobs++; job().then(ok, fail).finally(() => { activeJobs--; jobQueue.shift()?.(); }); };
    if (activeJobs < MAX_JOBS) run(); else jobQueue.push(run);
  });
}

function body(req: http.IncomingMessage, limit = MAX): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > limit) { fail(new HttpError(413, "Файл слишком большой")); req.destroy(); return; }
      parts.push(c);
    });
    req.on("end", () => ok(Buffer.concat(parts)));
    req.on("error", fail);
  });
}
async function json<T = Record<string, unknown>>(req: http.IncomingMessage, limit = 1048576): Promise<T> {
  let v: unknown;
  try { v = JSON.parse((await body(req, limit)).toString("utf8")); }
  catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, "Некорректный запрос"); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "Некорректный запрос");
  return v as T;
}
function send(res: http.ServerResponse, code: number, data: unknown, headers: Record<string, string | string[]> = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}
function cookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}
// Secure по умолчанию, если сайт на https (SITE_URL); COOKIE_SECURE=0 — явно отключить (для http на localhost).
const secure = () => (process.env.COOKIE_SECURE === "0" ? "" : process.env.COOKIE_SECURE === "1" || (process.env.SITE_URL || "").startsWith("https://") ? "; Secure" : "");
const sessionCookie = (token: string) => `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${store.SESSION_TTL_MS / 1000}${secure()}`;
const partnerSessionCookie = (token: string) => `partner_sid=${token}; HttpOnly; SameSite=Lax; Path=/api/partner; Max-Age=${store.PARTNER_SESSION_TTL_MS / 1000}${secure()}`;

/** Простая защита от перебора пароля: не больше 10 попыток за 15 минут с одного адреса. */
const attempts = new Map<string, number[]>();
function throttle(ip: string, max = 10) {
  const t = Date.now(), recent = (attempts.get(ip) ?? []).filter((x) => t - x < 15 * 60000);
  if (recent.length >= max) throw new HttpError(429, "Слишком много попыток. Подождите 15 минут.");
  recent.push(t); attempts.set(ip, recent);
}
// Без чистки Map растёт на каждый новый адрес.
setInterval(() => {
  const t = Date.now();
  for (const [k, v] of attempts) if (v.every((x) => t - x >= 15 * 60000)) attempts.delete(k);
}, 10 * 60000).unref();

/** За прокси (Render и т.п.) remoteAddress — адрес прокси; реальный клиент в X-Forwarded-For, если задан TRUST_PROXY=1. */
function clientIp(req: http.IncomingMessage): string {
  if (process.env.TRUST_PROXY === "1") {
    const xf = String(req.headers["x-forwarded-for"] || "").split(",").pop()?.trim();
    if (xf) return xf;
  }
  return req.socket.remoteAddress || "?";
}

/** История тренажёра приходит из браузера: проверяем форму и размер, прежде чем отдавать модели. */
function cleanHistory(h: unknown): { role: "user" | "assistant"; text: string }[] {
  if (!Array.isArray(h) || h.length > 200) throw new HttpError(400, "Некорректная история диалога");
  return h.map((m) => {
    const r = (m as { role?: unknown })?.role, t = (m as { text?: unknown })?.text;
    if ((r !== "user" && r !== "assistant") || typeof t !== "string") throw new HttpError(400, "Некорректная история диалога");
    return { role: r, text: t.slice(0, 1000) };
  });
}

const hasStt = () => !!((process.env.YANDEX_STT_KEY || process.env.YANDEX_API_KEY) && process.env.YANDEX_FOLDER_ID);

/** Моно-запись: распознавание делит речь на двух говорящих, но не знает, кто из них менеджер. Роли определяет модель по смыслу. */
async function assignRoles(t: Transcript): Promise<Transcript> {
  const tags = new Set(t.lines.map((l) => l.tag).filter(Boolean));
  if (tags.size < 2 || !llmName()) return t;
  const sample = t.lines.slice(0, 30).map((l) => `Говорящий ${l.tag}: ${l.text}`).join(String.fromCharCode(10));
  try {
    const ans = await complete(
      "Это начало телефонного разговора менеджера по продажам с клиентом. Определи, какой говорящий менеджер (представляется от компании, задаёт вопросы, предлагает услугу). Ответь одной цифрой: номер говорящего-менеджера.",
      [{ role: "user", text: sample }], 0);
    const mgr = ans.match(/\d/)?.[0];
    if (!mgr || !tags.has(mgr)) return t;
    return { ...t, lines: t.lines.map((l) => ({ ...l, who: l.tag === mgr ? "manager" : "client" })) };
  } catch { return t; }
}

function shapeAnalysis(a: Awaited<ReturnType<typeof analyzeYandex>>) {
  const titles = Object.fromEntries(RUBRIC.map((c) => [c.code, { title: c.title, block: c.block }]));
  return {
    score: a.scored.score, max: a.scored.max, byBlock: a.scored.byBlock, counts: a.scored.counts,
    lossAt: a.lossAt, rejected: a.rejected, model: a.model, transcript: a.transcript,
    findings: a.findings.map((f) => ({ ...f, ...(titles[f.code] ?? { title: f.code, block: "" }) })),
  };
}
const runAnalysis = (t: Transcript) => analyzeYandex(t);

function assertUploadAllowed(user: store.User) {
  if (!store.hasDataBasisAcknowledgement(user.company_id)) throw new HttpError(403, "Владелец компании должен подтвердить наличие правовых оснований для передачи записей на обработку");
  if (!store.isEmailVerified(user.id)) throw new HttpError(403, "Сначала подтвердите почту: ссылка в письме, которое мы отправили при регистрации");
}

/** Приём записи: проверки, поток в файл, постановка в очередь. Общий для кабинета и для API с ключом. */
async function acceptUpload(req: http.IncomingMessage, user: store.User, name: string, managerId: number | null, externalId?: string, crm?: { source: string; employeeId: string; callId: string }, trustedIntegration = false): Promise<number> {
  assertUploadAllowed(user);
  if (!trustedIntegration) throttle("upload:" + user.id, 60);
  const fext = path.extname(name).slice(1).toLowerCase();
  if (hasStt() && !NATIVE_EXT.has(fext) && !(CONVERTIBLE_EXT.has(fext) && canConvert())) throw new HttpError(400, `Формат .${fext || "?"} не поддерживается. Загрузите mp3, wav, ogg, amr или m4a.`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moment-"));
  const file = path.join(dir, "call" + (path.extname(name).replace(/[^.\w]/g, "") || ".mp3"));
  let id: number;
  let durableFile: string;
  try {
    if (!(await bodyToFile(req, file))) throw new HttpError(400, "Пустой файл");
    let duration = 0;
    if (hasStt()) {
      try { duration = await probeDuration(file); } catch (e) { throw new HttpError(400, userMsg(e, "Не удалось определить длительность файла")); }
    }
    try { id = store.createCall(user.company_id, user.id, managerId, name, duration, crm); }
    catch (e) { throw new HttpError(403, userMsg(e, "Не удалось загрузить")); }
    try { durableFile = store.persistAudio(id, file, path.extname(file) || ".mp3"); }
    catch {
      store.failCall(id, "Не удалось надёжно сохранить аудиозапись. Загрузите её ещё раз.");
      throw new HttpError(500, "Не удалось надёжно сохранить аудиозапись. Загрузите её ещё раз.");
    }
    fs.rmSync(dir, { recursive: true, force: true });
    if (externalId && !crm) integ.setExternalId(id, externalId);
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  enqueue(() => processCall(id, durableFile, name)).catch((e) => console.error("processCall", id, e));
  return id;
}

/** Обработка записи в фоне: пользователь не ждёт ответа запроса и может закрыть страницу. */
async function processCall(id: number, srcFile: string, filename: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moment-process-"));
  let file = srcFile;
  try {
    // Перед SpeechKit приводим любую запись к mono mp3: его маркировка говорящих не принимает stereo.
    if (hasStt()) {
      file = path.join(dir, "converted.mp3");
      await toMp3(srcFile, file);
    }
    // The original upload is already in durable storage; conversion and analysis use only temporary files.
    void filename;
    const tr = pickTranscriber();
    const t = await assignRoles(await tr.run(file));
    const transcriptCreatedAt = Date.now();
    if (!llmName()) throw new Error("Не задан ключ модели для разбора (YANDEX_GPT_KEY)");
    // Если до ЛПР не дозвонились (секретарь, автоответчик), звонок не оцениваем и в статистику не берём.
    const oc = await classifyOutcome(t);
    if (oc.kind === "no_contact") {
      store.finishCall(id, { duration: t.duration, score: null, lossAt: null, rejected: 0, model: "-", mock: tr.name === "mock", transcript: t, findings: [], transcriptCreatedAt, kind: "no_contact", reason: oc.reason });
      return;
    }
    const a = shapeAnalysis(await runAnalysis(t));
    store.finishCall(id, {
      duration: a.transcript.duration, score: a.score, lossAt: a.lossAt, rejected: a.rejected,
      model: a.model, mock: tr.name === "mock", transcript: a.transcript, findings: a.findings, transcriptCreatedAt, findingsCreatedAt: Date.now(),
    });
  } catch (e) {
    console.error("processCall", id, e);
    try { store.failCall(id, e instanceof UserError ? e.message : "Не удалось обработать запись. Попробуйте загрузить её ещё раз."); } catch (e2) { console.error("failCall", e2); }
  } finally {
    // Remove only processing artifacts. The original upload remains in durable storage.
    fs.rmSync(dir, { recursive: true, force: true });
    integ.notifyCall(id).catch((e) => console.error("notifyCall", e)); // уведомление CRM-вебхука
  }
}

/** Отдаёт запись с поддержкой Range, чтобы в плеере работала перемотка. */
const AUDIO_TYPES: Record<string, string> = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".opus": "audio/ogg", ".webm": "audio/webm" };
function serveAudio(req: http.IncomingMessage, res: http.ServerResponse, a: { file: string; name: string; filename: string }, download: boolean) {
  const size = fs.statSync(a.file).size;
  const type = AUDIO_TYPES[path.extname(a.name).toLowerCase()] ?? "application/octet-stream";
  const base = path.basename(a.filename, path.extname(a.filename)).replace(/[^\wЀ-ӿ.-]+/g, "_").slice(0, 80) || "call";
  const headers: Record<string, string> = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
  if (download) headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(base + path.extname(a.name))}`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Number(m[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end || start >= size) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); res.end(); return; }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
    fs.createReadStream(a.file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": String(size) });
  fs.createReadStream(a.file).pipe(res);
}

/** Партнёрские промоматериалы доступны только с действующей сессией кабинета. */
function servePartnerMaterialAsset(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string, downloadName: string, download = false) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, "Материал временно недоступен");
  const size = fs.statSync(file).size;
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = Math.min(range[1] && range[2] ? Number(range[2]) : size - 1, size - 1);
    if (start >= size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": "private, no-store" }); res.end(); return; }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
    if (req.method === "HEAD") { res.end(); return; }
    pipeline(fs.createReadStream(file, { start, end }), res, () => {});
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": String(size) });
  if (req.method === "HEAD") { res.end(); return; }
  pipeline(fs.createReadStream(file), res, () => {});
}

/* ---------- статика ---------- */
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".xml": "application/xml; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".mp4": "video/mp4",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".webmanifest", ".xml", ".txt"]);

/* Подтверждённые публичные реквизиты хранятся в коде; локальный operator.json не должен вернуть старый адрес при развёртывании. */
type Operator = { name?: string; inn?: string; email?: string; city?: string; telegram?: string };
const PUBLIC_OPERATOR: Operator = { name:"Сучков Дмитрий Алексеевич", inn:"771895196900", email:"support@timecode-calls.ru", city:"107392, г. Москва, ул. Знаменская, д. 8" };
function operator(): Operator {
  try { return { ...(JSON.parse(fs.readFileSync(path.resolve(here, "../operator.json"), "utf8")) as Operator), ...PUBLIC_OPERATOR }; } catch { return PUBLIC_OPERATOR; }
}
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** Адрес сайта для canonical, sitemap и соцсетей. Без SITE_URL берётся из запроса. */
function siteUrl(req: http.IncomingMessage): string {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, "");
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0]!.trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`).split(",")[0]!.trim();
  return `${proto}://${host.replace(/[^\w.:-]/g, "")}`;
}

function fillTemplate(html: string, req: http.IncomingMessage): string {
  const o = operator();
  const name = esc(o.name || "оператор");
  const inn = o.inn ? `, ИНН ${esc(o.inn)}` : "";
  const contact = o.email ? `по адресу ${esc(o.email)}` : "через форму заявки на главной странице сайта";
  const verify = process.env.YANDEX_VERIFICATION ? `<meta name="yandex-verification" content="${esc(process.env.YANDEX_VERIFICATION)}">` : "";
  return html
    .replaceAll("{{OP_NAME}}", name).replaceAll("{{OP_INN}}", inn).replaceAll("{{OP_CONTACT}}", contact)
    .replaceAll("{{OP_EMAIL}}", esc(o.email || "")).replaceAll("{{OP_CITY}}", esc(o.city || ""))
    .replaceAll("{{SITE_URL}}", esc(siteUrl(req))).replaceAll("{{YANDEX_VERIFICATION}}", verify)
    .replaceAll("{{METRIKA}}", METRIKA)
    // Шрифты встраиваются прямо в страницу: на один блокирующий запрос меньше.
    .replace("{{FONT_FACES}}", () => fontFaces())
    .replace("{{BLOG_LATEST}}", () => blog.latestCards(3));
}

const METRIKA = `<!-- Yandex.Metrika, runs by default; visitor can opt out in privacy settings -->
<script>(function(){
  var ID=113725045,KEY="timecode_analytics_optout_v1",NOTICE_KEY="timecode_cookie_notice_v2",TAG="https://mc.yandex.ru/metrika/tag.js?id="+ID;
  function maskFields(root){
    if(!root)return;
    if(root.matches&&root.matches("input,textarea"))root.classList.add("ym-disable-keys");
    if(root.querySelectorAll)root.querySelectorAll("input,textarea").forEach(function(el){el.classList.add("ym-disable-keys");});
  }
  function start(){
    if(window.__timecodeMetrikaStarted)return;
    window.__timecodeMetrikaStarted=true;
    maskFields(document.documentElement);
    if(window.MutationObserver&&document.documentElement)new MutationObserver(function(records){records.forEach(function(record){record.addedNodes.forEach(maskFields);});}).observe(document.documentElement,{childList:true,subtree:true});
    (function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};m[i].l=1*new Date();for(var j=0;j<document.scripts.length;j++){if(document.scripts[j].src===r)return;}k=e.createElement(t);a=e.getElementsByTagName(t)[0];k.async=1;k.src=r;a.parentNode.insertBefore(k,a);})(window,document,"script",TAG,"ym");
    var privateArea=/^\\/(?:app(?:\\/|$)|partner(?:$|\\/|s(?:\\/|$)))/.test(location.pathname);
    ym(ID,"init",{ssr:true,webvisor:!privateArea,clickmap:!privateArea,ecommerce:"dataLayer",referrer:document.referrer,url:location.href,accurateTrackBounce:true,trackLinks:true});
  }
  function showBanner(){
    if(!document.body||document.getElementById("timecode-cookie-banner"))return;
    var style=document.createElement("style");style.textContent="#timecode-cookie-banner{position:fixed;z-index:10000;left:50%;bottom:max(20px,env(safe-area-inset-bottom));width:min(480px,calc(100vw - 40px));transform:translateX(-50%);box-sizing:border-box;padding:20px 22px;border:1px solid #e5ddd3;border-radius:20px;background:#fffdfa;color:#211d19;box-shadow:0 16px 48px rgba(39,31,23,.16);font:15px/1.5 system-ui,-apple-system,sans-serif}#timecode-cookie-banner *{box-sizing:border-box}#timecode-cookie-banner strong{display:flex;align-items:center;gap:10px;margin-bottom:8px;color:#211d19;font-size:17px}#timecode-cookie-banner .tc-cookie-icon{width:23px;height:23px;flex:none;color:#c84a16}#timecode-cookie-banner p{margin:0;color:#625a52}#timecode-cookie-banner a{color:#a33a10;text-underline-offset:3px}#timecode-cookie-banner .tc-cookie-actions{display:flex;gap:10px;margin-top:16px}#timecode-cookie-banner button{min-height:42px;padding:9px 17px;border:1px solid #c84a16;border-radius:999px;background:#c84a16;color:#fff;font:600 14px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;transition:background .18s,border-color .18s,transform .18s}#timecode-cookie-banner button:hover{border-color:#a33a10;background:#a33a10;transform:translateY(-1px)}#timecode-cookie-banner button:focus-visible,#timecode-cookie-banner a:focus-visible{outline:2px solid #a33a10;outline-offset:3px}html[data-theme=dark] #timecode-cookie-banner{border-color:#39332e;background:#171513;color:#eee9e2;box-shadow:0 16px 54px rgba(0,0,0,.48)}html[data-theme=dark] #timecode-cookie-banner strong{color:#fff}html[data-theme=dark] #timecode-cookie-banner .tc-cookie-icon{color:#ff6a2b}html[data-theme=dark] #timecode-cookie-banner p{color:#b9b1a8}html[data-theme=dark] #timecode-cookie-banner a{color:#ff6a2b}html[data-theme=dark] #timecode-cookie-banner button{border-color:#ff6a2b;background:#ff6a2b;color:#17100b}html[data-theme=dark] #timecode-cookie-banner button:hover{border-color:#ff854f;background:#ff854f}html[data-theme=dark] #timecode-cookie-banner button:focus-visible,html[data-theme=dark] #timecode-cookie-banner a:focus-visible{outline-color:#ffd9a8}@media(max-width:520px){#timecode-cookie-banner{left:50%;bottom:max(12px,env(safe-area-inset-bottom));width:calc(100vw - 24px);transform:translateX(-50%);padding:17px 18px;border-radius:18px}}";document.head.appendChild(style);
    var box=document.createElement("section");box.id="timecode-cookie-banner";box.setAttribute("role","region");box.setAttribute("aria-label","Информация о cookie");box.innerHTML='<strong><svg class="tc-cookie-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5Z"/><circle cx="7.5" cy="10" r="1.15" fill="#fff"/><circle cx="11" cy="7" r="1" fill="#fff"/><circle cx="8.5" cy="15" r="1.1" fill="#fff"/><circle cx="14" cy="17" r="1.2" fill="#fff"/></svg>Сайт использует cookie</strong><p>Они нужны для работы кабинета и статистики посещений. Подробнее — в <a href="/privacy#analytics">политике конфиденциальности</a>.</p><div class="tc-cookie-actions"><button type="button" class="tc-cookie-accept">Понятно</button></div>';
    box.querySelector("button").addEventListener("click",function(){try{localStorage.setItem(NOTICE_KEY,"1");}catch(e){}box.remove();});document.body.appendChild(box);
  }
  window.timecodeCookieSettings=function(){try{localStorage.removeItem(NOTICE_KEY);}catch(e){}showBanner();};
  window.timecodeAnalyticsSettings=function(){try{if(localStorage.getItem(KEY)==="1")localStorage.removeItem(KEY);else localStorage.setItem(KEY,"1");}catch(e){}location.reload();};
  var optedOut=false,noticeSeen=false;try{optedOut=localStorage.getItem(KEY)==="1";noticeSeen=localStorage.getItem(NOTICE_KEY)==="1";}catch(e){}
  if(!optedOut)start();
  if(!noticeSeen){if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",showBanner,{once:true});else showBanner();}
})();</script>`;

async function sendVerification(req: http.IncomingMessage, user: { id: number; email: string; name: string }): Promise<boolean> {
  const link = (smtpConfigured() ? siteUrl(req) : 'http://' + (req.headers.host || 'localhost')) + '/api/auth/verify?token=' + store.createEmailToken(user.id);
  try {
    return await sendMail(user.email, 'Подтвердите почту в Таймкоде',
      `Здравствуйте, ${user.name}!\n\nЧтобы подтвердить почту, откройте ссылку (действует 48 часов):\n${link}\n\nЕсли вы не регистрировались в Таймкоде, просто проигнорируйте письмо.`);
  } catch (e) { console.error('mail error:', e instanceof Error ? e.message : e); return false; }
}
function notifyRegistration(company: string, name: string, email: string, role: string) {
  const time = new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
  const roleName = role === "rop" ? "Руководитель отдела продаж" : "Основатель";
  void notifyOwner("Новая регистрация в Таймкоде", `Компания: ${company}\nРоль: ${roleName}\nИмя: ${name}\nEmail: ${email}\nВремя: ${time}`);
}
async function notifyOwner(subject: string, body: string) {
  const to = operator().email || "support@timecode-calls.ru";
  try { return await sendMail(to, subject, body); }
  catch (e) { console.error("owner notification mail error:", e instanceof Error ? e.message : e); return false; }
}
function partnerPayoutSetup(partnerType: string) {
  if (store.partnerRequiresNpd(partnerType)) return `Чтобы получать выплаты, подтвердите статус НПД:\n1. Откройте приложение «Мой налог» или его веб-версию.\n2. Выберите регистрацию через подтверждённую учётную запись Госуслуг (или другой доступный способ) и завершите постановку на учёт. Это обычно занимает несколько минут.\n3. Вернитесь в кабинет Timecode Calls → «Обзор», введите ИНН из 12 цифр и подтвердите статус.\nИнструкция ФНС: https://npd.nalog.ru/app/`;
  const innLength = partnerType === "ООО" ? "10" : "12";
  return `Чтобы получать выплаты, откройте кабинет Timecode Calls → «Обзор» и укажите ИНН ${partnerType === "ООО" ? "ООО" : "ИП"} из ${innLength} цифр. Реквизиты проверит команда.`;
}
async function deliverPartnerPassword(issue: store.PartnerPasswordIssue, subject: string, body: string): Promise<boolean> {
  const previous=store.savePartnerPassword(issue.partner.id,issue.passHash);
  if(!previous) return false;
  let sent=false;
  try {
    sent=await sendMail(issue.partner.email,subject,body);
  } catch(e) {
    store.restorePartnerPassword(issue.partner.id,issue.passHash,previous);
    throw e;
  }
  if(!sent){store.restorePartnerPassword(issue.partner.id,issue.passHash,previous);return false;}
  try { store.revokePartnerSessions(issue.partner.id); }
  catch(e) { console.error("partner session revocation error:",e instanceof Error?e.message:"session error"); }
  return true;
}
async function sendPartnerWelcomeEmail(req: http.IncomingMessage, email: string, partnerType: string, referralUrl: string, approved = false) {
  if (!smtpConfigured()) return false;
  const login = await store.preparePartnerPassword(email);
  if (!login) return false;
  const cabinetUrl = `${siteUrl(req)}/partner`;
  const intro = approved ? "Ваша заявка в партнёрскую программу Timecode Calls одобрена." : "Вы зарегистрированы в партнёрской программе Timecode Calls.";
  const body = `Здравствуйте, ${login.partner.name}!\n\n${intro}\n\nПостоянный адрес кабинета:\n${cabinetUrl}\n\nВаш постоянный пароль: ${login.password}\nВведите его вместе с этой почтой на странице кабинета. Пароль будет действовать, пока вы не запросите новый. После входа авторизация сохранится на этом устройстве на 30 дней. Храните пароль в надёжном месте и не пересылайте его другим людям.\n\nВаша персональная ссылка для клиентов:\n${referralUrl}\n\n${partnerPayoutSetup(partnerType)}\n\nУсловия программы: ${siteUrl(req)}/partner-terms\n\nЕсли вы не регистрировались, просто проигнорируйте это письмо.`;
  try { return await deliverPartnerPassword(login, approved ? "Заявка Timecode Calls одобрена — пароль для входа" : "Ваш кабинет партнёра Timecode Calls — пароль для входа", body); }
  catch (e) { console.error("partner welcome mail error:", e instanceof Error ? e.message : "mail error"); return false; }
}
const noticeCopy = (kind: "7d"|"24h"|"export_started", until: number, exportUntil: number) => {
  const date = (n:number) => new Date(n).toLocaleString("ru-RU",{timeZone:"Europe/Moscow",day:"numeric",month:"long",year:"numeric",hour:"2-digit",minute:"2-digit"});
  if (kind === "7d") return { subject:"Тариф Таймкода закончится через 7 дней", body:`Оплаченный период закончится ${date(until)}. После его окончания начнётся 72-часовой период для экспорта данных. Чтобы сохранить доступ ко всем функциям и не прерывать работу, продлите тариф в кабинете.` };
  if (kind === "24h") return { subject:"Тариф Таймкода закончится через 24 часа", body:`Оплаченный период закончится ${date(until)}. После этого загрузка и анализ будут приостановлены, а данные можно будет экспортировать в течение 72 часов — до ${date(exportUntil)}. Продлить тариф можно в кабинете.` };
  return { subject:"Начался 72-часовой период экспорта данных Таймкода", body:`Оплаченный период закончился. Загрузка, анализ и CRM-импорт приостановлены. Выгрузите доступные данные из кабинета до ${date(exportUntil)}. После окончания периода доступ к экспорту закроется.` };
};
async function dispatchSubscriptionNotices() {
  if (!smtpConfigured()) return;
  for (const n of store.dueSubscriptionNotices()) {
    const copy = noticeCopy(n.kind,n.until,n.exportUntil);
    try { const sent = await sendMail(n.email,copy.subject,`Здравствуйте, ${n.name}.\n\n${copy.body}\n\nКомпания: ${n.company}\n\nТаймкод Calls`); store.markSubscriptionNotice(n,sent); }
    catch (e) { console.error("subscription notice failed",e instanceof Error?e.message:"mail error"); }
  }
}
const subscriptionNoticeTimer = setInterval(() => { void dispatchSubscriptionNotices(); }, 60 * 60 * 1000);
subscriptionNoticeTimer.unref();
setTimeout(() => { void dispatchSubscriptionNotices(); }, 5000).unref();
function notifyLead(lead: { name: string; contact: string; company: string; teamSize: string; note: string; referralCode?: string; utm?: Record<string, string | null> }) {
  const time = new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
  const u = lead.utm || {};
  const source = [u.utm_source, u.utm_medium].filter(Boolean).join(" / ") || "Прямой переход / неизвестно";
  const campaign = [u.utm_campaign, u.utm_content, u.utm_term, u.utm_region].filter(Boolean).join(" · ") || "—";
  void notifyOwner("Новая заявка на Таймкод", `Имя: ${lead.name}\nКонтакт: ${lead.contact}\nКомпания: ${lead.company || "—"}\nМенеджеров: ${lead.teamSize || "—"}\nИсточник: ${source}\nКампания · объявление · запрос · регион: ${campaign}\nПартнёрский код: ${lead.referralCode || "—"}\nКомментарий: ${lead.note || "—"}\nВремя: ${time}`);
}

let fontCss = "";
function fontFaces(): string {
  if (!fontCss) { try { fontCss = fs.readFileSync(path.join(WEB, "fonts", "fonts.css"), "utf8"); } catch { fontCss = ""; } }
  return fontCss;
}

/** Отдаёт текст, сжатый gzip, если браузер это умеет. */
function sendText(req: http.IncomingMessage, res: http.ServerResponse, code: number, type: string, text: string | Buffer, cache: string) {
  const raw = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  const gz = /\bgzip\b/.test(String(req.headers["accept-encoding"] || "")) && raw.length > 1024;
  const out = gz ? zlib.gzipSync(raw, { level: 9 }) : raw;
  res.writeHead(code, { "Content-Type": type, "Cache-Control": cache, "Vary": "Accept-Encoding", "Content-Length": out.length, ...(gz ? { "Content-Encoding": "gzip" } : {}) });
  res.end(req.method === "HEAD" ? undefined : out);
}

function cacheFor(ext: string, versioned: boolean): string {
  if (ext === ".html") return "no-cache";
  if (ext === ".woff2" || versioned) return "public, max-age=31536000, immutable";
  if (ext === ".css" || ext === ".js") return "no-cache";
  return "public, max-age=604800";
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, root: string, rel: string, code = 200): boolean {
  const target = path.resolve(root, "." + path.sep + (rel.endsWith("/") ? rel + "index.html" : rel));
  if (!target.startsWith(root + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) return false;
  const ext = path.extname(target);
  const type = TYPES[ext] || "application/octet-stream";
  const versioned = /[?&]v=/.test(req.url || "");

  if (ext === ".html") {
    sendText(req, res, code, type, fillTemplate(fs.readFileSync(target, "utf8"), req), "no-cache");
    return true;
  }
  if (COMPRESSIBLE.has(ext)) {
    sendText(req, res, code, type, fs.readFileSync(target), cacheFor(ext, versioned));
    return true;
  }

  // Частичная выдача (Range): без неё браузер не умеет перематывать звук.
  const size = fs.statSync(target).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(size - 1, end);
    if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); res.end(); return true; }
    res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1, "Cache-Control": cacheFor(ext, versioned) });
    pipeline(fs.createReadStream(target, { start, end }), res, () => {});
    return true;
  }
  res.writeHead(code, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": size, "Cache-Control": cacheFor(ext, versioned) });
  if (req.method === "HEAD") { res.end(); return true; }
  pipeline(fs.createReadStream(target), res, () => {});
  return true;
}

/** Страницы, которые поисковик должен знать. Кабинет, демо и API закрыты от индексации. */
const PUBLIC_PAGES: Array<{ loc: string; priority: string; changefreq: string; source?: string }> = [
  { loc: "/", priority: "1.0", changefreq: "weekly" },
  { loc: "/kontrol-zvonkov", priority: "0.8", changefreq: "monthly", source: "kontrol-zvonkov/index.html" },
  { loc: "/privacy", priority: "0.3", changefreq: "yearly" },
  { loc: "/consent", priority: "0.3", changefreq: "yearly" },
  { loc: "/partners", priority: "0.4", changefreq: "monthly" },
  { loc: "/partner-terms", priority: "0.2", changefreq: "yearly" },
  { loc: "/service-agreement", priority: "0.2", changefreq: "yearly" },
  { loc: "/tariff-specification", priority: "0.2", changefreq: "yearly" },
  { loc: "/data-processing-agreement", priority: "0.2", changefreq: "yearly" },
];
function robotsTxt(req: http.IncomingMessage): string {
  return [
    "User-agent: *", "Disallow: /app/", "Disallow: /api/", "Disallow: /demo", "Disallow: /primer-otcheta", "Allow: /", "",
    `Sitemap: ${siteUrl(req)}/sitemap.xml`, "",
  ].join("\n");
}
function sitemapXml(req: http.IncomingMessage): string {
  const base = siteUrl(req);
  const defaultLastmod = new Date(fs.statSync(path.join(WEB, "index.html")).mtimeMs).toISOString().slice(0, 10);
  const rows = PUBLIC_PAGES.map((p) => {
    const source = p.source ? path.join(WEB, p.source) : path.join(WEB, "index.html");
    const lastmod = fs.existsSync(source) ? new Date(fs.statSync(source).mtimeMs).toISOString().slice(0, 10) : defaultLastmod;
    return `  <url><loc>${esc(base + p.loc)}</loc><lastmod>${lastmod}</lastmod><changefreq>${p.changefreq}</changefreq><priority>${p.priority}</priority></url>`;
  })
    .concat(blog.sitemapEntries().map((e) => `  <url><loc>${esc(base + e.loc)}</loc><lastmod>${e.lastmod}</lastmod><changefreq>monthly</changefreq><priority>${e.loc === "/blog" ? "0.7" : "0.8"}</priority></url>`));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` + rows.join("\n") + `\n</urlset>\n`;
}

/** Заголовки безопасности для всех ответов. Микрофон разрешён только своему сайту (голосовой тренажёр). */
function securityHeaders(req: http.IncomingMessage, res: http.ServerResponse, url: string) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  const privateArea = /^\/(?:app(?:\/|$)|partner(?:$|\/|s(?:\/|$)))/.test(url);
  let referrerHost = "";
  try { referrerHost = new URL(String(req.headers.referer || "")).hostname.toLowerCase(); } catch {}
  const metrikaFrame = /^(?:metrika|metrica|metr|analytics)\.yandex\.(?:ru|by|com|com\.tr|kz|uz)$/.test(referrerHost)
    || /^(?:metrika|metrica)\.ya\.ru$/.test(referrerHost) || referrerHost === "webvisor.com" || referrerHost.endsWith(".webvisor.com");
  if (!privateArea && metrikaFrame) res.removeHeader("X-Frame-Options");
  else res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://mc.yandex.ru https://yastatic.net; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: https://mc.yandex.ru; media-src 'self' blob:; font-src 'self'; " +
    "connect-src 'self' https://mc.yandex.ru wss://mc.yandex.ru; child-src 'self' blob: https://mc.yandex.ru; " +
    "frame-src 'self' blob: https://mc.yandex.ru; frame-ancestors 'self' https://metrika.yandex.ru https://metrica.yandex.ru https://metr.yandex.ru https://analytics.yandex.ru https://webvisor.com https://*.webvisor.com; " +
    "base-uri 'self'; form-action 'self'; object-src 'none'");
  if (process.env.COOKIE_SECURE === "1") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

/* ---------- маршруты ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = (req.url || "/").split("?")[0] ?? "/";
    const ip = clientIp(req);
    securityHeaders(req, res, url);

    if ((req.method === "GET" || req.method === "HEAD") && !url.startsWith("/api/")) {
      if (url === "/robots.txt") return sendText(req, res, 200, TYPES[".txt"]!, robotsTxt(req), "public, max-age=3600");
      if (url === "/sitemap.xml") return sendText(req, res, 200, TYPES[".xml"]!, sitemapXml(req), "public, max-age=3600");
      if (url === "/kontrol-zvonkov/" || url === "/kontrol-zvonkov/index.html") { res.writeHead(301, { Location: "/kontrol-zvonkov" }); res.end(); return; }
      if (url === "/kontrol-zvonkov") { if (serveStatic(req, res, WEB, "/kontrol-zvonkov/index.html")) return; }
      if (url === "/blog/") { res.writeHead(301, { Location: "/blog" }); res.end(); return; }
      if (url === "/blog") return sendText(req, res, 200, TYPES[".html"]!, fillTemplate(blog.renderIndex(), req), "no-cache");
      const post = url.match(/^\/blog\/([a-z0-9-]+)\/?$/);
      if (post) {
        if (url.endsWith("/")) { res.writeHead(301, { Location: url.slice(0, -1) }); res.end(); return; }
        const html = blog.renderPost(post[1]!);
        if (html) return sendText(req, res, 200, TYPES[".html"]!, fillTemplate(html, req), "no-cache");
      }
      // Служебные файлы (макеты, исходники статей) наружу не отдаются.
      if (url.includes("/_")) { if (!serveStatic(req, res, WEB, "/404.html", 404)) send(res, 404, {}); return; }
      if (url === "/demo" || url === "/demo/") { if (serveStatic(req, res, DEMO, "/kabinet.html")) return; }
      else if (url === "/primer-otcheta") { if (serveStatic(req, res, DEMO, "/primer-otcheta.html")) return; }
        else if (["/privacy", "/consent", "/partner-terms", "/service-agreement", "/tariff-specification", "/data-processing-agreement", "/license"].includes(url)) { if (serveStatic(req, res, WEB, url + ".html")) return; }
      else if (url === "/partners") { if (serveStatic(req, res, WEB, "/partners.html")) return; }
      else if (url === "/partner") { if (serveStatic(req, res, WEB, "/partner.html")) return; }
      else if (url === "/partner/academy") { if (serveStatic(req, res, WEB, "/partner-academy.html")) return; }
      else if (/^\/partner\/certificate\/[A-Za-z0-9_-]{40,60}$/.test(url)) { if (serveStatic(req, res, WEB, "/certificate-public.html")) return; }
      else if (url === "/app") { res.writeHead(301, { Location: "/app/" }); res.end(); return; }
      else if (url === "/index.html") { res.writeHead(301, { Location: "/" }); res.end(); return; }
      else if (!url.endsWith(".html") || url.startsWith("/app/") || /^\/mailru-verification[a-f0-9]+\.html$/.test(url)) {
        let rel = "/";
        try { rel = decodeURIComponent(url); } catch { rel = "/__bad__"; }
        if (serveStatic(req, res, WEB, rel)) return;
      }
      if (!serveStatic(req, res, WEB, "/404.html", 404)) send(res, 404, { error: "Страница не найдена" });
      return;
    }

    if (!url.startsWith("/api/")) return send(res, 404, { error: "Не найдено" });

    if (url === "/api/shift/lead") {
      const origin=String(req.headers.origin||"");
      if (!shiftOrigin(origin)) throw new HttpError(403,"Нет доступа");
      res.setHeader("Access-Control-Allow-Origin",origin);
      res.setHeader("Vary","Origin");
      res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers","Content-Type");
      if (req.method==="OPTIONS") { res.writeHead(204); res.end(); return; }
      if (req.method!=="POST") throw new HttpError(405,"Метод не поддерживается");
      throttle("shift-lead:"+ip,10);
      const body=await json<unknown>(req);
      if (!await forwardShiftLead(body)) throw new HttpError(503,"Не удалось передать заявку");
      return send(res,200,{ok:true});
    }

    /* --- Публичный API: Bearer-ключ, без кук, без CSRF-заголовка --- */
    if (url.startsWith("/api/v1/")) {
      throttle("apikey:" + ip, 600);
      const ku = integ.userByKey(req.headers.authorization);
      if (!ku) { throttle("badkey:" + ip, 20); throw new HttpError(401, "Неверный или отозванный API-ключ"); }
      if (store.companyIsBlocked(ku.company_id)) throw new HttpError(403,"Доступ компании приостановлен администратором. Обратитесь в поддержку.");
      if (["export","expired"].includes(store.companyAccess(ku.company_id).state)) throw new HttpError(403,"Оплаченный период закончился. Продлите тариф в кабинете.");
      if (req.method === "GET" && url === "/api/v1/ping") return send(res, 200, { ok: true, company_id: ku.company_id });
      if (req.method === "POST" && url === "/api/v1/calls") {
        let name = "call.mp3";
        try { name = decodeURIComponent(String(req.headers["x-filename"] || "call.mp3")).slice(0, 200) || "call.mp3"; } catch { /* битое имя */ }
        const sourceRaw = String(req.headers["x-crm-source"] || "");
        const employeeRaw = String(req.headers["x-crm-manager-id"] || "");
        const callRaw = String(req.headers["x-crm-call-id"] || req.headers["x-external-id"] || "");
        if (!sourceRaw && (employeeRaw || req.headers["x-crm-call-id"])) throw new HttpError(400, "Укажите X-CRM-Source");
        let crm: { source: string; employeeId: string; callId: string } | undefined;
        if (sourceRaw) {
          try { crm = { source: integ.crmSource(sourceRaw), employeeId: employeeRaw ? integ.crmEmployeeId(employeeRaw) : "", callId: integ.crmCallId(callRaw) }; }
          catch (e) { throw new HttpError(400, userMsg(e, "Некорректные данные CRM")); }
          const existing = integ.existingCrmCall(ku.company_id, crm.source, crm.callId);
          if (existing) return send(res, 200, { id: existing, status: "existing", duplicate: true });
        }
        let managerId: number | null = null;
        const em = String(req.headers["x-manager-email"] || "").trim();
        if (em) { managerId = integ.managerByEmail(ku.company_id, em); if (!managerId) throw new HttpError(400, "Менеджер с такой почтой не найден в компании"); }
        if (crm?.employeeId) {
          const linked = integ.managerByCrmId(ku.company_id, crm.source, crm.employeeId);
          if (linked && managerId && linked !== managerId) throw new HttpError(409, "ID CRM и почта указывают на разных менеджеров. Проверьте привязку.");
          managerId = linked ?? managerId;
        }
        const ext = String(req.headers["x-external-id"] || "").trim();
        const id = await acceptUpload(req, ku, name, managerId, ext || undefined, crm);
        return send(res, 202, { id, status: "processing" });
      }
      const one = url.match(/^\/api\/v1\/calls\/(\d+)$/);
      if (req.method === "GET" && one) {
        const c = store.getCall(ku, Number(one[1]));
        if (!c) throw new HttpError(404, "Звонок не найден");
        return send(res, 200, integ.callView(c, new URL(req.url || "", "http://x").searchParams.get("full") === "1"));
      }
      if (req.method === "GET" && url.startsWith("/api/v1/calls")) {
        const ext = new URL(req.url || "", "http://x").searchParams.get("external_id");
        if (!ext) throw new HttpError(400, "Укажите параметр external_id");
        return send(res, 200, { calls: integ.findByExternal(ku, ext) });
      }
      throw new HttpError(404, "Не найдено");
    }
    /* --- Вебхук ЮKassa: без кук, статус перепроверяется запросом в ЮKassa --- */
    if (req.method === "POST" && url === "/api/billing/yookassa") {
      throttle("ykhook:" + ip, 300);
      const b = await json(req, 65536);
      try { await handleWebhook(b); } catch (e) { console.error("yookassa webhook", e); throw new HttpError(500, "Повторите позже"); }
      return send(res, 200, { ok: true });
    }

    /* Mango Office API Realtime event; API key + raw JSON + salt are checked before queueing. */
    const mangoEventRoute=url.match(/^\/api\/integrations\/mango\/events\/([0-9a-f-]{36})$/i);
    if(req.method==="POST"&&mangoEventRoute) {
      throttle("mango-event:"+ip,300);
      const raw=(await body(req,65536)).toString("utf8");
      const form=new URLSearchParams(raw), apiKey=form.get("vpbx_api_key")||"", sign=form.get("sign")||"", json=form.get("json")||"";
      const verified=mangoOffice.verifyEvent(mangoEventRoute[1]!,apiKey,sign,json);
      if(!verified) throw new HttpError(401,"Событие Mango Office не прошло проверку подписи");
      launchMangoImport(verified.companyId,Number(verified.event.user_id),verified.event.recording_id!);
      return send(res,200,{ok:true});
    }

    /* Bitrix24 исходящий вебхук: проверяем Application token до постановки синхронизации. */
    const bitrixEventRoute=url.match(/^\/api\/integrations\/bitrix24\/events\/([0-9a-f-]{36})$/i);
    if(req.method==="POST"&&bitrixEventRoute) {
      throttle("bitrix-event:"+ip,300);
      const payload=await bitrixEventPayload(req), auth=payload.auth||{};
      const token=String(auth.application_token||auth["application_token"]||"");
      const companyId=crmConnectors.verifyBitrixEvent(bitrixEventRoute[1]!,token);
      if(!companyId) throw new HttpError(401,"Событие Bitrix24 не прошло проверку");
      if(payload.event==="ONVOXIMPLANTCALLEND") {
        const actor=crmConnectors.syncActor(companyId);
        if(actor) launchBitrixSync(companyId,actor,1);
      }
      return send(res,200,{ok:true});
    }

    /* Bitrix24 mass-market install callback and REST-only setup wizard. */
    if (req.method === "POST" && url === "/api/integrations/bitrix24/install/event") {
      throttle("bitrix-install-event:" + ip, 60);
      const payload = await bitrixEventPayload(req);
      if (payload.event !== "ONAPPINSTALL") return send(res, 200, { ok: true });
      try { await crmConnectors.receiveBitrixInstallation(payload.auth || {}); }
      catch (error) {
        console.warn("Bitrix installation callback rejected", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[URL скрыта]").slice(0, 180) : "unknown error");
        throw new HttpError(403, "Не удалось подтвердить установку приложения Bitrix24");
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url === "/api/integrations/bitrix24/install/settings") {
      throttle("bitrix-install-settings:" + ip, 60);
      const payload = await bitrixEventPayload(req);
      try {
        const config = await crmConnectors.bitrixInstallWizard(payload, siteUrl(req));
        if (config) return send(res, 200, config);
        return send(res, 400, { status: "error", errors: [{ field: "pair_code", message: "Установка приложения не найдена. Установите Таймкод повторно." }] });
      } catch (error) {
        console.warn("Bitrix install wizard rejected", error instanceof Error ? error.message.slice(0, 180) : "unknown error");
        return send(res, 400, { status: "error", errors: [{ field: "pair_code", message: "Установка не подтверждена. Начните её заново из кабинета Таймкода." }] });
      }
    }
    if (req.method === "POST" && url === "/api/integrations/bitrix24/install/confirm") {
      throttle("bitrix-install-confirm:" + ip, 10);
      const payload = await bitrixEventPayload(req);
      try {
        const result = await crmConnectors.confirmBitrixInstallation(payload);
        const actor = crmConnectors.syncActor(result.companyId);
        if (actor) launchBitrixSync(result.companyId, actor, 7);
        return send(res, 200, { status: "success" });
      } catch (error) {
        return send(res, 400, { status: "error", errors: [{ field: "pair_code", message: userMsg(error, "Не удалось подключить Bitrix24") }] });
      }
    }

    /* Bitrix24 OAuth callback. The single-use state binds the response to one company and user. */
    if (req.method === "GET" && url === "/api/integrations/bitrix24/oauth/callback") {
      throttle("bitrix-oauth-callback:" + ip, 60);
      const callback = new URL(req.url || "", "http://x");
      let result = "failed";
      try {
        if (!callback.searchParams.get("error")) {
          await crmConnectors.completeBitrixOAuth(
            callback.searchParams.get("code") || "",
            callback.searchParams.get("state") || ""
          );
          result = "connected";
        }
      } catch (error) {
        console.warn("Bitrix24 OAuth callback rejected", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[URL скрыта]").slice(0, 180) : "unknown error");
      }
      res.writeHead(302, { Location: "/app/?crm_oauth=" + result, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
      return;
    }

    // Защита от подделки запросов с чужих сайтов: все изменяющие запросы несут свой заголовок.
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "moment") throw new HttpError(403, "Запрос отклонён");

    /* --- без входа --- */
    if (req.method === "POST" && url === "/api/auth/register") {
      throttle(ip);
      const b = await json<{ company: string; name: string; email: string; password: string; role?: string; consent: boolean; consentVersion?: string; dataBasisConfirmed?: boolean; dataBasisVersion?: string; referralCode?: string }>(req);
      if (!b.consent || b.consentVersion !== "3.0") throw new HttpError(400, "Нужно принять актуальное согласие на обработку персональных данных");
      if (b.dataBasisConfirmed !== true || b.dataBasisVersion !== store.DATA_BASIS_ACK_VERSION) throw new HttpError(400, "Подтвердите правовые основания записи и передачи разговоров на обработку");
      if (b.role !== "rop" && b.role !== "owner") throw new HttpError(400, "Выберите роль: руководитель или основатель");
      let u;
      try { u = await store.registerCompany(String(b.company || ""), String(b.name || ""), String(b.email || ""), String(b.password || ""), String(b.referralCode || ""), b.consentVersion, b.dataBasisVersion, b.role); }
      catch (e) { throw new HttpError(400, userMsg(e, "Ошибка регистрации")); }
      notifyRegistration(String(b.company || ""), String(b.name || ""), String(b.email || ""), b.role);
      void sendVerification(req, u);
      return send(res, 200, { user: u }, { "Set-Cookie": sessionCookie(store.startSession(u.id)) });
    }
    if (req.method === "GET" && url === "/api/founder/setup") {
      const token = new URL(req.url || "", "http://x").searchParams.get("token") || "";
      if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(400, "Ссылка недействительна или устарела");
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Создать кабинет основателя — Таймкод</title><body style="font:16px system-ui;max-width:560px;margin:8vh auto;padding:24px;color:#201b18;background:#f6f2ed"><main style="background:#fffdfa;border:1px solid #e6ddd2;border-radius:20px;padding:28px"><p style="color:#c83c0b;font-size:12px;font-weight:700;letter-spacing:.14em">ТАЙМКОД · ПРИГЛАШЕНИЕ</p><h1>Создайте кабинет основателя</h1><p>Укажите своё имя и придумайте пароль. После создания вы войдёте в кабинет компании.</p><form id="form"><label style="display:block;margin:16px 0 6px" for="name">Ваше имя</label><input id="name" autocomplete="name" required maxlength="80" style="box-sizing:border-box;width:100%;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit"><label style="display:block;margin:16px 0 6px" for="password">Пароль</label><input id="password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required style="box-sizing:border-box;width:100%;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit"><label style="display:flex;gap:10px;align-items:flex-start;margin:18px 0"><input id="consent" type="checkbox" required style="margin-top:5px"><span>Принимаю <a href="/consent" target="_blank" rel="noopener">согласие на обработку персональных данных</a> и ознакомлен с <a href="/privacy" target="_blank" rel="noopener">политикой обработки данных</a>.</span></label><button id="submit" style="width:100%;padding:14px;border:0;border-radius:11px;background:#c83c0b;color:white;font:inherit;font-weight:700;cursor:pointer">Создать кабинет</button></form><p id="status" role="alert" style="color:#b42318"></p><p style="color:#766d64;font-size:14px">Ссылка действует 48 часов и используется один раз.</p></main><script>document.getElementById('form').onsubmit=async function(e){e.preventDefault();const button=document.getElementById('submit'),status=document.getElementById('status');button.disabled=true;status.textContent='';try{const r=await fetch('/api/founder/accept',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'moment'},body:JSON.stringify({token:'${token}',name:document.getElementById('name').value,password:document.getElementById('password').value,consent:document.getElementById('consent').checked,consentVersion:'3.0'})});const data=await r.json();if(!r.ok)throw Error(data.error||'Не удалось создать кабинет. Попросите руководителя отправить новое приглашение.');location.replace('/app/')}catch(error){status.textContent=error.message;button.disabled=false}}</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
      return void res.end(page);
    }
    if (req.method === "POST" && url === "/api/founder/accept") {
      throttle("founder-accept:" + ip, 10);
      const b = await json<{ token?: unknown; name?: unknown; password?: unknown; consent?: unknown; consentVersion?: unknown }>(req);
      if (b.consent !== true || b.consentVersion !== "3.0") throw new HttpError(400, "Примите согласие на обработку персональных данных");
      try {
        const u = await store.acceptFounderInvite(String(b.token || ""), String(b.name || ""), String(b.password || ""), String(b.consentVersion || ""));
        if (!u) throw new HttpError(400, "Ссылка истекла, уже использована или приглашение отменено. Попросите руководителя отправить новое.");
        return send(res, 200, { user: u }, { "Set-Cookie": sessionCookie(store.startSession(u.id)) });
      } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, userMsg(e, "Не удалось создать кабинет")); }
    }
    if (req.method === "GET" && url === "/api/auth/verify") {
      throttle("verify:" + ip, 20);
      const ok = store.confirmEmail(new URL(req.url || "", "http://x").searchParams.get("token") || "");
      res.writeHead(302, { Location: "/app/?verified=" + (ok ? "1" : "0") });
      return void res.end();
    }
    if (req.method === "GET" && (url === "/api/ownership/setup" || url === "/api/ownership/accept")) {
      throttle("ownership-accept:" + ip, 20);
      const requestUrl = new URL(req.url || "", "http://x");
      const token = requestUrl.searchParams.get("token") || "";
      const invite = store.describeOwnershipInvite(token);
      if (!invite) throw new HttpError(400, "Ссылка недействительна или устарела. Попросите владельца отправить новое приглашение.");
      const isExisting = invite.kind === "existing";
      const nameField = isExisting ? "" : `<label style="display:block;margin:16px 0 6px" for="name">Ваше имя</label><input id="name" autocomplete="name" required maxlength="80" style="box-sizing:border-box;width:100%;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit">`;
      const consentField = isExisting ? "" : `<label style="display:flex;gap:10px;align-items:flex-start;margin:18px 0"><input id="consent" type="checkbox" required style="margin-top:5px"><span>Принимаю <a href="/consent" target="_blank" rel="noopener">согласие на обработку персональных данных</a> и ознакомлен с <a href="/privacy" target="_blank" rel="noopener">политикой обработки данных</a>.</span></label>`;
      const heading = isExisting ? "Подтвердите приглашение совладельца" : "Создайте кабинет совладельца";
      const intro = isExisting ? "Введите пароль от своего кабинета, чтобы подтвердить приглашение." : "Укажите имя и придумайте пароль. После создания вы войдёте в кабинет компании как совладелец.";
      const buttonText = isExisting ? "Подтвердить и открыть кабинет" : "Создать кабинет";
      const apiPath = isExisting ? "/api/ownership/accept" : "/api/ownership/complete";
      const passwordAuto = isExisting ? "current-password" : "new-password";
      const consentData = isExisting ? "" : ",consent:document.getElementById('consent').checked,consentVersion:'3.0'";
      const nameData = isExisting ? "" : ",name:document.getElementById('name').value";
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${heading} — Таймкод</title><body style="font:16px system-ui;max-width:560px;margin:8vh auto;padding:24px;color:#201b18;background:#f6f2ed"><main style="background:#fffdfa;border:1px solid #e6ddd2;border-radius:20px;padding:28px"><p style="color:#c83c0b;font-size:12px;font-weight:700;letter-spacing:.14em">ТАЙМКОД · ПРИГЛАШЕНИЕ</p><h1>${heading}</h1><p>${intro}</p><form id="form">${nameField}<label style="display:block;margin:16px 0 6px" for="password">${isExisting ? "Пароль от кабинета" : "Пароль"}</label><input id="password" type="password" autocomplete="${passwordAuto}" minlength="8" maxlength="200" required style="box-sizing:border-box;width:100%;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit">${consentField}<button id="submit" style="width:100%;padding:14px;border:0;border-radius:11px;background:#c83c0b;color:white;font:inherit;font-weight:700;cursor:pointer">${buttonText}</button></form><p id="status" role="alert" style="color:#b42318"></p><p style="color:#766d64;font-size:14px">Ссылка действует 48 часов и используется один раз.</p></main><script>document.getElementById('form').onsubmit=async function(e){e.preventDefault();const button=document.getElementById('submit'),status=document.getElementById('status');button.disabled=true;status.textContent='';try{const payload={token:'${token}',password:document.getElementById('password').value${nameData}${consentData}};const r=await fetch('${apiPath}',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'moment'},body:JSON.stringify(payload)});const data=await r.json();if(!r.ok)throw Error(data.error||'Не удалось принять приглашение. Попросите владельца отправить новое.');location.replace('/app/')}catch(error){status.textContent=error.message;button.disabled=false}}</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
      return void res.end(page);
    }
    if (req.method === "POST" && url === "/api/ownership/accept") {
      throttle("ownership-accept:" + ip, 10);
      const b = await json<{ token?: unknown; password?: unknown }>(req);
      const accepted = await store.acceptOwnershipWithPassword(String(b.token || ""), String(b.password || ""));
      if (!accepted) throw new HttpError(400, "Пароль неверный или приглашение устарело. Попросите владельца отправить новое.");
      return send(res, 200, { user: accepted.user }, { "Set-Cookie": sessionCookie(accepted.session) });
    }
    if (req.method === "POST" && url === "/api/ownership/complete") {
      throttle("ownership-complete:" + ip, 10);
      const b = await json<{ token?: unknown; name?: unknown; password?: unknown; consent?: unknown; consentVersion?: unknown }>(req);
      if (b.consent !== true || b.consentVersion !== "3.0") throw new HttpError(400, "Примите согласие на обработку персональных данных");
      try {
        const owner = await store.acceptCoownerInvite(String(b.token || ""), String(b.name || ""), String(b.password || ""), String(b.consentVersion || ""));
        if (!owner) throw new HttpError(400, "Ссылка истекла, уже использована или приглашение отменено. Попросите владельца отправить новое.");
        return send(res, 200, { user: owner }, { "Set-Cookie": sessionCookie(store.startSession(owner.id)) });
      } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, userMsg(e, "Не удалось создать кабинет совладельца")); }
    }
    if (req.method === "GET" && url === "/api/staff/verify") {
      const token = new URL(req.url || "", "http://x").searchParams.get("token") || "";
      if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(400, "Ссылка недействительна или устарела");
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Вход в Таймкод</title><body style="font:16px system-ui;max-width:560px;margin:12vh auto;padding:24px;color:#201b18;background:#f6f2ed"><h1>Войти в кабинет Таймкода?</h1><p>Ссылка действует 30 минут и используется один раз.</p><button id="open" style="font:inherit;padding:12px 18px;border:0;border-radius:10px;background:#ff6a2b;color:#201b18;cursor:pointer">Открыть кабинет</button><p id="status" role="status"></p><script>document.getElementById('open').onclick=async function(){this.disabled=true;const s=document.getElementById('status');try{const r=await fetch('/api/staff/verify',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'moment'},body:JSON.stringify({token:'${token}'})});if(!r.ok)throw Error();location.replace('/app/')}catch(e){s.textContent='Ссылка истекла или уже использована. Попросите владельца отправить новую.';this.disabled=false}}</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      return void res.end(page);
    }
    if (req.method === "POST" && url === "/api/staff/verify") {
      throttle("staff-verify:" + ip, 20);
      const b = await json<{token?:unknown}>(req);
      const result = store.consumeStaffLoginToken(String(b.token || ""));
      if (!result) throw new HttpError(400, "Ссылка истекла или уже использована. Попросите владельца отправить новую.");
      return send(res, 200, {ok:true}, {"Set-Cookie":sessionCookie(result.session)});
    }
    if (req.method === "POST" && url === "/api/auth/login") {
      throttle(ip);
      const b = await json<{ email: string; password: string }>(req);
      let u;
      try { u = await store.login(String(b.email || ""), String(b.password || "")); }
      catch (e) {
        if (e instanceof Error && e.message === "DISABLED") throw new HttpError(403, "Доступ отключён владельцем компании. Обратитесь к нему.");
        if (e instanceof Error && e.message === "COMPANY_BLOCKED") throw new HttpError(403,"Доступ компании приостановлен администратором. Обратитесь в поддержку.");
        throw e;
      }
      if (!u) throw new HttpError(401, "Неверная почта или пароль");
      return send(res, 200, { user: u }, { "Set-Cookie": sessionCookie(store.startSession(u.id)) });
    }
    if (req.method === "POST" && url === "/api/auth/password-reset/request") {
      throttle("password-reset:" + ip, 5);
      if (!smtpConfigured()) throw new HttpError(503, "Отправка писем временно недоступна. Попробуйте позже.");
      const b = await json<{ email?: unknown }>(req);
      const email = String(b.email || "").trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Введите корректный адрес почты");
      const reset = store.createPasswordResetToken(email);
      if (reset) {
        const link = `${siteUrl(req)}/api/auth/password-reset?token=${encodeURIComponent(reset.token)}`;
        try {
          const mailed = await sendMail(reset.user.email, "Сброс пароля в Таймкоде",
            `Здравствуйте, ${reset.user.name}!\n\nЧтобы задать новый пароль, откройте ссылку (действует 30 минут и используется один раз):\n${link}\n\nЕсли вы не запрашивали сброс пароля, просто проигнорируйте это письмо.`);
          if (!mailed) throw new Error("SMTP не принял письмо");
        } catch (e) {
          store.cancelPasswordResetToken(reset.token);
          console.error("password reset email error:", e instanceof Error ? e.message : e);
          throw new HttpError(503, "Не удалось отправить письмо. Попробуйте позже.");
        }
      }
      return send(res, 200, { ok: true, message: "Если аккаунт с этой почтой существует, мы отправили ссылку для смены пароля. Проверьте входящие и папку «Спам»." });
    }
    if (req.method === "GET" && url === "/api/auth/password-reset") {
      const token = new URL(req.url || "", "http://x").searchParams.get("token") || "";
      if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(400, "Ссылка недействительна или устарела");
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Сменить пароль — Таймкод</title><body style="font:16px system-ui;max-width:520px;margin:9vh auto;padding:20px;color:#201b18;background:#f6f2ed"><main style="background:#fffdfa;border:1px solid #e6ddd2;border-radius:20px;padding:28px"><p style="color:#c83c0b;font-size:12px;font-weight:700;letter-spacing:.14em">ТАЙМКОД · ВОССТАНОВЛЕНИЕ ДОСТУПА</p><h1>Задайте новый пароль</h1><p>Ссылка действует 30 минут и используется один раз.</p><form id="form"><label for="password">Новый пароль</label><input id="password" type="password" autocomplete="new-password" minlength="8" maxlength="200" required style="box-sizing:border-box;width:100%;margin:8px 0 16px;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit"><label for="confirm">Повторите пароль</label><input id="confirm" type="password" autocomplete="new-password" minlength="8" maxlength="200" required style="box-sizing:border-box;width:100%;margin:8px 0 16px;padding:13px;border:1px solid #ded5cb;border-radius:10px;font:inherit"><button id="submit" style="width:100%;padding:14px;border:0;border-radius:11px;background:#c83c0b;color:white;font:inherit;font-weight:700;cursor:pointer">Сменить пароль</button></form><p id="status" role="status" aria-live="polite"></p></main><script>document.getElementById('form').onsubmit=async function(e){e.preventDefault();const p=document.getElementById('password').value,c=document.getElementById('confirm').value,b=document.getElementById('submit'),s=document.getElementById('status');if(p!==c){s.textContent='Пароли не совпадают.';return}b.disabled=true;try{const r=await fetch('/api/auth/password-reset/confirm',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'moment'},body:JSON.stringify({token:'${token}',password:p})});const d=await r.json();if(!r.ok)throw Error(d.error||'Ссылка недействительна или устарела');s.textContent='Пароль изменён. Теперь войдите в кабинет с новым паролем.';document.getElementById('form').remove()}catch(error){s.textContent=error.message;b.disabled=false}}</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
      return void res.end(page);
    }
    if (req.method === "POST" && url === "/api/auth/password-reset/confirm") {
      throttle("password-reset-confirm:" + ip, 10);
      const b = await json<{ token?: unknown; password?: unknown }>(req);
      let ok = false;
      try { ok = await store.consumePasswordResetToken(String(b.token || ""), String(b.password || "")); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось сменить пароль")); }
      if (!ok) throw new HttpError(400, "Ссылка недействительна, истекла или уже использована. Запросите новую.");
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url === "/api/auth/logout") {
      const t = cookie(req, "sid");
      if (t) store.endSession(t);
      return send(res, 200, { ok: true }, { "Set-Cookie": "sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
    }

    // Заявка на демо с главной страницы: без входа, с ограничением частоты.
    if (req.method === "POST" && url === "/api/leads") {
      throttle("lead:" + ip);
      const b = await json<{ name: string; contact: string; company: string; teamSize: string; note: string; consent: boolean; consentVersion?: string; referralCode?: string; utm?: unknown; website?: string }>(req);
      if (b.website) return send(res, 200, { ok: true }); // скрытое поле для ботов: люди его не видят
      if (!b.consent || b.consentVersion !== "3.0") throw new HttpError(400, "Нужно принять актуальное согласие на обработку персональных данных");
      const rawUtm = b.utm && typeof b.utm === "object" && !Array.isArray(b.utm) ? b.utm as Record<string, unknown> : {};
      const cleanUtm: Record<string, string | null> = {};
      for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_region"]) {
        const value = rawUtm[key];
        cleanUtm[key] = typeof value === "string" ? value.replace(/[^\p{L}\p{N}_ .:/-]/gu, "").slice(0, 160) || null : null;
      }
      const lead = { name: String(b.name || ""), contact: String(b.contact || ""), company: String(b.company || ""), teamSize: String(b.teamSize || ""), note: String(b.note || ""), consentVersion: b.consentVersion, referralCode: String(b.referralCode || "").slice(0,40), utm: cleanUtm };
      try { lead.referralCode = store.addLead(lead) || ""; }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось отправить")); }
      notifyLead(lead);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url === "/api/partners/apply") {
      throttle("partner:" + ip);
      const b = await json<{ name?: unknown; email?: unknown; telegram?: unknown; partnerType?: unknown; company?: unknown; invitedByCode?:unknown; agreement?: unknown; agreementVersion?: unknown; consent?: unknown; consentVersion?: unknown }>(req);
      if (b.agreement !== true || b.agreementVersion !== store.PARTNER_AGREEMENT_VERSION) throw new HttpError(400, "Нужно принять актуальные условия партнёрской программы");
      if (b.consent !== true || b.consentVersion !== "3.0") throw new HttpError(400, "Нужно дать отдельное согласие на обработку персональных данных");
      const d = { name: String(b.name || ""), email: String(b.email || ""), telegram: String(b.telegram || ""), company:String(b.company || ""), partnerType:String(b.partnerType || "Самозанятый (НПД)"), note:"", inn:"", invitedByCode:String(b.invitedByCode || ""), agreementVersion: String(b.agreementVersion || ""), consentVersion: String(b.consentVersion || "") };
      let registration:{code:string;applicationId:number;partnerType:string};
      try { registration=store.addPartnerApplication(d); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось отправить заявку")); }
      const time = new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
      const partnerUrl=`${siteUrl(req)}/partner`;
      const referralUrl=`${siteUrl(req)}/?ref=${encodeURIComponent(registration.code)}`;
      void notifyOwner("Новый партнёр зарегистрирован", `Имя: ${d.name}\nEmail: ${d.email}\nTelegram: ${d.telegram}\nФорма участия: ${d.partnerType}\nКомпания: ${d.company || "—"}\nРедакция условий: ${d.agreementVersion}\nВремя: ${time}`);
      const loginEmailSent = await sendPartnerWelcomeEmail(req, d.email, registration.partnerType, referralUrl);
      return send(res, 200, { ok: true, partnerUrl, referralUrl, partnerType:registration.partnerType, loginEmailSent });
    }
    if (req.method === "POST" && url === "/api/partner/login") {
      throttle("partner-login:" + ip, 10);
      const b = await json<{ email?: unknown; password?: unknown }>(req);
      const session = await store.partnerLogin(String(b.email || ""), String(b.password || ""));
      if (!session) throw new HttpError(401, "Неверная почта или пароль. Проверьте данные или запросите новый пароль.");
      return send(res, 200, { ok: true }, { "Set-Cookie": partnerSessionCookie(session.token) });
    }
    if (req.method === "POST" && url === "/api/partner/password") {
      throttle("partner-password-reset:" + ip, 3);
      const b = await json<{ email?: unknown }>(req);
      const credential = smtpConfigured() ? await store.preparePartnerPassword(String(b.email || "")) : null;
      if (credential) {
        try { await deliverPartnerPassword(credential, "Новый пароль для партнёрского кабинета Таймкода", `Здравствуйте, ${credential.partner.name}!\n\nВы запросили новый пароль для входа в кабинет ${siteUrl(req)}/partner.\n\nВаш новый постоянный пароль: ${credential.password}\n\nВойдите с этой почтой и паролем. Предыдущий пароль будет отключён после отправки письма. После входа авторизация сохранится на этом устройстве на 30 дней. Если вы не запрашивали новый пароль, войдите с ним и обратитесь в поддержку.`); }
        catch (e) { console.error("partner password mail error:", e instanceof Error ? e.message : "mail error"); }
      }
      return send(res, 200, { ok: true, message: "Если активная заявка с таким адресом есть, новый пароль отправлен на эту почту. Проверьте папку «Спам»." });
    }
    if (req.method === "GET" && url === "/api/partner/verify") {
      res.writeHead(302, { "Location": "/partner", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      return res.end();
    }
    if (req.method === "POST" && url === "/api/partner/verify") {
      throw new HttpError(410, "Вход по ссылке больше не используется. Откройте кабинет и войдите по почте и паролю.");
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.startsWith("/api/partner/materials/")) {
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId || !store.partnerDashboardFor(partnerId)) throw new HttpError(401, "Войдите в кабинет партнёра");
      if (url === "/api/partner/materials/report") {
        const report = path.join(PARTNER_MATERIALS, "report.html");
        if (!fs.existsSync(report) || !fs.statSync(report).isFile()) throw new HttpError(404, "Разбор временно недоступен");
        return sendText(req, res, 200, TYPES[".html"]!, fs.readFileSync(report), "private, no-store");
      }
      if (url === "/api/partner/materials/cabinet") {
        const file = path.join(PARTNER_MATERIALS, "cabinet.html");
        if (!fs.existsSync(file)) throw new HttpError(404, "Демо временно недоступно");
        return sendText(req, res, 200, TYPES[".html"]!, fs.readFileSync(file), "private, no-store");
      }
      if (url === "/api/partner/materials/audio") {
        return servePartnerMaterialAsset(req, res, path.join(PARTNER_MATERIALS, "customer-call.mp3"), "audio/mpeg", "demo-call.mp3");
      }
      if (url === "/api/partner/materials/poster") {
        return servePartnerMaterialAsset(req, res, path.join(PARTNER_MATERIALS, "video-poster.jpg"), "image/jpeg", "timecode-overview-poster.jpg");
      }
      if (url === "/api/partner/materials/video") {
        const download = /(?:\?|&)download=1(?:&|$)/.test(req.url || "");
        return servePartnerMaterialAsset(req, res, path.join(PARTNER_MATERIALS, "timecode-overview.mp4"), "video/mp4", "timecode-overview-4k60.mp4", download);
      }
      throw new HttpError(404, "Материал не найден");
    }
    if (req.method === "POST" && url === "/api/partner/onboarding/claim") {
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId || !store.partnerDashboardFor(partnerId)) throw new HttpError(401, "Войдите в кабинет партнёра");
      return send(res, 200, { show: store.claimOnboarding("partner", partnerId) });
    }
    if (req.method === "GET" && url === "/api/partner") {
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId) throw new HttpError(401, "Войдите по ссылке из письма");
      const d = store.partnerDashboardFor(partnerId);
      if (!d) throw new HttpError(401, "Кабинет партнёра недоступен");
      return send(res, 200, d);
    }
    if(req.method==="POST" && url==="/api/partner/npd/verify") {
      const partnerId=store.partnerIdBySession(cookie(req,"partner_sid"));
      if(!partnerId) throw new HttpError(401,"Войдите в кабинет партнёра");
      const b=await json<{inn?:unknown}>(req);
      const inn=String(b.inn||"").trim();
      try { store.savePartnerNpdInn(partnerId,inn); } catch(e) { throw new HttpError(400,userMsg(e,"Проверьте ИНН")); }
      const partner=store.partnerDashboardFor(partnerId)?.partner;
      const mailSent=await notifyOwner("Партнёр добавил ИНН для проверки НПД",`Партнёр: ${partner?.name || "—"}\nEmail: ${partner?.email || "—"}\nФорма участия: ${partner?.partner_type || "—"}\nИНН: ${inn}`);
      let verified;
      try { verified=await checkNpd(inn); } catch(e) { throw new HttpError(503,userMsg(e,"ФНС временно недоступна. Попробуйте позже.")); }
      store.recordNpdCheck(partnerId,verified.date,verified.active);
      if(!verified.active) throw new HttpError(422,"ФНС не подтвердила действующий статус НПД. Начисления сохраняются, выплата пока недоступна."+(mailSent?"":" Письмо команде не отправилось."));
      return send(res,200,{ok:true,verified:true,message:mailSent?"Статус НПД подтверждён. Выплаты доступны.":"Статус НПД подтверждён, но письмо команде не отправилось."});
    }
    if(req.method==="POST" && url==="/api/partner/payout-profile") {
      const partnerId=store.partnerIdBySession(cookie(req,"partner_sid"));
      if(!partnerId) throw new HttpError(401,"Войдите в кабинет партнёра");
      const body=await json<Record<string,unknown>>(req);
      try { store.savePartnerPayoutProfile(partnerId,body); } catch(e) { throw new HttpError(400,userMsg(e,"Проверьте реквизиты")); }
      const partner=store.partnerDashboardFor(partnerId)?.partner;
      if(partner && store.partnerRequiresNpd(partner.partner_type)) {
        try {
          const verified=await checkNpd(String(body.inn).trim());
          store.recordNpdCheck(partnerId,verified.date,verified.active);
          if(!verified.active) return send(res,200,{ok:true,message:"Реквизиты сохранены. ФНС не подтвердила НПД."});
        } catch { return send(res,200,{ok:true,message:"Реквизиты сохранены. ФНС временно недоступна, повторите проверку НПД позже."}); }
      }
      await notifyOwner("Партнёр обновил реквизиты","Партнёр №"+partnerId+" отправил реквизиты на проверку.");
      return send(res,200,{ok:true,message:"Реквизиты сохранены и отправлены на проверку."});
    }
    if(req.method==="POST" && url==="/api/partner/tax-inn") {
      const partnerId=store.partnerIdBySession(cookie(req,"partner_sid"));
      if(!partnerId) throw new HttpError(401,"Войдите в кабинет партнёра");
      const b=await json<{inn?:unknown}>(req);
      const inn=String(b.inn||"").trim();
      try { store.savePartnerBusinessInn(partnerId,inn); } catch(e) { throw new HttpError(400,userMsg(e,"Проверьте ИНН")); }
      const partner=store.partnerDashboardFor(partnerId)?.partner;
      const mailSent=await notifyOwner("Партнёр добавил ИНН",`Партнёр: ${partner?.name || "—"}\nEmail: ${partner?.email || "—"}\nФорма участия: ${partner?.partner_type || "—"}\nКомпания: ${partner?.company || "—"}\nИНН: ${inn}`);
      return send(res,200,{ok:true,message:mailSent?"ИНН сохранён. Команда получила уведомление.":"ИНН сохранён, но письмо команде не отправилось. Напишите в поддержку."});
    }
    if (req.method === "POST" && url === "/api/partner/accept-terms") {
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId) throw new HttpError(401, "Войдите в кабинет партнёра");
      const b=await json<{version?:unknown;accepted?:unknown}>(req);
      if(b.accepted!==true || b.version!==store.PARTNER_AGREEMENT_VERSION || !store.acceptPartnerAgreementFor(partnerId,store.PARTNER_AGREEMENT_VERSION)) throw new HttpError(400,"Примите действующую редакцию условий");
      return send(res,200,{ok:true,version:store.PARTNER_AGREEMENT_VERSION});
    }
    if (req.method === "POST" && url === "/api/partner/logout") {
      store.revokePartnerSession(cookie(req, "partner_sid"));
      return send(res, 200, { ok: true }, { "Set-Cookie": "partner_sid=; HttpOnly; SameSite=Lax; Path=/api/partner; Max-Age=0" + secure() });
    }
    if (url === "/api/partner/academy" || url.startsWith("/api/partner/academy/")) {
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId) throw new HttpError(401, "Войдите в кабинет партнёра");
      if (req.method === "GET" && url === "/api/partner/academy/overview") return send(res, 200, academy.academyOverview(partnerId));
      if (req.method === "GET" && url === "/api/partner/academy/content") return send(res, 200, academy.academyContent());
      if (req.method === "GET" && url === "/api/partner/academy/lesson") {
        const lessonId = new URL(req.url || "", "http://x").searchParams.get("id") || "";
        const result = academy.academyLessonContent(lessonId);
        if (!result) throw new HttpError(404, "Урок не найден");
        return send(res, 200, result);
      }
      const lessonComplete = url.match(/^\/api\/partner\/academy\/lessons\/([a-z0-9]+)\/complete$/);
      if (req.method === "POST" && lessonComplete) {
        const result = academy.completeLesson(partnerId, lessonComplete[1]!);
        return send(res, 200, result);
      }
      if (req.method === "POST" && url === "/api/partner/academy/notice") {
        const b = await json<{ version?: unknown; accepted?: unknown }>(req, 10000);
        return send(res, 200, academy.acceptAcademyNotice(partnerId, b.version, b.accepted));
      }
      if (req.method === "POST" && url === "/api/partner/academy/interactive/answer") {
        const b = await json<{ lessonId?: unknown; selectedIndex?: unknown }>(req, 10000);
        return send(res, 200, academy.checkInlineQuiz(partnerId, String(b.lessonId || ""), b.selectedIndex));
      }
      if (req.method === "POST" && url === "/api/partner/academy/quiz/start") {
        const b = await json<{ moduleId?: unknown }>(req, 10000);
        return send(res, 200, academy.startStudyQuiz(partnerId, String(b.moduleId || "")));
      }
      const quizSubmit = url.match(/^\/api\/partner\/academy\/quiz\/([0-9a-f-]{36})\/submit$/i);
      if (req.method === "POST" && quizSubmit) {
        const b = await json<{ answers?: unknown }>(req, 50000);
        return send(res, 200, academy.submitStudyQuiz(partnerId, quizSubmit[1]!, b.answers));
      }
      const quizResult = url.match(/^\/api\/partner\/academy\/quiz\/([a-z0-9]+)\/result$/i);
      if (req.method === "GET" && quizResult) return send(res, 200, { result: academy.moduleQuizResult(partnerId, quizResult[1]!) });
      if (req.method === "GET" && url === "/api/partner/academy/knowledge") return send(res, 200, { knowledge: academy.academyContent().knowledge });
      const assignment = url.match(/^\/api\/partner\/academy\/assignments\/([a-z0-9]+)$/i);
      if (req.method === "GET" && assignment) {
        const data = academy.publicAssignment(assignment[1]!);
        if (!data) throw new HttpError(404, "Задание не найдено");
        return send(res, 200, { assignment: data });
      }
      const assignmentSubmit = url.match(/^\/api\/partner\/academy\/assignments\/([a-z0-9]+)\/submit$/i);
      if (req.method === "POST" && assignmentSubmit) {
        throttle("academy-ai:" + partnerId, 80);
        const b = await json<{ answer?: unknown }>(req, 50000);
        return send(res, 200, await academyAssessment.submitAssignment(partnerId, assignmentSubmit[1]!, b.answer));
      }
      const assignmentResult = url.match(/^\/api\/partner\/academy\/assignments\/([a-z0-9]+)\/result$/i);
      if (req.method === "GET" && assignmentResult) return send(res, 200, { attempts: academyAssessment.assignmentHistory(partnerId, assignmentResult[1]!) });
      if (req.method === "GET" && url === "/api/partner/academy/trainer/capabilities") return send(res, 200, academyAssessment.trainerCapabilities());
      if (req.method === "GET" && url === "/api/partner/academy/trainer/scenarios") {
        const scenarioId = new URL(req.url || "", "http://x").searchParams.get("id") || undefined;
        return send(res, 200, { scenarios: academy.publicTrainerScenarios(scenarioId) });
      }
      if (req.method === "GET" && url === "/api/partner/academy/trainer/results") {
        const scenarioId = new URL(req.url || "", "http://x").searchParams.get("id") || undefined;
        return send(res, 200, { results: academyAssessment.trainerResults(partnerId, scenarioId) });
      }
      if (req.method === "POST" && url === "/api/partner/academy/trainer/sessions") {
        throttle("academy-ai:" + partnerId, 80);
        const b = await json<{ scenarioId?: unknown; mode?: unknown }>(req, 10000);
        return send(res, 200, await academyAssessment.startTrainerSession(partnerId, String(b.scenarioId || ""), b.mode));
      }
      if (req.method === "POST" && url === "/api/partner/academy/trainer/stt") {
        throttle("academy-voice:" + partnerId, 30);
        const wav = await body(req, 1500000);
        return send(res, 200, await academyAssessment.transcribeTrainerAudio(partnerId, wav));
      }
      const trainerTurn = url.match(/^\/api\/partner\/academy\/trainer\/sessions\/([0-9a-f-]{36})\/turn$/i);
      if (req.method === "POST" && trainerTurn) {
        throttle("academy-ai:" + partnerId, 80);
        const b = await json<{ text?: unknown }>(req, 10000);
        return send(res, 200, await academyAssessment.trainerTurn(partnerId, trainerTurn[1]!, b.text));
      }
      const trainerFinish = url.match(/^\/api\/partner\/academy\/trainer\/sessions\/([0-9a-f-]{36})\/finish$/i);
      if (req.method === "POST" && trainerFinish) {
        throttle("academy-ai:" + partnerId, 80);
        return send(res, 200, await academyAssessment.finishTrainerSession(partnerId, trainerFinish[1]!));
      }
      if (req.method === "POST" && url === "/api/partner/academy/calculator/commission") {
        const b = await json<{ payments?: unknown; rate?: unknown }>(req, 10000);
        return send(res, 200, academy.calculateCommission(b.payments, b.rate));
      }
      if (req.method === "GET" && url === "/api/partner/academy/calculator/examples") return send(res, 200, { examples: academy.calculatorExamples() });
      if (req.method === "POST" && url === "/api/partner/academy/calculator/lead-score") {
        const b = await json<{ signals?: unknown }>(req, 10000);
        return send(res, 200, academy.calculateLeadScore(b.signals));
      }
      if (req.method === "POST" && url === "/api/partner/academy/exam/start") {
        throttle("academy-exam:" + partnerId, 80);
        return send(res, 200, academyAssessment.startExam(partnerId));
      }
      if (req.method === "GET" && url === "/api/partner/academy/exam/history") return send(res, 200, { attempts: academyAssessment.examHistory(partnerId) });
      const examSubmit = url.match(/^\/api\/partner\/academy\/exam\/([0-9a-f-]{36})\/submit$/i);
      if (req.method === "POST" && examSubmit) {
        throttle("academy-exam:" + partnerId, 80);
        const b = await json<{ theoryAnswers?: unknown; practice?: unknown }>(req, 30000);
        return send(res, 200, await academyAssessment.submitExam(partnerId, examSubmit[1]!, b.theoryAnswers, b.practice));
      }
      if (req.method === "GET" && url === "/api/partner/academy/certificate") return send(res, 200, { certificate: academyCertificate.certificateForPartner(partnerId) });
      if (req.method === "POST" && url === "/api/partner/academy/certificate/public") {
        const b = await json<{ id?: unknown; visible?: unknown; consent?: unknown }>(req, 10000);
        return send(res, 200, academyCertificate.setCertificatePublic(partnerId, String(b.id || ""), b.visible, b.consent));
      }
      if (req.method === "GET" && url === "/api/partner/academy/certificate.pdf") {
        const origin = (process.env.SITE_URL || "https://timecode-calls.ru").replace(/\/$/, "");
        const result = await academyCertificate.certificatePdf(partnerId, origin);
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="timecode-academy-${result.id}.pdf"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
        res.end(result.bytes);
        return;
      }
      throw new HttpError(404, "Раздел Академии не найден");
    }
    const publicCertificate = url.match(/^\/api\/academy\/certificates\/([A-Za-z0-9_-]{40,60})$/);
    if (req.method === "GET" && publicCertificate) {
      const certificate = academyCertificate.publicCertificate(publicCertificate[1]!);
      if (!certificate) throw new HttpError(404, "Публичная проверка сертификата недоступна");
      res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
      return send(res, 200, { certificate: { id: certificate.id, name: certificate.name, score: certificate.score, version: certificate.content_version, issuedAt: certificate.issued_at } });
    }
    if (req.method === "POST" && url === "/api/partner/payout-request") {
      throttle("partner-payout:" + ip, 5);
      const partnerId = store.partnerIdBySession(cookie(req, "partner_sid"));
      if (!partnerId) throw new HttpError(401, "Войдите в кабинет партнёра");
      try {
        const result = store.createPartnerPayoutRequestFor(partnerId);
        if (result.created) void notifyOwner("Запрос выплаты партнёра", `Партнёр: ${result.partner.name}\nEmail: ${result.partner.email}\nСумма: ${result.request.amount} ₽\nЗапрос №${result.request.id}`);
        return send(res, 200, { ok: true, request: result.request, created: result.created });
      } catch (e) { throw new HttpError(400, userMsg(e, "Не удалось создать запрос выплаты")); }
    }

    /* --- дальше только после входа --- */
    const sessionToken = cookie(req, "sid");
    const user = store.userBySession(sessionToken);
    if (req.method === "GET" && url === "/api/public/plans") {
      const plans = PLANS.map((plan) => ({
        id: plan.id, name: plan.name, price: plan.price, minutes: plan.minutes, trainerMinutes: plan.trainerMinutes, managers: plan.managers,
        periods: BILLING_PERIODS.map((period) => planPeriodQuote(plan, period.months)),
      }));
      res.setHeader("Cache-Control", "public, max-age=300");
      return send(res, 200, { plans });
    }
    if (req.method === "GET" && url === "/api/public/support") {
      const op = operator();
      return send(res, 200, { support: { email: op.email || null, telegram: op.telegram || null } });
    }
    if (!user && store.blockedCompanySession(sessionToken)) throw new HttpError(403,"Доступ компании приостановлен администратором. Обратитесь в поддержку.");
    if (!user) throw new HttpError(401, "Нужно войти");
    if (url.startsWith("/api/settings/telegram")) {
      if (user.role !== "owner") throw new HttpError(403, "Подключение доступно владельцу");
      try {
        if (req.method === "GET" && url === "/api/settings/telegram")
          return send(res,200,clientTelegram.clientTelegramView(user.company_id));
        if (req.method === "POST" && url === "/api/settings/telegram/connect")
          return send(res,200,{url:clientTelegram.beginClientTelegram(user.company_id)});
        if (req.method === "POST" && url === "/api/settings/telegram/types") {
          const b=await json<{types?:unknown}>(req);
          clientTelegram.saveClientTelegram(user.company_id,b.types);
          return send(res,200,{ok:true});
        }
        if (req.method === "POST" && url === "/api/settings/telegram/disconnect") {
          clientTelegram.disconnectClientTelegram(user.company_id);
          return send(res,200,{ok:true});
        }
      } catch (e) { throw new HttpError(400,userMsg(e,"Не удалось изменить подключение")); }
      throw new HttpError(404,"Не найдено");
    }
    const canManage = user.role !== "mgr";
    if (url==="/api/sales-assistant" && req.method==="POST") {
      if (!canManage) throw new HttpError(403,"Нет доступа");
      throttle("sales-assistant:"+user.id,60);
      const b=await json<{question?:unknown}>(req);
      const q=Number(b.question);
      if (!Number.isInteger(q) || q<0 || q>=ASSISTANT_QUESTIONS.length) throw new HttpError(400,"Неизвестный вопрос");
      return send(res,200,salesAssistant(user,q));
    }
    if (req.method === "POST" && url === "/api/onboarding/claim") {
      return send(res, 200, { show: store.claimOnboarding("client", user.id) });
    }

    if (req.method === "GET" && url === "/api/admin/academy") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Недостаточно прав");
      return send(res, 200, academy.academyAdminOverview());
    }

    if (req.method === "POST" && url === "/api/auth/resend") {
      throttle("resend:" + user.id, 3);
      if (store.isEmailVerified(user.id)) return send(res, 200, { ok: true, verified: true });
      const mailed = await sendVerification(req, user);
      if (!mailed) throw new HttpError(502, "Не удалось отправить письмо с подтверждением. Попробуйте ещё раз позже или напишите в поддержку.");
      return send(res, 200, { ok: true, mailed: true });
    }
    if (req.method === "GET" && url === "/api/me") {
      const company = (store.db.prepare("SELECT name FROM companies WHERE id = ?").get(user.company_id) as { name: string } | undefined)?.name ?? "";
      const op = operator();
      return send(res, 200, { user, company, dataBasisAccepted: store.hasDataBasisAcknowledgement(user.company_id), dataBasisVersion: store.DATA_BASIS_ACK_VERSION, access: store.companyAccess(user.company_id), stt: hasStt(), llm: llmName(), tts: !!process.env.YANDEX_TTS_KEY, scenario: SCENARIO, isAdmin: store.isAdmin(user), verified: store.isEmailVerified(user.id), voice: store.getVoice(user.id), voices: VOICES, product: store.getProduct(user.company_id), avgCheck: store.getAvgCheck(user.company_id), quota: { limit: store.quota(user.company_id).limit, left: Math.max(0, store.minutesLeft(user.company_id)) }, trainerQuota: store.trainerQuota(user.company_id), plan: planView(user.company_id), billing: billingConfigured(), plans: PLANS, trialCallCount: user.role === "mgr" ? null : store.completedRealCallCount(user.company_id), pendingPayment: user.role === "owner" || user.role === "rop" ? pendingPayment(user.company_id) : null, support: { email: op.email || null, telegram: op.telegram || null } });
    }
    if (req.method === "POST" && url === "/api/company/data-basis-acknowledgement") {
      const b = await json<{ version?: unknown }>(req);
      if (user.role !== "owner") throw new HttpError(403, "Подтвердить правовые основания может только владелец компании");
      if (b.version !== store.DATA_BASIS_ACK_VERSION) throw new HttpError(400, "Версия подтверждения устарела. Обновите страницу.");
      if (!store.acceptDataBasisAcknowledgement(user, String(b.version))) throw new HttpError(400, "Не удалось сохранить подтверждение");
      return send(res, 200, { ok: true, version: store.DATA_BASIS_ACK_VERSION, accepted: true });
    }
    const access = store.companyAccess(user.company_id);
    const renewalRoute = url === "/api/billing/status" || url === "/api/billing/checkout" || url === "/api/billing/refund-request";
    const exportRoute = url === "/api/export/download";
    if (access.state === "export" && !renewalRoute && !exportRoute) throw new HttpError(403,"Доступ переведён в режим экспорта. Скачайте данные или продлите тариф.");
    if (access.state === "expired" && !renewalRoute && !exportRoute) throw new HttpError(403,"Период экспорта завершён. Продлите тариф или обратитесь в поддержку.");
    if (exportRoute && req.method === "GET") {
      if (user.role !== "owner") throw new HttpError(403,"Экспорт доступен владельцу компании");
      if (access.state === "expired") throw new HttpError(410,"72-часовой период экспорта завершён");
      let prepared: Awaited<ReturnType<typeof buildCompanyExport>> | null = null;
      try {
        prepared = await buildCompanyExport(user.company_id);
        store.logExport(user.company_id,user.id,"prepared");
        res.writeHead(200,{"Content-Type":"application/gzip","Content-Disposition":"attachment; filename*=UTF-8''timecode-export.tar.gz","Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
        const stream=fs.createReadStream(prepared.archive);
        stream.on("error",()=>{ if(!res.headersSent) send(res,500,{error:"Не удалось подготовить выгрузку"}); else res.destroy(); });
        stream.on("close",()=>prepared?.cleanup());
        res.on("close",()=>prepared?.cleanup());
        stream.pipe(res);
      } catch (e) { prepared?.cleanup(); store.logExport(user.company_id,user.id,"failed"); throw new HttpError(500,"Не удалось сформировать экспорт. Повторите попытку или обратитесь в поддержку."); }
      return;
    }
    if (req.method === "POST" && url === "/api/settings") {
      const b = await json<{ name?: unknown; company?: unknown; product?: unknown; avgCheck?: unknown; voice?: unknown; role?: unknown; speed?: unknown }>(req);
      try {
        if (typeof b.name === "string") store.renameUser(user.id, b.name);
        if (typeof b.company === "string") {
          if (user.role !== "owner") throw new UserError("Название компании меняет только владелец");
          store.renameCompany(user.company_id, b.company);
        }
        if (typeof b.product === "string") {
          if (user.role !== "owner") throw new UserError("Описание продукта меняет только владелец");
          store.setProduct(user.company_id, b.product);
        }
        if (b.avgCheck !== undefined) {
          if (user.role !== 'owner') throw new UserError('Средний чек задаёт только владелец');
          store.setAvgCheck(user.company_id, Number(b.avgCheck));
        }
        if (b.voice !== undefined) store.saveVoice(user.id, cleanVoice(b, store.getVoice(user.id)));
      } catch (e) { throw new HttpError(400, userMsg(e, "Не удалось сохранить")); }
      return send(res, 200, { ok: true, voice: store.getVoice(user.id) });
    }
    if (req.method === "POST" && url === "/api/auth/password") {
      throttle("pw:" + user.id);
      const b = await json<{ current: string; next: string }>(req);
      try { await store.changePassword(user.id, String(b.current || ""), String(b.next || ""), cookie(req, "sid")); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось сменить пароль")); }
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url === "/api/rubric") {
      return send(res, 200, { rubric: RUBRIC.map(({ code, block, title, weight, looksFor }) => ({ code, block, title, weight, looksFor })) });
    }
    if (req.method === "GET" && url === "/api/stats") return send(res, 200, store.stats(user));
    if (req.method === "GET" && url === "/api/audit") {
      if (user.role === "mgr") throw new HttpError(403, "Недостаточно прав");
      const params = new URL(req.url || "", "http://x").searchParams;
      const fromRaw = params.get("from"), toRaw = params.get("to");
      const allTime = params.get("period") === "all";
      const managerRaw=params.get("manager");
      if (managerRaw && (!/^\d+$/.test(managerRaw) || !Number.isSafeInteger(Number(managerRaw)) || Number(managerRaw)<1)) throw new HttpError(400,"Некорректный менеджер");
      const managerId=managerRaw?Number(managerRaw):undefined;
      if (allTime) {
        if (fromRaw || toRaw) throw new HttpError(400, "Для отчёта за всё время даты указывать не нужно");
        return send(res, 200, store.auditReport(user,undefined,undefined,managerId,true));
      }
      if (!fromRaw && !toRaw) return send(res, 200, store.auditReport(user,undefined,undefined,managerId));
      const parseDate = (value: string | null) => {
        if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, "Укажите даты начала и конца периода");
        const calendarDate = new Date(value + "T00:00:00Z");
        if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== value) throw new HttpError(400, "Проверьте даты периода");
        return Date.parse(value + "T00:00:00+03:00");
      };
      const from = parseDate(fromRaw), to = parseDate(toRaw) + 24 * 60 * 60 * 1000;
      if (from >= to) throw new HttpError(400, "Дата начала должна быть не позже даты конца");
      return send(res, 200, store.auditReport(user, from, to, managerId));
    }
    if (req.method === "GET" && url === "/api/problems") {
      if (user.role === "mgr") throw new HttpError(403, "Недостаточно прав");
      return send(res, 200, { problems: store.listProblems(user) });
    }
    if (req.method === "GET" && url === "/api/my-problem-tasks") {
      if(user.role!=="mgr") throw new HttpError(403,"Недостаточно прав");
      return send(res,200,{tasks:store.listMyProblemTasks(user)});
    }
    if (req.method === "GET" && url === "/api/task-inbox") {
      return send(res,200,{tasks:store.pendingProblemInbox(user)});
    }
    if (req.method === "GET" && url === "/api/task-notifications") {
      if(user.role!=="owner"&&user.role!=="rop"&&user.role!=="mgr") throw new HttpError(403,"Недостаточно прав");
      return send(res,200,{notifications:store.takeProblemNotifications(user)});
    }
    const myProblemRoute=url.match(/^\/api\/my-problem-tasks\/(\d+)\/complete$/);
    if(req.method==="POST"&&myProblemRoute){const body=await json<{note?:string}>(req);store.completeMyProblemTask(user,Number(myProblemRoute[1]),String(body.note??""));return send(res,200,{ok:true});}
    const problemReview=url.match(/^\/api\/problems\/(\d+)\/review$/);
    if(req.method==="POST" && problemReview){
      const b=await json<{managerId:number}>(req);
      try {store.reviewProblemTask(user,Number(problemReview[1]),Number(b.managerId));return send(res,200,{ok:true});}
      catch(e){throw new HttpError(400,userMsg(e,"Не удалось отметить разбор"));}
    }
    const problemAssignment = url.match(/^\/api\/problems\/(\d+)\/assign$/);
    if (req.method === "POST" && problemAssignment) {
      const b=await json<{managerIds?:number[];note?:string;dueAt?:number;ropId?:number;direct?:boolean;trainerClientId?:string}>(req);
      try { store.routeProblemTask(user,Number(problemAssignment[1]),b.managerIds??[],String(b.note??""),b.dueAt,b.ropId,b.direct===true,b.trainerClientId); return send(res,200,{ok:true}); }
      catch(e) { throw new HttpError(400,userMsg(e,"Не удалось передать поручение")); }
    }
    const problemRoute = url.match(/^\/api\/problems\/(\d+)$/);
    if (req.method === "POST" && problemRoute) {
      try { store.updateProblem(user, Number(problemRoute[1]), await json<{status?:string;ropId?:number|null;dueAt?:number|null;comment?:string;managerIds?:number[];action?:string;recheckDays?:number}>(req)); return send(res,200,{ok:true}); }
      catch(e) { if(e instanceof HttpError) throw e; throw new HttpError(400,userMsg(e,"Не удалось обновить проблему")); }
    }
    if (req.method === "GET" && url === "/api/analytics") {
      const sp = new URL(req.url ?? "", "http://x").searchParams;
      const d = Number(sp.get("days")), mid = Number(sp.get("manager")) || null;
      if (mid && user.role !== "mgr" && !store.managerBelongs(user.company_id, mid)) throw new HttpError(400, "Менеджер не найден");
      return send(res, 200, store.analytics(user, [0, 7, 30, 90].includes(d) && sp.has("days") ? d : 30, mid));
    }
    if (req.method === "GET" && url === "/api/ranking") {
      const d = Number(new URL(req.url ?? "", "http://x").searchParams.get("days"));
      return send(res, 200, [0, 7, 30, 90].includes(d) ? store.ranking(user, d) : store.ranking(user, 30));
    }
    if (req.method === "GET" && url === "/api/admin") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      return send(res, 200, { ...store.adminData(), partnerApplications: store.listPartnerApplications(), partnerCommissions: store.listPartnerCommissions(), partnerPayoutRequests: store.listPartnerPayoutRequests(), refunds:listRefunds(), refundRequests:store.listRefundRequests() });
    }
    if(req.method==="GET" && url==="/api/admin/company-insights"){
      if(!store.isAdmin(user))throw new HttpError(403,"Нет доступа");
      return send(res,200,{insights:store.companyInsights()});
    }
    if(req.method==="GET" && url==="/api/admin/telegram-summary"){
      if(!store.isAdmin(user))throw new HttpError(403,"Нет доступа");
      return send(res,200,{configured:telegramConfigured(),summary:adminAlertSummary()});
    }
    if (req.method === "POST" && url === "/api/admin/manage") {
      if (!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b = await json<{entity?:unknown;id?:unknown;action?:unknown}>(req);
      const entity = String(b.entity || ""), action = String(b.action || ""), id = Number(b.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400,"Некорректный ID записи");
      try {
        let changed = false;
        if (entity === "lead" && action === "delete") changed = store.deleteLead(id);
        else if (entity === "partnerApplication" && action === "block") changed = store.setPartnerApplicationBlocked(id,true);
        else if (entity === "partnerApplication" && action === "unblock") changed = store.setPartnerApplicationBlocked(id,false);
        else if (entity === "partnerApplication" && action === "delete") changed = store.deletePartnerApplication(id);
        else if (entity === "partner" && action === "block") changed = store.setPartnerBlocked(id,true);
        else if (entity === "partner" && action === "unblock") changed = store.setPartnerBlocked(id,false);
        else if (entity === "partner" && action === "delete") changed = store.deletePartner(id);
        else if (entity === "company" && action === "block") changed = store.setCompanyBlocked(id,true);
        else if (entity === "company" && action === "unblock") changed = store.setCompanyBlocked(id,false);
        else if (entity === "company" && action === "delete") changed = store.deleteCompany(id);
        else throw new HttpError(400,"Такое действие недоступно");
        if (!changed) throw new HttpError(404,"Запись не найдена или уже изменилась");
        return send(res,200,{ok:true});
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400,userMsg(e,"Не удалось выполнить действие"));
      }
    }
    if(req.method==="POST" && url==="/api/admin/refunds/prepare") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{paymentId?:unknown;amountKopecks?:unknown;reason?:unknown}>(req);
      try{return send(res,200,prepareRefund(user,String(b.paymentId||""),Number(b.amountKopecks),String(b.reason||"")));}
      catch(e){throw new HttpError(400,userMsg(e,"Не удалось подготовить возврат"));}
    }
    if(req.method==="POST" && url==="/api/admin/refunds/execute") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{id?:unknown;confirmed?:unknown}>(req);
      try{return send(res,200,await executeRefund(user,Number(b.id),b.confirmed===true));}
      catch(e){throw new HttpError(400,userMsg(e,"Не удалось подтвердить возврат"));}
    }
    if(req.method==="POST" && url==="/api/admin/refunds/sync") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{id?:unknown}>(req);
      try{return send(res,200,await syncRefund(Number(b.id)));}
      catch(e){throw new HttpError(400,userMsg(e,"Не удалось проверить возврат"));}
    }
    if(req.method==="POST" && url==="/api/admin/refund-requests/handle") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{id?:unknown}>(req);
      if(!Number.isSafeInteger(Number(b.id))||Number(b.id)<1) throw new HttpError(400,"Некорректный номер запроса");
      if(!store.handleRefundRequest(user,Number(b.id))) throw new HttpError(404,"Открытый запрос не найден");
      return send(res,200,{ok:true});
    }
    if (req.method === "GET" && url === "/api/admin/storage-integrity") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const p=new URL(req.url??"","http://x").searchParams;
      const offset=Math.max(0,Number(p.get("offset"))||0),limit=Math.min(100,Math.max(1,Number(p.get("limit"))||100));
      return send(res, 200, store.storageIntegrityInventory(offset,limit));
    }
    if (req.method === "POST" && url === "/api/admin/partners/status") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const b = await json<{ id?: unknown; status?: unknown }>(req);
      const status = b.status === "approved" || b.status === "rejected" ? b.status : "";
      const id = Number(b.id);
      const partnerType=status === "approved" ? store.applicationPartnerType(id) : null;
      if(status === "approved" && !partnerType) throw new HttpError(400,"Заявка партнёра не найдена");
      if (!status || !store.setPartnerApplicationStatus(id, status)) throw new HttpError(400, "Не удалось изменить статус заявки");
      const application = store.partnerApplication(id);
      const partnerUrl = application?.code ? `${siteUrl(req)}/partner` : null;
      const referralUrl = application?.code ? `${siteUrl(req)}/?ref=${encodeURIComponent(application.code)}` : null;
      let mailed = false;
      if (status === "approved" && application?.code && referralUrl) {
        mailed = await sendPartnerWelcomeEmail(req, application.email, partnerType || "Самозанятый (НПД)", referralUrl, true);
      }
      return send(res, 200, { ok: true, mailed, partnerUrl, referralUrl });
    }
    if(req.method==="POST" && url==="/api/admin/partners/payout-profile") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{partnerId?:unknown;approved?:unknown;note?:unknown}>(req);
      if(typeof b.approved!=="boolean" || !store.reviewPartnerPayoutProfile(Number(b.partnerId),b.approved,String(b.note||""))) throw new HttpError(400,"Проверьте статус и причину возврата");
      return send(res,200,{ok:true});
    }
    if (req.method === "POST" && url === "/api/admin/partners/payout") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      throw new HttpError(410,"Выплата проводится только по запросу после сверки, проверки НПД и получения банковского подтверждения");
    }
    if (req.method === "POST" && url === "/api/admin/partners/payout-request") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const b = await json<{ id?: unknown; status?: unknown; payoutRef?: unknown; note?: unknown; documentsRef?: unknown }>(req);
      if(b.status==="approved") {
        if(!store.approvePartnerPayoutRequest(Number(b.id),String(b.documentsRef||""))) throw new HttpError(400,"Для одобрения нужна ссылка на проверенные документы; запрос уже обработан либо не найден");
        return send(res,200,{ok:true});
      }
      const status = b.status === "paid" || b.status === "rejected" ? b.status : null;
      if(status==="paid") {
        const requestId=Number(b.id), partnerId=store.partnerIdForPayout(requestId), partnerType=store.partnerTypeForPayout(requestId);
        if(!partnerId||!partnerType) throw new HttpError(400,"Запрос выплаты не найден");
        if(store.partnerRequiresNpd(partnerType)) {
          const inn=store.partnerInn(partnerId);
          if(!inn) throw new HttpError(400,"Нет ИНН партнёра на НПД");
          let verified;
          try { verified=await checkNpd(inn); } catch(e) { throw new HttpError(503,userMsg(e,"ФНС недоступна")); }
          store.recordNpdCheck(partnerId,verified.date,verified.active);
          if(!verified.active) throw new HttpError(400,"Выплата невозможна: НПД не подтверждён ФНС");
        }
      }
      if (!status || !store.setPartnerPayoutRequestStatus(Number(b.id), status, String(b.payoutRef || ""), String(b.note || ""))) throw new HttpError(400, "Запрос уже обработан, не найден или требует идентификатор выплаты");
      return send(res, 200, { ok: true });
    }
    if(req.method==="POST" && url==="/api/admin/partners/receipt") {
      if(!store.isAdmin(user)) throw new HttpError(403,"Нет доступа");
      const b=await json<{requestId?:unknown;receiptRef?:unknown}>(req);
      const partnerId=store.partnerIdForPayout(Number(b.requestId));
      if(!partnerId||!store.recordPartnerReceipt(partnerId,Number(b.requestId),String(b.receiptRef||""))) throw new HttpError(400,"Чек не принят или уже сохранён");
      return send(res,200,{ok:true});
    }
    if (req.method === "POST" && url === "/api/analytics/event") {
      const b = await json<{ event?: unknown; utm?: unknown }>(req);
      const event = typeof b.event === "string" ? b.event : "";
      const utm = b.utm && typeof b.utm === "object" ? b.utm as Record<string, unknown> : undefined;
      const recorded = store.recordAnalyticsEvent(user, event, utm);
      return send(res, 200, { ok: true, recorded });
    }
    if (req.method === "GET" && url === "/api/admin/env") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const envPath = path.resolve(here, "../.env");
      const raw = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
      // Читаем только известные ключи — не отдаём произвольное содержимое файла
      const known = ["YANDEX_API_KEY","YANDEX_STT_KEY","YANDEX_GPT_KEY","YANDEX_FOLDER_ID","YANDEX_GPT_MODEL","YANDEX_GPT_FAST_MODEL","YANDEX_TTS_KEY","YANDEX_TTS_VOICE","YANDEX_TTS_SPEED","YOOKASSA_SHOP_ID","YOOKASSA_SECRET_KEY","YOOKASSA_RECEIPT","YOOKASSA_VAT_CODE","SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_PASS","SMTP_FROM","SITE_URL","TG_TOKEN","TG_CHAT","PORT"];
      const vals: Record<string, string> = {};
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
        if (m?.[1] && known.includes(m[1])) vals[m[1]] = m[2] ?? "";
      }
      return send(res, 200, { keys: known, vals, path: envPath, exists: !!raw });
    }
    if (req.method === "POST" && url === "/api/admin/env") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const b = await json<Record<string, unknown>>(req);
      const envPath = path.resolve(here, "../.env");
      const known = ["YANDEX_API_KEY","YANDEX_STT_KEY","YANDEX_GPT_KEY","YANDEX_FOLDER_ID","YANDEX_GPT_MODEL","YANDEX_GPT_FAST_MODEL","YANDEX_TTS_KEY","YANDEX_TTS_VOICE","YANDEX_TTS_SPEED","YOOKASSA_SHOP_ID","YOOKASSA_SECRET_KEY","YOOKASSA_RECEIPT","YOOKASSA_VAT_CODE","SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_PASS","SMTP_FROM","SITE_URL","TG_TOKEN","TG_CHAT","PORT"];
      // Читаем существующий файл и обновляем только переданные ключи
      const raw = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
      const lines: string[] = raw ? raw.split(/\r?\n/) : [];
      const updated = new Set<string>();
      // Перевод строки в значении позволил бы дописать в файл ещё одну переменную — отклоняем целиком.
      for (const k of known) {
        if (k in b && /[\r\n]/.test(String(b[k] ?? ""))) throw new HttpError(400, `Значение ${k} не может содержать перенос строки`);
      }
      const newLines = lines.map((line) => {
        const m = line.match(/^\s*([A-Z_]+)\s*=/);
        const k = m?.[1];
        if (!k || !known.includes(k) || !(k in b)) return line;
        updated.add(k);
        const v = String(b[k] ?? "").trim();
        return v ? `${k}=${v}` : `# ${k}=`;
      });
      // Добавляем новые ключи, которых ещё не было в файле
      for (const k of known) {
        if (k in b && !updated.has(k)) {
          const v = String(b[k] ?? "").trim();
          if (v) newLines.push(`${k}=${v}`);
        }
      }
      fs.writeFileSync(envPath, newLines.filter((l, i) => l || i < newLines.length - 1).join("\n") + "\n", "utf8");
      return send(res, 200, { ok: true, note: "Перезапустите сервер, чтобы изменения вступили в силу." });
    }

    /* Тарифы и оплата */
    if (req.method === "GET" && url === "/api/billing/status") {
      await syncPending(user.company_id);
      const plans = PLANS.map((plan) => ({ ...plan, periods: BILLING_PERIODS.map((period) => planPeriodQuote(plan, period.months)) }));
      return send(res, 200, { plan: planView(user.company_id), plans, configured: billingConfigured(), checkoutEnabled: checkoutEnabled(), legal: legalVersions(), payments: listPayments(user.company_id).filter(p=>Number(p.created)>historyCutoff(user.company_id)), refundablePayments:user.role==="owner"?listRefundablePayments(user.company_id):[], refundRequests:user.role==="owner"?store.listOwnRefundRequests(user.company_id,user.id):[] });
    }
    if (req.method === "POST" && url === "/api/billing/history/clear") {
      if (user.role !== "owner") throw new HttpError(403,"Доступно владельцу компании");
      clearHistoryView(user.company_id);
      return send(res,200,{ok:true});
    }
    if(req.method==="POST" && url==="/api/billing/refund-request") {
      if(user.role!=="owner") throw new HttpError(403,"Запросить возврат может только владелец компании");
      throttle("refund-request:"+user.id,5);
      const b=await json<{paymentId?:unknown;reason?:unknown}>(req);
      let request:ReturnType<typeof store.createRefundRequest>;
      try { request=store.createRefundRequest(user,String(b.paymentId||""),String(b.reason||"")); }
      catch(e) { throw new HttpError(400,userMsg(e,"Не удалось отправить запрос")); }
      const notified=await notifyOwner(`Запрос на проверку возврата №${request.id} — Таймкод`,[
        `Новый запрос на проверку возврата №${request.id}.`,
        `Компания: ${request.company}`,
        `Владелец: ${request.ownerName} <${request.ownerEmail}>`,
        `Платёж: ${request.paymentId}`,
        `Тариф: ${request.plan}`,
        `Сумма платежа: ${Number(request.amount).toLocaleString("ru-RU")} ₽`,
        `Причина:`,request.reason,
        `Дата: ${new Date(request.created).toLocaleString("ru-RU",{timeZone:"Europe/Moscow"})}`,
        `Кабинет администратора: ${siteUrl(req)}/app/`
      ].join("\n"));
      if(notified) store.markRefundRequestNotified(request.id);
      return send(res,200,{ok:true,id:request.id,emailSent:notified});
    }
    if (req.method === "POST" && url === "/api/billing/checkout") {
      throttle("checkout:" + user.id, 20);
      const b = await json<{ plan?: unknown; periods?: unknown; acceptance?: {accepted?:unknown;offer?:unknown;tariff?:unknown;dpa?:unknown} }>(req);
      try {
        const c = await createCheckout(user, String(b.plan || ""), `${siteUrl(req)}/app/?paid=1`, {accepted:b.acceptance?.accepted===true,offer:String(b.acceptance?.offer||""),tariff:String(b.acceptance?.tariff||""),dpa:String(b.acceptance?.dpa||"")}, Number(b.periods) || 1);
        return send(res, 200, { url: c.url, paymentId: c.id });
      } catch (e) { throw new HttpError(400, userMsg(e, "Не удалось создать платёж. Попробуйте позже.")); }
    }
    if (req.method === "POST" && url === "/api/admin/plan") {
      if (!store.isAdmin(user)) throw new HttpError(403, "Нет доступа");
      const b = await json<{ companyId?: unknown; plan?: unknown; periods?: unknown }>(req);
      try { return send(res, 200, { until: store.activatePlan(Number(b.companyId), String(b.plan || ""), Number(b.periods) || 1) }); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось включить тариф")); }
    }

    /* Интеграции */
    if (url.startsWith("/api/integrations")) {
      if (user.role === "mgr") throw new HttpError(403, "Недостаточно прав");
      if (req.method === "GET" && url === "/api/integrations") {
        const w = integ.getWebhook(user.company_id);
        const crmSummary=crmConnectors.connectionSummary(user.company_id,siteUrl(req));
        return send(res, 200, { keys: integ.listKeys(user.company_id), base: siteUrl(req),
          crm: integ.crmLinks(user.company_id), managers: store.listUsers(user.company_id).filter((u: any) => u.role === "mgr" && u.active),
          crmEmployees: crmConnectors.listCrmEmployees(user.company_id),
          crmConnections: { ...crmSummary, connections: { ...crmSummary.connections, mango: mangoOffice.connectionSummary(user.company_id,siteUrl(req)), sipuni: sipuni.connectionSummary(user.company_id), uis: uis.connectionSummary(user.company_id), zadarma: zadarma.connectionSummary(user.company_id) } },
          webhook: w ? { url: w.url, enabled: !!w.enabled, secret: user.role === "owner" ? w.secret : null, last_status: w.last_status, last_at: w.last_at } : null });
      }
      try {
        if (req.method === "GET" && url === "/api/integrations/bitrix24/application-url") {
          const portal = new URL(req.url || "/", "http://localhost").searchParams.get("portal") || "";
          return send(res, 200, { applicationUrl: await crmConnectors.bitrixApplicationUrl(user.company_id, portal) });
        }
        if (req.method === "GET" && url === "/api/integrations/bitrix24/event") {
          return send(res, 200, crmConnectors.bitrixEventInfo(user.company_id, siteUrl(req)));
        }
        if (req.method === "GET" && url === "/api/integrations/bitrix24/sync") {
          return send(res, 200, bitrixSyncJobs.get(user.company_id) || { status: "idle" });
        }
        if (req.method === "POST" && url === "/api/integrations/bitrix24/pair-code") {
          throttle("bitrix-pair-code:" + user.id, 5);
          const b = await json<{ portal?: unknown }>(req, 65536);
          return send(res, 200, { ...crmConnectors.createBitrixPairCode(user), applicationUrl: await crmConnectors.bitrixApplicationUrl(user.company_id, String(b.portal || "")) });
        }
        if (req.method === "POST" && url === "/api/integrations/bitrix24/oauth/start") {
          throttle("bitrix-oauth-start:" + user.id, 10);
          const b = await json<{ portal?: unknown }>(req, 65536);
          return send(res, 200, crmConnectors.createBitrixOAuthAuthorization(user, String(b.portal || ""), siteUrl(req)));
        }
        if (req.method === "POST" && url === "/api/integrations/bitrix24/connect") {
          const b = await json<{ webhookUrl?: unknown }>(req);
          return send(res, 200, await crmConnectors.saveBitrixWebhook(user, String(b.webhookUrl || "")));
        }
        if (req.method === "POST" && url === "/api/integrations/mango/connect") {
          const b=await json<{apiKey?:unknown;apiSalt?:unknown}>(req);
          return send(res,200,mangoOffice.saveConnection(user,String(b.apiKey||""),String(b.apiSalt||""),siteUrl(req)));
        }
        if (req.method === "DELETE" && url === "/api/integrations/mango") {
          mangoOffice.disconnect(user); return send(res,200,{ok:true});
        }
        if (req.method === "POST" && url === "/api/integrations/sipuni/connect") {
          throttle("sipuni-connect:" + user.id, 5);
          const b = await json<{ user?: unknown; secret?: unknown }>(req);
          return send(res, 200, await sipuni.testCredentials(user, String(b.user || ""), String(b.secret || "")));
        }
        if (req.method === "GET" && url === "/api/integrations/sipuni/sync") {
          return send(res, 200, sipuniSyncJobs.get(user.company_id) || { status: "idle" });
        }
        if (req.method === "POST" && url === "/api/integrations/sipuni/sync") {
          throttle("sipuni-sync:" + user.company_id, 5);
          const b = await json<{ limit?: unknown }>(req);
          const actor = crmConnectors.syncActor(user.company_id);
          if (!actor) throw new HttpError(403, "Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
          return send(res, 202, launchSipuniSync(user.company_id, actor, Math.max(1, Math.min(10, Math.trunc(Number(b.limit) || 5)))));
        }
        if (req.method === "DELETE" && url === "/api/integrations/sipuni") {
          sipuni.disconnect(user); return send(res, 200, { ok: true });
        }
        if (req.method === "POST" && url === "/api/integrations/uis/connect") {
          throttle("uis-connect:" + user.id, 5);
          const b=await json<{brand?:unknown;accessToken?:unknown}>(req);
          return send(res,200,await uis.testCredentials(user,String(b.brand||""),String(b.accessToken||"")));
        }
        if (req.method === "GET" && url === "/api/integrations/uis/sync") return send(res,200,uisSyncJobs.get(user.company_id)||{status:"idle"});
        if (req.method === "POST" && url === "/api/integrations/uis/sync") {
          throttle("uis-sync:"+user.company_id,5);
          const b=await json<{days?:unknown;limit?:unknown}>(req), actor=crmConnectors.syncActor(user.company_id);
          if(!actor)throw new HttpError(403,"Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
          return send(res,202,launchUisSync(user.company_id,actor,Math.max(1,Math.min(30,Math.trunc(Number(b.days)||7))),Math.max(1,Math.min(20,Math.trunc(Number(b.limit)||10)))));
        }
        if (req.method === "DELETE" && url === "/api/integrations/uis") { uis.disconnect(user); return send(res,200,{ok:true}); }
        if (req.method === "POST" && url === "/api/integrations/zadarma/connect") {
          throttle("zadarma-connect:"+user.id,5);
          const b=await json<{apiKey?:unknown;apiSecret?:unknown}>(req);
          return send(res,200,await zadarma.testCredentials(user,String(b.apiKey||""),String(b.apiSecret||"")));
        }
        if (req.method === "GET" && url === "/api/integrations/zadarma/sync") return send(res,200,zadarmaSyncJobs.get(user.company_id)||{status:"idle"});
        if (req.method === "POST" && url === "/api/integrations/zadarma/sync") {
          // Zadarma limits PBX statistics to three requests per minute.
          throttle("zadarma-sync:"+user.company_id,3);
          const b=await json<{days?:unknown;limit?:unknown}>(req), actor=crmConnectors.syncActor(user.company_id);
          if(!actor)throw new HttpError(403,"Проверьте подтверждение почты, доступ компании и правовые основания записи в кабинете.");
          return send(res,202,launchZadarmaSync(user.company_id,actor,Math.max(1,Math.min(30,Math.trunc(Number(b.days)||7))),Math.max(1,Math.min(20,Math.trunc(Number(b.limit)||10)))));
        }
        if (req.method === "DELETE" && url === "/api/integrations/zadarma") { zadarma.disconnect(user); return send(res,200,{ok:true}); }
        if (req.method === "POST" && url === "/api/integrations/bitrix24/event-token") {
          const b=await json<{applicationToken?:unknown}>(req);
          return send(res,200,crmConnectors.setBitrixEventToken(user,String(b.applicationToken||"")));
        }
        if (req.method === "DELETE" && url === "/api/integrations/bitrix24") {
          crmConnectors.disconnect(user, "bitrix24"); return send(res, 200, { ok: true });
        }
        if (req.method === "POST" && url === "/api/integrations/bitrix24/sync") {
          throttle("bitrix-sync:" + user.id, 5);
          const b = await json<{ days?: unknown }>(req, 65536);
          const requestedDays=Number(b.days);
          const days=[0,1,3,7,30].includes(requestedDays)?requestedDays:7;
          const job=launchBitrixSync(user.company_id,user,days);
          return send(res, 202, job);
        }
        if (req.method === "POST" && url === "/api/integrations/crm-managers") {
          const b = await json<{ source?: unknown; employeeId?: unknown; managerId?: unknown }>(req);
          integ.linkCrmManager(user, String(b.source || ""), String(b.employeeId || ""), Number(b.managerId));
          return send(res, 200, { ok: true, crm: integ.crmLinks(user.company_id) });
        }
        if (req.method === "POST" && url === "/api/integrations/keys") { const b = await json<{ name?: unknown }>(req); return send(res, 200, integ.createKey(user, String(b.name || ""))); }
        const kd = url.match(/^\/api\/integrations\/keys\/(\d+)$/);
        if (req.method === "DELETE" && kd) return integ.revokeKey(user, Number(kd[1])) ? send(res, 200, { ok: true }) : send(res, 404, { error: "Ключ не найден" });
        if (req.method === "POST" && url === "/api/integrations/webhook") { const b = await json<{ url?: unknown; enabled?: unknown }>(req); return send(res, 200, await integ.setWebhook(user, String(b.url || ""), b.enabled !== false)); }
        if (req.method === "DELETE" && url === "/api/integrations/webhook") { integ.deleteWebhook(user); return send(res, 200, { ok: true }); }
        if (req.method === "POST" && url === "/api/integrations/webhook/test") {
          throttle("whtest:" + user.id, 10);
          return send(res, 200, { status: await integ.sendEvent(user.company_id, "ping", { message: "Проверка связи из Таймкода" }) });
        }
      } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, userMsg(e, "Не удалось выполнить")); }
    }

    /* Звонки */
    if(req.method==="GET" && url==="/api/conversations"){
      const p=new URL(req.url||"","http://x").searchParams;
      const num=(k:string)=>{const v=p.get(k);return v!=null&&v!==""&&Number.isFinite(Number(v))?Number(v):undefined;};
      const type=p.get("type")||"";
      if(!["","talk","no_contact","training"].includes(type))throw new HttpError(400,"Некорректный тип");
      const filters:store.CallFilters={manager:user.role==="mgr"?undefined:num("manager"),status:p.get("status")||undefined,
        minScore:num("minScore"),maxScore:num("maxScore"),minDuration:num("minDuration"),maxDuration:num("maxDuration"),
        from:num("from"),to:num("to"),q:p.get("q")||undefined};
      return send(res,200,store.conversationIndex(user,filters,type,num("offset")||0,num("limit")||50));
    }
    const trainingAudio=url.match(/^\/api\/trainings\/(\d+)\/audio$/);
    if(trainingAudio && req.method==="GET") {
      const a=store.trainingAudioOf(user,Number(trainingAudio[1]));
      if(!a) throw new HttpError(404,"Аудиозапись недоступна");
      store.logDataAccess(user.company_id,user.id,"training",Number(trainingAudio[1]),"audio_stream","authorized");
      return serveAudio(req,res,a,false);
    }
    if(trainingAudio && req.method==="POST") {
      const data=await body(req,32*1048576);
      store.saveTrainingAudio(user,Number(trainingAudio[1]),data);
      return send(res,200,{ok:true});
    }
    const trainingDetail=url.match(/^\/api\/trainings\/(\d+)$/);
    if(req.method==="GET"&&trainingDetail){
      const training=store.trainingDetail(user,Number(trainingDetail[1]));
      if(!training)throw new HttpError(404,"Тренировка не найдена");
      return send(res,200,training);
    }
    if(req.method==="DELETE"&&trainingDetail){
      return store.deleteTraining(user,Number(trainingDetail[1])) ? send(res,200,{ok:true}) : send(res,404,{error:"Тренировка не найдена или удаление недоступно"});
    }
    if (req.method === "GET" && url === "/api/calls") {
      const p = new URL(req.url || "", "http://x").searchParams;
      const num = (k: string) => { const v = p.get(k); if (v == null || v === "") return undefined; const n = Number(v); return Number.isFinite(n) ? n : undefined; };
      const filters: store.CallFilters = {
        manager: user.role === "mgr" ? undefined : num("manager"), status: p.get("status") || undefined, kind: p.get("kind") || undefined, excludeNoContact:p.get("excludeNoContact")==="1",
        minScore: num("minScore"), maxScore: num("maxScore"), minDuration: num("minDuration"), maxDuration: num("maxDuration"),
        from: num("from"), to: num("to"), q: p.get("q")?.trim().slice(0, 100) || undefined,
      };
      const offset = Math.max(0, num("offset") || 0), limit = Math.min(100, Math.max(1, num("limit") || 50));
      return send(res, 200, { calls: store.listCalls(user, offset, limit, filters), total: store.countCalls(user, filters), offset, limit });
    }
    if(req.method==="GET"&&url==="/api/calls/summary"){
      const p=new URL(req.url||"","http://x").searchParams;
      const num=(k:string)=>{const v=p.get(k);if(v==null||v==="")return undefined;const n=Number(v);return Number.isFinite(n)?n:undefined;};
      return send(res,200,store.callsSummary(user,{manager:user.role==="mgr"?undefined:num("manager"),status:p.get("status")||undefined,kind:p.get("kind")||undefined,excludeNoContact:p.get("excludeNoContact")==="1",minScore:num("minScore"),maxScore:num("maxScore"),minDuration:num("minDuration"),maxDuration:num("maxDuration"),from:num("from"),to:num("to"),q:p.get("q")||undefined}));
    }
    const callAudio = url.match(/^\/api\/calls\/(\d+)\/audio$/);
    if (callAudio && req.method === "GET") {
      const a = store.audioOf(user, Number(callAudio[1]));
      if (!a) throw new HttpError(404, "Аудиофайл недоступен или звонок удалён");
      store.logDataAccess(user.company_id,user.id,"call",Number(callAudio[1]),new URL(req.url ?? "", "http://x").searchParams.get("download") === "1" ? "audio_download" : "audio_stream","authorized");
      return serveAudio(req, res, a, new URL(req.url ?? "", "http://x").searchParams.get("download") === "1");
    }
    const callManager = url.match(/^\/api\/calls\/(\d+)\/manager$/);
    if (callManager && req.method === "POST") {
      const b = await json<{ managerId?: unknown }>(req);
      const managerId = b.managerId === null ? null : Number(b.managerId);
      if (b.managerId === undefined || (managerId !== null && (!Number.isInteger(managerId) || managerId < 1))) throw new HttpError(400, "Выберите менеджера");
      try { store.assignCallManager(user, Number(callManager[1]), managerId); return send(res, 200, { ok: true }); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось назначить менеджера")); }
    }
    const retalk = url.match(/^\/api\/calls\/(\d+)\/talk$/);
    if (retalk && req.method === "POST") {
      const c = store.getCall(user, Number(retalk[1]));
      if (!c || (c as { kind?: string }).kind !== "no_contact") throw new HttpError(404, "Звонок не найден");
      if (!llmName()) throw new HttpError(503, "Не задан ключ модели");
      const a = shapeAnalysis(await runAnalysis(c.transcript as Transcript));
      store.finishCall(c.id, { duration: a.transcript.duration, score: a.score, lossAt: a.lossAt, rejected: a.rejected, model: a.model, mock: !!c.mock, transcript: a.transcript, findings: a.findings, kind: "talk" });
      return send(res, 200, { ok: true });
    }
    const callId = url.match(/^\/api\/calls\/(\d+)$/);
    if (callId) {
      const id = Number(callId[1]);
      if (req.method === "GET") {
        const c = store.getCall(user, id);
        return c ? send(res, 200, { call: c }) : send(res, 404, { error: "Звонок не найден" });
      }
      if (req.method === "DELETE") {
        return store.deleteCall(user, id) ? send(res, 200, { ok: true }) : send(res, 404, { error: "Звонок не найден" });
      }
    }
    const retryId = url.match(/^\/api\/calls\/(\d+)\/retry$/);
    if (retryId && req.method === "POST") {
      const job = store.retryCall(user, Number(retryId[1]));
      if (!job) throw new HttpError(400, "Повторная обработка недоступна: сохранённой записи нет или звонок уже обрабатывается");
      enqueue(() => processCall(Number(retryId[1]), job.file, job.filename)).catch((e) => console.error("retry processCall", e));
      return send(res, 202, { ok: true, status: "processing" });
    }
    if (req.method === "POST" && url === "/api/calls") {
      if (user.role === "mgr") throw new HttpError(403, "Загружать звонки могут владелец или руководитель компании");
      assertUploadAllowed(user);
      let name = "call.mp3";
      try { name = decodeURIComponent(String(req.headers["x-filename"] || "call.mp3")).slice(0, 200) || "call.mp3"; } catch { /* битое имя файла — берём запасное */ }
      let managerId: number | null = null;
      const wanted = Number(req.headers["x-manager-id"] || 0);
      if (canManage && !wanted) throw new HttpError(400, "Выберите менеджера перед загрузкой звонка");
      if (canManage) {
        if (!Number.isInteger(wanted) || wanted < 1 || !store.managerBelongs(user.company_id, wanted)) throw new HttpError(400, "Менеджер не найден");
        managerId = wanted;
      }
      const id = await acceptUpload(req, user, name, managerId);
      return send(res, 202, { id });
    }

    /* Команда */
    if (req.method === "GET" && url === "/api/users") {
      if (!canManage) throw new HttpError(403, "Недостаточно прав");
      return send(res, 200, { users: store.listUsers(user.company_id), crmEmployees: crmConnectors.listCrmEmployees(user.company_id), founderInvites: user.role === "rop" ? store.listFounderInvites(user.company_id) : [] });
    }
    const supervisorRoute = url.match(/^\/api\/users\/(\d+)\/supervisor$/);
    if (req.method === "POST" && supervisorRoute) {
      if (user.role !== "owner") throw new HttpError(403, "Руководителя назначает владелец");
      const b = await json<{supervisorId?:unknown}>(req);
      if (b.supervisorId !== null && (!Number.isSafeInteger(b.supervisorId) || Number(b.supervisorId)<1)) throw new HttpError(400,"Укажите руководителя");
      try { store.setManagerSupervisor(user,Number(supervisorRoute[1]),b.supervisorId===null?null:Number(b.supervisorId)); return send(res,200,{ok:true}); }
      catch(e) { throw new HttpError(400,userMsg(e,"Не удалось назначить руководителя")); }
    }
    const renameMember = url.match(/^\/api\/users\/(\d+)\/name$/);
    if (renameMember && req.method === "POST") {
      const b = await json<{ name?: unknown }>(req);
      if (typeof b.name !== "string") throw new HttpError(400, "Укажите имя");
      try { store.renameManagedUser(user, Number(renameMember[1]), b.name); return send(res, 200, { ok: true }); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось изменить имя")); }
    }
    if (req.method === "POST" && url === "/api/users") {
      if (!canManage) throw new HttpError(403, "Недостаточно прав");
      const b = await json<{ name: string; email: string; role: store.Role; password: string }>(req);
      if (b.role !== "mgr" && b.role !== "rop") throw new HttpError(400, "Неверная роль");
      try {
        const staff = await store.addUser(user.company_id, String(b.name || ""), String(b.email || ""), b.role, String(b.password || ""));
        let mailed = false;
        if (smtpConfigured()) {
          const token = store.createStaffLoginToken(staff.id);
          try {
            mailed = await sendMail(staff.email, "Для вас создан аккаунт в Таймкоде", `Здравствуйте, ${staff.name}!\n\nДля вас создан аккаунт в Таймкоде${store.companyName(user.company_id) ? ` для компании «${store.companyName(user.company_id)}»` : ""}.\n\nПочта для входа: ${staff.email}\nКабинет: ${siteUrl(req)}/app/\n\nЧтобы войти, откройте одноразовую ссылку (действует 30 минут):\n${siteUrl(req)}/api/staff/verify?token=${encodeURIComponent(token)}\n\nСсылка используется один раз. Пароль для обычного входа вам сообщит создавший аккаунт сотрудник. Не пересылайте ссылку: получивший её сможет войти в кабинет.`);
            if (!mailed) store.cancelStaffLoginToken(token);
          } catch (e) { store.cancelStaffLoginToken(token); console.error("staff login email failed", e instanceof Error ? e.message : "mail error"); }
        }
        return send(res, 200, { user: staff, mailed });
      }
      catch (e) { throw new HttpError(400, userMsg(e, "Ошибка")); }
    }
    if (req.method === "POST" && url === "/api/founder/invite") {
      if (user.role !== "rop") throw new HttpError(403, "Пригласить основателя может руководитель компании");
      if (!smtpConfigured()) throw new HttpError(503, "Отправка писем временно недоступна. Обратитесь в поддержку.");
      const b = await json<{ email?: unknown }>(req);
      let invite: ReturnType<typeof store.createFounderInvite>;
      try { invite = store.createFounderInvite(user, String(b.email || "")); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось пригласить основателя")); }
      try {
        const sent = await sendMail(invite.email, `Приглашение в компанию «${invite.company}» в Таймкоде`,
          `Здравствуйте!\n\n${invite.inviter} приглашает вас подключиться к компании «${invite.company}» в Таймкоде как основателя.\n\nЧтобы создать свой кабинет, придумать пароль и получить права владельца, откройте ссылку в течение 48 часов:\n${siteUrl(req)}/api/founder/setup?token=${encodeURIComponent(invite.token)}\n\nСсылка одноразовая. Если вы не ожидали приглашение, просто проигнорируйте это письмо.`);
        if (!sent) throw new Error("mail send failed");
        return send(res, 200, { pending: true, email: invite.email });
      } catch (e) {
        store.cancelFounderInvite(invite.token);
        console.error("founder invitation email failed", e instanceof Error ? e.message : "mail error");
        throw new HttpError(503, "Не удалось отправить письмо. Приглашение отменено, попробуйте ещё раз позже.");
      }
    }
    const staffLoginLink = url.match(/^\/api\/users\/(\d+)\/login-link$/);
    if (staffLoginLink && req.method === "POST") {
      if (!canManage) throw new HttpError(403, "Недостаточно прав");
      if (!smtpConfigured()) throw new HttpError(503, "Отправка писем временно недоступна");
      const targetId = Number(staffLoginLink[1]);
      const target = store.listUsers(user.company_id).find((u) => u.id === targetId && u.role !== "owner" && u.active && (user.role === "owner" || u.role === "mgr"));
      if (!target) throw new HttpError(404, "Активный сотрудник не найден");
      const token = store.createStaffLoginToken(targetId);
      try {
        const mailed = await sendMail(String(target.email), "Ссылка для входа в Таймкод", `Здравствуйте, ${target.name}!\n\nОдноразовая ссылка для входа в ваш кабинет (действует 30 минут):\n${siteUrl(req)}/api/staff/verify?token=${encodeURIComponent(token)}\n\nСсылка используется один раз. Пароль для обычного входа вам сообщит владелец или руководитель компании. Не пересылайте ссылку.`);
        if (!mailed) { store.cancelStaffLoginToken(token); throw new HttpError(503, "Не удалось отправить письмо"); }
        return send(res, 200, {ok:true});
      } catch (e) { store.cancelStaffLoginToken(token); if (e instanceof HttpError) throw e; throw new HttpError(503, "Не удалось отправить письмо. Попробуйте позже."); }
    }
    if (req.method === "POST" && url === "/api/ownership/transfer") {
      const b = await json<{ email?: unknown }>(req);
      try {
        if (!smtpConfigured()) throw new HttpError(503, "Отправка писем не настроена. Обратитесь в поддержку.");
        const invite = store.createCoownerInvite(user, String(b.email || ""));
        try {
          const text = invite.kind === "existing"
            ? `Здравствуйте, ${invite.name}!\n\nВас приглашают стать совладельцем кабинета компании. Текущий владелец сохранит доступ. Откройте ссылку и введите пароль от своего кабинета, чтобы подтвердить приглашение в течение 48 часов:\n${siteUrl(req)}/api/ownership/setup?token=${encodeURIComponent(invite.token)}\n\nЕсли вы не ожидали приглашение, просто проигнорируйте это письмо.`
            : `Здравствуйте!\n\nВас приглашают стать совладельцем кабинета компании «${invite.company}». Текущий владелец сохранит доступ. Откройте ссылку в течение 48 часов, укажите имя и придумайте пароль для своего кабинета:\n${siteUrl(req)}/api/ownership/setup?token=${encodeURIComponent(invite.token)}\n\nСсылка одноразовая. Если вы не ожидали приглашение, просто проигнорируйте это письмо.`;
          const sent = await sendMail(invite.email, "Приглашение стать совладельцем Таймкода", text);
          if (!sent) throw new Error("mail send failed");
        } catch (e) { invite.kind === "existing" ? store.cancelOwnership(invite.token) : store.cancelCoownerInvite(invite.token); throw e; }
        return send(res, 200, { pending: true, mode: invite.kind });
      }
      catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, userMsg(e, "Не удалось отправить приглашение. Попробуйте позже.")); }
    }

    /* Клиенты для тренировок */
    if (req.method === "GET" && url === "/api/clients") {
      const characters = PERSONAS.filter((p) => !p.b2bOnly).map((p) => ({ id: p.id, name: p.name, opening: p.opening }));
      const hidden = store.hiddenBuiltinIds(user.company_id);
      return send(res, 200, {
        clients: [...store.listCustomClients(user), ...BUILTIN_CLIENTS.filter((c) => !hidden.has(c.id))], objections: [...OBJECTIONS, ...store.listObjections(user.company_id)], defaults: DEFAULT_OBJECTIONS,
        industries: INDUSTRIES, difficulties: DIFFICULTY_NAME, starts: DIFFICULTY_START, characters,
      });
    }
    if (req.method === "POST" && url === "/api/clients") {
      throttle("client:" + user.id, 60);
      const b = await json<Record<string, unknown>>(req);
      const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
      try {
        return send(res, 200, { client: store.addClient(user, { name: str("name"), role: str("role"), company: str("company"), industry: str("industry"), difficulty: str("difficulty"), gender: str("gender"), character: str("character"), description: str("description") }) });
      } catch (e) { throw new HttpError(400, userMsg(e, "Не удалось создать клиента")); }
    }
    if (req.method === "POST" && url === "/api/objections") {
      throttle("obj:" + user.id, 60);
      const b = await json<{ title?: unknown; phrase?: unknown }>(req);
      try { return send(res, 200, { objection: store.addObjection(user, String(b.title ?? ""), String(b.phrase ?? "")) }); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось добавить")); }
    }
    const objDel = url.match(/^\/api\/objections\/(o\d+)$/);
    if (objDel && req.method === "DELETE") {
      return store.deleteObjection(user, objDel[1]!) ? send(res, 200, { ok: true }) : send(res, 404, { error: "Возражение не найдено или нет прав" });
    }
    const clientDel = url.match(/^\/api\/clients\/([\w-]+)$/);
    if (clientDel && req.method === "DELETE") {
      const ok = /^c\d+$/.test(clientDel[1]!) ? store.deleteClient(user, clientDel[1]!) : store.hideBuiltinClient(user, clientDel[1]!);
      return ok ? send(res, 200, { ok: true }) : send(res, 404, { error: "Клиент не найден или нет прав" });
    }

    const staff = url.match(/^\/api\/users\/(\d+)(?:\/(active|role))?$/);
    if (staff) {
      const id = Number(staff[1]);
      try {
        if (req.method === "DELETE" && !staff[2]) { store.deleteUser(user, id); return send(res, 200, { ok: true }); }
        if (req.method === "POST" && staff[2] === "active") { const b = await json<{ active: unknown }>(req); store.setActive(user, id, b.active === true); return send(res, 200, { ok: true }); }
        if (req.method === "POST" && staff[2] === "role") { const b = await json<{ role: unknown }>(req); store.changeRole(user, id, String(b.role || "")); return send(res, 200, { ok: true }); }
      } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, userMsg(e, "Не удалось выполнить")); }
    }

    /* Тренажёр */
    if (req.method === "POST" && url === "/api/trainer/session/start") {
      try { return send(res, 200, store.startTrainerSession(user)); }
      catch (e) { throw new HttpError(409, userMsg(e, "Не удалось начать тренировку")); }
    }
    if (req.method === "POST" && url === "/api/trainer/session/heartbeat") {
      const b=await json<{sessionId?:unknown}>(req);
      if(typeof b.sessionId!=="string") throw new HttpError(400,"Нет идентификатора сессии");
      try { return send(res, 200, store.heartbeatTrainerSession(user,b.sessionId)); }
      catch(e){throw new HttpError(409,userMsg(e,"Сессия тренажёра недоступна"));}
    }
    if (req.method === "POST" && url === "/api/trainer/session/end") {
      const b=await json<{sessionId?:unknown}>(req);
      if(typeof b.sessionId!=="string") throw new HttpError(400,"Нет идентификатора сессии");
      try { return send(res, 200, {usedSeconds:store.endTrainerSession(user,b.sessionId)}); }
      catch(e){throw new HttpError(409,userMsg(e,"Не удалось завершить сессию тренажёра"));}
    }
    if (req.method === "POST" && url === "/api/trainer/reply") {
      throttle("train:" + user.id, 400);
      const b = await json<{ history: unknown; interjected?: unknown; clientId?: unknown; objections?: unknown; state?: unknown; talkSec?: unknown; sessionId?:unknown }>(req);
      if(typeof b.sessionId!=="string") throw new HttpError(403,"Начните новую сессию тренажёра.");
      try { if(!store.heartbeatTrainerSession(user,b.sessionId).active) throw new HttpError(403,"Квота тренажёра исчерпана. Разговор завершён."); }
      catch(e){if(e instanceof HttpError) throw e; throw new HttpError(403,userMsg(e,"Сессия тренажёра завершена"));}
      const h = cleanHistory(b.history);
      if (!llmName()) throw new HttpError(503, "Не задан ключ модели");
      const cid = typeof b.clientId === "string" ? b.clientId : "";
      const client: ClientDef | undefined = builtinClient(cid) ?? store.customClient(user.company_id, cid) ?? undefined;
      if (!client) throw new HttpError(400, "Клиент не найден");
      const ids = (Array.isArray(b.objections) ? b.objections : []).filter((x): x is string => typeof x === "string").slice(0, 20);
      const queue = store.objectionPhrases(user.company_id, ids, (i) => objectionById(i)?.phrase);
      const talk = typeof b.talkSec === "number" && Number.isFinite(b.talkSec) ? b.talkSec : 0;
      return send(res, 200, await stepClient(h, client, store.getProduct(user.company_id), queue, b.state, talk, typeof b.interjected === "string" ? b.interjected.slice(0, 200) : ""));
    }
    if (req.method === "POST" && url === "/api/trainer/grade") {
      throttle("train:" + user.id, 80);
      const tq = store.trainerQuota(user.company_id);
      if (tq.left <= 0) throw new HttpError(403, tq.trial ? "Пробные минуты голосового тренажёра закончились." : "Квота голосового тренажёра за этот расчётный месяц закончилась.");
      const { history, sessionId } = await json<{ history: unknown; sessionId?:unknown }>(req);
      if(typeof sessionId!=="string") throw new HttpError(403,"Нет активной сессии тренажёра.");
      let sessionSeconds:number;
      try { sessionSeconds=store.endTrainerSession(user,sessionId); }
      catch(e){throw new HttpError(403,userMsg(e,"Сессия тренажёра завершена"));}
      const h = cleanHistory(history);
      if (!llmName()) throw new HttpError(503, "Не задан ключ модели YandexGPT");
      const a = shapeAnalysis(await gradeTraining(h));
      let trainingId:number;
      try { trainingId=store.saveTraining(user, { score: a.score, model: a.model, transcript: a.transcript, findings: a.findings, durationSec:sessionSeconds, trainerSessionId:sessionId }); }
      catch (e) { throw new HttpError(400, userMsg(e, "Не удалось сохранить разбор тренировки")); }
      return send(res, 200, { ...a, trainingId, trialQuota: store.quota(user.company_id), trainerQuota: store.trainerQuota(user.company_id) });
    }
    if (req.method === "GET" && url === "/api/trainings") return send(res, 200, { trainings: store.listTrainings(user) });

    /* Голос */
    if (req.method === "POST" && url === "/api/voice/stt") {
      const sessionId=req.headers["x-trainer-session"];
      if(typeof sessionId!=="string") throw new HttpError(403,"Нет активной сессии тренажёра.");
      try { if(!store.heartbeatTrainerSession(user,sessionId).active) throw new HttpError(403,"Квота тренажёра исчерпана. Разговор завершён."); }
      catch(e){if(e instanceof HttpError) throw e; throw new HttpError(403,userMsg(e,"Сессия тренажёра завершена"));}
      const key = process.env.YANDEX_STT_KEY || process.env.YANDEX_API_KEY;
      const folder = process.env.YANDEX_FOLDER_ID;
      if (!key || !folder) throw new HttpError(503, "Нет YANDEX_STT_KEY");
      throttle("voice:" + user.id, 400);
      const pcm = await body(req, 8 * 1048576);
      const r = await fetch(
        `https://stt.api.cloud.yandex.net/speech/v1/stt:recognize?folderId=${folder}&lang=ru-RU&format=lpcm&sampleRateHertz=16000`,
        { method: "POST", headers: { Authorization: `Api-Key ${key}` }, body: pcm, signal: AbortSignal.timeout(30000) });
      const d = (await r.json().catch(() => ({}))) as { result?: string; error_message?: string };
      if (!r.ok) { console.error("stt", r.status, d.error_message); throw new HttpError(502, "Не удалось распознать речь"); }
      return send(res, 200, { text: d.result ?? "" });
    }
    if (req.method === "POST" && url === "/api/voice/tts") {
      const key = process.env.YANDEX_TTS_KEY;
      const folder = process.env.YANDEX_FOLDER_ID;
      if (!key || !folder) throw new HttpError(503, "no-tts");
      throttle("voice:" + user.id, 400);
      const tb = await json<{ text: unknown; voice?: unknown; role?: unknown; speed?: unknown; sessionId?:unknown }>(req, 100000);
      if(typeof tb.sessionId!=="string") throw new HttpError(403,"Нет активной сессии тренажёра.");
      try { if(!store.heartbeatTrainerSession(user,tb.sessionId).active) throw new HttpError(403,"Квота тренажёра исчерпана. Разговор завершён."); }
      catch(e){if(e instanceof HttpError) throw e; throw new HttpError(403,userMsg(e,"Сессия тренажёра завершена"));}
      const text = tb.text;
      if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "Нет текста для озвучки");
      // Голос из настроек пользователя; для «Прослушать» в настройках браузер может прислать свой вариант.
      let vs = cleanVoice(tb, store.getVoice(user.id));
      // Женщине-клиенту нужен женский голос, мужчине мужской, что бы ни стояло в личных настройках.
      const g = (tb as { gender?: unknown }).gender;
      if (g === "f" && !FEMALE_VOICES.includes(vs.voice)) vs = cleanVoice({ voice: "alena", role: "good", speed: vs.speed });
      if (g === "m" && FEMALE_VOICES.includes(vs.voice)) vs = cleanVoice({ voice: "alexander", role: "good", speed: vs.speed });
      // SpeechKit v3: голос с ролью и естественной интонацией. Если не вышло, ниже запасной путь через старый v1.
      try {
        const r3 = await fetch("https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis", {
          method: "POST",
          headers: { Authorization: `Api-Key ${key}`, "x-folder-id": folder },
          body: JSON.stringify({
            text: text.slice(0, 4900),
            hints: [{ voice: vs.voice }, { role: vs.role }, { speed: vs.speed }],
            outputAudioSpec: { containerAudio: { containerAudioType: "MP3" } },
            loudnessNormalizationType: "LUFS",
          }),
          signal: AbortSignal.timeout(30000),
        });
        if (r3.ok) {
          const parts: Buffer[] = [];
          for (const line of (await r3.text()).split("\n")) {
            if (!line.trim()) continue;
            const d = JSON.parse(line) as { result?: { audioChunk?: { data?: string } } };
            if (d.result?.audioChunk?.data) parts.push(Buffer.from(d.result.audioChunk.data, "base64"));
          }
          if (parts.length) { res.writeHead(200, { "Content-Type": "audio/mpeg" }); res.end(Buffer.concat(parts)); return; }
        }
      } catch (e) { console.error("tts v3", e); }
      const form = new URLSearchParams({ text: text.slice(0, 4900), lang: "ru-RU", voice: process.env.YANDEX_TTS_VOICE || "filipp", format: "mp3", folderId: folder, speed: process.env.YANDEX_TTS_SPEED || "1.12" });
      const r = await fetch("https://tts.api.cloud.yandex.net/speech/v1/tts:synthesize", { method: "POST", headers: { Authorization: `Api-Key ${key}` }, body: form, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new HttpError(502, `SpeechKit TTS: код ${r.status}`);
      res.writeHead(200, { "Content-Type": "audio/mpeg" });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }

    send(res, 404, { error: "Не найдено" });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message });
    if (e instanceof academy.AcademyError) return send(res, e.status, { error: e.message });
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: "Внутренняя ошибка. Попробуйте ещё раз." });
    else res.end();
  }
});

export { server };
if (!process.env.NO_LISTEN) { startAdminTelegram(); clientTelegram.startClientTelegram(); }
if (!process.env.NO_LISTEN) server.listen(PORT, () => console.log(`Таймкод: http://localhost:${PORT}   (демо для встреч: /demo)`));

process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));

/** Деплой шлёт SIGTERM: перестаём принимать запросы и даём текущим закончиться. */
function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
