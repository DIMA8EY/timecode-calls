import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("установка приложения Bitrix24", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-bitrix-install-"));
  let store: typeof import("../src/store.js");
  let connectors: typeof import("../src/crm-connectors.js");
  let user: Awaited<ReturnType<typeof import("../src/store.js")["registerCompany"]>>;
  const priorFetch = globalThis.fetch;
  beforeAll(async () => {
    process.env.DATA_DIR = path.join(root, "data");
    process.env.INTEGRATION_ENCRYPTION_KEY = "test-integration-encryption-key-is-at-least-32-chars";
    process.env.BITRIX24_CLIENT_ID = "app.6b2118ac2451b8.29031219";
    process.env.BITRIX24_APP_CODE = "timecode.app1";
    process.env.BITRIX24_CLIENT_SECRET = "test-secret";
    vi.resetModules();
    store = await import("../src/store.js");
    connectors = await import("../src/crm-connectors.js");
    user = await store.registerCompany("Bitrix test", "Owner", "bitrix-install@example.test", "password-123");
    store.confirmEmail(store.createEmailToken(user.id));
  });
  afterAll(() => {
    globalThis.fetch = priorFetch;
    store.db.close();
    delete process.env.DATA_DIR;
    delete process.env.INTEGRATION_ENCRYPTION_KEY;
    delete process.env.BITRIX24_CLIENT_ID;
    delete process.env.BITRIX24_APP_CODE;
    delete process.env.BITRIX24_CLIENT_SECRET;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("проверяет install через app.info и связывает портал только одноразовым кодом", async () => {
    expect(await connectors.bitrixApplicationUrl(user.company_id)).toBeNull();
    expect(await connectors.bitrixApplicationUrl(user.company_id, "b24-test.bitrix24.ru")).toBe("https://b24-test.bitrix24.ru/marketplace/view/timecode.app1/");
    expect(await connectors.bitrixApplicationUrl(user.company_id, "https://evil.example/redirect")).toBeNull();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://oauth.bitrix24.tech/rest/app.info.json")) return new Response(JSON.stringify({ result: { client_id: "app.6b2118ac2451b8.29031219", install: { installed: true, member_id: "member-test-1" } } }), { status: 200 });
      if (url.startsWith("https://b24-test.bitrix24.ru/rest/app.info.json")) return new Response(JSON.stringify({ result: { ID: 42, CODE: "timecode.app1", INSTALLED: true } }), { status: 200 });
      if (url.includes("voximplant.statistic.get.json")) return new Response(JSON.stringify({ result: [] }), { status: 200 });
      throw new Error("unexpected network call");
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const previousCode = connectors.createBitrixPairCode(user).code;
    const { code } = connectors.createBitrixPairCode(user);
    const installation = { access_token: "access-token-test", refresh_token: "refresh-token-test", expires_in: 3600,
      scope: "telephony user_brief", domain: "b24-test.bitrix24.ru", client_endpoint: "https://b24-test.bitrix24.ru/rest/",
      member_id: "member-test-1", application_token: "application-token-test-12345" };
    await connectors.receiveBitrixInstallation(installation);
    const wizard = await connectors.bitrixInstallWizard({ event: "OnAppSettingsInstall", auth: installation }, "https://timecode-calls.ru");
    expect(wizard?.form.action).toBe("https://timecode-calls.ru/api/integrations/bitrix24/install/confirm");
    expect(wizard?.steps[0]?.fields[0]?.name).toBe("pair_code");
    await expect(connectors.confirmBitrixInstallation({ auth: installation, data: { pair_code: previousCode } })).rejects.toThrow("Код устарел или кабинет недоступен");
    const result = await connectors.confirmBitrixInstallation({ auth: installation, data: { pair_code: code } });
    expect(result).toMatchObject({ status: "success", portalDomain: "b24-test.bitrix24.ru", companyId: user.company_id });
    expect(connectors.connectionSummary(user.company_id).connections.bitrix24).toMatchObject({ connected: true, authType: "oauth", portal: "b24-test.bitrix24.ru" });
    expect(await connectors.bitrixApplicationUrl(user.company_id)).toBe("https://b24-test.bitrix24.ru/marketplace/view/timecode.app1/");
    await expect(connectors.confirmBitrixInstallation({ auth: installation, data: { pair_code: code } })).rejects.toThrow("Установка Bitrix24 устарела");
    const reopened = await connectors.bitrixInstallWizard({ event: "OnAppSettingsDisplay", auth: installation }, "https://timecode-calls.ru");
    expect(reopened?.steps[0]?.fields[0]?.name).toBe("pair_code");
  });

  it("импортирует всё время постранично без даты-среза и лимита в 500 звонков", async () => {
    const starts: number[] = [];
    const firstPage = Array.from({ length: 50 }, (_, index) => ({ ID: String(index + 1) }));
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("voximplant.statistic.get.json")) {
        const body = JSON.parse(String(init?.body || "{}")) as { FILTER?: Record<string, unknown>; start?: number };
        starts.push(Number(body.start));
        expect(body.FILTER).toEqual({});
        if (body.start === 0) return new Response(JSON.stringify({ result: firstPage, next: 50, total: 52 }), { status: 200 });
        if (body.start === 50) return new Response(JSON.stringify({ result: [{ ID: "51" }, { ID: "52" }], total: 52 }), { status: 200 });
      }
      throw new Error("unexpected network call");
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const result = await connectors.syncBitrix(user, 0, async () => { throw new Error("calls without recordings must not be imported"); });
    expect(starts).toEqual([0, 50]);
    expect(result).toMatchObject({ scanned: 52, imported: 0, skipped: 52, duplicates: 0 });
  });

  it("отказывает, если app.info сообщает другое приложение или портал", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ result: { CODE: "other-app", INSTALLED: true } }), { status: 200 })) as typeof fetch;
    await expect(connectors.receiveBitrixInstallation({ access_token: "access", refresh_token: "refresh", member_id: "member-test-2",
      application_token: "application-token-test-12345", domain: "b24-test.bitrix24.ru", client_endpoint: "https://b24-test.bitrix24.ru/rest/" }))
      .rejects.toThrow("Bitrix24 не подтвердил принадлежность установки порталу");
  });

  it("не передаёт токен заявленному порталу при несовпадении member_id", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => new Response(JSON.stringify({ result: {
      client_id: "timecode-market-client", install: { installed: true, member_id: "another-member" }
    } }), { status: 200 }));
    globalThis.fetch = fetchMock as typeof fetch;
    await expect(connectors.receiveBitrixInstallation({ access_token: "access", refresh_token: "refresh", member_id: "member-test-3",
      application_token: "application-token-test-12345", domain: "b24-test.bitrix24.ru", client_endpoint: "https://b24-test.bitrix24.ru/rest/" }))
      .rejects.toThrow("Bitrix24 не подтвердил принадлежность установки порталу");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("b24-test.bitrix24.ru");
  });
});
