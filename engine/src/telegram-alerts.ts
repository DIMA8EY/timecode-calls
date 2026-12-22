import { request as httpsRequest } from "node:https";
import { db } from "./store.js";
import { companyPlan } from "./store.js";

export type ClientAlertType = "deal_risk" | "low_score" | "repeated_criterion" | "quality_drop" | "daily_digest" | "weekly_digest";
export type AdminAlertType = "company_registered" | "first_call" | "payment" | "processing_error" | "partner_registered";
export const CLIENT_ALERT_PLANS: Record<ClientAlertType, "start" | "growth"> = {
  deal_risk: "start", low_score: "start", repeated_criterion: "growth",
  quality_drop: "growth", daily_digest: "start", weekly_digest: "growth",
};
export function availableClientAlerts(plan: string): ClientAlertType[] {
  const allowed:ClientAlertType[]=["deal_risk","low_score","daily_digest"];
  return plan==="growth" || plan==="team" ? [...allowed,"repeated_criterion","quality_drop","weekly_digest"] : allowed;
}

/** Uses existing analysis only. A risk is a signal for review, never a confirmed lost sale. */
export function callAlertTypes(call: {score: number | null; loss_at: number | null; kind?: string}, threshold = 30): ClientAlertType[] {
  if (call.kind === "no_contact" || call.score === null) return [];
  const result: ClientAlertType[] = [];
  if (call.loss_at !== null) result.push("deal_risk");
  if (call.score < threshold) result.push("low_score");
  return result;
}

export type AlertCall = {id:number; manager_id:number|null; score:number|null; loss_at:number|null; kind?:string; findings?:string|null};

/** Comparable completed calls only. Criteria with no evidence do not count as failures. */
export function clientDigest(calls: AlertCall[], previous: AlertCall[] = []) {
  const valid = (rows: AlertCall[]) => rows.filter(c=>c.kind!=="no_contact" && c.score!==null);
  const current=valid(calls), prior=valid(previous);
  const average = (rows:AlertCall[]) => rows.length ? Math.round(rows.reduce((n,c)=>n+(c.score ?? 0),0)/rows.length) : null;
  const criteria=new Map<string,{failed:number; evaluated:number}>();
  const managers=new Map<number,AlertCall[]>();
  for(const c of current) {
    if(c.manager_id!==null) managers.set(c.manager_id,[...(managers.get(c.manager_id)||[]),c]);
    let findings: Array<{code?:string;verdict?:string;demoted?:string}>=[];
    try { const parsed=JSON.parse(c.findings||"[]"); if(Array.isArray(parsed)) findings=parsed; } catch { /* skip invalid evidence */ }
    for(const f of findings) {
      if(!f.code || f.demoted || !["ok","warn","bad"].includes(f.verdict||"")) continue;
      const item=criteria.get(f.code)||{failed:0,evaluated:0};
      item.evaluated++; if(f.verdict==="bad") item.failed++;
      criteria.set(f.code,item);
    }
  }
  const score=average(current), previousScore=average(prior);
  return {
    calls:current.length, score, risks:current.filter(c=>c.loss_at!==null).length,
    previousScore, qualityDrop:current.length>=10 && prior.length>=10 && score!==null && previousScore!==null && previousScore-score>=15,
    repeated: [...criteria.entries()].filter(([,v])=>v.evaluated>=5 && v.failed/v.evaluated>=0.5)
      .sort((a,b)=>b[1].failed-a[1].failed).map(([code,v])=>({code,...v})),
    managers:[...managers.entries()].map(([id,rows])=>({id,calls:rows.length,score:average(rows)})),
  };
}

export function adminAlertSummary(at = Date.now()) {
  const since = at - 86400000;
  const count = (sql: string) => Number((db.prepare(sql).get(since) as {n:number}).n);
  return {
    since,
    companies: count("SELECT count(*) n FROM companies WHERE created>=?"),
    firstCalls: count("SELECT count(*) n FROM (SELECT company_id,min(created) first_at FROM calls GROUP BY company_id) WHERE first_at>=?"),
    payments: count("SELECT count(*) n FROM payments WHERE status='paid' AND paid_at>=?"),
    errors: count("SELECT count(*) n FROM calls WHERE status='error' AND created>=?"),
    partners: count("SELECT count(*) n FROM partner_applications WHERE created>=?"),
  };
}

export function telegramConfigured() { return !!(process.env.TG_TOKEN && process.env.TG_CHAT); }

export async function sendAdminTelegram(text: string): Promise<boolean> {
  if (!telegramConfigured()) return false;
  return sendTelegram(process.env.TG_CHAT!, text);
}

