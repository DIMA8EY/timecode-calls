import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "./store.js";
import { planById, planPeriodQuote } from "./plans.js";
import { UserError } from "./errors.js";
import { fetchRetry } from "./retry.js";
import type { User } from "./store.js";

// Load only non-secret legal publication settings and the fail-closed checkout switch.
// Production keeps provider credentials in its process environment; they are never read from here.
const legalConfigKeys = new Set(["LEGAL_OFFER_VERSION","LEGAL_TARIFF_VERSION","LEGAL_DPA_VERSION","LEGAL_OFFER_URL","LEGAL_TARIFF_URL","LEGAL_DPA_URL","CHECKOUT_ENABLED"]);
if (process.env.SKIP_DOTENV !== "1") {
  try {
    const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env");
    for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match || !legalConfigKeys.has(match[1]!)) continue;
      const value = match[2]!.replace(/^(['"])(.*)\1$/, "$2");
      process.env[match[1]!] = value;
    }
  } catch { /* Missing optional config keeps checkout fail-closed. */ }
}

/* Оплата через ЮKassa. Ключи в engine/.env: YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY. Без них оплата выключена, тарифы включает админ вручную. */
const API = () => (process.env.YOOKASSA_API || "https://api.yookassa.ru/v3").replace(/\/+$/, "");
export const billingConfigured = () => !!(process.env.YOOKASSA_SHOP_ID && process.env.YOOKASSA_SECRET_KEY);
/** Fail-closed switch: new customer checkouts stay closed until safe payment testing is approved. */
export const checkoutEnabled = () => process.env.CHECKOUT_ENABLED === "1" && billingConfigured();
export const legalVersions = () => {
  const offer=process.env.LEGAL_OFFER_VERSION,tariff=process.env.LEGAL_TARIFF_VERSION,dpa=process.env.LEGAL_DPA_VERSION;
  if(!offer||!tariff||!dpa||!process.env.LEGAL_OFFER_URL||!process.env.LEGAL_TARIFF_URL||!process.env.LEGAL_DPA_URL) return null;
  return {offer,tariff,dpa,urls:{offer:process.env.LEGAL_OFFER_URL,tariff:process.env.LEGAL_TARIFF_URL,dpa:process.env.LEGAL_DPA_URL}};
};

type YkPayment = {
  id: string; status: string; paid?: boolean; amount?: { value?: string; currency?: string };
  test?: boolean;
  confirmation?: { confirmation_url?: string }; metadata?: Record<string, string>; payment_id?:string;
};

async function yk(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey?:string, test=false): Promise<YkPayment> {
  const shop=test?process.env.YOOKASSA_TEST_SHOP_ID:process.env.YOOKASSA_SHOP_ID;
  const secret=test?process.env.YOOKASSA_TEST_SECRET_KEY:process.env.YOOKASSA_SECRET_KEY;
  if (!shop || !secret) throw new UserError("Магазин ЮKassa не настроен");
  const auth = Buffer.from(`${shop}:${secret}`).toString("base64");
  const headers: Record<string, string> = { Authorization: `Basic ${auth}`, "Content-Type": "application/json" };
  if (method === "POST") headers["Idempotence-Key"] = idempotencyKey || crypto.randomUUID();
  const res = await fetchRetry(API() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { timeoutMs: 20000, retries: method === "GET" ? 2 : 0 });
  const data = (await res.json().catch(() => ({}))) as YkPayment;
  if (!res.ok) { console.error("yookassa", res.status, data); throw new Error("ЮKassa: код " + res.status); }
  return data;
}

const rub = (n: number) => n.toFixed(2);

export function planView(companyId: number) {
  const cp = store.companyPlan(companyId), q = store.quota(companyId), trainer = store.trainerQuota(companyId);
  return {
    id: cp.plan?.id ?? null, name: cp.plan?.name ?? "Пробный", until: cp.plan ? cp.until : null,
    access: store.companyAccess(companyId),
    limit: q.limit, used: q.used, left: Math.max(0, q.left), trial: q.trial, managers: store.managerLimit(companyId),
    trainerLimit: trainer.limit, trainerUsed: trainer.used, trainerLeft: trainer.left, trainerActive: trainer.active, trainerPeriodEnd: trainer.periodEnd,
  };
}

/** Создаёт платёж и возвращает ссылку на страницу оплаты. Цена берётся с сервера. */
export async function createCheckout(user: User, planId: string, returnUrl: string, acceptance?:{accepted:boolean;offer:string;tariff:string;dpa:string}, periods = 1): Promise<{ id: string; url: string }> {
  if (process.env.CHECKOUT_ENABLED !== "1") throw new UserError("Онлайн-оплата временно закрыта до проверки безопасного платёжного сценария");
  if (!billingConfigured()) throw new UserError("Онлайн-оплата пока не подключена. Напишите нам, выставим счёт.");
  if (user.role !== "owner" && user.role !== "rop") throw new UserError("Оплатить тариф может владелец или руководитель компании");
  const plan = planById(planId);
  if (!plan) throw new UserError("Неизвестный тариф");
  const quote = planPeriodQuote(plan, Number(periods));
  const termLabel = quote.months === 1 ? "30 дней" : `${quote.months} месяцев`;
  const legal=legalVersions();
  if(!legal) throw new UserError("Оплата по новой оферте пока не открыта");
  if(!acceptance?.accepted||acceptance.offer!==legal.offer||acceptance.tariff!==legal.tariff||acceptance.dpa!==legal.dpa) throw new UserError("Примите действующие редакции оферты, тарифа и поручения на обработку данных");
  const orderId=crypto.randomUUID();
  const body: Record<string, unknown> = {
    amount: { value: rub(quote.total), currency: "RUB" },
    capture: true,
    confirmation: { type: "redirect", return_url: returnUrl },
    description: `Таймкод, тариф «${plan.name}», ${termLabel}${quote.discountPercent ? `, скидка ${quote.discountPercent}%` : ""}`.slice(0, 128),
    metadata: { company_id: String(user.company_id), plan: plan.id, order_id:orderId, periods: String(quote.months), discount_percent: String(quote.discountPercent) },
  };
  // 54-ФЗ: если в магазине включены чеки, ЮKassa требует состав чека и почту покупателя.
  if (process.env.YOOKASSA_RECEIPT === "1") {
    body.receipt = {
      customer: { email: user.email },
      items: [{
        description: `Таймкод, тариф «${plan.name}», ${termLabel}`.slice(0, 128), quantity: "1.00", amount: { value: rub(quote.total), currency: "RUB" },
        vat_code: Number(process.env.YOOKASSA_VAT_CODE || 1), payment_mode: "full_payment", payment_subject: "service",
      }],
    };
  }
  const test = store.isAdmin(user) && !!process.env.YOOKASSA_TEST_SHOP_ID && !!process.env.YOOKASSA_TEST_SECRET_KEY;
  if (test) {
    const shop=await yk("GET","/me",undefined,undefined,true);
    if (shop.test !== true) throw new UserError("ЮKassa не подтвердила тестовый магазин");
  }
  const p = await yk("POST", "/payments", body, undefined, test);
  if (test && p.test !== true) throw new Error("ЮKassa не подтвердила тестовый платёж");
  const url = p.confirmation?.confirmation_url;
  if (!p.id || !url) throw new Error("ЮKassa не вернула ссылку на оплату");
  try { if (new URL(url).protocol !== "https:") throw new Error(); }
  catch { throw new Error("ЮKassa вернула некорректную ссылку на оплату"); }
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const at=Date.now();
    store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created, confirmation_url,order_id,periods,is_test) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?,?)").run(p.id, user.company_id, plan.id, quote.total, at, url, orderId, quote.months,Number(test));
    store.db.prepare("INSERT INTO offer_acceptances(company_id,user_id,order_id,payment_id,offer_version,tariff_version,dpa_version,plan,price,minutes,trainer_minutes,managers,accepted_at,periods) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(user.company_id,user.id,orderId,p.id,legal.offer,legal.tariff,legal.dpa,plan.id,quote.total,plan.minutes,plan.trainerMinutes,plan.managers,at,quote.months);
    store.db.exec("COMMIT");
  } catch(e) {store.db.exec("ROLLBACK");throw e;}
  return { id: p.id, url };
}

