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
      .run("test-payment-pending-url", user.company_id, "start", 30000, Date.now());
    const url = "https://yoomoney.ru/checkout/payments/v2/contract?orderId=test-payment-pending-url";
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-pending-url", status: "pending", confirmation: { confirmation_url: url } }), { status: 200 })) as typeof fetch;
    expect(await billing.syncPayment("test-payment-pending-url")).toBe("pending");
    expect(billing.pendingPayment(user.company_id)?.confirmationUrl).toBe(url);
  });

  it("вебхук перепроверяет платёж у API и повторная доставка активирует тариф один раз", async () => {
    const user = await store.registerCompany("Оплата", "Тест", "billing@test.ru", "password123");
    store.db.prepare("INSERT INTO payments (id, company_id, plan, amount, status, created) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run("test-payment-1", user.company_id, "start", 30000, Date.now());
    let apiCalls = 0;
    globalThis.fetch = (async () => {
      apiCalls++;
      return new Response(JSON.stringify({ id: "test-payment-1", status: "succeeded", paid: true, amount: { value: "30000.00", currency: "RUB" } }), { status: 200 });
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
      .run("test-payment-2", user.company_id, "start", 30000, Date.now());
    globalThis.fetch = (async () => new Response(JSON.stringify({ id: "test-payment-2", status: "succeeded", paid: true, amount: { value: "1.00", currency: "RUB" } }), { status: 200 })) as typeof fetch;
    await billing.handleWebhook({ object: { id: "test-payment-2" } });
    expect(store.db.prepare("SELECT status FROM payments WHERE id = ?").get("test-payment-2")).toEqual({ status: "mismatch" });
    expect(store.companyPlan(user.company_id).plan).toBeNull();
  });
});
