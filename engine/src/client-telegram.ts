import crypto from "node:crypto";
import { db, companyPlan } from "./store.js";
import { availableClientAlerts, callAlertTypes, clientDigest, telegramApi, sendTelegram, type ClientAlertType, type AlertCall } from "./telegram-alerts.js";

export const ALERT_LABELS: Record<ClientAlertType,string> = {
  deal_risk:"Риск потери сделки", low_score:"Низкая оценка звонка",
  repeated_criterion:"Повторяющиеся ошибки", quality_drop:"Снижение качества",
  daily_digest:"Ежедневная сводка", weekly_digest:"Еженедельная сводка"
};
const all = Object.keys(ALERT_LABELS) as ClientAlertType[];
const hash = (s:string) => crypto.createHash("sha256").update(s).digest("hex");
db.exec(`CREATE TABLE IF NOT EXISTS client_tg_links (
 company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, chat_id TEXT UNIQUE, types TEXT NOT NULL DEFAULT '[]',
 token_hash TEXT UNIQUE, expires INTEGER, connected_at INTEGER, cursor INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS client_tg_events (
 company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, event_key TEXT NOT NULL, message TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(company_id,event_key));
 CREATE TABLE IF NOT EXISTS client_tg_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
const allowed = (id:number) => {
  const plan=companyPlan(id).plan;
  return plan ? availableClientAlerts(plan.id) : [];
};
export function clientTelegramView(id:number) {
  const row=db.prepare("SELECT chat_id,types,connected_at FROM client_tg_links WHERE company_id=?").get(id) as {chat_id:string|null;types:string;connected_at:number|null}|undefined;
  return {configured:!!process.env.TG_TOKEN, connected:!!row?.chat_id, connectedAt:row?.connected_at,
    types:row?JSON.parse(row.types):[], available:allowed(id), labels:ALERT_LABELS, bot:"shiftagencybot"};
}
export function beginClientTelegram(id:number) {
  if (!process.env.TG_TOKEN || !allowed(id).length) throw new Error("Подключение доступно на платном тарифе");
  const token=crypto.randomBytes(24).toString("base64url");
  db.prepare(`INSERT INTO client_tg_links(company_id,token_hash,expires) VALUES (?,?,?)
    ON CONFLICT(company_id) DO UPDATE SET token_hash=excluded.token_hash,expires=excluded.expires`)
    .run(id,hash(token),Date.now()+600000);
  return "https://t.me/shiftagencybot?start="+token;
}
export function saveClientTelegram(id:number, types:unknown) {
  if (!Array.isArray(types) || types.some(t=>!all.includes(t) || !allowed(id).includes(t))) throw new Error("Тип уведомления недоступен на тарифе");
  const row=db.prepare("SELECT types FROM client_tg_links WHERE company_id=? AND chat_id IS NOT NULL").get(id) as {types:string}|undefined;
  if (!row) throw new Error("Сначала подключите чат");
  const previous=JSON.parse(row.types) as string[];
  db.prepare("UPDATE client_tg_links SET types=?,cursor=? WHERE company_id=?").run(JSON.stringify([...new Set(types)]),Date.now(),id);
  for (const t of all) if (types.includes(t) && !previous.includes(t)) {
    const prefix=t==="daily_digest"?"daily":t==="weekly_digest"?"weekly":t==="repeated_criterion"?"repeated":t==="quality_drop"?"drop":t;
    db.prepare("DELETE FROM client_tg_events WHERE company_id=? AND sent=0 AND event_key LIKE ?").run(id,prefix+":%");
  }
}
export function disconnectClientTelegram(id:number) {
  db.prepare("DELETE FROM client_tg_links WHERE company_id=?").run(id);
  db.prepare("DELETE FROM client_tg_events WHERE company_id=?").run(id);
}
async function pollLinks() {
  const state=db.prepare("SELECT value FROM client_tg_state WHERE key='offset'").get() as {value:string}|undefined;
  const updates=await telegramApi("getUpdates",{offset:state?Number(state.value):0,timeout:0,limit:100,allowed_updates:["message"]}) as Array<{update_id:number;message?:{text?:string;chat:{id:number;type:string}}}>|null;
  if (!Array.isArray(updates)) return;
  for (const u of updates) {
    const m=u.message, match=m?.text?.match(/^\/start ([A-Za-z0-9_-]{32})$/);
    if (m?.chat.type==="private" && match) {
      const row=db.prepare("SELECT company_id FROM client_tg_links WHERE token_hash=? AND expires>?").get(hash(match[1]!),Date.now()) as {company_id:number}|undefined;
      if (row && allowed(row.company_id).length) {
        const chat=String(m.chat.id);
        const used=db.prepare("SELECT company_id FROM client_tg_links WHERE chat_id=? AND company_id<>?").get(chat,row.company_id);
        if (!used) {
          db.prepare("UPDATE client_tg_links SET chat_id=?,token_hash=NULL,expires=NULL,connected_at=?,cursor=? WHERE company_id=?")
            .run(chat,Date.now(),Date.now(),row.company_id);
          await sendTelegram(chat,"Timecode Calls подключён. Выберите уведомления в разделе «Настройки» кабинета.");
        }
      }
    }
    db.prepare("INSERT OR REPLACE INTO client_tg_state(key,value) VALUES ('offset',?)").run(String(u.update_id+1));
  }
}
type Link = {company_id:number;chat_id:string;types:string;cursor:number};
async function deliverClients() {
  const links=db.prepare("SELECT company_id,chat_id,types,cursor FROM client_tg_links WHERE chat_id IS NOT NULL").all() as Link[];
  for (const link of links) {
    const permitted=allowed(link.company_id);
    const types=(JSON.parse(link.types) as ClientAlertType[]).filter(t=>permitted.includes(t));
    if (!types.length) continue;
    const add=(key:string,message:string)=>db.prepare("INSERT OR IGNORE INTO client_tg_events(company_id,event_key,message) VALUES (?,?,?)").run(link.company_id,key,message);
    const rows=db.prepare(`SELECT id,manager_id,score,loss_at,kind,findings,created FROM calls
      WHERE company_id=? AND status='done' AND mock=0 AND COALESCE(kind,'talk')='talk' AND score IS NOT NULL
      AND created>=? ORDER BY created,id`).all(link.company_id,link.cursor) as Array<AlertCall & {created:number}>;
    for (const c of rows) {
      for (const t of callAlertTypes(c)) if (types.includes(t)) {
        const title=t==="deal_risk"?"Возможный риск потери сделки":"Низкая оценка звонка";
        const seconds=t==="deal_risk"?Math.max(0,Math.floor(c.loss_at||0)):null;
        add(t+":"+c.id, `Timecode · ${title}\nЗвонок #${c.id} · оценка ${c.score}/100${seconds!==null?"\nПроверьте фрагмент с отметки "+Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0"):""}\nhttps://timecode-calls.ru/app/`);
      }
    }
    const now=Date.now();
    const msk=new Date(now+3*3600000);
    const day=msk.toISOString().slice(0,10), hour=msk.getUTCHours();
    const midnight=Date.parse(day+"T00:00:00+03:00");
    const range=(from:number,to:number)=>db.prepare(`SELECT id,manager_id,score,loss_at,kind,findings FROM calls
      WHERE company_id=? AND status='done' AND mock=0 AND COALESCE(kind,'talk')='talk' AND score IS NOT NULL
      AND created>=? AND created<?`).all(link.company_id,from,to) as AlertCall[];
    if (hour>=9 && midnight>link.cursor && types.includes("daily_digest")) {
      const d=clientDigest(range(midnight-86400000,midnight));
      if (d.calls) add("daily:"+day,`Timecode · сводка за вчера\nЗвонков: ${d.calls}\nСредняя оценка: ${d.score}/100\nСигналов риска: ${d.risks}`);
    }
    if (hour>=9 && msk.getUTCDay()===1 && midnight>link.cursor && types.includes("weekly_digest")) {
      const d=clientDigest(range(midnight-7*86400000,midnight));
      if (d.calls) add("weekly:"+day,`Timecode · сводка за неделю\nЗвонков: ${d.calls}\nСредняя оценка: ${d.score}/100\nСигналов риска: ${d.risks}`);
    }
    if (types.includes("repeated_criterion") || types.includes("quality_drop")) {
      const d=clientDigest(range(now-7*86400000,now),range(now-14*86400000,now-7*86400000));
      const bucket=new Date(now+3*3600000).toISOString().slice(0,10);
      if (types.includes("repeated_criterion") && d.repeated.length) {
        const x=d.repeated[0]!;
        add("repeated:"+bucket,`Timecode · повторяющаяся ошибка\nКритерий ${x.code}: ${x.failed} из ${x.evaluated} проверок за 7 дней.`);
      }
      if (types.includes("quality_drop") && d.qualityDrop)
        add("drop:"+bucket,`Timecode · снижение качества\nСредняя оценка за 7 дней: ${d.previousScore} → ${d.score}/100.`);
    }
    const pending=db.prepare("SELECT event_key,message,attempts FROM client_tg_events WHERE company_id=? AND sent=0 AND next_attempt<=? ORDER BY rowid LIMIT 20").all(link.company_id,now) as Array<{event_key:string;message:string;attempts:number}>;
    for (const e of pending) {
      // Recheck the owner's current selection before sending previously queued events.
      const type=e.event_key.split(":")[0];
      const mapped=type==="daily"?"daily_digest":type==="weekly"?"weekly_digest":type==="repeated"?"repeated_criterion":type==="drop"?"quality_drop":type;
      if (!types.includes(mapped as ClientAlertType)) continue;
      if (await sendTelegram(link.chat_id,e.message)) db.prepare("UPDATE client_tg_events SET sent=1 WHERE company_id=? AND event_key=?").run(link.company_id,e.event_key);
      else db.prepare("UPDATE client_tg_events SET attempts=attempts+1,next_attempt=? WHERE company_id=? AND event_key=?")
        .run(now+Math.min(3600000,60000*2**Math.min(e.attempts,6)),link.company_id,e.event_key);
    }
  }
}
let busy=false;
export function startClientTelegram() {
  if (!process.env.TG_TOKEN) return;
  const tick=async()=>{
    if (busy) return;
    busy=true;
    try { await pollLinks(); await deliverClients(); }
    catch { console.error("Client Telegram processing failed"); }
    finally { busy=false; }
  };
  void tick(); setInterval(()=>void tick(),60000).unref();
}