export async function telegramApi(method: string, payload: object): Promise<unknown> {
  if (!process.env.TG_TOKEN) return null;
  try {
    const body = JSON.stringify(payload);
    return await new Promise<unknown>(resolve => {
      const req = httpsRequest({
        hostname:"api.telegram.org", servername:"api.telegram.org", port:443,
        path:"/bot" + process.env.TG_TOKEN + "/" + method, method:"POST",
        headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)},
        lookup: ((_host: string, options: {all?: boolean}, callback: Function) => {
          const address = process.env.TG_API_IP || "149.154.167.220";
          if (options.all) callback(null,[{address,family:4}]);
          else callback(null,address,4);
        }) as unknown as typeof import("node:dns").lookup,
        signal:AbortSignal.timeout(10000)
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => {
          try { const parsed=JSON.parse(data); resolve(res.statusCode === 200 && parsed.ok === true ? parsed.result : null); }
          catch { resolve(null); }
        });
        res.on("error", () => resolve(null));
      });
      req.on("error", () => resolve(null));
      req.end(body);
    });
  } catch { return null; } // Never log a URL containing the bot token.
}

export async function sendTelegram(chat: string, text: string): Promise<boolean> {
  return !!await telegramApi("sendMessage",{chat_id:chat,text:text.slice(0,3900),link_preview_options:{is_disabled:true}});
}

let running = false;
export function startAdminTelegram() {
  if (!telegramConfigured()) return;
  db.exec(`CREATE TABLE IF NOT EXISTS telegram_admin_state (key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_admin_events (key TEXT PRIMARY KEY, message TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0);`);
  db.prepare("INSERT OR IGNORE INTO telegram_admin_state VALUES ('started',?)").run(String(Date.now()));
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const start = Number((db.prepare("SELECT value FROM telegram_admin_state WHERE key='started'").get() as {value:string}).value);
      const add = (key:string, message:string) => db.prepare("INSERT OR IGNORE INTO telegram_admin_events(key,message) VALUES (?,?)").run(key,message);
      const rows = (sql:string) => db.prepare(sql).all(start) as Array<Record<string,number>>;
      const companies=db.prepare(`SELECT c.id,c.name,u.role FROM companies c
        LEFT JOIN users u ON u.id=(SELECT id FROM users WHERE company_id=c.id ORDER BY created,id LIMIT 1)
        WHERE c.created>=?`).all(start) as Array<{id:number;name:string;role:string|null}>;
      for (const c of companies) add("company:"+c.id,
        `Новая регистрация Timecode\nКомпания: ${c.name}\nРоль: ${c.role==="rop"?"Руководитель отдела продаж":"Основатель"}\nID компании: #${c.id}`);
      for (const r of rows("SELECT company_id,min(created) created FROM calls GROUP BY company_id HAVING min(created)>=?"))
        add("first:"+r.company_id,"Первый звонок загружен · компания #"+r.company_id);
      for (const r of rows("SELECT id,company_id FROM payments WHERE status='paid' AND paid_at>=?"))
        add("payment:"+r.id,"Оплата подтверждена · компания #"+r.company_id+" · платёж #"+r.id);
      for (const r of rows("SELECT id,company_id FROM calls WHERE status='error' AND created>=?"))
        add("error:"+r.id,"Ошибка обработки · компания #"+r.company_id+" · звонок #"+r.id);
      for (const r of rows("SELECT id FROM partner_applications WHERE created>=?"))
        add("partner:"+r.id,"Новая партнёрская заявка #"+r.id);
      const day = new Date().toLocaleDateString("en-CA",{timeZone:"Europe/Moscow"});
      const hour = Number(new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Moscow",hour:"2-digit",hourCycle:"h23"}).format(new Date()));
      if (hour >= 9 && Date.now()-start >= 3600000) {
        const s=adminAlertSummary();
        add("daily:"+day,`Сводка Timecode за 24 часа\nКомпаний: ${s.companies}\nПервых загрузок: ${s.firstCalls}\nОплат: ${s.payments}\nОшибок: ${s.errors}\nПартнёров: ${s.partners}`);
      }
      const pending=db.prepare("SELECT key,message,attempts FROM telegram_admin_events WHERE sent=0 AND next_attempt<=? ORDER BY rowid LIMIT 20").all(Date.now()) as Array<{key:string;message:string;attempts:number}>;
      for (const e of pending) {
        if (await sendAdminTelegram(e.message)) db.prepare("UPDATE telegram_admin_events SET sent=1 WHERE key=?").run(e.key);
        else db.prepare("UPDATE telegram_admin_events SET attempts=attempts+1,next_attempt=? WHERE key=?").run(Date.now()+Math.min(3600000,60000*2**Math.min(e.attempts,6)),e.key);
      }
    } catch { console.error("Telegram admin queue failed"); }
    finally { running=false; }
  };
  void tick();
  setInterval(()=>void tick(),60000).unref();
}
