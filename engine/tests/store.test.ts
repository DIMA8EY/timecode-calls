import { describe, it, expect, beforeAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

let s: typeof import("../src/store.js");

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-test-"));
  s = await import("../src/store.js");
});

it("показывает экскурсию один раз на аккаунт в каждом кабинете", () => {
  expect(s.claimOnboarding("client", 987654)).toBe(true);
  expect(s.claimOnboarding("client", 987654)).toBe(false);
  expect(s.claimOnboarding("partner", 987654)).toBe(true);
  expect(s.claimOnboarding("partner", 987654)).toBe(false);
  expect(s.claimOnboarding("client", 987655)).toBe(true);
});

describe("партнёрская заявка", () => {
  it("принимает заявку без Telegram и проверяет указанный username", () => {
    const data = { name:"Анна", email:"no-telegram@example.ru", telegram:"", company:"", partnerType:"Самозанятый (НПД)", note:"", agreementVersion:"6.4", consentVersion:"3.0", inn:"" };
    expect(s.addPartnerApplication(data).code).toBeTruthy();
    expect(() => s.addPartnerApplication({...data,email:"bad-telegram@example.ru",telegram:"invalid"})).toThrow(/Telegram/);
  });
  it("повторное одобрение возвращает доступ по прежнему коду", () => {
    s.addPartnerApplication({ name: "Пётр Партнёр", email: "partner-audit@example.ru", telegram: "@partner_audit", company: "", partnerType: "Самозанятый", inn:"500100732259", note: "", agreementVersion: "4.0", consentVersion: "2.0" });
    const application = s.listPartnerApplications().find((x) => x.email === "partner-audit@example.ru")!;
    expect(s.setPartnerApplicationStatus(Number(application.id), "approved")).toBe(true);
    const code = String(s.listPartnerApplications().find((x) => x.id === application.id)!.code);
    expect(s.partnerDashboard(code)?.partner.name).toBe("Пётр Партнёр");
    expect(s.setPartnerApplicationStatus(Number(application.id), "rejected")).toBe(true);
    expect(s.partnerDashboard(code)).toBeNull();
    expect(s.setPartnerApplicationStatus(Number(application.id), "approved")).toBe(true);
    expect(s.partnerDashboard(code)?.partner.code).toBe(code);
  });
});

describe("регистрация и вход", () => {
  it("создаёт компанию и владельца, вход работает", async () => {
    const u = await s.registerCompany("Альфа", "Анна", "anna@alfa.ru", "password123");
    expect(u.role).toBe("owner");
    expect((await s.login("ANNA@alfa.ru", "password123"))?.id).toBe(u.id);
  });
  it("не пускает с неверным паролем и несуществующей почтой", async () => {
    expect(await s.login("anna@alfa.ru", "wrong-pass")).toBeNull();
    expect(await s.login("nobody@x.ru", "password123")).toBeNull();
  });
  it("отклоняет короткий пароль и повторную почту", async () => {
    await expect(s.registerCompany("Б", "Б", "b@b.ru", "short")).rejects.toThrow();
    await expect(s.registerCompany("Б", "Б", "anna@alfa.ru", "password123")).rejects.toThrow();
  });
  it("сессия живёт до выхода", async () => {
    const u = (await s.login("anna@alfa.ru", "password123"))!;
    const t = s.startSession(u.id);
    expect(s.userBySession(t)?.id).toBe(u.id);
    s.endSession(t);
    expect(s.userBySession(t)).toBeNull();
  });
});

describe("загрузка звонков в админке", () => {
  it("показывает, загружала ли компания хотя бы один звонок", async () => {
    const owner = await s.registerCompany("Без загрузок", "Анна", "admin-upload-state@example.ru", "password123");
    const before = s.adminData().companies.find((company) => company.id === owner.company_id);
    expect(before?.hasUploadedCalls).toBe(false);
    expect(before?.calls).toBe(0);

    s.createCall(owner.company_id, owner.id, null, "first-upload.mp3");
    const after = s.adminData().companies.find((company) => company.id === owner.company_id);
    expect(after?.hasUploadedCalls).toBe(true);
    expect(after?.calls).toBe(1);
  });
});

describe("передача кабинета по письму", () => {
  it("сохраняет роли до подтверждения и принимает ссылку один раз", async () => {
    const owner = await s.registerCompany("Передача", "Иван", "owner-transfer@example.ru", "password123");
    const target = await s.addUser(owner.company_id,"Евгений","evgeny-transfer@example.ru","mgr","password123");
    const invite = s.requestOwnership(owner,target.email);
    expect((await s.login(owner.email,"password123"))?.role).toBe("owner");
    expect((await s.login(target.email,"password123"))?.role).toBe("mgr");
    expect(s.acceptOwnership(invite.token)).toBe(true);
    expect(s.acceptOwnership(invite.token)).toBe(false);
    expect((await s.login(owner.email,"password123"))?.role).toBe("owner");
    expect((await s.login(target.email,"password123"))?.role).toBe("owner");
  });
  it("совладельцы могут приглашать следующих, руководитель не может", async () => {
    const original = await s.registerCompany("Возврат", "Дмитрий", "dmitry-return@example.ru", "password123");
    const evgeny = await s.addUser(original.company_id,"Евгений","evgeny-return@example.ru","mgr","password123");
    const rop = await s.addUser(original.company_id,"РОП","rop-return@example.ru","rop","password123");
    s.acceptOwnership(s.requestOwnership(original,evgeny.email).token);
    expect(() => s.requestOwnership(rop,evgeny.email)).toThrow();
    const currentOwner = (await s.login(evgeny.email,"password123"))!;
    expect(s.acceptOwnership(s.requestOwnership(currentOwner,rop.email).token)).toBe(true);
    expect((await s.login(rop.email,"password123"))?.role).toBe("owner");
    expect((await s.login(original.email,"password123"))?.role).toBe("owner");
  });
  it("владелец возвращает другого совладельца в РОПа, сохраняя свой доступ", async () => {
    const owner = await s.registerCompany("Роли", "Дмитрий", "roles-owner@example.ru", "password123");
    const target = await s.addUser(owner.company_id, "Евгений", "roles-coowner@example.ru", "rop", "password123");
    expect(s.acceptOwnership(s.requestOwnership(owner, target.email).token)).toBe(true);
    const targetSession = s.startSession(target.id);
    expect(s.userBySession(targetSession)?.role).toBe("owner");
    expect(() => s.changeRole(owner, owner.id, "rop")).toThrow();
    expect(() => s.changeRole(owner, target.id, "mgr")).toThrow();
    s.changeRole(owner, target.id, "rop");
    expect(s.userBySession(targetSession)).toBeNull();
    expect((await s.login(target.email, "password123"))?.role).toBe("rop");
    expect((await s.login(owner.email, "password123"))?.role).toBe("owner");
    const manager = (await s.login(target.email, "password123"))!;
    expect(() => s.changeRole(manager, owner.id, "rop")).toThrow();
  });
});

