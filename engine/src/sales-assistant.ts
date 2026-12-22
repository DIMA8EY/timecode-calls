import { db, type User } from "./store.js";
import { clientDigest, type AlertCall } from "./telegram-alerts.js";
import { RUBRIC } from "./rubric.js";

export const ASSISTANT_QUESTIONS = ["Какие звонки проверить?", "Что чаще не получается?", "Как изменилось качество?", "Как проходит работа менеджеров?"];

/** Read-only answers from existing analysis, restricted to the current company. */
export function salesAssistant(user:User, question:number) {
  const end=Date.now(), week=7*86400000;
  const rows=db.prepare(`SELECT id,manager_id,score,loss_at,kind,findings,created FROM calls
    WHERE company_id=? AND status='done' AND mock=0 AND COALESCE(kind,'talk')='talk'
      AND score IS NOT NULL AND created>=? AND created<? ORDER BY created DESC LIMIT 5000`)
    .all(user.company_id,end-2*week,end) as (AlertCall & {created:number})[];
  const current=rows.filter(c=>c.created>=end-week), previous=rows.filter(c=>c.created<end-week);
  const d=clientDigest(current,previous);
  if(question===0) return {text:current.filter(c=>c.loss_at!==null || (c.score??100)<30).length+" звонков с сигналом риска за последние 7 дней.",
    calls:current.filter(c=>c.loss_at!==null || (c.score??100)<30).slice(0,10).map(c=>({id:c.id,at:c.loss_at}))};
  if(question===1) return {text:d.repeated.length ? d.repeated.slice(0,5).map(c=>(RUBRIC.find(r=>r.code===c.code)?.title||c.code)+": "+c.failed+" из "+c.evaluated).join("\n") : "Пока недостаточно данных о повторяющихся нарушениях.",calls:[]};
  if(question===2) return {text:d.score===null?"За последние 7 дней нет оценённых звонков.": "Средняя оценка за 7 дней: "+d.score+" из 100. За предыдущие 7 дней: "+(d.previousScore??"нет данных")+".",calls:[]};
  if(question===3) return {text:d.managers.length ? d.managers.map(m=>{
    const u=db.prepare("SELECT name FROM users WHERE id=? AND company_id=?").get(m.id,user.company_id) as {name:string}|undefined;
    return (u?.name||"Менеджер")+" · "+m.calls+" звонков · "+m.score+"/100";
  }).join("\n") : "Нет назначенных менеджеров с оценёнными звонками.",calls:[]};
  throw new Error("Неизвестный вопрос");
}
