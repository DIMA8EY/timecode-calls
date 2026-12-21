import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { createServer } from "node:http";

let base = "";
let server: http.Server;
let store: typeof import("../src/store.js");
let partnerMaterialsDir = "";
let n = 0;

type Opts = { body?: unknown; raw?: Buffer; cookie?: string; headers?: Record<string, string>; csrf?: boolean };
/** Каждый запрос — с «своего» адреса, чтобы ограничитель попыток не мешал другим тестам. */
async function call(method: string, url: string, o: Opts = {}) {
  const headers: Record<string, string> = { "x-forwarded-for": `10.0.${Math.floor(++n / 250)}.${n % 250}`, ...o.headers };
  if (o.csrf !== false && url.startsWith("/api/") && method !== "GET") headers["x-requested-with"] = "moment";
  if (o.cookie) headers.cookie = o.cookie;
  let body: Uint8Array | string | undefined;
  if (o.raw) body = new Uint8Array(o.raw);
  else if (o.body !== undefined) { body = JSON.stringify(o.body); headers["content-type"] = "application/json"; }
  const r = await fetch(base + url, { method, headers, body, redirect: "manual" });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* не JSON */ }
  const sc = r.headers.get("set-cookie");
  return { status: r.status, json, text, headers: r.headers, cookie: sc ? sc.split(";")[0]! : undefined };
}

async function signup(email: string, verified = true) {
    const r = await call("POST", "/api/auth/register", { body: { company: "Ко " + email, name: "Имя", email, password: "password123", role: "owner", consent: true, consentVersion: "3.0", dataBasisConfirmed: true, dataBasisVersion: "1.0" } });
  expect(r.status).toBe(200);
  if (verified) store.confirmEmail(store.createEmailToken(r.json.user.id));
  return { id: r.json.user.id as number, cookie: r.cookie! };
}
async function addStaff(owner: { cookie: string }, role: "rop" | "mgr", email: string) {
  const r = await call("POST", "/api/users", { cookie: owner.cookie, body: { name: "Сотр", email, role, password: "password123" } });
  expect(r.status).toBe(200);
  const l = await call("POST", "/api/auth/login", { body: { email, password: "password123" } });
  return { id: r.json.user.id as number, cookie: l.cookie! };
}

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-http-"));
  process.env.NO_LISTEN = "1"; process.env.SKIP_DOTENV = "1";
  process.env.TRUST_PROXY = "1";
  partnerMaterialsDir = fs.mkdtempSync(path.join(os.tmpdir(), "moment-partner-materials-"));
  process.env.PARTNER_MATERIALS_DIR = partnerMaterialsDir;
  fs.writeFileSync(path.join(partnerMaterialsDir, "report.html"), "<!doctype html><title>Демонстрационный разбор звонка</title>");
  fs.writeFileSync(path.join(partnerMaterialsDir, "timecode-overview.mp4"), Buffer.alloc(64, 1));
  fs.writeFileSync(path.join(partnerMaterialsDir, "customer-call.mp3"), Buffer.alloc(32, 2));
  fs.writeFileSync(path.join(partnerMaterialsDir, "video-poster.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  delete process.env.YANDEX_GPT_KEY;
  store = await import("../src/store.js");
  server = (await import("../src/server.js")).server;
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((ok) => server.close(ok));
  fs.rmSync(partnerMaterialsDir, { recursive: true, force: true });
  delete process.env.PARTNER_MATERIALS_DIR;
});