describe("счётчик пробных разборов", () => {
  it("считает только сохранённые реальные звонки с оценкой", async () => {
    const owner=await s.registerCompany("Лимит звонков","Тест","trial-calls-count@example.ru","password123");
    const real=s.createCall(owner.company_id,owner.id,null,"real.mp3");
    s.finishCall(real,{duration:60,score:75,lossAt:null,rejected:0,model:"test",mock:false,transcript:{},findings:[]});
    const mock=s.createCall(owner.company_id,owner.id,null,"mock.mp3");
    s.finishCall(mock,{duration:60,score:90,lossAt:null,rejected:0,model:"test",mock:true,transcript:{},findings:[]});
    const noContact=s.createCall(owner.company_id,owner.id,null,"no-contact.mp3");
    s.finishCall(noContact,{duration:60,score:0,lossAt:null,rejected:0,model:"test",mock:false,transcript:{},findings:[],kind:"no_contact"});
    expect(s.completedRealCallCount(owner.company_id)).toBe(1);
  });
});

describe("привязка звонков к загрузившему владельцу", () => {
  it("показывает владельца для старых звонков без manager_id и учитывает его в сводке", async () => {
    const owner = await s.registerCompany("Владелец без менеджера", "Дмитрий", "owner-fallback@example.ru", "password123");
    const id = s.createCall(owner.company_id, owner.id, null, "legacy.mp3");
    s.finishCall(id, { duration: 60, score: 73, lossAt: null, rejected: 0, model: "test", mock: false, transcript: {}, findings: [] });
    expect(s.listCalls(owner)[0]?.manager_name).toBe("Дмитрий");
    expect(s.listCalls(owner, 0, 50, { manager: owner.id })).toHaveLength(1);
    expect(s.countCalls(owner, { manager: owner.id })).toBe(1);
    expect(s.stats(owner).managers).toEqual([{ id: owner.id, name: "Дмитрий", calls: 1, score: 73 }]);
  });
});

describe("исправление владельца звонка и имени сотрудника", () => {
  it("позволяет руководителю привязать старые звонки к менеджеру, отражает это в проблемах и не принимает чужого менеджера", async () => {
    const owner = await s.registerCompany("Привязка", "Владелец", "assign-owner@example.ru", "password123");
    const rop = await s.addUser(owner.company_id, "suchkovinvest", "assign-rop@example.ru", "rop", "password123");
    const mgr = await s.addUser(owner.company_id, "Олег", "assign-mgr@example.ru", "mgr", "password123");
    const foreign = await s.registerCompany("Другая", "Директор", "assign-foreign@example.ru", "password123");
    const foreignMgr = await s.addUser(foreign.company_id, "Чужой", "assign-foreign-mgr@example.ru", "mgr", "password123");
    const ids = ["one.mp3", "two.mp3"].map((name) => {
      const id = s.createCall(owner.company_id, rop.id, null, name);
      s.finishCall(id, { duration: 60, score: 30, lossAt: null, rejected: 0, model: "test", mock: false, transcript: {}, findings: [{ code: "B1", verdict: "bad", quote: "Не выяснил задачу", at: 10 }] });
      return id;
    });
    expect(s.listCalls(owner)[0]?.manager_name).toBeNull();
    expect(s.problemCandidates(owner).find((p) => p.code === "B1")?.managers).toEqual([]);
    expect(() => s.assignCallManager(mgr, ids[0]!, mgr.id)).toThrow();
    expect(() => s.assignCallManager(rop, ids[0]!, foreignMgr.id)).toThrow();
    expect(() => s.assignCallManager(foreign, ids[0]!, foreignMgr.id)).toThrow();
    ids.forEach((id) => s.assignCallManager(rop, id, mgr.id));
    expect(s.listCalls(owner)[0]?.manager_name).toBe("Олег");
    expect(s.problemCandidates(owner).find((p) => p.code === "B1")?.managers).toEqual(["Олег"]);
    expect(s.listProblems(owner).find((p) => p.code === "B1")?.detectedManagers).toEqual(["Олег"]);
    s.renameManagedUser(owner, rop.id, "Олег Руководитель");
    expect(s.listUsers(owner.company_id).find((u: any) => u.id === rop.id)?.name).toBe("Олег Руководитель");
    expect(() => s.renameManagedUser(rop, owner.id, "Подмена")).toThrow();
  });
});

describe("ID сотрудника CRM", () => {
  it("показывает неизвестный ID, связывает старые звонки и изолирует компании и дубли", async () => {
    const i = await import("../src/integrations.js");
    const owner = await s.registerCompany("CRM", "Владелец", "crm-owner@example.ru", "password123");
    const manager = await s.addUser(owner.company_id, "Олег", "crm-oleg@example.ru", "mgr", "password123");
    const other = await s.registerCompany("CRM чужая", "Владелец", "crm-other@example.ru", "password123");
    const crm = { source: "amocrm", employeeId: "48217", callId: "call-100" };
    const id = s.createCall(owner.company_id, owner.id, null, "crm.mp3", 0, crm);
    expect(i.crmLinks(owner.company_id).unknown).toMatchObject([{ source: "amocrm", employeeId: "48217", calls: 1 }]);
    expect(i.managerByCrmId(owner.company_id, "amocrm", "48217")).toBeNull();
    expect(() => i.linkCrmManager(other, "amocrm", "48217", manager.id)).toThrow();
    i.linkCrmManager(owner, "amocrm", "48217", manager.id);
    expect(s.getCall(owner, id)?.manager_id).toBe(manager.id);
    expect(i.managerByCrmId(owner.company_id, "amocrm", "48217")).toBe(manager.id);
    expect(i.crmLinks(owner.company_id).unknown).toEqual([]);
    expect(i.existingCrmCall(owner.company_id, "amocrm", "call-100")).toBe(id);
    expect(i.existingCrmCall(other.company_id, "amocrm", "call-100")).toBeNull();
    expect(() => s.createCall(owner.company_id, owner.id, manager.id, "duplicate.mp3", 0, crm)).toThrow();
    expect(() => i.crmSource("../other")).toThrow();
  });
});

