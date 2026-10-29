/**
 * fetch с таймаутом и повтором: платные API Яндекса иногда отвечают 429/5xx или обрываются.
 * Повторяем только то, что безопасно повторить: сетевые сбои, таймаут, 429 и 5xx.
 */
export async function fetchRetry(url: string, init: RequestInit, opt: { timeoutMs?: number; retries?: number } = {}): Promise<Response> {
  const { timeoutMs = 60000, retries = 2 } = opt;
  let last: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if ((res.status === 429 || res.status >= 500) && i < retries) { await res.body?.cancel(); }
      else return res;
    } catch (e) { last = e; if (i === retries) throw e; }
    await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
  }
  throw last instanceof Error ? last : new Error("Запрос не удался");
}