describe("вход и CSRF", () => {
  it("регистрация требует отметку и актуальную версию согласия", async () => {
    const missing = await call("POST", "/api/auth/register", { body: { company: "К", name: "И", email: "no-consent@h.ru", password: "password123", consent: false, consentVersion: "3.0" } });
    expect(missing.status).toBe(400);
    const stale = await call("POST", "/api/auth/register", { body: { company: "К", name: "И", email: "stale-consent@h.ru", password: "password123", consent: true, consentVersion: "1.0" } });
    expect(stale.status).toBe(400);
    const noBasis = await call("POST", "/api/auth/register", { body: { company: "К", name: "И", email: "no-basis@h.ru", password: "password123", consent: true, consentVersion: "3.0" } });
    expect(noBasis.status).toBe(400);
    const staleBasis = await call("POST", "/api/auth/register", { body: { company: "К", name: "И", email: "stale-basis@h.ru", password: "password123", consent: true, consentVersion: "3.0", dataBasisConfirmed: true, dataBasisVersion: "0.9" } });
    expect(staleBasis.status).toBe(400);
  });
  it("фиксирует подтверждение правовых оснований и не принимает запись без него", async () => {
    const owner = await signup("data-basis@h.ru");
    const companyId = (store.db.prepare("SELECT company_id FROM users WHERE id=?").get(owner.id) as {company_id:number}).company_id;
    store.db.prepare("DELETE FROM company_data_basis_acknowledgements WHERE company_id=?").run(companyId);
    expect((await call("GET", "/api/me", {cookie:owner.cookie})).json.dataBasisAccepted).toBe(false);
    expect((await call("POST", "/api/calls", {cookie:owner.cookie, raw:Buffer.from("test-audio")})).status).toBe(403);
    expect((await call("POST", "/api/company/data-basis-acknowledgement", {cookie:owner.cookie, body:{version:"0.9"}})).status).toBe(400);
    expect((await call("POST", "/api/company/data-basis-acknowledgement", {cookie:owner.cookie, body:{version:"1.0"}})).status).toBe(200);
    expect((await call("GET", "/api/me", {cookie:owner.cookie})).json.dataBasisAccepted).toBe(true);
    const saved = store.db.prepare("SELECT version,accepted_by,accepted_at FROM company_data_basis_acknowledgements WHERE company_id=?").get(companyId) as {version:string;accepted_by:number;accepted_at:number};
    expect(saved).toMatchObject({version:"1.0",accepted_by:owner.id}); expect(saved.accepted_at).toBeGreaterThan(0);
  });
  it("без заголовка x-requested-with изменяющий запрос отклоняется", async () => {
    const r = await call("POST", "/api/auth/login", { csrf: false, body: { email: "a@b.ru", password: "x" } });
    expect(r.status).toBe(403);
  });
  it("GET-запросы CSRF-заголовка не требуют", async () => {
    expect((await call("GET", "/api/rubric")).status).toBe(401);
  });
  it("без сессии закрытые маршруты отвечают 401", async () => {
    for (const u of ["/api/me", "/api/calls", "/api/users", "/api/stats", "/api/admin", "/api/partner?code=public-referral-code", "/api/partner/materials/report", "/api/partner/materials/audio", "/api/partner/materials/poster", "/api/partner/materials/video"]) expect((await call("GET", u)).status).toBe(401);
    expect((await call("POST", "/api/calls", { raw: Buffer.from("x") })).status).toBe(401);
  });
  it("вход выставляет HttpOnly-куку, неверный пароль даёт 401", async () => {
    const u = await signup("login@h.ru");
    const ok = await call("POST", "/api/auth/login", { body: { email: "LOGIN@h.ru", password: "password123" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/HttpOnly/);
    expect((await call("GET", "/api/me", { cookie: u.cookie })).status).toBe(200);
    expect((await call("POST", "/api/auth/login", { body: { email: "login@h.ru", password: "wrong-pass" } })).status).toBe(401);
  });
  it("показывает незавершённый платёж владельцу и РОПу, но не менеджеру", async () => {
    const owner = await signup("pending-notice@h.ru"), rop = await addStaff(owner,"rop","pending-notice-rop@h.ru"), mgr = await addStaff(owner,"mgr","pending-notice-mgr@h.ru");
    const companyId = (store.db.prepare("SELECT company_id FROM users WHERE id=?").get(owner.id) as {company_id:number}).company_id;
    store.db.prepare("INSERT INTO payments (id,company_id,plan,amount,status,created,confirmation_url) VALUES (?,?,?,?,?,?,?)")
      .run("pending-notice-payment",companyId,"start",29990,"pending",Date.now(),"https://yoomoney.ru/checkout/test");
    const ownerMe = await call("GET","/api/me",{cookie:owner.cookie}), ropMe = await call("GET","/api/me",{cookie:rop.cookie}), mgrMe = await call("GET","/api/me",{cookie:mgr.cookie});
    expect(ownerMe.json.pendingPayment).toMatchObject({id:"pending-notice-payment",planName:"Старт",confirmationUrl:"https://yoomoney.ru/checkout/test"});
    expect(ropMe.json.pendingPayment).toMatchObject({id:"pending-notice-payment",planName:"Старт",confirmationUrl:"https://yoomoney.ru/checkout/test"}); expect(mgrMe.json.pendingPayment).toBeNull();
    expect(typeof ownerMe.json.trialCallCount).toBe("number"); expect(typeof ropMe.json.trialCallCount).toBe("number");
    expect(mgrMe.json.trialCallCount).toBeNull();
  });
  it("выход гасит сессию", async () => {
    const u = await signup("logout@h.ru");
    await call("POST", "/api/auth/logout", { cookie: u.cookie });
    expect((await call("GET", "/api/me", { cookie: u.cookie })).status).toBe(401);
  });
  it("после пяти-десяти неудачных попыток с одного адреса — 429", async () => {
    const h = { "x-forwarded-for": "203.0.113.9" };
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await call("POST", "/api/auth/login", { headers: h, body: { email: "no@h.ru", password: "bad-password" } })).status;
    expect(last).toBe(429);
  });
});

describe("добровольная Timecode Academy в партнёрском кабинете", () => {
  it("отдаёт полный учебный контент авторизованному партнёру и не блокирует коммерческий кабинет", async () => {
    const stamp = Date.now(), email = `academy-http-${stamp}@example.test`;
    const application = store.db.prepare(`INSERT INTO partner_applications
      (created,name,email,telegram,company,partner_type,note,agreement_version,agreement_at,status)
      VALUES(?,?,?,?,?,?,'','6.0',?,'active')`).run(stamp, "Партнёр Академии", email, "@academy_http", null, "ИП", stamp);
    const applicationId = Number(application.lastInsertRowid);
    const partnerRow = store.db.prepare("INSERT INTO partners(application_id,created,code,status) VALUES(?,?,?,'active')")
      .run(applicationId, stamp, `academy-http-${stamp}`);
    const partnerId = Number(partnerRow.lastInsertRowid);
    const login = await store.createPartnerPassword(email);
    expect(login?.password).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    const savedCredential=store.db.prepare("SELECT pass_hash FROM partner_credentials WHERE partner_id=?").get(partnerId) as {pass_hash:string};
    expect(savedCredential.pass_hash).not.toBe(login!.password);
    expect(savedCredential.pass_hash).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    const session = await store.partnerLogin(email, login!.password);
    expect(session).not.toBeNull();
    expect(await store.partnerLogin(email, "not-the-password")).toBeNull();
    const cookie = `partner_sid=${session!.token}`;

    const report = await call("GET", "/api/partner/materials/report", { cookie });
    expect(report.status).toBe(200);
    expect(report.headers.get("cache-control")).toBe("private, no-store");
    expect(report.text).toContain("Демонстрационный разбор звонка");
    expect(report.text).not.toContain("Олег Петрович");
    const video = await call("GET", "/api/partner/materials/video", { cookie, headers: { range: "bytes=0-31" } });
    expect(video.status).toBe(206);
    expect(video.headers.get("content-type")).toBe("video/mp4");
    expect(video.headers.get("content-range")).toMatch(/^bytes 0-31\//);
    const audio = await call("GET", "/api/partner/materials/audio", { cookie, headers: { range: "bytes=0-15" } });
    expect(audio.status).toBe(206);
    expect(audio.headers.get("content-type")).toBe("audio/mpeg");

    const page = await call("GET", "/partner/academy");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Timecode Academy");
    expect(page.text).toContain("academy.js");
    expect((await call("GET", "/partner")).text).toContain("/partner/academy");
    expect((await call("GET", "/api/partner/academy/overview")).status).toBe(401);

    const content = await call("GET", "/api/partner/academy/content", { cookie });
    expect(content.status).toBe(200);
    expect(content.json.course.modules).toHaveLength(7);
    expect(content.json.course.modules.reduce((n: number, m: any) => n + m.lessons.length, 0)).toBe(30);
    expect(JSON.stringify(content.json.course)).not.toContain("correct_option_id");
    expect(JSON.stringify(content.json.course)).not.toContain("correct_index");

    const overview = await call("GET", "/api/partner/academy/overview", { cookie });
    expect(overview.status).toBe(200);
    expect(overview.json).toMatchObject({ voluntary: true, commercialAccessDependsOnAcademy: false });
    const commercial = await call("GET", "/api/partner", { cookie });
    expect(commercial.status).toBe(200);
    expect(commercial.json.partner.id).toBe(partnerId);
    expect(commercial.json.stats.available).toBe(0);

    const lesson = await call("POST", "/api/partner/academy/lessons/m01l01/complete", { cookie, body: {} });
    expect(lesson.status).toBe(200);
    expect(lesson.json.completedLessonIds).toContain("m01l01");
    const refreshedCommercial = await call("GET", "/api/partner", { cookie });
    expect(refreshedCommercial.status).toBe(200);
    expect(refreshedCommercial.json.stats.available).toBe(0);
    const replacement=await store.createPartnerPassword(email);
    expect(await store.partnerLogin(email,login!.password)).toBeNull();
    expect(await store.partnerLogin(email,replacement!.password)).not.toBeNull();
    expect((await call("GET","/api/partner",{cookie})).status).toBe(401);
  });
});

describe("роли", () => {
  it("управленческий аудит доступен владельцу и РОПу, менеджеру запрещён", async () => {
    const owner = await signup("audit-http@h.ru");
    const rop = await addStaff(owner, "rop", "audit-rop@h.ru");
    const mgr = await addStaff(owner, "mgr", "audit-mgr@h.ru");
    expect((await call("GET", "/api/audit", { cookie: owner.cookie })).status).toBe(200);
    const allTime=await call("GET", "/api/audit?period=all", { cookie: owner.cookie });
    expect(allTime.status).toBe(200);
    expect(allTime.json.allTime).toBe(true);
    expect((await call("GET", "/api/audit?period=all&from=2026-01-01", { cookie: owner.cookie })).status).toBe(400);
    expect((await call("GET", "/api/audit", { cookie: rop.cookie })).status).toBe(200);
    expect((await call("GET", "/api/audit", { cookie: mgr.cookie })).status).toBe(403);
  });
  it("менеджер не видит команду и не добавляет сотрудников", async () => {
    const owner = await signup("own1@h.ru");
    const mgr = await addStaff(owner, "mgr", "mgr1@h.ru");
    expect((await call("GET", "/api/users", { cookie: mgr.cookie })).status).toBe(403);
    const add = await call("POST", "/api/users", { cookie: mgr.cookie, body: { name: "X", email: "x1@h.ru", role: "mgr", password: "password123" } });
    expect(add.status).toBe(403);
    expect((await call("GET", "/api/users", { cookie: owner.cookie })).status).toBe(200);
  });
  it("руководитель может добавлять руководителей и менеджеров", async () => {
    const owner = await signup("own2@h.ru");
    const rop = await addStaff(owner, "rop", "rop2@h.ru");
    const r = await call("POST", "/api/users", { cookie: rop.cookie, body: { name: "X", email: "x2@h.ru", role: "rop", password: "password123" } });
    expect(r.status).toBe(200);
    const m = await call("POST", "/api/users", { cookie: rop.cookie, body: { name: "X", email: "x3@h.ru", role: "mgr", password: "password123" } });
    expect(m.status).toBe(200);
  });
  it("неизвестная роль и чужая роль owner не принимаются", async () => {
    const owner = await signup("own3@h.ru");
    const r = await call("POST", "/api/users", { cookie: owner.cookie, body: { name: "X", email: "x4@h.ru", role: "owner", password: "password123" } });
    expect(r.status).toBe(400);
  });
  it("настройки компании меняет только владелец", async () => {
    const owner = await signup("own4@h.ru");
    const rop = await addStaff(owner, "rop", "rop4@h.ru");
    expect((await call("POST", "/api/settings", { cookie: rop.cookie, body: { company: "Новое" } })).status).toBe(400);
    expect((await call("POST", "/api/settings", { cookie: rop.cookie, body: { avgCheck: 1000 } })).status).toBe(400);
    expect((await call("POST", "/api/settings", { cookie: owner.cookie, body: { avgCheck: 1000 } })).status).toBe(200);
  });
  it("отключённого сотрудника нельзя пустить: сессия перестаёт работать", async () => {
    const owner = await signup("own5@h.ru");
    const m = await addStaff(owner, "mgr", "mgr5@h.ru");
    const off = await call("POST", `/api/users/${m.id}/active`, { cookie: owner.cookie, body: { active: false } });
    expect(off.status).toBe(200);
    expect((await call("GET", "/api/me", { cookie: m.cookie })).status).toBe(401);
    const l = await call("POST", "/api/auth/login", { body: { email: "mgr5@h.ru", password: "password123" } });
    expect(l.status).toBe(403);
  });
  it("сотрудник другой компании недоступен", async () => {
    const a = await signup("cmpa@h.ru");
    const b = await signup("cmpb@h.ru");
    const m = await addStaff(a, "mgr", "mgra@h.ru");
    expect((await call("DELETE", `/api/users/${m.id}`, { cookie: b.cookie })).status).toBe(400);
    expect((await call("GET", "/api/me", { cookie: m.cookie })).status).toBe(200);
  });
  it("админка закрыта для обычных владельцев", async () => {
    const owner = await signup("own6@h.ru");
    expect((await call("GET", "/api/admin", { cookie: owner.cookie })).status).toBe(403);
  });
});

describe("загрузка звонка", () => {
  it("без подтверждённой почты загрузка запрещена", async () => {
    const u = await signup("unver@h.ru", false);
    const r = await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.from("audio") });
    expect(r.status).toBe(403);
  });
  it("владелец и РОП назначают менеджера при загрузке, менеджер загружать звонки не может", async () => {
    const owner = await signup("upload-manager-required@h.ru");
    const manager = await addStaff(owner, "mgr", "upload-manager-self@h.ru");
    const rop = await addStaff(owner, "rop", "upload-manager-rop@h.ru");
    store.confirmEmail(store.createEmailToken(manager.id));
    store.confirmEmail(store.createEmailToken(rop.id));
    const missing = await call("POST", "/api/calls", { cookie: owner.cookie, raw: Buffer.from("audio") });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toContain("Выберите менеджера");
    const missingRop = await call("POST", "/api/calls", { cookie: rop.cookie, raw: Buffer.from("audio") });
    expect(missingRop.status).toBe(400);
    expect(missingRop.json.error).toContain("Выберите менеджера");
    const assigned = await call("POST", "/api/calls", { cookie: owner.cookie, raw: Buffer.from("audio"), headers: { "x-manager-id": String(manager.id) } });
    expect(assigned.status).toBe(202);
    const selfUpload = await call("POST", "/api/calls", { cookie: manager.cookie, raw: Buffer.from("audio") });
    expect(selfUpload.status).toBe(403);
    expect(selfUpload.json.error).toContain("Загружать звонки могут владелец или руководитель");
  });
  it("пустое тело — 400, файл принимается потоком, ошибка разбора без внутренних деталей", async () => {
    const u = await signup("upl@h.ru");
    const mgr = await addStaff(u, "mgr", "upl-mgr@h.ru");
    const leftovers = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("moment-") && fs.existsSync(path.join(os.tmpdir(), f, "call.mp3")));
    const before = new Set(leftovers()); // остатки прошлых прогонов не считаем
    expect((await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.alloc(0) })).status).toBe(400);
    const r = await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.alloc(200_000, 1), headers: { "x-filename": encodeURIComponent("звонок.mp3"), "x-manager-id": String(mgr.id) } });
    expect(r.status).toBe(202);
    let row: any;
    for (let i = 0; i < 50; i++) {
      const list = await call("GET", "/api/calls", { cookie: u.cookie });
      row = list.json.calls.find((c: any) => c.id === r.json.id);
      if (row && row.status !== "processing") break;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    expect(row).toBeTruthy();
    expect(row.status).toBe("error");
    expect(row.error).toBe("Не удалось обработать запись. Попробуйте загрузить её ещё раз.");
    expect(row.audio).toBeTruthy();
    expect(fs.existsSync(store.audioFile(row.audio))).toBe(true);
    expect(JSON.stringify(row)).not.toMatch(/YANDEX|ANTHROPIC|ENOENT|SQLITE/i);
    // временные файлы очищаются после разбора (ждём, пока закончатся и остальные задания очереди)
    const fresh = () => leftovers().filter((f) => !before.has(f));
    for (let i = 0; i < 40 && fresh().length; i++) await new Promise((ok) => setTimeout(ok, 100));
    expect(fresh()).toEqual([]);
  }, 15000);
  it("неизвестный формат (xyz), отклоняется до загрузки с понятным текстом", async () => {
    const u = await signup("amr@h.ru");
    const mgr = await addStaff(u, "mgr", "amr-mgr@h.ru");
    const saved = [process.env.YANDEX_STT_KEY, process.env.YANDEX_FOLDER_ID];
    process.env.YANDEX_STT_KEY = "test"; process.env.YANDEX_FOLDER_ID = "test"; // файл до распознавания не дойдёт
    try {
      const r = await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.alloc(1000, 1), headers: { "x-filename": "phone_20260831.xyz", "x-manager-id": String(mgr.id) } });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/.xyz.*mp3, wav, ogg/);
    } finally {
      if (saved[0] === undefined) delete process.env.YANDEX_STT_KEY; else process.env.YANDEX_STT_KEY = saved[0];
      if (saved[1] === undefined) delete process.env.YANDEX_FOLDER_ID; else process.env.YANDEX_FOLDER_ID = saved[1];
    }
  });
  it("загрузки одного пользователя ограничены по частоте", async () => {
    const u = await signup("flood@h.ru");
    const mgr = await addStaff(u, "mgr", "flood-mgr@h.ru");
    let last = 0;
    for (let i = 0; i < 62; i++) last = (await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.alloc(0), headers: { "x-manager-id": String(mgr.id) } })).status;
    expect(last).toBe(429);
  });
  it("битое имя файла в заголовке не роняет сервер", async () => {
    const u = await signup("badname@h.ru");
    const mgr = await addStaff(u, "mgr", "badname-mgr@h.ru");
    const r = await call("POST", "/api/calls", { cookie: u.cookie, raw: Buffer.from("abc"), headers: { "x-filename": "%E0%A4%A", "x-manager-id": String(mgr.id) } });
    expect(r.status).toBe(202);
  });
  it("чужой менеджер в x-manager-id отклоняется, загрузка менеджеру запрещена", async () => {
    const a = await signup("mgra2@h.ru");
    const b = await signup("mgrb2@h.ru");
    const foreign = await addStaff(b, "mgr", "foreign@h.ru");
    const bad = await call("POST", "/api/calls", { cookie: a.cookie, raw: Buffer.from("abc"), headers: { "x-manager-id": String(foreign.id) } });
    expect(bad.status).toBe(400);
    const own = await addStaff(a, "mgr", "own-mgr@h.ru");
    store.confirmEmail(store.createEmailToken(own.id));
    const ok = await call("POST", "/api/calls", { cookie: own.cookie, raw: Buffer.from("abc"), headers: { "x-manager-id": String(a.id) } });
    expect(ok.status).toBe(403);
  });
});