describe("изоляция данных", () => {
  it("менеджер видит только свои звонки, чужая компания — ничего", async () => {
    const owner = (await s.login("anna@alfa.ru", "password123"))!;
    const m1 = await s.addUser(owner.company_id, "М1", "m1@alfa.ru", "mgr", "password123");
    const m2 = await s.addUser(owner.company_id, "М2", "m2@alfa.ru", "mgr", "password123");
    const c1 = s.createCall(owner.company_id, owner.id, m1.id, "a.mp3");
    s.createCall(owner.company_id, owner.id, m2.id, "b.mp3");
    expect(s.listCalls(m1).map((c) => c.filename)).toEqual(["a.mp3"]);
    expect(s.listCalls(owner).length).toBe(2);
    expect(s.getCall(m2, c1)).toBeNull();
    expect(s.getCall(owner, c1)).not.toBeNull();

    const other = await s.registerCompany("Чужая", "Чужой", "x@other.ru", "password123");
    expect(s.listCalls(other)).toEqual([]);
    expect(s.getCall(other, c1)).toBeNull();
    expect(s.deleteCall(other, c1)).toBe(false);
    expect(s.deleteCall(m1, c1)).toBe(false); // менеджер не удаляет
    expect(s.deleteCall(owner, c1)).toBe(true);
  });
  it("менеджера нельзя привязать к чужой компании", async () => {
    const owner = (await s.login("anna@alfa.ru", "password123"))!;
    const other = (await s.login("x@other.ru", "password123"))!;
    expect(s.managerBelongs(owner.company_id, other.id)).toBe(false);
  });
});

describe("раздельные квоты анализа и тренажёра", () => {
  it("пробная компания получает 100 минут анализа и отдельные 10 минут тренажёра", async () => {
    const u = await s.registerCompany("Trial 0", "Тест", "trial0@example.ru", "password123");
    expect(s.quota(u.company_id)).toMatchObject({ limit: 100, left: 100, trial: true });
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 10, left: 10, trial: true });
  });
  it("звонки не расходуют квоту тренажёра, а тренировки не расходуют квоту анализа", async () => {
    const u = await s.registerCompany("Trial 4", "Тест", "trial4@example.ru", "password123");
    const id = s.createCall(u.company_id, u.id, null, "trial.mp3", 180);
    s.finishCall(id, { duration: 180, score: 70, lossAt: null, rejected: 0, model: "test", mock: false, transcript: { duration: 180, lines: [] }, findings: [] });
    s.saveTraining(u, { score: 70, model: "test", transcript: [], findings: [], durationSec: 120 });
    expect(s.quota(u.company_id)).toMatchObject({ limit: 100, left: 97 });
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 10, left: 8 });
  });
  it("списывает длительность разговора, а не время ожидания с открытой вкладкой", async () => {
    const u = await s.registerCompany("Trial duration", "Тест", "trial-duration@example.ru", "password123");
    s.saveTraining(u, { score: 70, model: "test", transcript: { duration: 119, lines: [] }, findings: [], durationSec: 1238 });
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 10, left: 8 });
    expect(s.db.prepare("SELECT duration FROM trainings WHERE company_id=?").get(u.company_id)).toEqual({ duration: 119 });
  });
  it("не допускает перерасход тренажёра", async () => {
    const u = await s.registerCompany("Trial 5", "Тест", "trial5@example.ru", "password123");
    expect(() => s.saveTraining(u, { score: 70, model: "test", transcript: [], findings: [], durationSec: 601 })).toThrow("осталось 10 мин тренажёра");
    s.saveTraining(u, { score: 70, model: "test", transcript: [], findings: [], durationSec: 600 });
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 10, left: 0 });
  });
  it("резервирует лимит на одну серверную сессию и списывает её один раз по секундам", async () => {
    const u=await s.registerCompany("Trainer session","Тест","trainer-session@example.ru","password123");
    const mgr=await s.addUser(u.company_id,"Ира","trainer-session-mgr@example.ru","mgr","password123");
    const at=Date.now(),session=s.startTrainerSession(u,at);
    expect(session.leftSeconds).toBe(600);
    expect(()=>s.startTrainerSession(mgr,at+1000)).toThrow("уже идёт тренировка");
    expect(s.heartbeatTrainerSession(u,session.id,at+12_000)).toEqual({active:true,leftSeconds:588});
    expect(s.endTrainerSession(u,session.id,at+17_000)).toBe(17);
    expect(s.endTrainerSession(u,session.id,at+24_000)).toBe(17);
    s.saveTraining(u,{score:70,model:"test",transcript:{lines:[]},findings:[],trainerSessionId:session.id});
    expect(s.trainerQuota(u.company_id)).toMatchObject({limit:10,left:9,usedSeconds:17});
    expect(()=>s.saveTraining(u,{score:70,model:"test",transcript:{lines:[]},findings:[],trainerSessionId:session.id})).toThrow("уже сохранён");
  });
  it("оплаченный тренажёрный лимит зависит от тарифа и обновляется по периодам", async () => {
    const u = await s.registerCompany("Paid trainer", "Тест", "paid-trainer@example.ru", "password123");
    const start = s.activatePlan(u.company_id, "growth", 2);
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 250, left: 250, trial: false });
    s.saveTraining(u, { score: 70, model: "test", transcript: [], findings: [], durationSec: 180 });
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 250, left: 247 });
    s.db.prepare("UPDATE subscription_periods SET starts=?,ends=? WHERE company_id=? AND starts=?").run(start - 2000, start - 1000, u.company_id, start);
    s.db.prepare("UPDATE subscription_periods SET starts=?,ends=? WHERE company_id=? AND starts=?").run(start - 1000, start + 30000, u.company_id, start + 30 * 24 * 3600 * 1000);
    s.db.prepare("UPDATE trainings SET created=? WHERE company_id=?").run(start - 1500, u.company_id);
    s.db.prepare("UPDATE companies SET plan_until=? WHERE id=?").run(start + 30000, u.company_id);
    expect(s.trainerQuota(u.company_id)).toMatchObject({ limit: 250, left: 250, trial: false });
  });
});

