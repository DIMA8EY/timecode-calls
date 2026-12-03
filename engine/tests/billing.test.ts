import { describe, it, expect, beforeAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

let store: typeof import("../src/store.js");
let billing: typeof import("../src/billing.js");
const oldFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-billing-"));
  process.env.YOOKASSA_SHOP_ID = "test-shop";
  process.env.YOOKASSA_SECRET_KEY = "test-secret";
  store = await import("../src/store.js");
  billing = await import("../src/billing.js");
});
afterEach(() => { globalThis.fetch = oldFetch; });

describe("платёж ЮKassa", () => {
  it("проводит тестовую партнёрскую атрибуцию, начисляет 20% ровно один раз и обрабатывает запрос выплаты идемпотентно", async () => {
    store.addPartnerApplication({ name:"Партнёр тест", email:"partner-flow@test.ru", telegram:"@flow_test", company:"", partnerType:"Физическое лицо", note:"", agreementVersion:"3.0", consentVersion:"2.0" });
    const application = store.db.prepare("SELECT id FROM partner_applications WHERE email=?").get("partner-flow@test.ru") as {id:number};
    expect(store.setPartnerApplicationStatus(application.id,"approved")).toBe(true);
    const partner = store.db.prepare("SELECT code FROM partners WHERE application_id=?").get(application.id) as {code:string};

    const home = fs.readFileSync(path.resolve("../web/index.html"),"utf8");
    const registration = fs.readFileSync(path.resolve("../web/app/app.js"),"utf8");
    expect(home).toContain('!out.ref && !out.referral');
    expect(home).toContain('q.get("ref")');
    expect(registration).toContain("referralCode:");
    store.addLead({name:"Демо-клиент",contact:"ref-client@test.ru",company:"",teamSize:"",note:"",consentVersion:"2.0",referralCode:partner.code});
    const client = await store.registerCompany("Тестовая компания после демо","Тест","ref-client@test.ru","password123","","2.0");
    expect(store.db.prepare("SELECT code FROM company_referrals WHERE company_id=?").get(client.company_id)).toEqual({code:partner.code});

    store.db.prepare("INSERT INTO payments (id,company_id,plan,amount,status,created) VALUES (?,?,?,?,'pending',?)")
      .run("partner-flow-payment",client.company_id,"start",29990,Date.now());
    let providerLookups=0;
    globalThis.fetch=(async()=>{providerLookups++;return new Response(JSON.stringify({id:"partner-flow-payment",status:"succeeded",paid:true,amount:{value:"29990.00",currency:"RUB"}}),{status:200});}) as typeof fetch;
    await billing.handleWebhook({event:"payment.succeeded",object:{id:"partner-flow-payment"}});
    await billing.handleWebhook({event:"payment.succeeded",object:{id:"partner-flow-payment"}});
    const commission=store.db.prepare("SELECT rate,amount,status FROM partner_commissions WHERE payment_id=?").get("partner-flow-payment");
    expect(commission).toEqual({rate:20,amount:5998,status:"available"});
    expect(providerLookups).toBe(1);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM partner_commissions WHERE payment_id=?").get("partner-flow-payment")).toEqual({n:1});
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({sales:29990,accrued:5998,available:5998,tierRate:25});

    const request1=store.createPartnerPayoutRequest(partner.code), request2=store.createPartnerPayoutRequest(partner.code);
    expect(request1).toMatchObject({created:true,request:{amount:5998,status:"pending"}});
    expect(request2).toMatchObject({created:false,request:{id:request1.request.id,amount:5998}});
    expect(store.db.prepare("SELECT status FROM partner_commissions WHERE payment_id=?").get("partner-flow-payment")).toEqual({status:"requested"});
    expect(store.setPartnerPayoutRequestStatus(request1.request.id,"paid","test-bank-reference")).toBe(true);
    expect(store.setPartnerPayoutRequestStatus(request1.request.id,"paid","test-bank-reference")).toBe(false);
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({paid:5998,available:0,requested:0});
    expect(store.partnerDashboard(partner.code)?.pendingPayoutRequest).toBeNull();
  });

  it("сохраняет URL checkout для продолжения оплаты", async () => {
    const user = await store.registerCompany("Checkout", "Тест", "checkout@test.ru", "password123");
    const url = "https://yoomoney.ru/checkout/payments/v2/contract?orderId=test-payment-resume";
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-resume", status: "pending", confirmation: { confirmation_url: url } }), { status: 200 })) as typeof fetch;
    const result = await billing.createCheckout(user, "start", "https://timecode.example/app/?paid=1");
    expect(result.url).toBe(url);
    expect(store.db.prepare("SELECT confirmation_url FROM payments WHERE id=?").get(result.id)).toEqual({ confirmation_url: url });
    expect(billing.pendingPayment(user.company_id)).toMatchObject({ id: result.id, planName: "Старт", confirmationUrl: url });
  });

  it("сохраняет URL из повторно полученного pending-платежа", async () => {
    const user = await store.registerCompany("Ссылка pending", "Тест", "pending-url@test.ru", "password123");
    store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run("test-payment-pending-url", user.company_id, "start", 29990, Date.now());
    const url = "https://yoomoney.ru/checkout/payments/v2/contract?orderId=test-payment-pending-url";
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-pending-url", status: "pending", confirmation: { confirmation_url: url } }), { status: 200 })) as typeof fetch;
    expect(await billing.syncPayment("test-payment-pending-url")).toBe("pending");
    expect(billing.pendingPayment(user.company_id)?.confirmationUrl).toBe(url);
  });

  it("вебхук перепроверяет платёж у API и повторная доставка активирует тариф один раз", async () => {
    const user = await store.registerCompany("Оплата", "Тест", "billing@test.ru", "password123");
    store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run("test-payment-1", user.company_id, "start", 29990, Date.now());
    let apiCalls = 0;
    globalThis.fetch = (async () => {
      apiCalls++;
      return new Response(JSON.stringify({ id: "test-payment-1", status: "succeeded", paid: true, amount: { value: "29990.00", currency: "RUB" } }), { status: 200 });
    }) as typeof fetch;

    await billing.handleWebhook({ event: "payment.succeeded", object: { id: "test-payment-1" } });
    const until = store.companyPlan(user.company_id).until;
    await billing.handleWebhook({ event: "payment.succeeded", object: { id: "test-payment-1" } });

    expect(store.db.prepare("SELECT status FROM payments WHERE id = ?").get("test-payment-1")).toEqual({ status: "paid" });
    expect(store.companyPlan(user.company_id).plan?.id).toBe("start");
    expect(store.companyPlan(user.company_id).until).toBe(until);
    expect(apiCalls).toBe(1);
  });

  it("не активирует тариф при несовпадающей сумме", async () => {
    const user = await store.registerCompany("Сумма", "Тест", "amount@test.ru", "password123");
    store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run("test-payment-2", user.company_id, "start", 29990, Date.now());
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-2", status: "succeeded", paid: true, amount: { value: "1.00", currency: "RUB" } }), { status: 200 })) as typeof fetch;
    await billing.handleWebhook({ object: { id: "test-payment-2" } });
    expect(store.db.prepare("SELECT status FROM payments WHERE id = ?").get("test-payment-2")).toEqual({ status: "mismatch" });
    expect(store.companyPlan(user.company_id).plan).toBeNull();
  });
});
