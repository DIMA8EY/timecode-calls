import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetchRetry } from "../src/retry.js";

let srv: http.Server;
afterEach(() => new Promise((ok) => srv.close(ok)));
const start = (h: http.RequestListener) => new Promise<string>((ok) => { srv = http.createServer(h).listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)); });

describe("fetchRetry", () => {
  it("повторяет 503 и возвращает успешный ответ", async () => {
    let n = 0;
    const url = await start((_q, r) => { n++; r.statusCode = n < 3 ? 503 : 200; r.end("ok"); });
    const r = await fetchRetry(url, {}, { retries: 2, timeoutMs: 2000 });
    expect(r.status).toBe(200);
    expect(n).toBe(3);
  }, 10000);
  it("не повторяет 4xx, кроме 429", async () => {
    let n = 0;
    const url = await start((_q, r) => { n++; r.statusCode = 401; r.end(); });
    expect((await fetchRetry(url, {}, { retries: 2 })).status).toBe(401);
    expect(n).toBe(1);
  });
  it("после исчерпания попыток отдаёт последний ответ 5xx", async () => {
    let n = 0;
    const url = await start((_q, r) => { n++; r.statusCode = 500; r.end(); });
    expect((await fetchRetry(url, {}, { retries: 1, timeoutMs: 2000 })).status).toBe(500);
    expect(n).toBe(2);
  }, 10000);
  it("зависший сервер обрывается по таймауту", async () => {
    const url = await start(() => { /* молчим */ });
    await expect(fetchRetry(url, {}, { retries: 0, timeoutMs: 200 })).rejects.toThrow();
  });
});