describe("управленческий аудит", () => {
  it("объединяет звонки и тренировки с изоляцией компании и менеджера", async () => {
    const owner=await s.registerCompany("История","Оля","history-owner@example.test","password123");
    const mgr=await s.addUser(owner.company_id,"Иван","history-mgr@example.test","mgr","password123");
    const other=await s.registerCompany("Другая","Оля","history-other@example.test","password123");
    const id=s.createCall(owner.company_id,owner.id,mgr.id,"history.mp3");
    s.finishCall(id,{duration:60,score:70,lossAt:null,rejected:0,model:"test",mock:false,transcript:{lines:[]},findings:[]});
    s.saveTraining(mgr,{score:80,model:"test",transcript:{lines:[]},findings:[],durationSec:60});
    const all=s.conversationIndex(owner,{},"",0,50);
    expect(all.total).toBe(2);
    expect(all.items.map(x=>x.source).sort()).toEqual(["call","training"]);
    expect(s.conversationIndex(mgr,{},"training",0,50).total).toBe(1);
    expect(s.conversationIndex(other,{},"",0,50).total).toBe(0);
    const training=all.items.find(x=>x.source==="training")!;
    expect(s.trainingDetail(other,Number((training as {id:number}).id))).toBeNull();
    expect(s.stats(owner).trainingCount).toBe(1);
  });
  it("возвращает критерии тренировки в списке", async () => {
    const owner=await s.registerCompany("Этапы","Оля","training-signals@example.test","password123");
    s.saveTraining(owner,{score:20,model:"test",transcript:{duration:30,lines:[]},
      findings:[{code:"E1",verdict:"bad"},{code:"D1",verdict:"bad",demoted:"quote"}],durationSec:30});
    const item=s.conversationIndex(owner,{},"training",0,50).items[0];
    expect(item).toMatchObject({source:"training",criteria:[{code:"E1",verdict:"bad"},{code:"D1",verdict:"bad",demoted:"quote"}]});
    expect(item).not.toHaveProperty("transcript");
    expect(item).not.toHaveProperty("findings");
  });
  it("фильтрует недозвоны, ошибки и демо; агрегирует реальные звонки и закрытие", async () => {
    const o = await s.registerCompany("Аудит", "Оля", "audit@a.ru", "password123");
    s.activatePlan(o.company_id,"team");
    s.setAvgCheck(o.company_id,100000);
    const f = (code:string, verdict:string, quote:string) => ({code,verdict,quote,at:12,why:"test"});
    const done=(mock:boolean,kind:"talk"|"no_contact",score:number|null,findings:unknown[],lossAt:number|null=12)=>{
      const id=s.createCall(o.company_id,o.id,null,"audit.mp3");
      const lines=(findings as {verdict:string;quote:string}[]).filter(x=>x.quote).map(x=>({at:12,who:x.verdict==="bad"?"client":"manager",text:x.quote}));
      s.finishCall(id,{duration:90,score,lossAt,rejected:0,model:"test",mock,transcript:{duration:90,lines},findings,kind});
      return id;
    };
    done(false,"talk",60,[f("B1","bad","цитата подтверждена"),f("E1","bad","шаг не назначен")]);
    done(false,"talk",80,[f("B1","bad","вторая цитата"),f("E1","ok","завтра в десять")],null);
    done(true,"talk",20,[f("B1","bad","демо")]);
    done(false,"no_contact",null,[]);
    const forged=done(false,"talk",99,[f("B1","bad","выдуманная фраза отсутствует в записи")],null);
    s.db.prepare("UPDATE calls SET transcript=? WHERE id=?").run(JSON.stringify({duration:90,lines:[]}),forged);
    const failed=s.createCall(o.company_id,o.id,null,"failed.mp3"); s.failCall(failed,"test failure");
    const a=s.auditReport(o);
    expect(a.calls).toBe(3); expect(a.duration).toBe(270); expect(a.averageScore).toBe(80);
    expect(a.duration).toBeLessThanOrEqual(a.volumeLimitSeconds);
    expect(a.periodFrom).not.toBeNull(); expect(a.periodTo).not.toBeNull();
    expect(a.withoutNextStep).toBe(33); expect(a.topErrors[0]!.code).toBe("B1");
    expect(a.topErrors[0]!.count).toBe(2); expect(a.topErrors[0]!.citations).toHaveLength(2);
    expect(a.topErrors[0]!.citations[0]!.at).toBe(12);
    expect(a.avgCheck).toBe(100000); expect(a.lostCalls).toBe(1); expect(a.potentialLoss).toBe(100000);
    expect(a.recommendations).toHaveLength(3);
    const nearLimit=s.createCall(o.company_id,o.id,null,"near-limit.mp3");
    s.finishCall(nearLimit,{duration:5730,score:75,lossAt:null,rejected:0,model:"test",mock:false,transcript:{lines:[]},findings:[]});
    const overLimit=s.createCall(o.company_id,o.id,null,"over-limit.mp3");
    s.finishCall(overLimit,{duration:6001,score:99,lossAt:null,rejected:0,model:"test",mock:false,transcript:{lines:[]},findings:[]});
    const volume=s.auditReport(o);
    expect(volume.volumeLimitSeconds).toBe(6000);
    expect(volume.duration).toBe(6000);
    expect(volume.calls).toBe(4);
    const allTime=s.auditReport(o,undefined,undefined,undefined,true);
    expect(allTime.allTime).toBe(true);
    expect(allTime.calls).toBe(5);
    expect(allTime.duration).toBe(12001);
    const m=await s.addUser(o.company_id,"Менеджер","audit-m@a.ru","mgr","password123");
    expect(()=>s.auditReport(m)).toThrow(/Нет доступа/);
  });
  it("возвращает честное пустое состояние при недостаточном объёме", async () => {
    const o=await s.registerCompany("Пустой аудит","Оля","empty-audit@a.ru","password123");
    const a=s.auditReport(o);
    expect(a.ready).toBe(false); expect(a.calls).toBe(0); expect(a.duration).toBe(0);
    expect(a.averageScore).toBeNull(); expect(a.withoutNextStep).toBeNull();
    expect(a.potentialLoss).toBeNull(); expect(a.recommendations).toEqual([]);
  });
  it("фильтрует отчёт и динамику по менеджеру своей компании", async () => {
    const owner=await s.registerCompany("Фильтры","Оля","audit-filter@example.test","password123");
    const manager=await s.addUser(owner.company_id,"Иван","audit-filter-m@example.test","mgr","password123");
    const other=await s.registerCompany("Другая","Оля","audit-filter-other@example.test","password123");
    const foreign=await s.addUser(other.company_id,"Другой","audit-filter-foreign@example.test","mgr","password123");
    const id=s.createCall(owner.company_id,owner.id,manager.id,"filter.mp3");
    s.finishCall(id,{duration:90,score:75,lossAt:null,rejected:0,model:"test",mock:false,transcript:{lines:[]},findings:[]});
    const from=Date.now()-86400000,to=Date.now()+86400000;
    const report=s.auditReport(owner,from,to,manager.id);
    expect(report.calls).toBe(1);
    expect(report.trend.reduce((n,p)=>n+p.calls,0)).toBe(1);
    expect(report.trend.find(p=>p.calls)?.score).toBe(75);
    expect(report.managers).toEqual([{id:manager.id,name:"Иван"}]);
    expect(()=>s.auditReport(owner,from,to,foreign.id)).toThrow(/Менеджер не найден/);
  });
});

