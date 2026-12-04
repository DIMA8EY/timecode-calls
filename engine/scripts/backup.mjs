// Согласованная копия SQLite и доступных аудиофайлов. Запускать ежедневно из engine/.
// В production задайте DATA_DIR=/var/lib/timecode и BACKUP_DIR=/var/backups/timecode.
// Копии старше BACKUP_KEEP_DAYS дней ротируются; рабочие записи не затрагиваются.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { uploadEncryptedBackup } from "./remote-backup.mjs";

process.umask(0o077);
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DATA_DIR || path.join(here, "../data"));
const outDir = path.resolve(process.env.BACKUP_DIR || path.join(here, "../../../backups/timecode"));
const keepDays = Math.max(1, Number(process.env.BACKUP_KEEP_DAYS) || 14);
const deletionLedger = process.env.DELETION_LEDGER_PATH ? path.resolve(process.env.DELETION_LEDGER_PATH) : path.join(dataDir,"deletion-ledger.jsonl");
const day = new Date().toISOString().slice(0, 10);
const final = path.join(outDir, `backup-${day}`);
const temp = path.join(outDir, `.backup-${day}-${process.pid}.tmp`);
const database = path.join(dataDir, "moment.db");
if (!fs.existsSync(database)) throw new Error(`База не найдена: ${database}`);
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(temp, { recursive: false, mode: 0o700 });

try {
  const rawDb = path.join(temp, "moment.db");
  const db = new DatabaseSync(database);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`VACUUM INTO '${rawDb.replace(/'/g, "''")}'`);
  db.close();
  const check = new DatabaseSync(rawDb);
  const integrity = check.prepare("PRAGMA integrity_check").get();
  if (Object.values(integrity)[0] !== "ok") throw new Error("Проверка резервной базы не пройдена");
  const databaseIntegrity = String(Object.values(integrity)[0]);
  const names = check.prepare("SELECT DISTINCT audio FROM calls WHERE audio IS NOT NULL").all().map((row) => row.audio);
  check.close();

  // Keep the latest deletion instructions next to snapshots so restored data can be scrubbed before service start.
  if(fs.existsSync(deletionLedger)) fs.copyFileSync(deletionLedger,path.join(temp,"deletion-ledger.jsonl"));

  fs.writeFileSync(path.join(temp, "moment.db.gz"), zlib.gzipSync(fs.readFileSync(rawDb), { level: 9 }), { mode: 0o600 });
  fs.rmSync(rawDb);
  const audioOut = path.join(temp, "audio");
  fs.mkdirSync(audioOut, { mode: 0o700 });
  const previous = fs.readdirSync(outDir).filter((name) => /^backup-\d{4}-\d{2}-\d{2}$/.test(name) && name !== path.basename(final)).sort().at(-1);
  let copied = 0, linked = 0;
  const missing = [];
  for (const name of names) {
    if (typeof name !== "string" || path.basename(name) !== name) throw new Error("Некорректное имя аудиофайла в базе");
    const source = path.join(dataDir, "audio", name);
    let stat;
    try { stat = fs.statSync(source); if (!stat.isFile()) throw new Error("not a file"); }
    catch { missing.push(name); continue; }
    const dest = path.join(audioOut, name);
    const prior = previous && path.join(outDir, previous, "audio", name);
    if (prior) {
      try {
        const old = fs.statSync(prior);
        if (old.size === stat.size && old.mtimeMs === stat.mtimeMs) { fs.linkSync(prior, dest); linked++; continue; }
      } catch { /* нет прежней копии или жёсткие ссылки недоступны */ }
    }
    fs.copyFileSync(source, dest);
    fs.utimesSync(dest, stat.atime, stat.mtime);
    copied++;
  }
  const audioComplete=missing.length===0;
  fs.writeFileSync(path.join(temp, "manifest.json"), JSON.stringify({ created: new Date().toISOString(), databaseCopied: true, databaseIntegrity, referenced: names.length, copied, linked, missingCount: missing.length, audioComplete, complete: audioComplete }, null, 2), { mode: 0o600 });
  console.log(`Резервирование БД: PASS (integrity=${databaseIntegrity}); аудио: ${audioComplete ? "PASS" : "PARTIAL"} (${names.length-missing.length}/${names.length})`);
  if (missing.length) {
    // Keep diagnostic value, but never let a partial snapshot replace or rotate a complete one.
    const incomplete=path.join(outDir,`incomplete-${day}-${Date.now()}`);
    fs.renameSync(temp,incomplete);
    const incompleteCutoff=Date.now()-keepDays*86400000;
    for(const name of fs.readdirSync(outDir)) {
      if(!/^incomplete-\d{4}-\d{2}-\d{2}-\d+$/.test(name)) continue;
      const stale=path.join(outDir,name);
      if(fs.statSync(stale).mtimeMs<incompleteCutoff) fs.rmSync(stale,{recursive:true,force:true});
    }
    console.error(`Неполная резервная копия сохранена отдельно: аудио ${names.length-missing.length}/${names.length}; штатная копия не заменена`);
    throw new Error(`Резервная копия неполная: отсутствуют аудиофайлы для ${missing.length} ссылок`);
  }
  if (fs.existsSync(final)) {
    const replaced = path.join(outDir, `.backup-${day}-${process.pid}.old`);
    fs.renameSync(final, replaced);
    fs.renameSync(temp, final);
    fs.rmSync(replaced, { recursive: true, force: true });
  } else fs.renameSync(temp, final);
  const cutoff = Date.now() - keepDays * 86400000;
  for (const name of fs.readdirSync(outDir)) {
    if (!/^(?:backup-\d{4}-\d{2}-\d{2}|incomplete-\d{4}-\d{2}-\d{2}-\d+)$/.test(name)) continue;
    if (fs.statSync(path.join(outDir, name)).mtimeMs < cutoff) fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
  }
  // Refresh only the metadata file in retained local snapshots; no customer database/audio is rewritten.
  if(fs.existsSync(deletionLedger)) for(const name of fs.readdirSync(outDir)) if(/^(?:backup-\d{4}-\d{2}-\d{2}|incomplete-\d{4}-\d{2}-\d{2}-\d+)$/.test(name)) {
    const snapshot=path.join(outDir,name); if(fs.statSync(snapshot).isDirectory()) fs.copyFileSync(deletionLedger,path.join(snapshot,"deletion-ledger.jsonl"));
  }
  console.log(`Резервная копия ${final}: аудио ${names.length - missing.length}/${names.length}, новых ${copied}, ссылок ${linked}, отсутствуют ${missing.length}`);
  const remote = await uploadEncryptedBackup(outDir,new Date(`${day}T03:00:00.000Z`));
  if (remote.enabled) console.log(`Независимая зашифрованная копия проверена: ${remote.object}, ${remote.bytes} байт`);
  else console.log("Независимая копия не настроена: отсутствуют параметры REMOTE_BACKUP_*; локальная копия создана");
} catch (error) {
  fs.rmSync(temp, { recursive: true, force: true });
  throw error;
}
