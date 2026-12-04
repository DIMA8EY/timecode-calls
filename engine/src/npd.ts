import { UserError } from "./errors.js";

const endpoint = "https://statusnpd.nalog.ru/api/v1/tracker/taxpayer_status";

/** Official FNS status is checked for today's Moscow date. Failure always blocks admission/payout. */
export async function checkNpd(inn: string): Promise<{ date: string; active: boolean }> {
  if (!/^\d{12}$/.test(inn)) throw new UserError("Укажите ИНН физического лица из 12 цифр");
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  let response: Response;
  try {
    response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ inn, requestDate: date }), signal: AbortSignal.timeout(65000) });
  } catch { throw new UserError("Не удалось проверить НПД в ФНС. Повторите позже"); }
  if (!response.ok) throw new UserError("ФНС не подтвердила статус НПД. Повторите позже");
  const result = await response.json() as { status?: unknown };
  if (typeof result.status !== "boolean") throw new UserError("Ответ ФНС о статусе НПД некорректен");
  return { date, active: result.status };
}