describe("трекер проблем", () => {
  it("направляет поручение через закреплённого руководителя или напрямую", async () => {
    const owner=await s.registerCompany("Маршруты","Основатель","route-owner@a.ru","password123");
    const rop=await s.addUser(owner.company_id,"Руководитель","route-rop@a.ru","rop","password123");
    const mgr=await s.addUser(owner.company_id,"Олег","route-mgr@a.ru","mgr","password123");
    const direct=await s.addUser(owner.company_id,"Анна","route-direct@a.ru","mgr","password123");
    const outsider=await s.registerCompany("Другая","Другой","route-other@a.ru","password123");
    const foreign=await s.addUser(outsider.company_id,"Чужой","route-foreign@a.ru","rop","password123");
    expect(()=>s.setManagerSupervisor(rop,mgr.id,null)).toThrow();
    expect(()=>s.setManagerSupervisor(owner,mgr.id,foreign.id)).toThrow();
    s.setManagerSupervisor(owner,mgr.id,rop.id);
    const stamp=Date.now();
    const id=Number(s.db.prepare("INSERT INTO problems(company_id,code,created,updated) VALUES(?,?,?,?)").run(owner.company_id,"A1",stamp,stamp).lastInsertRowid);
    s.routeProblemTask(owner,id,[mgr.id,direct.id],"Отработать представление");
    expect(s.listMyProblemTasks(direct)).toHaveLength(1);
    expect(s.listMyProblemTasks(mgr)).toHaveLength(0);
    expect(s.listProblems(rop).find(p=>p.id===id)).toBeTruthy();
    expect(s.takeProblemNotifications(rop)).toHaveLength(1);
    expect(()=>s.routeProblemTask(rop,id,[direct.id],"Чужая задача")).toThrow();
    expect(()=>s.updateProblem(rop,id,{action:"assign",managerIds:[direct.id]})).toThrow();
    expect(()=>s.updateProblem(rop,id,{status:"waiting_recheck",recheckDays:7})).toThrow();
    expect(s.listProblems(rop).find(p=>p.id===id)?.people.map((p:{id:number})=>p.id)).toEqual([mgr.id]);
    s.routeProblemTask(rop,id,[mgr.id],"Разобрать пример");
    expect(s.listMyProblemTasks(mgr)).toHaveLength(1);
    s.completeMyProblemTask(mgr,id,"Отработал");
    expect(s.takeProblemNotifications(rop).some(n=>n.kind==="manager_completed")).toBe(true);
    s.setManagerSupervisor(owner,direct.id,rop.id);
    s.routeProblemTask(owner,id,[direct.id],"Передать через руководителя");
    expect(s.listMyProblemTasks(direct)).toHaveLength(0);
    expect(()=>s.routeProblemTask(outsider,id,[direct.id],"Чужая задача")).toThrow();
    const due=Date.now()+86400000;
    const client="lebedeva";
    s.routeProblemTask(owner,id,[mgr.id],"Отработать с клиентом",due,undefined,false,client);
    expect(s.pendingProblemInbox(rop).some(t=>t.id===id && t.trainer_client_id===client)).toBe(true);
    s.routeProblemTask(rop,id,[mgr.id],"Отработать с клиентом");
    const task=s.pendingProblemInbox(mgr).find(t=>t.id===id);
    expect(task?.trainer_client_id).toBe(client);
    expect(task?.due_at).toBe(due);
    expect(s.pendingProblemInbox(rop).some(t=>t.id===id && t.manager_id===mgr.id)).toBe(false);
  });
  it("фиксирует проблему, ограничивает РОПа назначением и автоматически сравнивает новые звонки", async () => {
    const owner=await s.registerCompany("Проблемы","Оля","problems@a.ru","password123");
    const rop=await s.addUser(owner.company_id,"РОП","problems-rop@a.ru","rop","password123");
    const mgr=await s.addUser(owner.company_id,"Менеджер","problems-mgr@a.ru","mgr","password123");
    const bad=[{code:"B1",verdict:"bad",quote:"плохой вопрос",at:2,why:"не выяснил"}];
    for(let i=0;i<5;i++){const id=s.createCall(owner.company_id,owner.id,mgr.id,"bad.mp3");s.finishCall(id,{duration:60,score:40,lossAt:null,rejected:0,model:"test",mock:false,transcript:{duration:60,lines:[{at:2,who:"manager",text:"плохой вопрос"}]},findings:bad});}
    const list=s.listProblems(owner); expect(list[0]!.code).toBe("B1");
    const id=list[0]!.id as number;
    expect(()=>s.updateProblem(owner,id,{status:"improved"})).toThrow(/только автоматическим перезамером/);
    expect(()=>s.updateProblem(rop,id,{status:"in_progress"})).toThrow();
    s.updateProblem(owner,id,{ropId:rop.id,managerIds:[mgr.id],status:"assigned",comment:"Проверить вопросы"});
    s.updateProblem(rop,id,{status:"waiting_recheck",recheckDays:1});
    const recheck=s.db.prepare("SELECT id,created FROM problem_rechecks WHERE problem_id=?").get(id) as {id:number;created:number};
    for(let i=0;i<5;i++){const call=s.createCall(owner.company_id,owner.id,mgr.id,"good.mp3");s.finishCall(call,{duration:60,score:80,lossAt:null,rejected:0,model:"test",mock:false,transcript:{duration:60,lines:[]},findings:[{code:"B1",verdict:"ok",quote:"задача?",at:2,why:"выяснил"}]});}
    s.db.prepare("UPDATE calls SET created=? WHERE company_id=? AND filename='good.mp3'").run(recheck.created+1000,owner.company_id);
    s.db.prepare("UPDATE problem_rechecks SET scheduled=? WHERE id=?").run(Date.now()-1,recheck.id);
    expect(s.listProblems(owner)[0]!.status).toBe("improved");
    expect(()=>s.listMyProblemTasks(owner)).toThrow();
    s.updateProblem(rop,id,{action:"assign",managerIds:[mgr.id],comment:"Проверить вопросы"});
    expect(s.listMyProblemTasks(mgr)).toHaveLength(1);
  });
  it("не сравнивает перезамер с недостаточной исходной выборкой", async () => {
    const owner=await s.registerCompany("Мало данных","Оля","few-problems@a.ru","password123");
    const rop=await s.addUser(owner.company_id,"РОП","few-rop@a.ru","rop","password123");
    const mgr=await s.addUser(owner.company_id,"Менеджер","few-mgr@a.ru","mgr","password123");
    for(let i=0;i<2;i++){const id=s.createCall(owner.company_id,owner.id,mgr.id,"sample.mp3");s.finishCall(id,{duration:60,score:40,lossAt:null,rejected:0,model:"test",mock:false,transcript:{duration:60,lines:[]},findings:[{code:"A1",verdict:"bad",quote:"имя",at:1,why:"нет представления"}]});}
    const issue=s.listProblems(owner)[0]!;
    s.updateProblem(owner,issue.id,{ropId:rop.id,managerIds:[mgr.id]});
    s.updateProblem(rop,issue.id,{status:"waiting_recheck",recheckDays:14});
    expect(s.listProblems(owner)[0]!.status).toBe("insufficient_data");
    const saved=s.db.prepare("SELECT baseline_calls,verdict FROM problem_rechecks WHERE problem_id=?").get(issue.id) as {baseline_calls:number;verdict:string};
    expect(saved).toEqual({baseline_calls:2,verdict:"insufficient_data"});
  });
});

