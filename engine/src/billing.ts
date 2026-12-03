import crypto from "node:crypto";
import * as store from "./store.js";
import { planById } from "./plans.js";
import { UserError } from "./errors.js";
import { fetchRetry } from "./retry.js";
import type { User } from "./store.js";

/* Оплата через ЮKassa. Ключи в engine/.env: YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY. Без них оплата выключена, тарифы включает админ вручную. */
const API = () => (process.env.YOOKASSA_API || "https://api.yookassa.ru/v3").replace(/\/+$/, "");
export const billingConfigured = () => !!(process.env.YOOKASSA_SHOP_ID && process.env.YOOKASSA_SECRET_KEY);

type YkPayment = {
  id: string; status: string; paid?: boolean; amount?: { value?: string; currency?: string };
  confirmation?: { confirmation_url?: string }; metadata?: Record<string, string>;
};

async function yk(method: "GET" | "POST", path: string, body?: unknown): Promise<YkPayment> {
  const auth = Buffer.from(`${process.env.YOOKASSA_SHOP_ID}:${process.env.YOOKASSA_SECRET_KEY}`).toString("base64");
  const headers: Record<string, string> = { Authorization: `Basic ${auth}`, "Content-Type": "application/json" };
  if (method === "POST") headers["Idempotence-Key"] = crypto.randomUUID();
  const res = await fetchRetry(API() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { timeoutMs: 20000, retries: method === "GET" ? 2 : 0 });
  const data = (await res.json().catch(() => ({}))) as YkPayment;
  if (!res.ok) { console.error("yookassa", res.status, data); throw new Error("ЮKassa: код " + res.status); }
  return data;
}

const rub = (n: number) => n.toFixed(2);

export function planView(companyId: number) {
  const cp = store.companyPlan(companyId), q = store.quota(companyId);
  return {
    id: cp.plan?.id ?? null, name: cp.plan?.name ?? "Пробный", until: cp.plan ? cp.until : null,
    access: store.companyAccess(companyId),
    limit: q.limit, used: q.used, left: Math.max(0, q.left), trial: q.trial, managers: store.managerLimit(companyId),
  };
}

/** Создаёт платёж и возвращает ссылку на страницу оплаты. Цена берётся с сервера. */
export async function createCheckout(user: User, planId: string, returnUrl: string): Promise<{ id: string; url: string }> {
  if (!billingConfigured()) throw new UserError("Онлайн-оплата пока не подключена. Напишите нам, выставим счёт.");
  if (user.role !== "owner") throw new UserError("Оплачивает тариф владелец компании");
  const plan = planById(planId);
  if (!plan) throw new UserError("Неизвестный тариф");
  const body: Record<string, unknown> = {
    amount: { value: rub(plan.price), currency: "RUB" },
    capture: true,
    confirmation: { type: "redirect", return_url: returnUrl },
    description: `Таймкод, тариф «${plan.name}», 30 дней`.slice(0, 128),
    metadata: { company_id: String(user.company_id), plan: plan.id },
  };
  // 54-ФЗ: если в магазине включены чеки, ЮKassa требует состав чека и почту покупателя.
  if (process.env.YOOKASSA_RECEIPT === "1") {
    body.receipt = {
      customer: { email: user.email },
      items: [{
        description: `Таймкод, тариф «${plan.name}»`.slice(0, 128), quantity: "1.00", amount: { value: rub(plan.price), currency: "RUB" },
        vat_code: Number(process.env.YOOKASSA_VAT_CODE || 1), payment_mode: "full_payment", payment_subject: "service",
      }],
    };
  }
  const p = await yk("POST", "/payments", body);
  const url = p.confirmation?.confirmation_url;
  if (!p.id || !url) throw new Error("ЮKassa не вернула ссылку на оплату");
  try { if (new URL(url).protocol !== "https:") throw new Error(); }
  catch { throw new Error("ЮKassa вернула некорректную ссылку на оплату"); }
  store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created, confirmation_url) VALUES (?, ?, ?, ?, 'pending', ?, ?)").run(p.id, user.company_id, plan.id, plan.price, Date.now(), url);
  return { id: p.id, url };
}

type Row = { id: string; company_id: number; plan: string; amount: number; status: string };

/** Сверяет платёж с ЮKassa и включает тариф. Тело вебхука не доверяется: статус всегда берётся из API. */
export async function syncPayment(id: string): Promise<string> {
  const row = store.db.prepare("SELECT id, company_id, plan, amount, status FROM payments WHERE id = ?").get(id) as Row | undefined;
  if (!row) return "unknown";
  if (row.status === "paid" || row.status === "canceled") return row.status;
  const p = await yk("GET", "/payments/" + encodeURIComponent(id));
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
      if (Number(r.changes) > 0) {
        store.activatePlan(row.company_id, row.plan);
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
  const id = (body as { object?: { id?: unknown } })?.object?.id;
  if (typeof id !== "string" || !id) return;
  await syncPayment(id);
}

export function listPayments(companyId: number) {
  return store.db.prepare("SELECT id, plan, amount, status, created, paid_at FROM payments WHERE company_id = ? ORDER BY created DESC LIMIT 20").all(companyId);
}

/** Текущий незавершённый платёж для уведомления владельца компании. */
export function pendingPayment(companyId: number) {
  const row = store.db.prepare("SELECT id, plan, amount, created, confirmation_url AS confirmationUrl FROM payments WHERE company_id=? AND status='pending' ORDER BY created DESC LIMIT 1")
    .get(companyId) as {id:string;plan:string;amount:number;created:number;confirmationUrl:string|null}|undefined;
  if (!row) return null;
  const confirmationUrl = row.confirmationUrl && /^https:\/\//i.test(row.confirmationUrl) ? row.confirmationUrl : null;
  return { ...row, planName: planById(row.plan)?.name ?? row.plan, confirmationUrl };
}
