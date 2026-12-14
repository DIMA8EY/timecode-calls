import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";

let base = "";
let server: http.Server;
let store: typeof import("../src/store.js");
let n = 0;

async function call(method: string, url: string, o: { body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { "x-forwarded-for": `10.9.${Math.floor(++n / 250)}.${n % 250}` };
  if (url.startsWith("/api/") && method !== "GET") headers["x-requested-with"] = "moment";
  if (o.cookie) headers.cookie = o.cookie;
  let body: string | undefined;
  if (o.body !== undefined) { body = JSON.stringify(o.body); headers["content-type"] = "application/json"; }
  const r = await fetch(base + url, { method, headers, body });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* не JSON */ }
  return { status: r.status, json, cookie: r.headers.get("set-cookie")?.split(";")[0] };
}

beforeAll(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-wh-"));
  process.env.NO_LISTEN = "1"; process.env.SKIP_DOTENV = "1";
  process.env.TRUST_PROXY = "1"; process.env.WEBHOOK_ALLOW_PRIVATE = "1";
  delete process.env.YANDEX_GPT_KEY;
  store = await import("../src/store.js");
  server = (await import("../src/server.js")).server;
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((ok) => server.close(ok)); });

describe("вебхук: закреплённый IP, подпись, заголовки", () => {
  it("test-пинг доходит до реального HTTP-сервера с корректной подписью и Host", async () => {
    const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    const sink = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { received.push({ headers: req.headers, body }); res.writeHead(200); res.end("{}"); });
    });
    await new Promise<void>((ok) => sink.listen(0, "127.0.0.1", ok));
    const port = (sink.address() as AddressInfo).port;

    const r = await call("POST", "/api/auth/register", { body: { company: "ВебхукКо", name: "Влад", email: "wh@h.ru", password: "password123", role: "owner", consent: true, consentVersion: "3.0", dataBasisConfirmed: true, dataBasisVersion: "1.0" } });
    expect(r.status).toBe(200);
    store.confirmEmail(store.createEmailToken(r.json.user.id));
    const cookie = r.cookie!;

    const setR = await call("POST", "/api/integrations/webhook", { cookie, body: { url: `http://127.0.0.1:${port}/hook`, enabled: true } });
    expect(setR.status).toBe(200);
    expect(setR.json.secret).toMatch(/^whsec_/);

    const testR = await call("POST", "/api/integrations/webhook/test", { cookie });
    expect(testR.status).toBe(200);
    expect(testR.json.status).toMatch(/^ok 200/);

    expect(received).toHaveLength(1);
    expect(received[0]!.headers.host).toBe(`127.0.0.1:${port}`);
    expect(received[0]!.headers["x-timecode-signature"]).toMatch(/^sha256=/);
    expect(JSON.parse(received[0]!.body).event).toBe("ping");

    await new Promise((ok) => sink.close(ok));
  });

  it("адрес, резолвящийся во внутреннюю сеть, отклоняется (без WEBHOOK_ALLOW_PRIVATE)", async () => {
    const prev = process.env.WEBHOOK_ALLOW_PRIVATE;
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
    try {
      const r = await call("POST", "/api/auth/register", { body: { company: "СсрфКо", name: "Том", email: "ssrf@h.ru", password: "password123", role: "owner", consent: true, consentVersion: "3.0", dataBasisConfirmed: true, dataBasisVersion: "1.0" } });
      store.confirmEmail(store.createEmailToken(r.json.user.id));
      const setR = await call("POST", "/api/integrations/webhook", { cookie: r.cookie!, body: { url: "http://127.0.0.1:1/hook", enabled: true } });
      expect(setR.status).toBe(400);
      expect(setR.json.error).toMatch(/https:\/\//);
    } finally { process.env.WEBHOOK_ALLOW_PRIVATE = prev; }
  });
});
