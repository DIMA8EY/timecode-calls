// Отправка писем по SMTP (implicit TLS, порт 465) без внешних зависимостей.
// Настройки в .env: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM. Без них письмо печатается в консоль (dev).
import tls from "node:tls";

export const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const clean = (s: string) => s.replace(/[\r\n]+/g, " ");

export async function sendMail(to: string, subject: string, text: string): Promise<boolean> {
  if (!smtpConfigured()) {
    console.log(`[mail:dev] → ${to}\n${subject}\n${text}\n`);
    return false;
  }
  const host = process.env.SMTP_HOST!, port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER!, pass = process.env.SMTP_PASS!;
  const from = process.env.SMTP_FROM || user;
  await new Promise<void>((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host });
    sock.setTimeout(15000, () => { sock.destroy(); reject(new Error("SMTP: таймаут")); });
    let buf = "";
    let waiter: ((code: number, line: string) => void) | null = null;
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
        if (/^\d{3} /.test(line) && waiter) { const w = waiter; waiter = null; w(Number(line.slice(0, 3)), line); }
      }
    });
    sock.on("error", reject);
    const read = () => new Promise<[number, string]>((ok) => { waiter = (c, l) => ok([c, l]); });
    const cmd = async (line: string, expect: number) => {
      sock.write(line + "\r\n");
      const [c, l] = await read();
      if (c !== expect) throw new Error("SMTP: " + l.slice(0, 120));
    };
    (async () => {
      const [c0] = await read();
      if (c0 !== 220) throw new Error("SMTP: сервер не готов");
      await cmd("EHLO timecode", 250);
      await cmd("AUTH LOGIN", 334);
      await cmd(b64(user), 334);
      await cmd(b64(pass), 235);
      await cmd(`MAIL FROM:<${clean(from).replace(/.*<|>.*/g, "")}>`, 250);
      await cmd(`RCPT TO:<${clean(to)}>`, 250);
      await cmd("DATA", 354);
      const body = text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
      sock.write([
        `From: ${clean(from)}`, `To: ${clean(to)}`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
        "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
        Buffer.from(body, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n"), ".",
      ].join("\r\n") + "\r\n");
      const [c1, l1] = await read();
      if (c1 !== 250) throw new Error("SMTP: " + l1.slice(0, 120));
      sock.write("QUIT\r\n"); sock.end();
    })().then(resolve, reject);
  });
  return true;
}
