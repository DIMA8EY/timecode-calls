import * as store from "./store.js";

// Показывает заявки с сайта: npm run leads
const rows = store.listLeads() as { id: number; created: number; name: string; contact: string; company: string; team_size: string; note: string }[];
if (!rows.length) console.log("Заявок пока нет.");
for (const r of rows) {
  console.log(`#${r.id}  ${new Date(r.created).toLocaleString("ru-RU")}\n  ${r.name} — ${r.contact}\n  компания: ${r.company || "—"}, менеджеров: ${r.team_size || "—"}${r.note ? "\n  комментарий: " + r.note : ""}\n`);
}