type Row = { id: string; company_id: number; plan: string; amount: number; status: string; periods: number; is_test?:number };

/** Сверяет платёж с ЮKassa и включает тариф. Тело вебхука не доверяется: статус всегда берётся из API. */
export async function syncPayment(id: string): Promise<string> {
  const row = store.db.prepare("SELECT id, company_id, plan, amount, status, periods,is_test FROM payments WHERE id = ?").get(id) as Row | undefined;
  if (!row) return "unknown";
  if (row.status === "paid" || row.status === "canceled") return row.status;
  const p = await yk("GET", "/payments/" + encodeURIComponent(id),undefined,undefined,!!row.is_test);
  if (!!p.test !== !!row.is_test) throw new Error("Режим платежа ЮKassa не совпадает");
  const confirmationUrl = p.confirmation?.confirmation_url;
  if (p.status === "pending" && confirmationUrl && /^https:\/\//i.test(confirmationUrl))
    store.db.prepare("UPDATE payments SET confirmation_url=? WHERE id=? AND status='pending'").run(confirmationUrl, id);
  if (p.status === "succeeded" && p.paid) {
    const sum = Math.round(Number(p.amount?.value) * 100), want = row.amount * 100;
    if (p.amount?.currency !== "RUB" || sum !== want) {
      console.error("yookassa: сумма платежа не совпала", id, p.amount);
      store.db.prepare("UPDATE payments SET status = 'mismatch' WHERE id = ?").run(id);
      return "mismatch";
    }
    store.db.exec("BEGIN IMMEDIATE");
    try {
      // Повторный вебхук не должен продлить тариф второй раз.
      const r = store.db.prepare("UPDATE payments SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending'").run(Date.now(), id);
      if (Number(r.changes) > 0 && !row.is_test) {
        store.activatePlan(row.company_id, row.plan, row.periods || 1, row.id);
        store.recordPartnerCommission(row.company_id, row.id, row.amount);
        store.recordAnalyticsEvent(null, "payment", undefined, row.company_id);
      }
      store.db.exec("COMMIT");
    } catch (e) { store.db.exec("ROLLBACK"); throw e; }
    return "paid";
  }
  if (p.status === "canceled") {
    store.db.prepare("UPDATE payments SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(id);
    return "canceled";
  }
  return "pending";
}

/** Для локальной работы без публичного адреса: вебхук не дойдёт, поэтому незавершённые платежи проверяются по возврату покупателя. */
export async function syncPending(companyId: number): Promise<void> {
  if (!billingConfigured()) return;
  const rows = store.db.prepare("SELECT id FROM payments WHERE company_id = ? AND status = 'pending' AND created > ?").all(companyId, Date.now() - 24 * 3600 * 1000) as { id: string }[];
  for (const r of rows) { try { await syncPayment(r.id); } catch (e) { console.error("syncPayment", r.id, e); } }
}

export async function handleWebhook(body: unknown): Promise<void> {
  const event=(body as {event?:unknown})?.event;
  const id = (body as { object?: { id?: unknown } })?.object?.id;
  if (typeof id !== "string" || !id) return;
  if(event==="refund.succeeded"||event==="refund.canceled") { await syncRefundByProvider(id); return; }
  if(event!=null&&event!=="payment.succeeded"&&event!=="payment.canceled"&&event!=="payment.waiting_for_capture") return;
  await syncPayment(id);
}

export function prepareRefund(actor:User,paymentId:string,kopecks:number,reason:string) {
  if(!store.isAdmin(actor)) throw new UserError("Нет доступа");
  if(!Number.isSafeInteger(kopecks)||kopecks<100||!reason.trim()) throw new UserError("Укажите сумму возврата от 1 ₽ и основание");
  const payment=store.db.prepare("SELECT amount,status FROM payments WHERE id=?").get(paymentId) as {amount:number;status:string}|undefined;
  if(!payment||payment.status!=="paid") throw new UserError("Нужен подтверждённый платёж");
  store.db.exec("BEGIN IMMEDIATE");
  try{
    const reserved=Number((store.db.prepare("SELECT COALESCE(SUM(amount_kopecks),0) AS v FROM payment_refunds WHERE payment_id=? AND status <> 'canceled'").get(paymentId) as {v:number}).v);
    if(reserved+kopecks>payment.amount*100) throw new UserError("Сумма превышает остаток платежа");
    const key=crypto.randomUUID();
    const result=store.db.prepare("INSERT INTO payment_refunds(payment_id,amount_kopecks,request_key,status,requested_by,reason,created) VALUES(?,?,?,'prepared',?,?,?)").run(paymentId,kopecks,key,actor.id,reason.trim().slice(0,500),Date.now());
    store.db.exec("COMMIT");
    return {id:Number(result.lastInsertRowid),paymentId,amount:kopecks/100,status:"prepared"};
  }catch(e){store.db.exec("ROLLBACK");throw e;}
}

/** Execute only after a separate operator confirmation. Same stored idempotency key is reused after uncertainty. */
export async function executeRefund(actor:User,id:number,confirmed:boolean) {
  if(!store.isAdmin(actor)||!confirmed) throw new UserError("Требуется отдельное подтверждение возврата");
  if(!billingConfigured()) throw new UserError("ЮKassa не настроена");
  const r=store.db.prepare("SELECT payment_id,amount_kopecks,request_key,provider_id,status FROM payment_refunds WHERE id=?").get(id) as {payment_id:string;amount_kopecks:number;request_key:string;provider_id:string|null;status:string}|undefined;
  if(!r||r.status==='canceled') throw new UserError("Запрос возврата не найден или отменён");
  if(r.status==='succeeded') return {id,status:r.status,providerId:r.provider_id};
  if(!r.provider_id){
    const p=await yk("POST","/refunds",{payment_id:r.payment_id,amount:{value:(r.amount_kopecks/100).toFixed(2),currency:"RUB"}},r.request_key);
    if(!p.id||p.payment_id!==r.payment_id||p.amount?.currency!=="RUB"||Math.round(Number(p.amount?.value)*100)!==r.amount_kopecks) throw new Error("ЮKassa вернула несовпадающий возврат; проверьте вручную");
    store.db.prepare("UPDATE payment_refunds SET provider_id=?,status='submitted' WHERE id=? AND status='prepared'").run(p.id,id);
  }
  return syncRefund(id);
}

export async function syncRefund(id:number) {
  const r=store.db.prepare("SELECT payment_id,amount_kopecks,provider_id,status FROM payment_refunds WHERE id=?").get(id) as {payment_id:string;amount_kopecks:number;provider_id:string|null;status:string}|undefined;
  if(!r||!r.provider_id) throw new UserError("Возврат ещё не отправлен в ЮKassa");
  if(r.status==='succeeded'||r.status==='canceled') return {id,status:r.status,providerId:r.provider_id};
  const p=await yk("GET","/refunds/"+encodeURIComponent(r.provider_id));
  if(p.id!==r.provider_id||p.payment_id!==r.payment_id||p.amount?.currency!=="RUB"||Math.round(Number(p.amount?.value)*100)!==r.amount_kopecks) throw new Error("Несовпадение данных возврата ЮKassa");
  if(p.status==='succeeded') store.applyConfirmedRefund(id,p.id);
  else if(p.status==='canceled') store.db.prepare("UPDATE payment_refunds SET status='canceled',confirmed_at=? WHERE id=? AND status IN ('submitted','pending')").run(Date.now(),id);
  else store.db.prepare("UPDATE payment_refunds SET status='pending' WHERE id=? AND status='submitted'").run(id);
  return {id,status:p.status,providerId:p.id};
}

export async function syncRefundByProvider(providerId:string) {
  const row=store.db.prepare("SELECT id FROM payment_refunds WHERE provider_id=?").get(providerId) as {id:number}|undefined;
  if(row) await syncRefund(row.id);
}

export function listRefunds() {
  return store.db.prepare("SELECT id,payment_id,amount_kopecks,status,reason,created,confirmed_at,provider_id FROM payment_refunds ORDER BY created DESC LIMIT 200").all();
}

export function listPayments(companyId: number) {
  return store.db.prepare("SELECT id, plan, amount, status, created, paid_at,is_test FROM payments WHERE company_id = ? ORDER BY created DESC LIMIT 20").all(companyId);
}

export function listRefundablePayments(companyId:number) {
  return store.db.prepare("SELECT id,plan,amount,created,paid_at FROM payments WHERE company_id=? AND status='paid' AND is_test=0 ORDER BY paid_at DESC,created DESC LIMIT 100").all(companyId);
}

/** Текущий незавершённый платёж для уведомления владельца компании. */
export function pendingPayment(companyId: number) {
  const row = store.db.prepare("SELECT id, plan, amount, created, confirmation_url AS confirmationUrl FROM payments WHERE company_id=? AND status='pending' ORDER BY created DESC LIMIT 1")
    .get(companyId) as {id:string;plan:string;amount:number;created:number;confirmationUrl:string|null}|undefined;
  if (!row) return null;
  const confirmationUrl = row.confirmationUrl && /^https:\/\//i.test(row.confirmationUrl) ? row.confirmationUrl : null;
  return { ...row, planName: planById(row.plan)?.name ?? row.plan, confirmationUrl };
}