describe("ошибки не раскрывают внутренности", () => {
  it("внутренняя ошибка отдаёт общий текст", async () => {
    const u = await signup("err@h.ru");
    // Некорректный JSON — 400 с общей формулировкой, а не текст парсера
    const r = await call("POST", "/api/settings", { cookie: u.cookie, raw: Buffer.from("{oops"), headers: { "content-type": "application/json" } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("Некорректный запрос");
  });
  it("ошибки базы не попадают клиенту", async () => {
    const { userMsg } = await import("../src/errors.js");
    const quiet = console.error; console.error = () => {};
    try {
      expect(userMsg(new Error("SQLITE_CONSTRAINT: UNIQUE failed: users.email at /srv/data/moment.db"), "Не удалось")).toBe("Не удалось");
      const { UserError } = await import("../src/errors.js");
      expect(userMsg(new UserError("Эта почта уже занята"), "Не удалось")).toBe("Эта почта уже занята");
    } finally { console.error = quiet; }
  });
  it("повторная регистрация той же почты даёт понятное сообщение", async () => {
    await signup("dup@h.ru");
     const r = await call("POST", "/api/auth/register", { body: { company: "К", name: "И", email: "DUP@h.ru", password: "password123", role: "owner", consent: true, consentVersion: "3.0", dataBasisConfirmed: true, dataBasisVersion: "1.0" } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("Эта почта уже зарегистрирована");
  });
});

describe("статика", () => {
  it("главная, политика, 404 и заголовки безопасности", async () => {
    const r = await call("GET", "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(r.headers.get("content-security-policy")).toContain("https://mc.yandex.ru");
    expect(r.text).not.toContain("{{");
    expect(r.text).toContain("timecode_analytics_optout_v1");
    expect(r.text).toContain("if(!optedOut)start()");
    expect(r.text).not.toContain("timecodeAnalyticsConsent");
    const privacy=await call("GET", "/privacy");
    expect(privacy.status).toBe(200);
    expect(privacy.text).toContain("107392, г. Москва, ул. Знаменская, д. 8");
    const partners = await call("GET", "/partners");
    expect(partners.status).toBe(200);
    expect(partners.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(partners.text).toContain("timecode_analytics_optout_v1");
    expect(partners.text).toContain("partner_application");
    expect((await call("GET", "/", {headers:{referer:"https://metrika.yandex.ru/"}})).headers.get("x-frame-options")).toBeNull();
    const terms = await call("GET", "/partner-terms");
    expect(terms.status).toBe(200);
    expect(terms.text).toContain("Платёж, которым достигнут порог, начисляется по прежней ставке");
    expect(terms.text).toContain("Редакция 6.4");
    expect((await call("GET", "/net-takoy-stranicy")).status).toBe(404);
  });
  it("публикует тарифы и рассчитанные периоды без авторизации", async () => {
    const response = await call("GET", "/api/public/plans");
    expect(response.status).toBe(200);
    expect(response.json.plans.map((plan: { id: string; periods: { months: number; total: number; savings: number }[] }) => [
      plan.id, plan.periods.map((period) => [period.months, period.total, period.savings]),
    ])).toEqual([
      ["start", [[1, 29990, 0], [6, 152949, 26991], [12, 251916, 107964]]],
      ["growth", [[1, 59870, 0], [6, 305337, 53883], [12, 502908, 215532]]],
      ["team", [[1, 99499, 0], [6, 507445, 89549], [12, 835792, 358196]]],
    ]);
  });
  it("сохраняет рекламные метки заявки, включая русские ключевые запросы", async () => {
    const response = await call("POST", "/api/leads", { body: {
      name: "Маркетинговый лид", contact: "lead-utm@example.ru", company: "Тест", teamSize: "5", note: "",
      consent: true, consentVersion: "3.0",
      utm: {utm_source:"яндекс",utm_medium:"cpc",utm_campaign:"металлопрокат",utm_content:"объявление-1",utm_term:"анализ звонков",utm_region:"москва"}
    }});
    expect(response.status).toBe(200);
    expect(store.db.prepare("SELECT utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_region FROM leads WHERE contact=?").get("lead-utm@example.ru"))
      .toEqual({utm_source:"яндекс",utm_medium:"cpc",utm_campaign:"металлопрокат",utm_content:"объявление-1",utm_term:"анализ звонков",utm_region:"москва"});
  });
  it("публикует три клиентских документа с общей датированной версией", async () => {
    const docs: Array<[string,string]> = [["/service-agreement","Публичная оферта Timecode Calls"],["/tariff-specification","Спецификация тарифов Timecode Calls"],["/data-processing-agreement","поручение на обработку персональных данных"]];
    for (const [url, title] of docs) {
      const page=await call("GET",url);
      expect(page.status).toBe(200);
      expect(page.text).toContain('name="legal-version" content="' + (url==="/data-processing-agreement"?"2026-12-04":"2026-12-21") + '"');
      expect(page.text.toLowerCase()).toContain(title.toLowerCase());
      expect(page.text).not.toContain("{{");
    }
    const home=await call("GET","/");
    expect(home.text).toContain('href="/service-agreement"');
    expect(home.text).toContain('href="/tariff-specification"');
    expect(home.text).toContain('href="/data-processing-agreement"');
  });
  it("партнёрская заявка требует актуальные условия и отдельное согласие", async () => {
    const payload = { name: "Партнёр", email: "partner-http@example.ru", telegram: "@partner_http", agreement: true, agreementVersion: "6.4", consent: true, consentVersion: "3.0" };
    expect((await call("POST", "/api/partners/apply", { body: { ...payload, agreement: false } })).status).toBe(400);
    expect((await call("POST", "/api/partners/apply", { body: { ...payload, agreementVersion: "3.0" } })).status).toBe(400);
    expect((await call("POST", "/api/partners/apply", { body: { ...payload, consent: false } })).status).toBe(400);
    expect((await call("POST", "/api/partners/apply", { body: { ...payload, consentVersion: "1.0" } })).status).toBe(400);
    expect((await call("POST","/api/partners/apply",{body:{...payload,telegram:"random letters"}})).status).toBe(400);
    const registered=await call("POST", "/api/partners/apply", { body: payload });
    expect(registered.status).toBe(200);
    expect(registered.json.referralUrl).toContain("?ref=");
    const saved = store.db.prepare("SELECT agreement_version, consent_version, agreement_at, consent_at, inn FROM partner_applications WHERE email = ?").get(payload.email) as any;
    expect(saved).toMatchObject({ agreement_version: "6.4", consent_version: "3.0", inn: null });
    expect(store.db.prepare("SELECT status FROM partners WHERE application_id=(SELECT id FROM partner_applications WHERE email=?)").get(payload.email)).toEqual({status:"active"});
    expect(saved.agreement_at).toBeGreaterThan(0);
    expect(saved.consent_at).toBeGreaterThan(0);
  });
  it("партнёр может запросить начисления, а администратор обработать запрос один раз", async () => {
    store.addPartnerApplication({name:"Payout HTTP",email:"payout-http@example.ru",telegram:"@payout_http",company:"",partnerType:"Самозанятый",inn:"500100732259",note:"",agreementVersion:"4.0",consentVersion:"2.0"});
    const app = store.db.prepare("SELECT id FROM partner_applications WHERE email=?").get("payout-http@example.ru") as {id:number};
    store.setPartnerApplicationStatus(app.id,"approved");
    const partner = store.db.prepare("SELECT code FROM partners WHERE application_id=?").get(app.id) as {code:string};
    const issued = await store.createPartnerPassword("payout-http@example.ru");
    expect(issued).not.toBeNull();
    expect((await call("GET", "/api/partner")).status).toBe(401);
    expect((await call("POST", "/api/partner/login", { body: {email:"payout-http@example.ru",password:"wrong-password"} })).status).toBe(401);
    const verified = await call("POST", "/api/partner/login", { body: {email:"payout-http@example.ru",password:issued!.password} });
    expect(verified.status).toBe(200);
    expect(verified.cookie).toMatch(/^partner_sid=/);
    expect((await call("POST", "/api/partner/verify", { body: {token:"old-email-link"} })).status).toBe(410);
    expect((await call("POST", "/api/partner/accept-terms", {cookie:verified.cookie,body:{version:"6.0",accepted:false}})).status).toBe(400);
    expect((await call("POST", "/api/partner/accept-terms", {cookie:verified.cookie,body:{version:"6.4",accepted:true}})).status).toBe(200);
    expect((await call("GET", "/api/partner", {cookie:verified.cookie})).json.partner.agreement_version).toBe("6.4");
    const root = await call("GET","/");
    expect(root.text).toContain('!out.ref && !out.referral');
    const created = await call("POST","/api/auth/register",{body:{company:"Payout test",name:"Клиент",email:"payout-client@example.ru",password:"password123",role:"owner",consent:true,consentVersion:"3.0",dataBasisConfirmed:true,dataBasisVersion:"1.0",referralCode:partner.code}});
    expect(created.status).toBe(200);
    const referred = {company_id:created.json.user.company_id as number};
    expect(store.db.prepare("SELECT code FROM company_referrals WHERE company_id=?").get(referred.company_id)).toEqual({code:partner.code});
    store.recordPartnerCommission(referred.company_id,"payout-http-payment",30000);
    const denied = await call("POST","/api/partner/payout-request",{body:{}});
    expect(denied.status).toBe(401);
    const npdBlocked = await call("POST","/api/partner/payout-request",{cookie:verified.cookie,body:{}});
    expect(npdBlocked.status).toBe(400);
    expect(npdBlocked.json.error).toContain("Подтвердите действующий статус НПД");
    const realFetch=globalThis.fetch;
    globalThis.fetch=((input:any,init?:any)=>String(input).startsWith("https://statusnpd.nalog.ru/")
      ? Promise.resolve(new Response(JSON.stringify({status:true}),{status:200,headers:{"content-type":"application/json"}}))
      : realFetch(input,init)) as typeof fetch;
    const npdVerified=await call("POST","/api/partner/npd/verify",{cookie:verified.cookie,body:{inn:"500100732259"}});
    expect(npdVerified.status).toBe(200);
    const profileBlocked=await call("POST","/api/partner/payout-request",{cookie:verified.cookie,body:{}});
    expect(profileBlocked.status).toBe(400);
    expect(profileBlocked.json.error).toContain("Заполните реквизиты");
    const profile=await call("POST","/api/partner/payout-profile",{cookie:verified.cookie,body:{legalName:"Иванов Иван Иванович",inn:"500100732259",bankAccount:"12345678901234567890",bik:"123456789"}});
    expect(profile.status).toBe(200);
    const admin = await signup("dimasu2008@mail.ru");
    const partnerId=Number((store.db.prepare("SELECT id FROM partners WHERE code=?").get(partner.code) as {id:number}).id);
    expect((await call("POST","/api/admin/partners/payout-profile",{cookie:admin.cookie,body:{partnerId,approved:true}})).status).toBe(200);
    const first = await call("POST","/api/partner/payout-request",{cookie:verified.cookie,body:{}});
    const duplicate = await call("POST","/api/partner/payout-request",{cookie:verified.cookie,body:{}});
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({created:true,request:{amount:6000,status:"pending"}});
    expect(duplicate.json).toMatchObject({created:false,request:{id:first.json.request.id}});
    expect((await call("GET","/api/partner",{cookie:verified.cookie})).json.stats).toMatchObject({requested:6000,available:0});

    expect((await call("POST","/api/admin/partners/payout-request",{cookie:admin.cookie,body:{id:first.json.request.id,status:"paid",payoutRef:"test-bank-ref"}})).status).toBe(400);
    expect((await call("POST","/api/admin/partners/payout-request",{cookie:admin.cookie,body:{id:first.json.request.id,status:"approved",documentsRef:"test-doc-ref"}})).status).toBe(200);
    const paid = await call("POST","/api/admin/partners/payout-request",{cookie:admin.cookie,body:{id:first.json.request.id,status:"paid",payoutRef:"test-bank-ref"}});
    expect(paid.status).toBe(200);
    expect((await call("POST","/api/admin/partners/payout-request",{cookie:admin.cookie,body:{id:first.json.request.id,status:"paid",payoutRef:"test-bank-ref"}})).status).toBe(400);
    expect((await call("GET","/api/partner",{cookie:verified.cookie})).json.stats).toMatchObject({paid:6000,requested:0});
    globalThis.fetch=realFetch;
    expect((await call("GET","/api/admin",{cookie:admin.cookie})).json.partnerPayoutRequests[0]).toMatchObject({status:"paid",payout_ref:"test-bank-ref"});
  });
  it("обход каталогов не отдаёт файлы вне web", async () => {
    for (const u of ["/../engine/.env", "/..%2fengine%2f.env", "/%2e%2e/engine/package.json", "/app/../../engine/.env", "/%00", "/..\\engine\\.env"]) {
      const r = await call("GET", u);
      expect([301, 400, 403, 404]).toContain(r.status);
      expect(r.text).not.toMatch(/YANDEX|"dependencies"|SMTP_PASS/);
    }
  });
  it("файлы с подчёркиванием в пути скрыты", async () => {
    const r = await call("GET", "/blog/_posts/anything.md");
    expect(r.status).toBe(404);
  });
  it("robots.txt и sitemap.xml отдаются", async () => {
    const robots = await call("GET", "/robots.txt");
    expect(robots.status).toBe(200);
    expect(robots.text).toContain("Disallow: /api/");
    const map = await call("GET", "/sitemap.xml");
    expect(map.status).toBe(200);
    expect(map.text).toContain("<urlset");
  });
  it("Range и gzip для статики", async () => {
    const r = await fetch(base + "/style.css", { headers: { "accept-encoding": "gzip" } });
    expect(r.status).toBe(200);
    const range = await fetch(base + "/favicon.svg", { headers: { range: "bytes=0-9", "accept-encoding": "identity" } });
    expect([200, 206]).toContain(range.status);
  });
  it("/api/ без маршрута и не-API POST дают 404", async () => {
    expect((await call("GET", "/api/nope")).status).toBe(401);
    expect((await call("POST", "/nope")).status).toBe(404);
  });
  it("проблемы и менеджерские задачи ограничены компанией и назначением", async () => {
    const owner=await signup("problem-owner@h.ru"),rop=await addStaff(owner,"rop","problem-rop@h.ru"),mgr=await addStaff(owner,"mgr","problem-mgr@h.ru"),otherOwner=await signup("problem-other@h.ru"),other=await addStaff(otherOwner,"mgr","problem-other-mgr@h.ru");
    const problem=Number(store.db.prepare("INSERT INTO problems(company_id,code,created,updated,assigned_rop_id) VALUES(?,?,?,?,?)").run(store.userBySession(owner.cookie.split("=")[1]!)!.company_id,"B1",Date.now(),Date.now(),rop.id).lastInsertRowid);
    store.db.prepare("INSERT INTO problem_managers(problem_id,manager_id,manager_name) VALUES(?,?,?)").run(problem,mgr.id,"Менеджер");
    store.db.prepare("INSERT INTO problem_task_assignments(problem_id,manager_id,assigned_by,note,created,updated) VALUES(?,?,?,?,?,?)").run(problem,mgr.id,rop.id,"Отработать установление контакта",Date.now(),Date.now());
    expect((await call("GET","/api/problems",{cookie:owner.cookie})).status).toBe(200);
    expect((await call("GET","/api/problems",{cookie:rop.cookie})).status).toBe(200);
    expect((await call("GET","/api/problems",{cookie:mgr.cookie})).status).toBe(403);
    expect((await call("GET","/api/my-problem-tasks",{cookie:mgr.cookie})).json.tasks).toHaveLength(1);
    const foreignTasks=await call("GET","/api/my-problem-tasks",{cookie:other.cookie}); expect(foreignTasks.status).toBe(200); expect(foreignTasks.json.tasks).toHaveLength(0);
    expect((await call("POST",`/api/my-problem-tasks/${problem}/complete`,{cookie:mgr.cookie,body:{note:"Отработал вопрос"}})).status).toBe(200);
    expect((await call("POST",`/api/problems/${problem}`,{cookie:rop.cookie,body:{status:"closed"}})).status).toBe(400);
  });
  it("передаёт проблему руководителю и задачу менеджеру с одноразовыми уведомлениями", async () => {
    const owner=await signup("problem-handoff-owner@h.ru"),rop=await addStaff(owner,"rop","problem-handoff-rop@h.ru"),mgr=await addStaff(owner,"mgr","problem-handoff-mgr@h.ru");
    const companyId=store.userBySession(owner.cookie.split("=")[1]!)!.company_id,stamp=Date.now();
    const problem=Number(store.db.prepare("INSERT INTO problems(company_id,code,created,updated) VALUES(?,?,?,?)").run(companyId,"A1",stamp,stamp).lastInsertRowid);
    const ownerSend=await call("POST",`/api/problems/${problem}`,{cookie:owner.cookie,body:{status:"assigned",ropId:rop.id,comment:"Попросите отработать установление контакта",action:"transfer"}});
    expect(ownerSend.status).toBe(200);
    const ropNotice=await call("GET","/api/task-notifications",{cookie:rop.cookie});
    expect(ropNotice.json.notifications).toHaveLength(1);
    expect(ropNotice.json.notifications[0]).toMatchObject({kind:"rop_assignment",title:"Основатель передал проблему"});
    expect((await call("GET","/api/task-notifications",{cookie:rop.cookie})).json.notifications).toHaveLength(0);
    const assign=await call("POST",`/api/problems/${problem}`,{cookie:rop.cookie,body:{status:"in_progress",managerIds:[mgr.id],comment:"Представьтесь и спросите, удобно ли говорить",action:"assign",dueAt:stamp+86400000}});
    expect(assign.status).toBe(200);
    const tasks=await call("GET","/api/my-problem-tasks",{cookie:mgr.cookie});
    expect(tasks.json.tasks).toHaveLength(1);
    expect(tasks.json.tasks[0]).toMatchObject({id:problem,note:"Представьтесь и спросите, удобно ли говорить"});
    const managerNotice=await call("GET","/api/task-notifications",{cookie:mgr.cookie});
    expect(managerNotice.json.notifications).toHaveLength(1);
    expect(managerNotice.json.notifications[0]).toMatchObject({kind:"manager_task",title:"Новое поручение от руководителя"});
    expect((await call("GET","/api/task-notifications",{cookie:mgr.cookie})).json.notifications).toHaveLength(0);
    expect((await call("POST",`/api/problems/${problem}`,{cookie:mgr.cookie,body:{action:"assign",managerIds:[mgr.id]}})).status).toBe(400);
    expect((await call("POST",`/api/my-problem-tasks/${problem}/complete`,{cookie:mgr.cookie,body:{note:"Отработал в следующем звонке"}})).status).toBe(200);
    const completionNotice=await call("GET","/api/task-notifications",{cookie:rop.cookie});
    expect(completionNotice.json.notifications).toHaveLength(1);
    expect(completionNotice.json.notifications[0]).toMatchObject({kind:"manager_completed",title:"Менеджер отметил задачу"});
  });
  it("исправляет менеджера звонка и имя РОПа только внутри компании", async () => {
    const owner = await signup("assign-http-owner@h.ru");
    const rop = await addStaff(owner, "rop", "assign-http-rop@h.ru");
    const mgr = await addStaff(owner, "mgr", "assign-http-mgr@h.ru");
    const other = await signup("assign-http-other@h.ru");
    const user = store.userBySession(owner.cookie.split("=")[1]!)!;
    const id = store.createCall(user.company_id, rop.id, null, "old.mp3");
    expect((await call("POST", `/api/calls/${id}/manager`, { cookie: mgr.cookie, body: { managerId: mgr.id } })).status).toBe(400);
    expect((await call("POST", `/api/calls/${id}/manager`, { cookie: other.cookie, body: { managerId: mgr.id } })).status).toBe(400);
    expect((await call("POST", `/api/calls/${id}/manager`, { cookie: owner.cookie, body: { managerId: mgr.id } })).status).toBe(200);
    expect((await call("GET", `/api/calls/${id}`, { cookie: owner.cookie })).json.call.manager_id).toBe(mgr.id);
    expect((await call("POST", `/api/users/${rop.id}/name`, { cookie: owner.cookie, body: { name: "Олег" } })).status).toBe(200);
    expect((await call("GET", "/api/users", { cookie: owner.cookie })).json.users.find((u: any) => u.id === rop.id).name).toBe("Олег");
    expect((await call("POST", `/api/users/${rop.id}/name`, { cookie: mgr.cookie, body: { name: "Чужое имя" } })).status).toBe(400);
  });
  it("связывает CRM ID через кабинет и не импортирует повторно тот же звонок", async () => {
    const integ = await import("../src/integrations.js");
    const owner = await signup("crm-http-owner@h.ru");
    const mgr = await addStaff(owner, "mgr", "crm-http-mgr@h.ru");
    const mgr2 = await addStaff(owner, "mgr", "crm-http-mgr2@h.ru");
    const actor = store.userBySession(owner.cookie.split("=")[1]!)!;
    const key = integ.createKey(actor, "CRM").key;
    expect(await call("GET", "/api/integrations/bitrix24/application-url", { cookie: owner.cookie })).toMatchObject({ status: 200, json: { applicationUrl: null } });
    const id = store.createCall(actor.company_id, actor.id, null, "first.mp3", 0, {source:"amocrm",employeeId:"42",callId:"abc-1"});
    expect((await call("GET", "/api/integrations", {cookie:owner.cookie})).json.crm.unknown[0].employeeId).toBe("42");
    expect((await call("POST", "/api/integrations/crm-managers", {cookie:owner.cookie,body:{source:"amocrm",employeeId:"42",managerId:mgr.id}})).status).toBe(200);
    expect(store.getCall(actor,id)?.manager_id).toBe(mgr.id);
    const headers = {authorization:`Bearer ${key}`,"x-crm-source":"amocrm","x-crm-manager-id":"42","x-crm-call-id":"abc-1","x-filename":"first.mp3"};
    const duplicate = await call("POST","/api/v1/calls",{headers,raw:Buffer.from("audio")});
    expect(duplicate.status).toBe(200); expect(duplicate.json).toMatchObject({id,duplicate:true});
    expect((await call("POST","/api/v1/calls",{headers:{...headers,"x-crm-call-id":"abc-2","x-manager-email":"crm-http-mgr2@h.ru"},raw:Buffer.from("audio")})).status).toBe(409);
    expect(integ.existingCrmCall(actor.company_id,"amocrm","abc-2")).toBeNull();
    expect((await call("POST","/api/v1/calls",{headers:{...headers,"x-crm-source":"../bad"},raw:Buffer.from("audio")})).status).toBe(400);
    expect(mgr2.id).not.toBe(mgr.id);
  });
  it("принимает по две синтетические записи на каждого CRM-сотрудника и назначает их после привязки ID", async () => {
    const savedEnv = Object.fromEntries(["YANDEX_STT_KEY", "YANDEX_API_KEY", "YANDEX_FOLDER_ID", "YANDEX_GPT_KEY", "WEBHOOK_ALLOW_PRIVATE"].map((key) => [key, process.env[key]]));
    for (const key of ["YANDEX_STT_KEY", "YANDEX_API_KEY", "YANDEX_FOLDER_ID", "YANDEX_GPT_KEY"]) delete process.env[key];
    process.env.WEBHOOK_ALLOW_PRIVATE = "1";
    const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    const sink = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => { received.push({ headers: req.headers, body }); res.writeHead(200); res.end("{}"); });
    });
    await new Promise<void>((ok) => sink.listen(0, "127.0.0.1", ok));
    try {
      const owner = await signup("crm-batch-owner@h.ru");
      const managers = await Promise.all([
        addStaff(owner, "mgr", "crm-batch-m1@h.ru"),
        addStaff(owner, "mgr", "crm-batch-m2@h.ru"),
        addStaff(owner, "mgr", "crm-batch-m3@h.ru"),
      ]);
      const actor = store.userBySession(owner.cookie.split("=")[1]!)!;
      const integ = await import("../src/integrations.js");
      const { key } = integ.createKey(actor, "Локальная проверка CRM");
      const port = (sink.address() as AddressInfo).port;
      const webhook = await call("POST", "/api/integrations/webhook", { cookie: owner.cookie, body: { url: `http://127.0.0.1:${port}/events`, enabled: true } });
      expect(webhook.status).toBe(200);
      const ping = await call("POST", "/api/integrations/webhook/test", { cookie: owner.cookie });
      expect(ping.status).toBe(200);
      expect(ping.json.status).toBe("ok 200");
      expect(received[0]?.headers["x-timecode-signature"]).toMatch(/^sha256=/);
      expect(JSON.parse(received[0]!.body).event).toBe("ping");

      const employeeIds = ["amocrm-employee-101", "amocrm-employee-202", "amocrm-employee-303"];
      const audio = Buffer.alloc(8000 * 2 * 2);
      for (let sample = 0; sample < audio.length / 2; sample++) {
        const value = Math.round(Math.sin(2 * Math.PI * 440 * sample / 8000) * 5000);
        audio.writeInt16LE(value, sample * 2);
      }
      const uploaded: { employeeId: string; managerId: number; callId: string; id: number }[] = [];
      for (let i = 0; i < managers.length; i++) {
        for (let j = 0; j < 2; j++) {
          const callId = `synthetic-${i + 1}-${j + 1}`;
          const response = await call("POST", "/api/v1/calls", { headers: {
            authorization: `Bearer ${key}`, "x-crm-source": "amocrm", "x-crm-manager-id": employeeIds[i]!,
            "x-crm-call-id": callId, "x-filename": `${callId}.wav`,
          }, raw: audio });
          expect(response.status).toBe(202);
          uploaded.push({ employeeId: employeeIds[i]!, managerId: managers[i]!.id, callId, id: response.json.id });
        }
      }
      expect((await call("GET", "/api/integrations", { cookie: owner.cookie })).json.crm.unknown).toEqual([
        { source: "amocrm", employeeId: employeeIds[0], calls: 2 },
        { source: "amocrm", employeeId: employeeIds[1], calls: 2 },
        { source: "amocrm", employeeId: employeeIds[2], calls: 2 },
      ]);

      for (const employeeId of employeeIds) {
        const linked = await call("POST", "/api/integrations/crm-managers", { cookie: owner.cookie, body: {
          source: "amocrm", employeeId, managerId: managers[employeeIds.indexOf(employeeId)]!.id,
        } });
        expect(linked.status).toBe(200);
      }
      for (const item of uploaded) {
        const stored = store.getCall(actor, item.id);
        expect(stored).toMatchObject({ manager_id: item.managerId, crm_source: "amocrm", crm_manager_id: item.employeeId, external_id: item.callId });
      }

      for (let i = 0; i < managers.length; i++) {
        const callId = `after-link-${i + 1}`;
        const response = await call("POST", "/api/v1/calls", { headers: {
          authorization: `Bearer ${key}`, "x-crm-source": "amocrm", "x-crm-manager-id": employeeIds[i]!,
          "x-crm-call-id": callId, "x-filename": `${callId}.wav`,
        }, raw: audio });
        expect(response.status).toBe(202);
        expect(store.getCall(actor, response.json.id)?.manager_id).toBe(managers[i]!.id);
      }

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const processing = Number((store.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE crm_source='amocrm' AND crm_manager_id IN (?,?,?) AND status='processing'").get(...employeeIds) as { n: number }).n);
        if (processing === 0 && received.length >= 10) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(received).toHaveLength(10);
      const delivered = received.slice(1).map((event) => ({
        event: JSON.parse(event.body).event,
        validSignature: event.headers["x-timecode-signature"] === "sha256=" + crypto.createHmac("sha256", webhook.json.secret)
          .update(`${event.headers["x-timecode-timestamp"]}.${event.body}`).digest("hex"),
      }));
      expect(delivered).toEqual(Array.from({ length: 9 }, () => ({ event: "call.error", validSignature: true })));

      const duplicate = await call("POST", "/api/v1/calls", { headers: {
        authorization: `Bearer ${key}`, "x-crm-source": "amocrm", "x-crm-manager-id": employeeIds[0]!,
        "x-crm-call-id": uploaded[0]!.callId, "x-filename": "duplicate.wav",
      }, raw: audio });
      expect(duplicate.status).toBe(200);
      expect(duplicate.json).toMatchObject({ id: uploaded[0]!.id, duplicate: true });
    } finally {
      await new Promise<void>((ok) => sink.close(() => ok()));
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  it("принимает подписанное Mango-событие, импортирует запись один раз и даёт связать ID абонента с менеджером", async () => {
    const savedKey = process.env.INTEGRATION_ENCRYPTION_KEY;
    const originalFetch = globalThis.fetch;
    process.env.INTEGRATION_ENCRYPTION_KEY = "mango-test-encryption-key-32-chars-min";
    const owner = await signup("mango-owner@h.ru");
    const manager = await addStaff(owner, "mgr", "mango-manager@h.ru");
    const apiKey = "test-mango-api-key-123", apiSalt = "test-mango-api-salt-456";
    try {
      const saved = await call("POST", "/api/integrations/mango/connect", { cookie: owner.cookie, body: { apiKey, apiSalt } });
      expect(saved.status).toBe(200);
      expect(saved.json.callbackUrl).toContain("/api/integrations/mango/events/");
      const state = await call("GET", "/api/integrations", { cookie: owner.cookie });
      expect(state.json.crmConnections.connections.mango).toMatchObject({ connected: true, status: "connected" });
      expect(JSON.stringify(state.json)).not.toContain(apiKey);
      expect(JSON.stringify(state.json)).not.toContain(apiSalt);

      const callbackPath = new URL(saved.json.callbackUrl).pathname;
      const event = { entry_id: "sample-entry", product_id: 123, user_id: 9001, recording_id: "MANGO:recording+/=" };
      const json = JSON.stringify(event);
      const sign = crypto.createHash("sha256").update(apiKey + json + apiSalt).digest("hex");
      const body = new URLSearchParams({ vpbx_api_key: apiKey, sign, json }).toString();
      const rejected = await call("POST", callbackPath, { headers: { "content-type": "application/x-www-form-urlencoded" }, raw: Buffer.from(body.replace(sign, "0".repeat(64))) });
      expect(rejected.status).toBe(401);

      globalThis.fetch = async (input, init) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === "https://app.mango-office.ru/vpbx/queries/recording/post") {
          expect(String(init?.body)).toContain("recording_id");
          return new Response(null, { status: 302, headers: { location: "https://files.mango-office.ru/test-recording" } });
        }
        if (address === "https://files.mango-office.ru/test-recording") return new Response(Buffer.from("fake mp3 recording"), { status: 200, headers: { "content-type": "audio/mpeg" } });
        return originalFetch(input, init);
      };
      const accepted = await call("POST", callbackPath, { headers: { "content-type": "application/x-www-form-urlencoded" }, raw: Buffer.from(body) });
      expect(accepted.status).toBe(200);
      const companyId = (store.db.prepare("SELECT company_id FROM users WHERE id=?").get(owner.id) as { company_id: number }).company_id;
      const deadline = Date.now() + 5000;
      let imported: { id: number; manager_id: number | null } | undefined;
      while (Date.now() < deadline) {
        imported = store.db.prepare("SELECT id,manager_id FROM calls WHERE company_id=? AND crm_source='mango' AND external_id=?").get(companyId, event.recording_id) as typeof imported;
        if (imported) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(imported).toBeDefined();
      expect(imported!.manager_id).toBeNull();
      expect((await call("GET", "/api/integrations", { cookie: owner.cookie })).json.crm.unknown).toContainEqual({ source: "mango", employeeId: "9001", calls: 1 });
      const linked = await call("POST", "/api/integrations/crm-managers", { cookie: owner.cookie, body: { source: "mango", employeeId: "9001", managerId: manager.id } });
      expect(linked.status).toBe(200);
      expect(store.db.prepare("SELECT manager_id FROM calls WHERE id=?").get(imported!.id)).toEqual({ manager_id: manager.id });

      await call("POST", callbackPath, { headers: { "content-type": "application/x-www-form-urlencoded" }, raw: Buffer.from(body) });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE company_id=? AND crm_source='mango' AND external_id=?").get(companyId, event.recording_id)).toEqual({ n: 1 });
    } finally {
      globalThis.fetch = originalFetch;
      if (savedKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY; else process.env.INTEGRATION_ENCRYPTION_KEY = savedKey;
    }
  });
  it("отдельный пробный лимит тренажёра блокирует доступ после его исчерпания", async () => {
    const u0=await signup("trainer-zero@h.ru"),user0=store.userBySession(u0.cookie.split("=")[1]!)!;
    store.saveTraining(user0,{score:70,model:"test",transcript:[],findings:[],durationSec:600});
    expect((await call("POST","/api/trainer/session/start",{cookie:u0.cookie,body:{}})).status).toBe(409);
    const u5=await signup("trainer-five@h.ru"),user5=store.userBySession(u5.cookie.split("=")[1]!)!;
    store.saveTraining(user5,{score:70,model:"test",transcript:[],findings:[],durationSec:600});
    const blocked=await call("POST","/api/trainer/reply",{cookie:u5.cookie,body:{history:[]}});
    expect(blocked.status).toBe(403); expect(blocked.text).toContain("сессию тренажёра");
  });
});