describe("рейтинг менеджеров", () => {
  it("ставит места по среднему баллу, без звонков места нет, уровни по порогам", async () => {
    const o = await s.registerCompany("Рейтинг", "Олег", "oleg@rank.ru", "password123");
    const a = await s.addUser(o.company_id, "Анна", "a@rank.ru", "mgr", "password123");
    const b = await s.addUser(o.company_id, "Борис", "b@rank.ru", "mgr", "password123");
    await s.addUser(o.company_id, "Вера", "v@rank.ru", "mgr", "password123");
    const done = (mgr: number, score: number) => {
      const id = s.createCall(o.company_id, o.id, mgr, "x.mp3");
      s.finishCall(id, { duration: 60, score, lossAt: null, rejected: 0, model: "t", mock: false, transcript: {}, findings: [] });
    };
    done(a.id, 90); done(a.id, 70); // среднее 80: Эксперт
    done(b.id, 50);                 // 50: Растёт
    const r = s.ranking(o, 30);
    expect(r.ranked).toBe(2);
    expect(r.list.map((x) => [x.name, x.place])).toEqual([["Анна", 1], ["Борис", 2], ["Вера", 0]]);
    expect(r.list[0]!.level.key).toBe("expert");
    expect(r.list[1]!.level.key).toBe("grow");
    expect(r.list[2]!.level.key).toBe("none");
  });
  it("поддерживает рейтинг за всё время", async () => {
    const o = await s.registerCompany("Рейтинг за всё время", "Олег", "oleg-all@rank.ru", "password123");
    const a = await s.addUser(o.company_id, "Анна", "anna-all@rank.ru", "mgr", "password123");
    const id = s.createCall(o.company_id, o.id, a.id, "old.mp3");
    s.finishCall(id, { duration: 60, score: 82, lossAt: null, rejected: 0, model: "t", mock: false, transcript: {}, findings: [] });
    s.db.prepare("UPDATE calls SET created=? WHERE id=?").run(Date.now()-200*24*60*60*1000,id);
    expect(s.ranking(o,30).list[0]!.calls).toBe(0);
    expect(s.ranking(o,0).list[0]).toMatchObject({ calls: 1, avg: 82, delta: null, place: 1 });
  });
  it("не ставит место за 7 дней, если оценённый звонок был раньше периода", async () => {
    const o = await s.registerCompany("Недельный рейтинг", "Владелец", "weekly-rank@rank.ru", "password123");
    const manager = await s.addUser(o.company_id, "Олег", "oleg-weekly@rank.ru", "mgr", "password123");
    const id = s.createCall(o.company_id, o.id, manager.id, "old-week.mp3");
    s.finishCall(id, { duration: 60, score: 82, lossAt: null, rejected: 0, model: "t", mock: false, transcript: {}, findings: [] });
    s.db.prepare("UPDATE calls SET created=? WHERE id=?").run(Date.now() - 8 * 24 * 60 * 60 * 1000, id);
    expect(s.ranking(o, 7).list[0]).toMatchObject({ calls: 0, avg: null, place: 0 });
    expect(s.ranking(o, 30).list[0]).toMatchObject({ calls: 1, avg: 82, place: 1 });
  });
});

describe("смена пароля", () => {
  it("требует верный текущий пароль, сбрасывает остальные сессии", async () => {
    const u = await s.registerCompany("Пароль", "Пётр", "p@pw.ru", "password123");
    const keep = s.startSession(u.id), other = s.startSession(u.id);
    await expect(s.changePassword(u.id, "wrong-pass", "newpassword1", keep)).rejects.toThrow();
    await expect(s.changePassword(u.id, "password123", "short", keep)).rejects.toThrow();
    await s.changePassword(u.id, "password123", "newpassword1", keep);
    expect((await s.login("p@pw.ru", "newpassword1"))?.id).toBe(u.id);
    expect(await s.login("p@pw.ru", "password123")).toBeNull();
    expect(s.userBySession(keep)?.id).toBe(u.id);
    expect(s.userBySession(other)).toBeNull();
  });
});

