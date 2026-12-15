import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("удаление из админки", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-admin-delete-"));
  let store: typeof import("../src/store.js");
  beforeAll(async () => {
    process.env.DATA_DIR = path.join(root, "data");
    process.env.DELETION_LEDGER_PATH = path.join(root, "ledger.jsonl");
    vi.resetModules();
    store = await import("../src/store.js");
  });
  afterAll(() => {
    store.db.close();
    delete process.env.DATA_DIR;
    delete process.env.DELETION_LEDGER_PATH;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function application(email: string) {
    return store.addPartnerApplication({
      name: "Тест Партнёр", email, telegram: "@test_partner", company: "",
      partnerType: "Самозанятый", inn: "", note: "", agreementVersion: "4.0", consentVersion: "2.0"
    }).applicationId;
  }
  it("удаляет заявку и связанного партнёра", () => {
    const id = application("application@example.test");
    store.setPartnerApplicationStatus(id, "approved");
    expect(store.deletePartnerApplication(id)).toBe(true);
    expect(store.db.prepare("SELECT 1 FROM partner_applications WHERE id=?").get(id)).toBeUndefined();
    expect(store.db.prepare("SELECT 1 FROM partners WHERE application_id=?").get(id)).toBeUndefined();
    expect(store.deletePartnerApplication(id)).toBe(false);
  });
  it("удаляет партнёра и оставляет заявку для повторного одобрения", () => {
    const id = application("partner@example.test");
    store.setPartnerApplicationStatus(id, "approved");
    const partner = store.db.prepare("SELECT id FROM partners WHERE application_id=?").get(id) as { id: number };
    expect(store.deletePartner(partner.id)).toBe(true);
    expect(store.db.prepare("SELECT status FROM partner_applications WHERE id=?").get(id)).toEqual({ status: "pending" });
    expect(store.db.prepare("SELECT 1 FROM partners WHERE id=?").get(partner.id)).toBeUndefined();
  });
  it("удаляет компанию с пользователями и сохраняет другую компанию", async () => {
    const company = await store.registerCompany("Удаляемая", "Тест", "delete-company@example.test", "password-123");
    const other = await store.registerCompany("Другая", "Тест", "keep-company@example.test", "password-123");
    expect(store.deleteCompany(company.company_id)).toBe(true);
    expect(store.db.prepare("SELECT 1 FROM users WHERE company_id=?").get(company.company_id)).toBeUndefined();
    expect(store.db.prepare("SELECT 1 FROM companies WHERE id=?").get(other.company_id)).toBeDefined();
  });
});
