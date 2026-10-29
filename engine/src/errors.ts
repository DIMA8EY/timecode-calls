/** Ошибка с текстом, который можно показать пользователю. Всё остальное (SQLite, сеть, файлы) клиенту не отдаётся. */
export class UserError extends Error {}

/** Текст для клиента: свой текст ошибки или запасной; подробности остальных ошибок уходят только в лог. */
export function userMsg(e: unknown, fallback: string): string {
  if (e instanceof UserError) return e.message;
  console.error(fallback, e);
  return fallback;
}