describe("аналитика", () => {
  it("считает радар по блокам, воронку и распределение длительности", async () => {
    const o = await s.registerCompany("Аналитика", "Аня", "a@an.ru", "password123");
    const m = await s.addUser(o.company_id, "Мила", "m@an.ru", "mgr", "password123");
    const add = (duration: number, findings: { code: string; verdict: string }[]) => {
      const id = s.createCall(o.company_id, o.id, m.id, "x.mp3");
      s.finishCall(id, { duration, score: 50, lossAt: null, rejected: 0, model: "t", mock: false, transcript: {}, findings });
    };
    add(300, [{ code: "A1", verdict: "ok" }, { code: "B1", verdict: "bad" }]);
    add(100, [{ code: "A1", verdict: "warn" }, { code: "B1", verdict: "ok" }]);
    const a = s.analytics(o, 30, null);
    expect(a.calls).toBe(2);
    expect(a.radar.find((x) => x.block === "Начало")!.pct).toBe(75);        // (1 + 0.5) / 2
    expect(a.radar.find((x) => x.block === "Потребность")!.pct).toBe(50);   // (0 + 1) / 2
    expect(a.funnel.find((x) => x.block === "Начало")!.pct).toBe(100);
    expect(a.funnel.find((x) => x.block === "Потребность")!.pct).toBe(50);
    expect(a.hist.find((x) => x.label === "4–6 мин")!.calls).toBe(1);
    expect(a.hist.find((x) => x.label === "1–2 мин")!.calls).toBe(1);
    expect(a.avgDuration).toBe(200);
    expect(a.weakest[0]!.code).toBe("B1");
    // менеджер видит только своё, чужого менеджера подсмотреть нельзя
    expect(s.analytics({ id: m.id, company_id: o.company_id, email: "m@an.ru", name: "Мила", role: "mgr" }, 30, 999).calls).toBe(2);
  });
});

describe("записи звонков", () => {
  it("отдаёт запись по правам и удаляет при удалении звонка", async () => {
    const fsm = await import("node:fs");
    const o = await s.registerCompany("Записи", "Рита", "r@rec.ru", "password123");
    const m1 = await s.addUser(o.company_id, "М1", "m1@rec.ru", "mgr", "password123");
    const m2 = await s.addUser(o.company_id, "М2", "m2@rec.ru", "mgr", "password123");
    const id = s.createCall(o.company_id, o.id, m1.id, "a.mp3");
    fsm.writeFileSync(s.audioFile(`${id}.mp3`), "audio");
    s.setAudio(id, `${id}.mp3`);
    expect(s.audioOf(o, id)?.name).toBe(`${id}.mp3`);
    expect(s.getCall(o, id)?.audio).toBe(`${id}.mp3`);
    expect(s.listCalls(o).find((c) => c.id === id)?.audio).toBe(`${id}.mp3`);
    fsm.rmSync(s.audioFile(`${id}.mp3`));
    expect(s.getCall(o, id)).toMatchObject({ audio: null, audio_missing: true });
    expect(s.listCalls(o).find((c) => c.id === id)?.audio).toBeNull();
    fsm.writeFileSync(s.audioFile(`${id}.mp3`), "audio");
    expect(s.audioOf(m1, id)).not.toBeNull();
    expect(s.audioOf(m2, id)).toBeNull(); // чужая запись
    const other = await s.registerCompany("Чужая", "Ян", "y@other.ru", "password123");
    expect(s.audioOf(other, id)).toBeNull(); // чужая компания
    expect(s.audioOf(o, id)).not.toBeNull();
    expect(s.deleteCall(o, id)).toBe(true);
    expect(fsm.existsSync(s.audioFile(`${id}.mp3`))).toBe(false);
    const id2 = s.createCall(o.company_id, o.id, m1.id, "b.mp3");
    fsm.writeFileSync(s.audioFile(`${id2}.mp3`), "audio");
    s.setAudio(id2, `${id2}.mp3`);
    expect(s.deleteCall(o, id2)).toBe(true);
    expect(fsm.existsSync(s.audioFile(`${id2}.mp3`))).toBe(false);
  });
});

describe("сотрудники и восстановление", () => {
  it("отключение выкидывает из кабинета, роль меняет владелец, удаление освобождает почту", async () => {
    const o = await s.registerCompany("Штат", "Олег", "o@staff.ru", "password123");
    const rop = await s.addUser(o.company_id, "Роп", "rop@staff.ru", "rop", "password123");
    const m = await s.addUser(o.company_id, "Мик", "m@staff.ru", "mgr", "password123");
    const tok = s.startSession(m.id);
    expect(s.userBySession(tok)?.id).toBe(m.id);
    s.setActive(o, m.id, false);
    expect(s.userBySession(tok)).toBeNull();
    await expect(s.login("m@staff.ru", "password123")).rejects.toThrow("DISABLED");
    s.setActive(rop, m.id, true);                      // руководитель управляет менеджерами
    expect((await s.login("m@staff.ru", "password123"))?.id).toBe(m.id);
    expect(() => s.setActive(rop, o.id, false)).toThrow();
    expect(() => s.setActive(o, o.id, false)).toThrow();
    expect(() => s.changeRole(rop, m.id, "rop")).toThrow(); // роль меняет только владелец
    s.changeRole(o, m.id, "rop");
    expect(s.listUsers(o.company_id).find((u) => (u as { id: number }).id === m.id)).toMatchObject({ role: "rop" });
    s.deleteUser(o, m.id);
    expect(await s.login("m@staff.ru", "password123")).toBeNull();
    await s.addUser(o.company_id, "Мик снова", "m@staff.ru", "mgr", "password123"); // почта свободна
  });
  it("ссылка сброса пароля работает один раз и сбрасывает сессии", async () => {
    const u = await s.registerCompany("Сброс", "Кира", "k@reset.ru", "password123");
    const tok = s.startSession(u.id);
    const reset = s.createPasswordResetToken("K@reset.ru");
    expect(reset).not.toBeNull();
    expect(await s.consumePasswordResetToken(reset!.token, "newpassword1")).toBe(true);
    expect((await s.login("k@reset.ru", "newpassword1"))?.id).toBe(u.id);
    expect(s.userBySession(tok)).toBeNull();
    expect(await s.consumePasswordResetToken(reset!.token, "another-pass1")).toBe(false); // ссылка одноразовая
    expect(s.createPasswordResetToken("nobody@reset.ru")).toBeNull();
  });
  it("«не дозвонился» не попадает в рейтинг и аналитику, но считается в попытках", async () => {
    const o = await s.registerCompany("Секретарь", "Сеня", "s@sec.ru", "password123");
    const m = await s.addUser(o.company_id, "Мила", "m@sec.ru", "mgr", "password123");
    const mk = (kind: "talk" | "no_contact", score: number | null) => {
      const id = s.createCall(o.company_id, o.id, m.id, "x.mp3");
      s.finishCall(id, { duration: 60, score, lossAt: null, rejected: 0, model: "t", mock: false, transcript: {}, findings: kind === "talk" ? [{ code: "A1", verdict: "ok" }] : [], kind, reason: kind === "no_contact" ? "secretary" : undefined });
    };
    mk("talk", 80); mk("no_contact", null); mk("no_contact", null);
    const st = s.stats(o);
    expect(st.total).toBe(1); expect(st.noContact).toBe(2); expect(st.attempts).toBe(3); expect(st.avg).toBe(80);
    expect(s.ranking(o, 30).list[0]).toMatchObject({ calls: 1, avg: 80 });
    expect(s.analytics(o, 30, null).calls).toBe(1);
  });
});

