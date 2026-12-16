import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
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
  process.env.CHECKOUT_ENABLED = "1";
  process.env.LEGAL_OFFER_VERSION = "test-offer";
  process.env.LEGAL_TARIFF_VERSION = "test-tariff";
  process.env.LEGAL_DPA_VERSION = "test-dpa";
  process.env.LEGAL_OFFER_URL = "/offer.html";
  process.env.LEGAL_TARIFF_URL = "/tariffs.html";
  process.env.LEGAL_DPA_URL = "/dpa.html";
  store = await import("../src/store.js");
  billing = await import("../src/billing.js");
});
afterEach(() => { globalThis.fetch = oldFetch; process.env.CHECKOUT_ENABLED = "1"; vi.useRealTimers(); });

describe("платёж ЮKassa", () => {
  it("не создаёт checkout, когда production gate закрыт", async () => {
    const user=await store.registerCompany("Checkout locked","Тест","checkout-locked@test.ru","password123");
    const before=Number((store.db.prepare("SELECT COUNT(*) AS n FROM payments").get() as {n:number}).n);
    const fetchMock=vi.fn(); globalThis.fetch=fetchMock as unknown as typeof fetch;
    process.env.CHECKOUT_ENABLED="0";
    await expect(billing.createCheckout(user,"start","https://timecode.example/app/?paid=1",{accepted:true,offer:"test-offer",tariff:"test-tariff",dpa:"test-dpa"})).rejects.toThrow("закрыта до проверки");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Number((store.db.prepare("SELECT COUNT(*) AS n FROM payments").get() as {n:number}).n)).toBe(before);
  });

  it("сохраняет старые условия до акцепта версии 6.4 и журналирует переход", async()=>{
    store.addPartnerApplication({name:"Старый партнёр",email:"legacy-partner@test.ru",telegram:"@legacy",company:"",partnerType:"Самозанятый",inn:"500100732259",note:"",agreementVersion:"4.0",consentVersion:"2.0"});
    const application=store.db.prepare("SELECT id FROM partner_applications WHERE email='legacy-partner@test.ru'").get() as {id:number};
    store.setPartnerApplicationStatus(application.id,"approved");
    const partner=store.db.prepare("SELECT id,code FROM partners WHERE application_id=?").get(application.id) as {id:number;code:string};
    const company=await store.registerCompany("Legacy client","Test","legacy-client@test.ru","password123");
    store.db.prepare("INSERT INTO company_referrals(company_id,partner_id,code,created) VALUES(?,?,?,?)").run(company.company_id,partner.id,partner.code,Date.now());
    expect(store.recordPartnerCommission(company.company_id,"legacy-first",10000)).toBe(true);
    expect(store.recordPartnerCommission(company.company_id,"legacy-renewal",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id='legacy-renewal'").get()).toEqual({rate:5});
    expect(store.acceptPartnerAgreementFor(partner.id,"4.0")).toBe(false);
    expect(store.acceptPartnerAgreementFor(partner.id,"6.4")).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM partner_agreement_acceptances WHERE partner_id=? AND version='6.4'").get(partner.id)).toEqual({n:1});
    expect(store.recordPartnerCommission(company.company_id,"legacy-after-accept",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id='legacy-after-accept'").get()).toEqual({rate:20});
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id='legacy-renewal'").get()).toEqual({rate:5});
  });
  it("применяет матрицу 20/25/30 и 10/7/5 к повторным оплатам без годового лимита и прекращает новые начисления при отключении партнёра", async()=>{
    const make=(email:string,invitedByCode?:string)=>{
      store.addPartnerApplication({name:"Партнёр",email,telegram:"@matrix",company:"",partnerType:"Самозанятый",inn:"500100732259",note:"",agreementVersion:"5.0",consentVersion:"2.0",invitedByCode});
      const application=store.db.prepare("SELECT id FROM partner_applications WHERE email=?").get(email) as {id:number};
      store.setPartnerApplicationStatus(application.id,"approved");
      return store.db.prepare("SELECT id,code FROM partners WHERE application_id=?").get(application.id) as {id:number;code:string};
    };
    const parent=make("matrix-parent@test.ru"),child=make("matrix-child@test.ru",parent.code);
    const company=await store.registerCompany("Matrix client","Test","matrix-client@test.ru","password123");
    store.db.prepare("INSERT INTO company_referrals(company_id,partner_id,code,created) VALUES(?,?,?,?)").run(company.company_id,child.id,child.code,Date.now());
    const firstAt=Date.UTC(2024,0,1);vi.useFakeTimers();vi.setSystemTime(firstAt);
    const pay=(id:string,amount:number)=>store.recordPartnerCommission(company.company_id,id,amount);
    expect(pay("matrix-first",30000)).toBe(true);
    expect(pay("matrix-second",30000)).toBe(true);
    vi.setSystemTime(Date.UTC(2026,0,2));
    expect(pay("matrix-third",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id IN ('matrix-first','matrix-second','matrix-third') ORDER BY id").all()).toEqual([{rate:20},{rate:25},{rate:30}]);
    expect(store.db.prepare("SELECT amount FROM subpartner_commissions WHERE parent_partner_id=? ORDER BY id").all(parent.id)).toEqual([{amount:3000},{amount:2100},{amount:500}]);
    store.db.prepare("UPDATE partners SET status='disabled' WHERE id=?").run(parent.id);
    expect(pay("matrix-fourth",10000)).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM subpartner_commissions WHERE parent_partner_id=?").get(parent.id)).toEqual({n:3});
    store.db.prepare("UPDATE partners SET status='disabled' WHERE id=?").run(child.id);
    expect(pay("matrix-fifth",10000)).toBe(false);
  });
  it("начисляет пригласившему 10% дополнительно и корректирует обе комиссии только после подтверждения частичного возврата ЮKassa", async()=>{
    const makePartner=(email:string,invitedByCode?:string)=>{
      store.addPartnerApplication({name:"Партнёр",email,telegram:"@partner",company:"",partnerType:"Самозанятый",inn:"500100732259",note:"",agreementVersion:"5.0",consentVersion:"2.0",invitedByCode});
      const id=(store.db.prepare("SELECT id FROM partner_applications WHERE email=?").get(email) as {id:number}).id;
      store.setPartnerApplicationStatus(id,"approved");
      return store.db.prepare("SELECT id,code FROM partners WHERE application_id=?").get(id) as {id:number;code:string};
    };
    const parent=makePartner("refund-parent@test.ru"),child=makePartner("refund-child@test.ru",parent.code);
    const company=await store.registerCompany("Refund client","Test","refund-client@test.ru","password123");
    store.db.prepare("INSERT INTO company_referrals(company_id,partner_id,code,created) VALUES(?,?,?,?)").run(company.company_id,child.id,child.code,Date.now());
    store.db.prepare("INSERT INTO payments(id,company_id,plan,amount,status,created,paid_at) VALUES(?,?,?,?,'paid',?,?)").run("refund-payment",company.company_id,"start",30000,Date.now(),Date.now());
    expect(store.recordPartnerCommission(company.company_id,"refund-payment",30000)).toBe(true);
    expect(store.recordPartnerCommission(company.company_id,"refund-payment",30000)).toBe(true);
    expect(store.partnerDashboardFor(child.id)?.stats.available).toBe(6000);
    expect(store.partnerDashboardFor(parent.id)?.stats.available).toBe(3000);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM subpartner_commissions WHERE parent_partner_id=?").get(parent.id)).toEqual({n:1});
    const admin=await store.registerCompany("Admin","Admin","dimasu2008@mail.ru","password123");
    store.confirmEmail(store.createEmailToken(admin.id));
    const prepared=billing.prepareRefund(admin,"refund-payment",1000000,"Частичный отказ");
    expect(prepared.status).toBe("prepared");
    expect(()=>billing.prepareRefund(admin,"refund-payment",2100000,"Дублирование")).toThrow();
    expect(store.partnerDashboardFor(child.id)?.stats.available).toBe(6000);
    let postCount=0,getCount=0;
    globalThis.fetch=(async(input)=>{
      const url=String(input);
      if(url.endsWith("/refunds")){postCount++;return new Response(JSON.stringify({id:"refund-provider-1",payment_id:"refund-payment",status:"pending",amount:{value:"10000.00",currency:"RUB"}}),{status:200});}
      if(url.endsWith("/refunds/refund-provider-1")){getCount++;return new Response(JSON.stringify({id:"refund-provider-1",payment_id:"refund-payment",status:getCount===1?"pending":"succeeded",amount:{value:"10000.00",currency:"RUB"}}),{status:200});}
      throw Error(url);
    }) as typeof fetch;
    expect((await billing.executeRefund(admin,prepared.id,true)).status).toBe("pending");
    expect(store.partnerDashboardFor(child.id)?.stats.available).toBe(6000);
    expect((await billing.syncRefund(prepared.id)).status).toBe("succeeded");
    expect((await billing.syncRefund(prepared.id)).status).toBe("succeeded");
    expect(postCount).toBe(1);
    expect(store.partnerDashboardFor(child.id)?.stats.available).toBe(4000);
    expect(store.partnerDashboardFor(parent.id)?.stats.available).toBe(2000);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM commission_events WHERE refund_id='refund-provider-1'").get()).toEqual({n:2});
    for (const partner of [child,parent]) store.recordNpdCheck(partner.id,"2026-12-16",true);
    const childRequest=store.createPartnerPayoutRequestFor(child.id),parentRequest=store.createPartnerPayoutRequestFor(parent.id);
    expect(childRequest.request.amount).toBe(4000);
    expect(parentRequest.request.amount).toBe(2000);
  });
  it("проводит тестовую партнёрскую атрибуцию, начисляет 20% ровно один раз и обрабатывает запрос выплаты идемпотентно", async () => {
    store.addPartnerApplication({ name:"Партнёр тест", email:"partner-flow@test.ru", telegram:"@flow_test", company:"", partnerType:"Самозанятый", inn:"500100732259", note:"", agreementVersion:"5.0", consentVersion:"2.0" });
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
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({sales:29990,accrued:5998,available:5998,tierRate:20,nextTierAt:30000});

    const partnerId = (store.db.prepare("SELECT id FROM partners WHERE code=?").get(partner.code) as {id:number}).id;
    expect(()=>store.createPartnerPayoutRequest(partner.code)).toThrow("Подтвердите действующий статус НПД");
    store.recordNpdCheck(partnerId,"2026-12-16",true);
    const request1=store.createPartnerPayoutRequest(partner.code), request2=store.createPartnerPayoutRequest(partner.code);
    expect(request1).toMatchObject({created:true,request:{amount:5998,status:"pending"}});
    expect(request2).toMatchObject({created:false,request:{id:request1.request.id,amount:5998}});
    expect(store.db.prepare("SELECT status FROM partner_commissions WHERE payment_id=?").get("partner-flow-payment")).toEqual({status:"requested"});
    expect(store.setPartnerPayoutRequestStatus(request1.request.id,"paid","test-bank-reference")).toBe(false);
    expect(store.approvePartnerPayoutRequest(request1.request.id,"test-documents-ref")).toBe(true);
    expect(store.setPartnerPayoutRequestStatus(request1.request.id,"paid","test-bank-reference")).toBe(true);
    expect(store.setPartnerPayoutRequestStatus(request1.request.id,"paid","test-bank-reference")).toBe(false);
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({paid:5998,available:0,requested:0});
    expect(store.partnerDashboard(partner.code)?.pendingPayoutRequest).toBeNull();

    const addSale = async (email: string, amount: number, paymentId: string) => {
      const company = await store.registerCompany("Тестовый клиент", "Тест", email, "password123");
      store.db.prepare("INSERT INTO company_referrals(company_id,partner_id,code,created) VALUES(?,?,?,?)").run(company.company_id, Number((store.db.prepare("SELECT id FROM partners WHERE code=?").get(partner.code) as {id:number}).id), partner.code, Date.now());
      return store.recordPartnerCommission(company.company_id, paymentId, amount);
    };
    expect(await addSale("tier-30k@test.ru",10,"tier-30k")).toBe(true);
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({sales:30000,tierRate:25,nextTierAt:60000});
    expect(await addSale("tier-mid@test.ru",1,"tier-mid")).toBe(true);
    expect(await addSale("tier-60k@test.ru",29999,"tier-60k")).toBe(true);
    expect(store.partnerDashboard(partner.code)?.stats).toMatchObject({sales:60000,tierRate:30,nextTierAt:null});
    expect(await addSale("tier-gold@test.ru",1,"tier-gold")).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id=?").get("tier-gold")).toEqual({rate:30});
  });

  it("активирует кабинет ООО без ИНН, но блокирует запрос и сбрасывает одобрение при смене ИНН", () => {
    const {applicationId,code} = store.addPartnerApplication({name:"ООО Тест",email:"org-payout@test.ru",telegram:"@org_payout",company:"ООО Тест",partnerType:"ООО",inn:"",note:"",agreementVersion:"6.4",consentVersion:"3.0"});
    const partner = store.db.prepare("SELECT id,status FROM partners WHERE application_id=?").get(applicationId) as {id:number;status:string};
    expect(partner.status).toBe("active");
    expect(code).toBeTruthy();
    expect(store.createPartnerLoginToken("org-payout@test.ru")).toBeTruthy();
    expect(()=>store.createPartnerPayoutRequestFor(partner.id)).toThrow("Добавьте ИНН");
    const {lastInsertRowid} = store.db.prepare("INSERT INTO partner_payout_requests(partner_id,amount,created,status) VALUES(?,?,?,'pending')").run(partner.id,5000,Date.now());
    const requestId = Number(lastInsertRowid);
    expect(store.approvePartnerPayoutRequest(requestId,"test-doc-ref")).toBe(false);
    store.savePartnerBusinessInn(partner.id,"7700000001");
    expect(store.partnerDashboardFor(partner.id)?.payoutBlockReason).toBeNull();
    expect(store.approvePartnerPayoutRequest(requestId,"test-doc-ref")).toBe(true);
    store.savePartnerBusinessInn(partner.id,"7700000002");
    expect(store.db.prepare("SELECT approved_at,documents_ref FROM partner_payout_requests WHERE id=?").get(requestId)).toEqual({approved_at:null,documents_ref:null});
    expect(store.setPartnerPayoutRequestStatus(requestId,"paid","test-bank-ref")).toBe(false);
  });

  it("начисляет комиссию по уровню за продление и после годовщины", async () => {
    store.addPartnerApplication({ name:"Партнёр годовщина", email:"partner-anniversary@test.ru", telegram:"@anniversary", company:"", partnerType:"Самозанятый", inn:"500100732259", note:"", agreementVersion:"5.0", consentVersion:"2.0" });
    const app = store.db.prepare("SELECT id FROM partner_applications WHERE email=?").get("partner-anniversary@test.ru") as {id:number};
    store.setPartnerApplicationStatus(app.id,"approved");
    const partner = store.db.prepare("SELECT id,code FROM partners WHERE application_id=?").get(app.id) as {id:number;code:string};
    const client = await store.registerCompany("Годовщина", "Тест", "anniversary-client@test.ru", "password123");
    store.db.prepare("INSERT INTO company_referrals(company_id,partner_id,code,created) VALUES(?,?,?,?)").run(client.company_id,partner.id,partner.code,Date.now());

    const firstAt = Date.UTC(2024,1,29,12,30,0);
    vi.useFakeTimers();
    vi.setSystemTime(firstAt + 5 * 86400000);
    store.db.prepare("INSERT INTO payments(id,company_id,plan,amount,status,created,paid_at) VALUES(?,?,?,?,'paid',?,?)")
      .run("anniversary-first",client.company_id,"start",10000,firstAt-1000,firstAt);
    expect(store.recordPartnerCommission(client.company_id,"anniversary-first",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id=?").get("anniversary-first")).toEqual({rate:20});

    vi.setSystemTime(Date.UTC(2025,1,28,12,29,59));
    expect(store.recordPartnerCommission(client.company_id,"anniversary-last-second",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id=?").get("anniversary-last-second")).toEqual({rate:20});

    vi.setSystemTime(Date.UTC(2025,1,28,12,30,0));
    expect(store.recordPartnerCommission(client.company_id,"anniversary-expired",10000)).toBe(true);
    expect(store.db.prepare("SELECT rate FROM partner_commissions WHERE payment_id=?").get("anniversary-expired")).toEqual({rate:20});
  });

  it("сохраняет URL checkout для продолжения оплаты", async () => {
    const owner = await store.registerCompany("Checkout", "Тест", "checkout@test.ru", "password123");
    const user = await store.addUser(owner.company_id, "Руководитель", "checkout-rop@test.ru", "rop", "password123");
    const url = "https://yoomoney.ru/checkout/payments/v2/contract?orderId=test-payment-resume";
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-resume", status: "pending", confirmation: { confirmation_url: url } }), { status: 200 })) as typeof fetch;
    await expect(billing.createCheckout(user, "start", "https://timecode.example/app/?paid=1")).rejects.toThrow("Примите действующие редакции");
    const result = await billing.createCheckout(user, "start", "https://timecode.example/app/?paid=1",{accepted:true,offer:"test-offer",tariff:"test-tariff",dpa:"test-dpa"});
    expect(result.url).toBe(url);
    expect(store.db.prepare("SELECT offer_version,tariff_version,dpa_version,company_id,user_id,order_id,payment_id,price,minutes,managers FROM offer_acceptances WHERE payment_id=?").get(result.id)).toMatchObject({offer_version:"test-offer",tariff_version:"test-tariff",dpa_version:"test-dpa",company_id:owner.company_id,user_id:user.id,payment_id:result.id,price:29990,minutes:6000,managers:10});
    expect(store.db.prepare("SELECT confirmation_url FROM payments WHERE id=?").get(result.id)).toEqual({ confirmation_url: url });
    expect(billing.pendingPayment(owner.company_id)).toMatchObject({ id: result.id, planName: "Старт", confirmationUrl: url });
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
