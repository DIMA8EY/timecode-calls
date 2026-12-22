import { sendAdminTelegram } from "./telegram-alerts.js";

export function shiftOrigin(origin: string | undefined) {
  return origin === "https://shiftagency.space" || origin === "https://www.shiftagency.space";
}

/** Public lead relay. Keep the bot credential on the server and bound all input. */
export async function forwardShiftLead(input: unknown): Promise<boolean> {
  if (!input || typeof input !== "object") return false;
  const d=input as Record<string,unknown>;
  const clean=(v:unknown,n:number)=>typeof v==="string"?v.replace(/[\u0000-\u001f]/g," ").trim().slice(0,n):"";
  const name=clean(d.name,100), contact=clean(d.contact,160), business=clean(d.business,160);
  if (!contact) return false;
  return sendAdminTelegram(["Заявка SHIFT",name&&"Имя: "+name,"Контакт: "+contact,
    business&&"Бизнес: "+business,clean(d.budget,80)&&"Бюджет: "+clean(d.budget,80),
    clean(d.comment,500)&&"Комментарий: "+clean(d.comment,500)].filter(Boolean).join("\n"));
}