describe("свои возражения", () => {
  it("видны только своей компании, превращаются в фразы, удаляются автором", async () => {
    const a = await s.registerCompany("Возр А", "Аня", "a@obj.ru", "password123");
    const b = await s.registerCompany("Возр Б", "Боря", "b@obj.ru", "password123");
    const m = await s.addUser(a.company_id, "Мила", "m@obj.ru", "mgr", "password123");
    const o = s.addObjection(a, "Нам запретили звонки", "");
    expect(o.phrase).toBe("Нам запретили звонки");
    expect(s.listObjections(a.company_id).map((x) => x.id)).toContain(o.id);
    expect(s.listObjections(b.company_id)).toHaveLength(0);
    expect(s.objectionPhrases(a.company_id, [o.id, "expensive", "nope"], (i) => (i === "expensive" ? "Дорого" : undefined))).toEqual(["Нам запретили звонки", "Дорого"]);
    expect(s.objectionPhrases(b.company_id, [o.id], () => undefined)).toEqual([]);
    expect(s.deleteObjection(m, o.id)).toBe(false);   // менеджер не удаляет чужое
    expect(s.deleteObjection(b, o.id)).toBe(false);   // чужая компания тоже
    expect(s.deleteObjection(a, o.id)).toBe(true);
  });
});

describe("подтверждение почты и деньги", () => {
  it("продлевает и меняет тариф от конца уже оплаченного срока", async () => {
    const u = await s.registerCompany("Тариф", "Тест", "plan@test.ru", "password123");
    const first = s.activatePlan(u.company_id, "start");
    const switched = s.activatePlan(u.company_id, "growth");
    expect(switched).toBe(first + (await import("../src/plans.js")).PERIOD_MS);
    expect(s.companyPlan(u.company_id).plan?.id).toBe("start");
    expect(s.db.prepare("SELECT plan,starts,ends FROM subscription_periods WHERE company_id=? ORDER BY starts DESC LIMIT 1").get(u.company_id)).toEqual({plan:"growth",starts:first,ends:switched});
  });
  it("считает минуты только внутри оплаченного периода и повторный разбор записи один раз", async () => {
    const u=await s.registerCompany("Границы", "Тест", "period-boundaries@test.ru", "password123");
    s.activatePlan(u.company_id,"start");
    const start=Date.now()-10000,end=Date.now()+10000;
    s.db.prepare("UPDATE subscription_periods SET starts=?,ends=? WHERE company_id=?").run(start,end,u.company_id);
    s.db.prepare("UPDATE companies SET plan_until=? WHERE id=?").run(end,u.company_id);
    const ins=s.db.prepare("INSERT INTO calls(company_id,filename,created,status,duration) VALUES(?, 'test.mp3',?,'done',?)");
    ins.run(u.company_id,start-1,60);
    const call=ins.run(u.company_id,start,120);
    ins.run(u.company_id,end-1,180);
    ins.run(u.company_id,end,240);
    expect(s.quota(u.company_id).used).toBe(5);
    s.db.prepare("UPDATE calls SET duration=120,status='done' WHERE id=?").run(Number(call.lastInsertRowid));
    expect(s.quota(u.company_id).used).toBe(5);
    s.db.prepare("UPDATE calls SET created=created-100000 WHERE company_id=?").run(u.company_id);
    s.db.prepare("UPDATE subscription_periods SET starts=?,ends=? WHERE company_id=?").run(Date.now()-20000,Date.now()-10000,u.company_id);
    const nextStart=Date.now()-10000,nextEnd=nextStart+30*86400000;
    s.db.prepare("INSERT INTO subscription_periods(company_id,plan,starts,ends) VALUES(?,?,?,?)").run(u.company_id,"growth",nextStart,nextEnd);
    s.db.prepare("UPDATE companies SET plan='growth',plan_until=? WHERE id=?").run(nextEnd,u.company_id);
    expect(s.companyPlan(u.company_id).plan?.id).toBe("growth");
    expect(s.quota(u.company_id).used).toBe(0);
  });
  it("резервирует длительность незавершённой загрузки и отклоняет превышение квоты", async () => {
    const u = await s.registerCompany("Квота", "Тест", "quota@test.ru", "password123");
    const id = s.createCall(u.company_id, u.id, null, "long.mp3", 29 * 60);
     expect(s.quota(u.company_id).left).toBe(71);
     expect(() => s.createCall(u.company_id, u.id, null, "another.mp3", 72 * 60)).toThrow(/недостаточно/);
    s.failCall(id, "test");
     expect(s.quota(u.company_id).left).toBe(100);
  });
  it("новый владелец не подтверждён, токен подтверждает один раз", async () => {
    const u = await s.registerCompany("Вега", "Вера", "vera@vega.ru", "password123");
    expect(s.isEmailVerified(u.id)).toBe(false);
    expect(s.confirmEmail("плохой-токен")).toBe(false);
    const t = s.createEmailToken(u.id);
    expect(s.confirmEmail(t)).toBe(true);
    expect(s.isEmailVerified(u.id)).toBe(true);
    expect(s.confirmEmail(t)).toBe(false);
  });
  it("новый токен отменяет прежний", async () => {
    const u = await s.registerCompany("Дельта", "Дима", "dima@delta.ru", "password123");
    const t1 = s.createEmailToken(u.id), t2 = s.createEmailToken(u.id);
    expect(s.confirmEmail(t1)).toBe(false);
    expect(s.confirmEmail(t2)).toBe(true);
  });
  it("средний чек: сохраняется, мусор отклоняется, в сводке нули без звонков", async () => {
    const u = await s.registerCompany("Сигма", "Саша", "sasha@sigma.ru", "password123");
    expect(s.getAvgCheck(u.company_id)).toBe(0);
    s.setAvgCheck(u.company_id, 45000);
    expect(s.getAvgCheck(u.company_id)).toBe(45000);
    expect(() => s.setAvgCheck(u.company_id, -1)).toThrow();
    expect(() => s.setAvgCheck(u.company_id, NaN)).toThrow();
    expect(s.stats(u).money).toEqual({ avgCheck: 45000, lostCalls: 0, potentialLoss: 0 });
  });
});
