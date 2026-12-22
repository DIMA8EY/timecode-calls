import { db } from "./store.js";

db.exec(`CREATE TABLE IF NOT EXISTS payment_history_views (
 company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
 hidden_before INTEGER NOT NULL
);`);
export function historyCutoff(companyId:number):number {
  return (db.prepare("SELECT hidden_before FROM payment_history_views WHERE company_id=?").get(companyId) as {hidden_before:number}|undefined)?.hidden_before ?? 0;
}
export function clearHistoryView(companyId:number) {
  db.prepare("INSERT INTO payment_history_views(company_id,hidden_before) VALUES (?,?) ON CONFLICT(company_id) DO UPDATE SET hidden_before=excluded.hidden_before")
    .run(companyId,Date.now());
}
