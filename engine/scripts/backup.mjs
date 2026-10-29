// Ежедневная копия базы Таймкода: согласованный снимок SQLite, сжатие и удаление копий старше 14 дней.
//
// Запуск:        node scripts/backup.mjs
// Куда кладёт:   <папка проекта>/backups/timecode/moment-ГГГГ-ММ-ДД.db.gz (или BACKUP_DIR)
// Какую базу:    engine/data/moment.db (или DATA_DIR)
//
// Как восстановить: остановить сервер, распаковать нужную копию (gunzip) в engine/data/moment.db,
// удалить рядом moment.db-wal и moment.db-shm, запустить сервер.
// Аудиозаписи и файл .env в копию не входят: записи живут ограниченное время, а секреты нельзя размножать.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.DATA_DIR || path.join(here, "../data"));
const outDir = path.resolve(process.env.BACKUP_DIR || path.join(here, "../../../backups/timecode"));
const KEEP_DAYS = Number(process.env.BACKUP_KEEP_DAYS) || 14;

const src = path.join(dataDir, "moment.db");
if (!fs.existsSync(src)) { console.error(`Базы нет: ${src}`); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });

const day = new Date().toISOString().slice(0, 10);
const tmp = path.join(outDir, `moment-${day}.tmp.db`);
const final = path.join(outDir, `moment-${day}.db.gz`);
fs.rmSync(tmp, { force: true });

// VACUUM INTO делает целую копию, даже когда сервер пишет в базу (режим WAL).
const db = new DatabaseSync(src);
db.exec("PRAGMA busy_timeout = 5000");
db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
db.close();

// Проверяем копию до того, как считать её готовой.
const check = new DatabaseSync(tmp);
const tables = Number(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n);
const users = Number(check.prepare("SELECT COUNT(*) AS n FROM users").get().n);
check.close();
if (tables < 3) { console.error("Копия пустая или повреждена, не сохраняю"); fs.rmSync(tmp, { force: true }); process.exit(1); }

fs.writeFileSync(final, zlib.gzipSync(fs.readFileSync(tmp), { level: 9 }));
fs.rmSync(tmp, { force: true });

// Старые копии удаляем только по имени нашего формата.
let removed = 0;
const limit = Date.now() - KEEP_DAYS * 86400000;
for (const f of fs.readdirSync(outDir)) {
  if (!/^moment-\d{4}-\d{2}-\d{2}\.db\.gz$/.test(f)) continue;
  const p = path.join(outDir, f);
  if (fs.statSync(p).mtimeMs < limit) { fs.rmSync(p); removed++; }
}
console.log(`OK ${final} (${(fs.statSync(final).size / 1024).toFixed(0)} КБ, таблиц ${tables}, пользователей ${users}), удалено старых: ${removed}`);
