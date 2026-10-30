import { createRequire } from "node:module";
import type { DatabaseSync as DB } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanVoice, type VoiceSettings } from "./voices.js";
import { RUBRIC, byCode } from "./rubric.js";
import { validCharacter, builtinClient, type ClientDef, type Difficulty, type Gender } from "./clients.js";
import { UserError } from "./errors.js";
import { PLANS, TRIAL, PERIOD_MS, planById, type Plan } from "./plans.js";
import { guard } from "./guard.js";
import type { Transcript } from "./types.js";

const dir = path.resolve(process.env.DATA_DIR || "data");
fs.mkdirSync(dir, { recursive: true });
// node:sqlite грузим через require: сборщик тестов не знает этот встроенный модуль.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => DB };
export const db = new DatabaseSync(path.join(dir, "moment.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL,
  pass_hash TEXT NOT NULL, consent_at INTEGER, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  manager_id INTEGER REFERENCES users(id), uploaded_by INTEGER REFERENCES users(id),
  filename TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL,
  error TEXT, duration INTEGER, score INTEGER, loss_at INTEGER, rejected INTEGER,
  model TEXT, mock INTEGER DEFAULT 0, transcript TEXT, findings TEXT
);
CREATE TABLE IF NOT EXISTS trainings (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  user_id INTEGER NOT NULL REFERENCES users(id), created INTEGER NOT NULL,
  score INTEGER, model TEXT, transcript TEXT, findings TEXT
);
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY, created INTEGER NOT NULL, name TEXT NOT NULL, contact TEXT NOT NULL,
  company TEXT, team_size TEXT, note TEXT, consent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), created_by INTEGER NOT NULL REFERENCES users(id),
  created INTEGER NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, company TEXT, industry TEXT, difficulty TEXT NOT NULL,
  gender TEXT NOT NULL, character TEXT NOT NULL, description TEXT
);
CREATE INDEX IF NOT EXISTS clients_company ON clients(company_id);
CREATE TABLE IF NOT EXISTS objections (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), created_by INTEGER NOT NULL REFERENCES users(id),
  created INTEGER NOT NULL, title TEXT NOT NULL, phrase TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS objections_company ON objections(company_id);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id), voice TEXT, voice_role TEXT, voice_speed REAL
);
CREATE INDEX IF NOT EXISTS calls_company ON calls(company_id, created);
CREATE INDEX IF NOT EXISTS trainings_user ON trainings(user_id, created);
CREATE INDEX IF NOT EXISTS trainings_company ON trainings(company_id, created);
CREATE INDEX IF NOT EXISTS users_company ON users(company_id);
CREATE INDEX IF NOT EXISTS calls_company_mgr ON calls(company_id, manager_id, created);
CREATE INDEX IF NOT EXISTS calls_company_status ON calls(company_id, status);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users(lower(email));
`);
// Просроченные сессии никто не удаляет сам: чистим при старте и раз в час.
const purgeSessions = () => { db.prepare("DELETE FROM sessions WHERE expires < ?").run(Date.now()); };
purgeSessions();
setInterval(purgeSessions, 3600 * 1000).unref();

export type Role = "owner" | "rop" | "mgr";
export type User = { id: number; company_id: number; email: string; name: string; role: Role };

const now = () => Date.now();

/* ---------- пароли ---------- */
const scryptAsync = (pw: string, salt: Buffer): Promise<Buffer> =>
  new Promise((ok, fail) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? fail(e) : ok(k))));
/** Хеширование в пуле потоков libuv: сервер не замирает на время scrypt. */
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const h = await scryptAsync(pw, salt);
  return `${salt.toString("hex")}:${h.toString("hex")}`;
}
export async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [s, h] = stored.split(":");
  if (!s || !h) return false;
  const got = await scryptAsync(pw, Buffer.from(s, "hex"));
  const want = Buffer.from(h, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Один раз при старте, поэтому синхронно: нужен для выравнивания времени ответа при неизвестной почте.
const DUMMY_HASH = (() => { const salt = crypto.randomBytes(16); return `${salt.toString("hex")}:${crypto.scryptSync("x", salt, 64).toString("hex")}`; })();

/* ---------- регистрация и вход ---------- */
export async function registerCompany(company: string, name: string, email: string, password: string): Promise<User> {
  const em = email.trim().toLowerCase();
  if (!company.trim() || !name.trim()) throw new UserError("Укажите название компании и своё имя");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new UserError("Некорректная почта");
  if (password.length < 8) throw new UserError("Пароль короче 8 символов");
  if (password.length > 200) throw new UserError("Пароль слишком длинный");
  const hash = await hashPassword(password); // до блокировки базы: хеширование медленное
  // Компания и владелец создаются вместе: иначе при сбое остаётся компания без пользователя.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM users WHERE lower(email) = ?").get(em)) throw new UserError("Эта почта уже зарегистрирована");
    const c = db.prepare("INSERT INTO companies (name, created) VALUES (?, ?)").run(company.trim(), now());
    const u = db.prepare(
      "INSERT INTO users (company_id, email, name, role, pass_hash, consent_at, created, email_verified) VALUES (?, ?, ?, 'owner', ?, ?, ?, 0)"
    ).run(Number(c.lastInsertRowid), em, name.trim(), hash, now(), now());
    db.exec("COMMIT");
    return { id: Number(u.lastInsertRowid), company_id: Number(c.lastInsertRowid), email: em, name: name.trim(), role: "owner" };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/* ---------- подтверждение почты ---------- */
try { db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1'); } catch { /* колонка уже есть: прежние пользователи считаются подтверждёнными */ }
db.exec('CREATE TABLE IF NOT EXISTS email_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL)');
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const VERIFY_TTL_MS = 48 * 3600 * 1000;
export function isEmailVerified(userId: number): boolean {
  return Number((db.prepare('SELECT email_verified AS v FROM users WHERE id = ?').get(userId) as { v: number } | undefined)?.v ?? 0) === 1;
}
export function createEmailToken(userId: number): string {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('DELETE FROM email_tokens WHERE user_id = ?').run(userId);
  db.prepare('INSERT INTO email_tokens (token_hash, user_id, expires) VALUES (?, ?, ?)').run(sha(token), userId, now() + VERIFY_TTL_MS);
  return token;
}
export function confirmEmail(token: string): boolean {
  const row = db.prepare('SELECT user_id, expires FROM email_tokens WHERE token_hash = ?').get(sha(String(token))) as { user_id: number; expires: number } | undefined;
  if (!row || row.expires < now()) return false;
  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(row.user_id);
  db.prepare('DELETE FROM email_tokens WHERE user_id = ?').run(row.user_id);
  return true;
}

export async function addUser(companyId: number, name: string, email: string, role: Role, password: string): Promise<User> {
  const em = email.trim().toLowerCase();
  if (!name.trim()) throw new UserError("Укажите имя");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new UserError("Некорректная почта");
  if (password.length < 8) throw new UserError("Пароль короче 8 символов");
  if (!["rop", "mgr"].includes(role)) throw new UserError("Роль: rop или mgr");
  if (password.length > 200) throw new UserError("Пароль слишком длинный");
  const hash = await hashPassword(password);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM users WHERE lower(email) = ?").get(em)) throw new UserError("Эта почта уже занята");
    const staff = Number((db.prepare("SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND role != 'owner' AND active = 1").get(companyId) as { n: number }).n);
    if (staff >= managerLimit(companyId)) throw new UserError(`На вашем тарифе до ${managerLimit(companyId)} сотрудников. Перейдите на старший тариф в разделе «Тарифы».`);
    const u = db.prepare(
      "INSERT INTO users (company_id, email, name, role, pass_hash, created) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(companyId, em, name.trim(), role, hash, now());
    db.exec("COMMIT");
    return { id: Number(u.lastInsertRowid), company_id: companyId, email: em, name: name.trim(), role };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export async function login(email: string, password: string): Promise<User | null> {
  const row = db.prepare("SELECT * FROM users WHERE lower(email) = ?").get(email.trim().toLowerCase()) as
    (User & { pass_hash: string }) | undefined;
  // Считаем хеш и для несуществующей почты, чтобы по времени ответа нельзя было угадать, что почта есть.
  const ok = await checkPassword(password.slice(0, 200), row?.pass_hash ?? DUMMY_HASH);
  if (!row || !ok) return null;
  if ((row as { active?: number }).active === 0) throw new UserError("DISABLED");
  return { id: row.id, company_id: row.company_id, email: row.email, name: row.name, role: row.role };
}

export const SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
export function startSession(userId: number): string {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)").run(token, userId, now() + SESSION_TTL_MS);
  return token;
}
export function userBySession(token: string | undefined): User | null {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.id, u.company_id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires > ? AND u.active = 1`
  ).get(token, now()) as User | undefined;
  return row ?? null;
}
export function endSession(token: string) { db.prepare("DELETE FROM sessions WHERE token = ?").run(token); }

// Что продаёт компания: подставляется в промпт клиента, чтобы тренажёр не был привязан к одной нише.
try { db.exec("ALTER TABLE companies ADD COLUMN product TEXT"); } catch { /* колонка уже есть */ }
export function getProduct(companyId: number): string {
  return ((db.prepare("SELECT product FROM companies WHERE id = ?").get(companyId) as { product: string | null } | undefined)?.product ?? "").trim();
}
try { db.exec('ALTER TABLE companies ADD COLUMN avg_check INTEGER'); } catch { /* колонка уже есть */ }
export function getAvgCheck(companyId: number): number {
  return Number((db.prepare('SELECT avg_check FROM companies WHERE id = ?').get(companyId) as { avg_check: number | null } | undefined)?.avg_check ?? 0) || 0;
}
export function setAvgCheck(companyId: number, v: number) {
  if (!Number.isFinite(v) || v < 0 || v > 1e9) throw new UserError('Средний чек: число от 0 до 1 000 000 000');
  db.prepare('UPDATE companies SET avg_check = ? WHERE id = ?').run(Math.round(v), companyId);
}
export function setProduct(companyId: number, product: string) {
  db.prepare("UPDATE companies SET product = ? WHERE id = ?").run(product.trim().slice(0, 300), companyId);
}

/* ---------- свои возражения ---------- */
export type CustomObjection = { id: string; title: string; phrase: string; custom: true };
export function listObjections(companyId: number): CustomObjection[] {
  return (db.prepare("SELECT id, title, phrase FROM objections WHERE company_id = ? ORDER BY created").all(companyId) as { id: number; title: string; phrase: string }[])
    .map((r) => ({ id: "o" + r.id, title: r.title, phrase: r.phrase, custom: true as const }));
}
export function addObjection(user: User, title: string, phrase: string): CustomObjection {
  const t = title.trim().slice(0, 60);
  if (!t) throw new UserError("Напишите возражение");
  if (Number((db.prepare("SELECT COUNT(*) AS n FROM objections WHERE company_id = ?").get(user.company_id) as { n: number }).n) >= 40) throw new UserError("Достигнут предел в 40 своих возражений");
  const p = (phrase.trim() || t).slice(0, 200);
  const r = db.prepare("INSERT INTO objections (company_id, created_by, created, title, phrase) VALUES (?, ?, ?, ?, ?)").run(user.company_id, user.id, now(), t, p);
  return { id: "o" + Number(r.lastInsertRowid), title: t, phrase: p, custom: true };
}
export function deleteObjection(user: User, id: string): boolean {
  const n = /^o(\d+)$/.exec(id)?.[1];
  if (!n) return false;
  const row = db.prepare("SELECT created_by FROM objections WHERE id = ? AND company_id = ?").get(Number(n), user.company_id) as { created_by: number } | undefined;
  if (!row || (row.created_by !== user.id && user.role === "mgr")) return false;
  db.prepare("DELETE FROM objections WHERE id = ?").run(Number(n));
  return true;
}
/** Фразы по списку id: и встроенные, и свои. Чужие и несуществующие пропускаются. */
export function objectionPhrases(companyId: number, ids: string[], builtin: (id: string) => string | undefined): string[] {
  const mine = new Map(listObjections(companyId).map((o) => [o.id, o.phrase]));
  return ids.map((i) => mine.get(i) ?? builtin(i)).filter((x): x is string => !!x);
}

/* ---------- фото клиентов (удалено, оставлен только каталог для чистки старых файлов) ---------- */
const photoDir = path.join(dir, "photos");

/* ---------- свои клиенты ---------- */
type ClientRow = { id: number; photo?: string | null; created_by: number; name: string; role: string; company: string | null; industry: string | null; difficulty: string; gender: string; character: string; description: string | null };
const toClient = (r: ClientRow, userId: number): ClientDef => ({
  id: "c" + r.id, name: r.name, role: r.role, company: r.company ?? "", industry: r.industry ?? "",
  difficulty: (["easy", "medium", "hard"].includes(r.difficulty) ? r.difficulty : "medium") as Difficulty,
  gender: (r.gender === "f" ? "f" : "m") as Gender, character: r.character, description: r.description ?? "", builtin: false, mine: r.created_by === userId,
});
export function listCustomClients(user: User): ClientDef[] {
  return (db.prepare("SELECT * FROM clients WHERE company_id = ? ORDER BY created DESC").all(user.company_id) as ClientRow[]).map((r) => toClient(r, user.id));
}
export function customClient(companyId: number, id: string): ClientDef | null {
  const n = /^c(\d+)$/.exec(id)?.[1];
  if (!n) return null;
  const r = db.prepare("SELECT * FROM clients WHERE id = ? AND company_id = ?").get(Number(n), companyId) as ClientRow | undefined;
  return r ? toClient(r, 0) : null;
}
export function addClient(user: User, f: { name: string; role: string; company: string; industry: string; difficulty: string; gender: string; character: string; description: string }): ClientDef {
  if (!f.name.trim()) throw new UserError("Укажите имя клиента");
  if (!f.role.trim()) throw new UserError("Укажите должность");
  const own = (db.prepare("SELECT COUNT(*) AS n FROM clients WHERE company_id = ?").get(user.company_id) as { n: number }).n;
  if (Number(own) >= 50) throw new UserError("Достигнут предел в 50 своих клиентов. Удалите ненужных.");
  const diff = ["easy", "medium", "hard"].includes(f.difficulty) ? f.difficulty : "medium";
  const r = db.prepare(
    "INSERT INTO clients (company_id, created_by, created, name, role, company, industry, difficulty, gender, character, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(user.company_id, user.id, now(), f.name.trim().slice(0, 80), f.role.trim().slice(0, 80), f.company.trim().slice(0, 80), f.industry.trim().slice(0, 60), diff,
    f.gender === "f" ? "f" : "m", validCharacter(f.character), f.description.trim().slice(0, 600));
  return customClient(user.company_id, "c" + Number(r.lastInsertRowid))!;
}
export function deleteClient(user: User, id: string): boolean {
  const n = /^c(\d+)$/.exec(id)?.[1];
  if (!n) return false;
  const row = db.prepare("SELECT created_by, photo FROM clients WHERE id = ? AND company_id = ?").get(Number(n), user.company_id) as { created_by: number; photo: string | null } | undefined;
  if (!row || (row.created_by !== user.id && user.role === "mgr")) return false;
  db.prepare("DELETE FROM clients WHERE id = ?").run(Number(n));
  if (row.photo) { try { fs.rmSync(path.join(photoDir, path.basename(row.photo)), { force: true }); } catch { /* уже нет */ } }
  return true;
}

/* ---------- скрытые типовые клиенты ---------- */
// Типовых клиентов не удаляют (они зашиты в коде на все компании), а скрывают для своей компании.
export function hiddenBuiltinIds(companyId: number): Set<string> {
  return new Set((db.prepare("SELECT client_id FROM hidden_clients WHERE company_id = ?").all(companyId) as { client_id: string }[]).map((r) => r.client_id));
}
export function hideBuiltinClient(user: User, id: string): boolean {
  if (user.role === "mgr" || !builtinClient(id)) return false;
  db.prepare("INSERT OR IGNORE INTO hidden_clients (company_id, client_id) VALUES (?, ?)").run(user.company_id, id);
  return true;
}

export function getVoice(userId: number): VoiceSettings {
  const r = db.prepare("SELECT voice, voice_role, voice_speed FROM user_settings WHERE user_id = ?").get(userId) as
    { voice: string | null; voice_role: string | null; voice_speed: number | null } | undefined;
  return cleanVoice({ voice: r?.voice, role: r?.voice_role, speed: r?.voice_speed });
}
export function saveVoice(userId: number, v: VoiceSettings) {
  db.prepare(
    `INSERT INTO user_settings (user_id, voice, voice_role, voice_speed) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET voice = excluded.voice, voice_role = excluded.voice_role, voice_speed = excluded.voice_speed`
  ).run(userId, v.voice, v.role, v.speed);
}
export function renameUser(userId: number, name: string) {
  if (!name.trim()) throw new UserError("Имя не может быть пустым");
  db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name.trim().slice(0, 80), userId);
}
export function renameCompany(companyId: number, name: string) {
  if (!name.trim()) throw new UserError("Название компании не может быть пустым");
  db.prepare("UPDATE companies SET name = ? WHERE id = ?").run(name.trim().slice(0, 120), companyId);
}

export async function changePassword(userId: number, current: string, next: string, keepToken: string | undefined): Promise<void> {
  const row = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(userId) as { pass_hash: string } | undefined;
  if (!row || !(await checkPassword(current, row.pass_hash))) throw new UserError("Текущий пароль неверный");
  if (next.length < 8) throw new UserError("Новый пароль короче 8 символов");
  if (next === current) throw new UserError("Новый пароль совпадает со старым");
  db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(await hashPassword(next), userId);
  // Выходим со всех остальных устройств: если пароль утёк, старые сессии не должны жить.
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(userId, keepToken ?? "");
}

/* ---------- звонки ---------- */
type CallRow = {
  id: number; manager_id: number | null; manager_name?: string | null; filename: string; created: number; status: string;
  error: string | null; duration: number | null; score: number | null; loss_at: number | null;
  rejected: number | null; model: string | null; mock: number; transcript: string | null; findings: string | null;
};

export const FREE_MINUTES_LIMIT = TRIAL.minutes;

/** Сколько минут распознавания ещё можно потратить. Звонки, которые не удалось обработать, лимит не расходуют. */
export function minutesLeft(companyId: number): number { return quota(companyId).left; }

export type CompanyPlan = { plan: Plan | null; until: number | null };
/** Текущий оплаченный тариф. Истёк срок — компания возвращается к пробному режиму. */
export function companyPlan(companyId: number): CompanyPlan {
  const r = db.prepare("SELECT plan, plan_until FROM companies WHERE id = ?").get(companyId) as { plan: string | null; plan_until: number | null } | undefined;
  const plan = planById(r?.plan);
  if (!plan || !r?.plan_until || r.plan_until <= now()) return { plan: null, until: r?.plan_until ?? null };
  return { plan, until: r.plan_until };
}
/**
 * Лимит — в минутах распознанного аудио: на тарифе за последние 30 дней, в пробном режиме за всё время.
 * Длительность известна только у обработанных звонков (SUM игнорирует ещё не готовые и неудачные —
 * у них duration не задан), поэтому новая загрузка не вычитается из остатка заранее.
 */
export function quota(companyId: number): { limit: number; used: number; left: number; trial: boolean } {
  const { plan } = companyPlan(companyId);
  const since = plan ? now() - PERIOD_MS : 0;
  const sec = Number((db.prepare("SELECT COALESCE(SUM(duration), 0) as sec FROM calls WHERE company_id = ? AND status != 'error' AND created > ?").get(companyId, since) as { sec: number }).sec);
  const used = Math.round(sec / 60);
  const limit = plan ? plan.minutes : TRIAL.minutes;
  return { limit, used, left: limit - used, trial: !plan };
}
export function managerLimit(companyId: number): number { return companyPlan(companyId).plan?.managers ?? TRIAL.managers; }

/** Тренажёр лимитом минут не ограничен — платных звонков нет, но LLM/TTS всё равно стоят денег. */
export function trainerQuota(companyId: number): { limit: number | null; left: number | null } {
  if (companyPlan(companyId).plan) return { limit: null, left: null };
  const used = Number((db.prepare("SELECT COUNT(*) as n FROM trainings WHERE company_id = ?").get(companyId) as { n: number }).n);
  return { limit: TRIAL.trainerCalls, left: Math.max(0, TRIAL.trainerCalls - used) };
}

/** Включает тариф на 30 дней от конца текущего (или от сейчас). */
export function activatePlan(companyId: number, planId: string, periods = 1): number {
  const plan = planById(planId);
  if (!plan) throw new UserError("Неизвестный тариф");
  const cur = companyPlan(companyId);
  // Любая покупка продлевает подписку с конца уже оплаченного периода; смена тарифа
  // применяется сразу, но не сжигает оставшееся оплаченное время.
  const base = cur.until && cur.until > now() ? cur.until : now();
  const until = base + PERIOD_MS * Math.max(1, periods | 0);
  db.prepare("UPDATE companies SET plan = ?, plan_until = ? WHERE id = ?").run(plan.id, until, companyId);
  return until;
}
export function createCall(companyId: number, uploadedBy: number, managerId: number | null, filename: string, reservedSeconds = 0): number {
  db.exec("BEGIN IMMEDIATE"); // проверка лимита и вставка — одним шагом, иначе параллельные загрузки обходят лимит
  try {
    const q = quota(companyId);
    const required = Math.ceil(Math.max(0, reservedSeconds) / 60);
    if (q.left <= 0 || (required > 0 && q.left < required)) throw new UserError(q.trial ? `Пробных минут распознавания недостаточно для этого файла. Выберите тариф в разделе «Тарифы».` : "Оставшихся минут тарифа недостаточно для этого файла. Перейдите на старший тариф в разделе «Тарифы».");
    const r = db.prepare(
      "INSERT INTO calls (company_id, manager_id, uploaded_by, filename, created, status, duration) VALUES (?, ?, ?, ?, ?, 'processing', ?)"
    ).run(companyId, managerId, uploadedBy, filename, now(), reservedSeconds || null);
    db.exec("COMMIT");
    return Number(r.lastInsertRowid);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function finishCall(id: number, d: {
  duration: number; score: number | null; lossAt: number | null; rejected: number; model: string; mock: boolean;
  transcript: unknown; findings: unknown; kind?: "talk" | "no_contact"; reason?: string;
}) {
  db.prepare(
    `UPDATE calls SET status='done', error=NULL, duration=?, score=?, loss_at=?, rejected=?, model=?, mock=?, transcript=?, findings=?, kind=?, reason=? WHERE id=?`
  ).run(d.duration, d.score, d.lossAt, d.rejected, d.model, d.mock ? 1 : 0, JSON.stringify(d.transcript), JSON.stringify(d.findings), d.kind ?? "talk", d.reason ?? null, id);
}
export function failCall(id: number, error: string) {
  db.prepare("UPDATE calls SET status='error', error=? WHERE id=?").run(error, id);
}
/** Только при старте процесса: к этому моменту очередь в памяти пуста, и всё, что в статусе processing, уже никто не обрабатывает. Если сервер перезапустили посреди обработки, такие звонки не должны висеть вечно. */
export function failStuckCalls() {
  db.prepare("UPDATE calls SET status='error', error='Обработка прервана перезапуском сервера. Загрузите запись заново.' WHERE status='processing'").run();
}

/** Битая запись в базе не должна ронять весь список или дашборд. */
function safeParse(s: string | null): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

/* ---------- версии схемы ---------- */
// Старые базы доведены до актуального вида идемпотентными ALTER выше, версия 1 — это они. Новые изменения схемы добавлять сюда:
// каждая запись выполняется один раз, в транзакции, и версия базы (PRAGMA user_version) растёт вместе с ней.
export const MIGRATIONS: string[][] = [
  [], // 1: исходная схема
  [ // 2: тарифы и оплата
    "ALTER TABLE companies ADD COLUMN plan TEXT",
    "ALTER TABLE companies ADD COLUMN plan_until INTEGER",
    `CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), plan TEXT NOT NULL, amount INTEGER NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, paid_at INTEGER, provider TEXT NOT NULL DEFAULT 'yookassa'
    )`,
    "CREATE INDEX IF NOT EXISTS payments_company ON payments(company_id, created)",
  ],
  [ // 3: интеграции с CRM
    "ALTER TABLE calls ADD COLUMN external_id TEXT",
    "CREATE INDEX IF NOT EXISTS calls_external ON calls(company_id, external_id)",
    `CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), created_by INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER NOT NULL DEFAULT 0
    )`,
    "CREATE INDEX IF NOT EXISTS api_keys_company ON api_keys(company_id)",
    `CREATE TABLE IF NOT EXISTS webhooks (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id), url TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      last_status TEXT, last_at INTEGER
    )`,
  ],
  [ // 4: скрытые типовые клиенты тренажёра (встроенных нельзя удалить из кода — только скрыть для своей компании)
    `CREATE TABLE IF NOT EXISTS hidden_clients (
      company_id INTEGER NOT NULL REFERENCES companies(id), client_id TEXT NOT NULL, PRIMARY KEY (company_id, client_id)
    )`,
  ],
];
export function migrate(): number {
  let v = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  while (v < MIGRATIONS.length) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const sql of MIGRATIONS[v]!) db.exec(sql);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    v++;
  }
  return v;
}

/* ---------- записи звонков ---------- */
// Аудио лежит в каталоге данных на сервере, доступ только через кабинет по правам роли. Срок хранения ограничен, см. purgeAudio.
for (const ddl of [
  "ALTER TABLE calls ADD COLUMN audio TEXT",
  "ALTER TABLE calls ADD COLUMN kind TEXT",      // talk | no_contact: до ЛПР не дозвонились, в статистику не идёт
  "ALTER TABLE calls ADD COLUMN reason TEXT",
  "ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE users ADD COLUMN recovery_hash TEXT",
  "ALTER TABLE clients ADD COLUMN photo TEXT",
]) { try { db.exec(ddl); } catch { /* колонка уже есть */ } }
migrate();
export const audioDir = path.join(dir, "audio");
fs.mkdirSync(audioDir, { recursive: true });
export const AUDIO_DAYS = Math.max(1, Number(process.env.AUDIO_RETENTION_DAYS) || 30);
export const audioFile = (name: string) => path.join(audioDir, path.basename(name));
export function setAudio(id: number, name: string) { db.prepare("UPDATE calls SET audio = ? WHERE id = ?").run(name, id); }
export function audioOf(user: User, id: number): { file: string; name: string; filename: string } | null {
  const row = db.prepare("SELECT audio, manager_id, filename FROM calls WHERE id = ? AND company_id = ?").get(id, user.company_id) as
    { audio: string | null; manager_id: number | null; filename: string } | undefined;
  if (!row?.audio) return null;
  if (user.role === "mgr" && row.manager_id !== user.id) return null;
  const file = audioFile(row.audio);
  return fs.existsSync(file) ? { file, name: row.audio, filename: row.filename } : null;
}
/** Удаляет записи старше срока хранения. Текст разговора и оценка остаются. */
export function purgeAudio(days = AUDIO_DAYS): number {
  const rows = db.prepare("SELECT id, audio FROM calls WHERE audio IS NOT NULL AND created < ?").all(now() - days * 24 * 3600 * 1000) as { id: number; audio: string }[];
  for (const r of rows) {
    try { fs.rmSync(audioFile(r.audio), { force: true }); } catch { /* файла уже нет */ }
    db.prepare("UPDATE calls SET audio = NULL WHERE id = ?").run(r.id);
  }
  return rows.length;
}

const CALL_SELECT =`SELECT c.*, u.name AS manager_name FROM calls c LEFT JOIN users u ON u.id = c.manager_id`;

/** Менеджер видит только свои звонки, руководитель и владелец — все в компании. */
export function listCalls(user: User, offset = 0, limit = 500): Omit<CallRow, "transcript" | "findings">[] {
  const mine = user.role === "mgr" ? " AND c.manager_id = ?" : "";
  const args: number[] = user.role === "mgr" ? [user.company_id, user.id] : [user.company_id];
  const rows = db.prepare(`${CALL_SELECT} WHERE c.company_id = ?${mine} ORDER BY c.created DESC LIMIT ? OFFSET ?`).all(...args, Math.min(Math.max(1, limit | 0), 500), Math.max(0, offset | 0)) as CallRow[];
  return rows.map(({ transcript: _t, findings: _f, ...rest }) => rest);
}
export function countCalls(user: User): number {
  const mine = user.role === "mgr" ? " AND manager_id = ?" : "";
  const args: number[] = user.role === "mgr" ? [user.company_id, user.id] : [user.company_id];
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE company_id = ?${mine}`).get(...args) as { n: number }).n);
}
export function getCall(user: User, id: number) {
  const row = db.prepare(`${CALL_SELECT} WHERE c.id = ? AND c.company_id = ?`).get(id, user.company_id) as CallRow | undefined;
  if (!row) return null;
  if (user.role === "mgr" && row.manager_id !== user.id) return null;
  return { ...row, transcript: safeParse(row.transcript), findings: safeParse(row.findings) };
}
export function deleteCall(user: User, id: number): boolean {
  if (user.role === "mgr") return false;
  const a = db.prepare("SELECT audio FROM calls WHERE id = ? AND company_id = ?").get(id, user.company_id) as { audio: string | null } | undefined;
  const ok = Number(db.prepare("DELETE FROM calls WHERE id = ? AND company_id = ?").run(id, user.company_id).changes) > 0;
  if (ok && a?.audio) { try { fs.rmSync(audioFile(a.audio), { force: true }); } catch { /* файла уже нет */ } }
  return ok;
}

/* ---------- команда ---------- */
export function listUsers(companyId: number) {
  return db.prepare("SELECT id, name, email, role, active, created FROM users WHERE company_id = ? ORDER BY created").all(companyId);
}
/* ---------- управление сотрудниками ---------- */
type Member = { id: number; role: Role; active: number };
const member = (companyId: number, id: number) => db.prepare("SELECT id, role, active FROM users WHERE id = ? AND company_id = ?").get(id, companyId) as Member | undefined;

/** Отключает или возвращает сотрудника. Владелец управляет всеми, руководитель только менеджерами. Себя и владельца отключить нельзя. */
export function setActive(actor: User, targetId: number, active: boolean) {
  const t = member(actor.company_id, targetId);
  if (!t || actor.role === "mgr") throw new UserError("Нет прав");
  if (t.id === actor.id) throw new UserError("Себя отключить нельзя");
  if (t.role === "owner") throw new UserError("Владельца отключить нельзя");
  if (actor.role === "rop" && t.role !== "mgr") throw new UserError("Руководитель может управлять только менеджерами");
  db.prepare("UPDATE users SET active = ? WHERE id = ?").run(active ? 1 : 0, targetId);
  if (!active) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId); // сразу выкидываем из кабинета
}
export function changeRole(actor: User, targetId: number, role: string) {
  const t = member(actor.company_id, targetId);
  if (!t || actor.role !== "owner") throw new UserError("Роль меняет только владелец");
  if (t.id === actor.id || t.role === "owner") throw new UserError("Роль владельца изменить нельзя");
  if (role !== "rop" && role !== "mgr") throw new UserError("Роль: руководитель или менеджер");
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, targetId);
}
/** Удаляет сотрудника насовсем: почта освобождается, его звонки остаются в компании без менеджера. */
export function deleteUser(actor: User, targetId: number) {
  const t = member(actor.company_id, targetId);
  if (!t || actor.role !== "owner") throw new UserError("Удалять сотрудников может только владелец");
  if (t.id === actor.id || t.role === "owner") throw new UserError("Владельца удалить нельзя");
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE calls SET manager_id = NULL WHERE manager_id = ?").run(targetId);
    db.prepare("UPDATE calls SET uploaded_by = NULL WHERE uploaded_by = ?").run(targetId);
    db.prepare("UPDATE clients SET created_by = ? WHERE created_by = ?").run(actor.id, targetId);
    db.prepare("DELETE FROM trainings WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM user_settings WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM users WHERE id = ?").run(targetId);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/* ---------- код восстановления: вход без почты, если забыл пароль ---------- */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Выдаёт новый код и сохраняет только его хеш: показать код можно один раз. Старый код перестаёт работать. */
export async function createRecoveryCode(userId: number): Promise<string> {
  const bytes = crypto.randomBytes(16);
  const raw = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  db.prepare("UPDATE users SET recovery_hash = ? WHERE id = ?").run(await hashPassword(raw), userId);
  return raw.match(/.{1,4}/g)!.join("-");
}
export function hasRecoveryCode(userId: number): boolean {
  return !!(db.prepare("SELECT recovery_hash FROM users WHERE id = ?").get(userId) as { recovery_hash: string | null } | undefined)?.recovery_hash;
}
export async function recoverPassword(email: string, code: string, next: string): Promise<boolean> {
  if (next.length < 8) throw new UserError("Новый пароль короче 8 символов");
  const row = db.prepare("SELECT id, recovery_hash, active FROM users WHERE lower(email) = ?").get(email.trim().toLowerCase()) as
    { id: number; recovery_hash: string | null; active: number } | undefined;
  const raw = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  // Хеш считаем и для несуществующей почты: по времени ответа нельзя понять, есть ли такой пользователь.
  const ok = await checkPassword(raw, row?.recovery_hash ?? DUMMY_HASH);
  if (!row || !row.recovery_hash || !ok || row.active === 0) return false;
  db.prepare("UPDATE users SET pass_hash = ?, recovery_hash = NULL WHERE id = ?").run(await hashPassword(next), row.id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.id);
  return true;
}

export function managerBelongs(companyId: number, userId: number): boolean {
  return !!db.prepare("SELECT 1 FROM users WHERE id = ? AND company_id = ?").get(userId, companyId);
}

/* ---------- тренировки ---------- */
export function saveTraining(user: User, d: { score: number; model: string; transcript: unknown; findings: unknown }) {
  db.prepare("INSERT INTO trainings (company_id, user_id, created, score, model, transcript, findings) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(user.company_id, user.id, now(), d.score, d.model, JSON.stringify(d.transcript), JSON.stringify(d.findings));
}
export function listTrainings(user: User) {
  const scope = user.role === "mgr" ? " AND t.user_id = ?" : "";
  const args: number[] = user.role === "mgr" ? [user.company_id, user.id] : [user.company_id];
  return db.prepare(
    `SELECT t.id, t.created, t.score, t.model, u.name AS user_name FROM trainings t JOIN users u ON u.id = t.user_id
     WHERE t.company_id = ?${scope} ORDER BY t.created DESC LIMIT 100`
  ).all(...args);
}

/* ---------- рейтинг менеджеров ---------- */
export type Level = { key: string; name: string };
export const levelOf = (score: number | null): Level =>
  score == null ? { key: "none", name: "Нет данных" }
  : score >= 80 ? { key: "expert", name: "Эксперт" }
  : score >= 65 ? { key: "pro", name: "Уверенный" }
  : score >= 45 ? { key: "grow", name: "Растёт" }
  : { key: "new", name: "Новичок" };

/** Места по среднему баллу разобранных звонков за период. Менеджеры без звонков идут в конце без места. */
export function ranking(user: User, days: number) {
  const span = days * 24 * 3600 * 1000, t = now();
  const rows = db.prepare(
    `SELECT u.id, u.name,
       (SELECT COUNT(*) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ?) AS calls,
       (SELECT AVG(c.score) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ?) AS avg,
       (SELECT AVG(c.score) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ? AND c.created < ?) AS prev,
       (SELECT COUNT(*) FROM trainings x WHERE x.user_id = u.id AND x.created >= ?) AS trainings
     FROM users u WHERE u.company_id = ? AND u.role = 'mgr'`
  ).all(t - span, t - span, t - 2 * span, t - span, t - span, user.company_id) as
    { id: number; name: string; calls: number; avg: number | null; prev: number | null; trainings: number }[];
  const list = rows.map((r) => {
    const avg = r.avg == null ? null : Math.round(r.avg);
    const prev = r.prev == null ? null : Math.round(r.prev);
    return { id: r.id, name: r.name, calls: Number(r.calls), trainings: Number(r.trainings), avg, delta: avg != null && prev != null ? avg - prev : null, level: levelOf(avg), place: 0 };
  }).sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1) || b.calls - a.calls || a.name.localeCompare(b.name, "ru"));
  let place = 0;
  for (const r of list) r.place = r.avg == null ? 0 : ++place;
  return { days, ranked: place, list, meId: user.role === "mgr" ? user.id : null };
}

/* ---------- сводка для дашборда ---------- */
export function stats(user: User) {
  const mine = user.role === "mgr" ? " AND manager_id = ?" : "";
  const args: number[] = user.role === "mgr" ? [user.company_id, user.id] : [user.company_id];
  const done = db.prepare(
    `SELECT id, manager_id, created, score, loss_at, findings FROM calls WHERE company_id = ?${mine} AND status='done' AND COALESCE(kind,'talk') = 'talk' ORDER BY created DESC LIMIT 5000`
  ).all(...args) as { id: number; manager_id: number | null; created: number; score: number; loss_at: number | null; findings: string }[];

  const total = done.length;
  const avg = total ? Math.round(done.reduce((s, c) => s + c.score, 0) / total) : null;

  // По менеджерам
  const names = new Map<number, string>(
    (db.prepare("SELECT id, name FROM users WHERE company_id = ?").all(user.company_id) as { id: number; name: string }[]).map((u) => [u.id, u.name])
  );
  const byMgr = new Map<number | null, { n: number; sum: number }>();
  for (const c of done) {
    const e = byMgr.get(c.manager_id) ?? { n: 0, sum: 0 };
    e.n++; e.sum += c.score; byMgr.set(c.manager_id, e);
  }
  const managers = [...byMgr.entries()].map(([id, e]) => ({
    id, name: id ? names.get(id) ?? "—" : "Не назначен", calls: e.n, score: Math.round(e.sum / e.n),
  })).sort((a, b) => a.score - b.score);

  // Динамика по неделям (последние 8)
  const weekMs = 7 * 24 * 3600 * 1000;
  const end = Date.now();
  const weeks: { from: number; calls: number; score: number | null }[] = [];
  for (let i = 7; i >= 0; i--) {
    const from = end - (i + 1) * weekMs, to = end - i * weekMs;
    const inW = done.filter((c) => c.created >= from && c.created < to);
    weeks.push({ from, calls: inW.length, score: inW.length ? Math.round(inW.reduce((s, c) => s + c.score, 0) / inW.length) : null });
  }

  // Что хуже всего: доля звонков, где пункт карты не выполнен
  const bad = new Map<string, { bad: number; seen: number }>();
  for (const c of done) {
    for (const f of (safeParse(c.findings) ?? []) as { code: string; verdict: string }[]) {
      if (f.verdict === "na") continue;
      const e = bad.get(f.code) ?? { bad: 0, seen: 0 };
      e.seen++; if (f.verdict === "bad") e.bad++;
      bad.set(f.code, e);
    }
  }
  const weakest = [...bad.entries()]
    .filter(([, e]) => e.seen >= 1)
    .map(([code, e]) => ({ code, share: Math.round((e.bad / e.seen) * 100), seen: e.seen }))
    .sort((a, b) => b.share - a.share).slice(0, 5);

  const nc = db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE company_id = ?${mine} AND status='done' AND kind = 'no_contact'`).get(...args) as { n: number };
  const noContact = Number(nc.n);
  const processing = Number((db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE company_id = ?${mine} AND status='processing'`).get(...args) as { n: number }).n);
  const qt = quota(user.company_id);
  const callLimit = qt.limit;
  const allCalls = qt.used;
  // Деньги: звонки за 30 дней с моментом потери × средний чек компании
  const since30 = now() - 30 * 24 * 3600 * 1000;
  const lost = done.filter((c) => c.loss_at != null && c.created >= since30);
  const avgCheck = getAvgCheck(user.company_id);
  const money = { avgCheck, lostCalls: lost.length, potentialLoss: lost.length * avgCheck };
  return { total, avg, managers, weeks, weakest, processing, callLimit, callsUsed: allCalls, noContact, attempts: total + noContact, money };
}

/** Управленческий аудит строится только на завершённых реальных разговорах с подтверждённым разбором. */
export function auditReport(user: User) {
  if (user.role === "mgr") throw new UserError("Нет доступа");
  const candidates = db.prepare(`SELECT id, created, duration, score, loss_at, findings, transcript FROM calls
    WHERE company_id = ? AND status='done' AND kind='talk' AND mock=0 AND duration > 0 AND score IS NOT NULL
    ORDER BY created DESC LIMIT 5000`).all(user.company_id) as { id:number; created:number; duration:number|null; score:number; loss_at:number|null; findings:string|null; transcript:string|null }[];
  // Берём новейшие звонки целиком, пока их суммарная длительность не превысит пробные 30 минут.
  const rows: typeof candidates = [];
  let selectedSeconds = 0;
  for (const c of candidates) {
    const seconds = c.duration ?? 0;
    if (seconds > 1800) continue;
    if (selectedSeconds + seconds > 1800) continue;
    rows.push(c); selectedSeconds += seconds;
  }
  const counts = new Map<string, {title:string; bad:number; seen:number; cites:{callId:number; at:number|null; quote:string; created:number}[]}>();
  let withoutStep = 0, duration = 0;
  for (const c of rows) {
    duration += c.duration ?? 0;
    const rawFindings = (safeParse(c.findings) ?? []) as {code:string; verdict:string; quote?:string; at?:number|null; demoted?:string}[];
    // Перепроверяем цитаты по сохранённой расшифровке: старые или повреждённые записи не должны стать «доказательством».
    const transcript = (safeParse(c.transcript) ?? { lines: [] }) as Transcript;
    const fs = guard(rawFindings, transcript).findings as typeof rawFindings;
    const nextStep = fs.find(f => f.code === "E1");
    if (nextStep?.verdict === "bad") withoutStep++;
    for (const f of fs) {
      if (f.verdict !== "bad" || !f.quote?.trim() || f.demoted) continue;
      const rubric = byCode.get(f.code); if (!rubric) continue;
      const e = counts.get(f.code) ?? {title:rubric.title,bad:0,seen:0,cites:[]};
      e.bad++; e.cites.push({callId:c.id, at:f.at ?? null, quote:f.quote, created:c.created}); counts.set(f.code,e);
    }
    for (const f of fs) if (byCode.has(f.code) && f.verdict !== "na") { const e=counts.get(f.code) ?? {title:byCode.get(f.code)!.title,bad:0,seen:0,cites:[]}; e.seen++; counts.set(f.code,e); }
  }
  const top = [...counts.entries()].map(([code,e])=>({code,title:e.title,count:e.bad,share:rows.length?Math.round(e.bad/rows.length*100):0,citations:e.cites.slice(0,8)})).filter(e=>e.count).sort((a,b)=>b.count-a.count).slice(0,3);
  const ready = rows.length >= 3;
  const recommendations = ready ? [
    top[0] ? `На планёрке разберите критерий «${top[0].title}» и проверьте его на следующих звонках по цитате и таймкоду.` : "На следующей неделе продолжайте проверять критерии оценочной карты: в этой выборке нет повторяющихся ошибок с подтверждёнными цитатами.",
    top[1] ? `На планёрке разберите критерий «${top[1].title}» и выберите звонок для повторного прослушивания.` : `Проверьте закрытие разговоров следующим шагом: сейчас его нет в ${withoutStep} из ${rows.length} звонков.`,
    top[2] ? `Назначьте выборочную проверку критерия «${top[2].title}» по цитате и секунде в следующих звонках.` : `Повторите аудит на следующей неделе и сравните результат с текущей выборкой из ${rows.length} звонков.`
  ] : [];
  const avgCheck = getAvgCheck(user.company_id);
  const selectedDates = rows.map(c=>c.created).sort((a,b)=>a-b);
  const lostCalls = rows.filter(c=>c.loss_at!==null).length;
  return {ready, minimumCalls:3, calls:rows.length, duration, volumeLimitSeconds:1800,
    periodFrom:selectedDates[0] ?? null, periodTo:selectedDates[selectedDates.length-1] ?? null,
    averageScore:rows.length?Math.round(rows.reduce((s,c)=>s+c.score,0)/rows.length):null,
    topErrors:top, withoutNextStep:rows.length?Math.round(withoutStep/rows.length*100):null, withoutNextStepCalls:withoutStep,
    potentialLoss:avgCheck>0?lostCalls*avgCheck:null, lostCalls, avgCheck, recommendations};
}

/* ---------- аналитика: радар по этапам, воронка, длительность ---------- */
const VERDICT_WEIGHT: Record<string, number> = { ok: 1, warn: 0.5, bad: 0 };

export function analytics(user: User, days: number, managerId: number | null) {
  const span = days * 24 * 3600 * 1000, since = now() - span;
  const scoped = user.role === "mgr" ? user.id : managerId;
  const rows = db.prepare(
    `SELECT id, manager_id, created, score, duration, findings FROM calls
     WHERE company_id = ? AND status = 'done' AND COALESCE(kind,'talk') = 'talk' AND created >= ?${scoped ? " AND manager_id = ?" : ""} ORDER BY created`
  ).all(...(scoped ? [user.company_id, since, scoped] : [user.company_id, since])) as
    { id: number; manager_id: number | null; created: number; score: number; duration: number | null; findings: string }[];

  const blocks = [...new Set(RUBRIC.map((c) => c.block))];
  const weight = new Map(RUBRIC.map((c) => [c.code, c.weight]));
  const blockOf = new Map(RUBRIC.map((c) => [c.code, c.block]));
  const gotB = new Map<string, number>(), maxB = new Map<string, number>(), reached = new Map<string, number>();
  const crit = new Map<string, { bad: number; seen: number }>();

  for (const c of rows) {
    const touched = new Set<string>();
    for (const f of (safeParse(c.findings) ?? []) as { code: string; verdict: string }[]) {
      const b = blockOf.get(f.code), w = weight.get(f.code);
      if (!b || !w || f.verdict === "na") continue;
      gotB.set(b, (gotB.get(b) ?? 0) + w * (VERDICT_WEIGHT[f.verdict] ?? 0));
      maxB.set(b, (maxB.get(b) ?? 0) + w);
      if (f.verdict === "ok" || f.verdict === "warn") touched.add(b);
      const e = crit.get(f.code) ?? { bad: 0, seen: 0 };
      e.seen++; if (f.verdict === "bad") e.bad++;
      crit.set(f.code, e);
    }
    for (const b of touched) reached.set(b, (reached.get(b) ?? 0) + 1);
  }
  const n = rows.length;
  const radar = blocks.map((b) => ({ block: b, pct: maxB.get(b) ? Math.round(((gotB.get(b) ?? 0) / maxB.get(b)!) * 100) : null }));
  const funnel = blocks.map((b) => ({ block: b, calls: reached.get(b) ?? 0, pct: n ? Math.round(((reached.get(b) ?? 0) / n) * 100) : 0 }));

  const edges = [60, 120, 240, 360, 600, Infinity], labels = ["< 1 мин", "1–2 мин", "2–4 мин", "4–6 мин", "6–10 мин", "> 10 мин"];
  const hist = labels.map((label) => ({ label, calls: 0, pct: 0 }));
  let dsum = 0, dn = 0;
  for (const c of rows) {
    if (c.duration == null) continue;
    dsum += c.duration; dn++;
    hist[edges.findIndex((e) => c.duration! < e)]!.calls++;
  }
  for (const h of hist) h.pct = dn ? Math.round((h.calls / dn) * 100) : 0;

  // Динамика: средний балл по неделям внутри периода (не больше 13 точек).
  const weekMs = 7 * 24 * 3600 * 1000, buckets = Math.min(13, Math.max(1, Math.ceil(days / 7)));
  const trend: { from: number; calls: number; score: number | null }[] = [];
  for (let i = buckets - 1; i >= 0; i--) {
    const from = now() - (i + 1) * weekMs, to = now() - i * weekMs;
    const inW = rows.filter((c) => c.created >= from && c.created < to);
    trend.push({ from, calls: inW.length, score: inW.length ? Math.round(inW.reduce((s, c) => s + c.score, 0) / inW.length) : null });
  }
  const weakest = [...crit.entries()].map(([code, e]) => ({ code, title: byCode.get(code)?.title ?? code, share: Math.round((e.bad / e.seen) * 100), seen: e.seen }))
    .sort((a, b) => b.share - a.share || b.seen - a.seen).slice(0, 5);
  const avg = n ? Math.round(rows.reduce((s, c) => s + c.score, 0) / n) : null;
  const managers = user.role === "mgr" ? [] : (db.prepare("SELECT id, name FROM users WHERE company_id = ? AND role = 'mgr' ORDER BY name").all(user.company_id) as { id: number; name: string }[]);
  return { days, calls: n, avg, avgDuration: dn ? Math.round(dsum / dn) : null, radar, funnel, hist, trend, weakest, level: levelOf(avg), managers, managerId: scoped ?? null };
}

/* ---------- заявки с сайта ---------- */
export function addLead(d: { name: string; contact: string; company: string; teamSize: string; note: string }) {
  const name = d.name.trim().slice(0, 120), contact = d.contact.trim().slice(0, 160);
  if (!name) throw new UserError("Укажите, как к вам обращаться");
  if (!/[@\d]/.test(contact) || contact.length < 5) throw new UserError("Укажите телефон или почту, чтобы мы могли связаться");
  db.prepare("INSERT INTO leads (created, name, contact, company, team_size, note, consent_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(now(), name, contact, d.company.trim().slice(0, 160), d.teamSize.slice(0, 40), d.note.trim().slice(0, 1000), now());
}
export function listLeads() {
  return db.prepare("SELECT id, created, name, contact, company, team_size, note FROM leads ORDER BY created DESC LIMIT 500").all();
}

const ADMIN_EMAIL = "dimasu2008@mail.ru";
export function isAdmin(user: User): boolean { return user.email === ADMIN_EMAIL && isEmailVerified(user.id); }

export function adminData() {
  const companies = db.prepare(`
    SELECT c.id, c.name, c.created,
      (SELECT email FROM users WHERE company_id = c.id AND role = 'owner' ORDER BY id LIMIT 1) as owner_email,
      (SELECT COUNT(*) FROM users WHERE company_id = c.id) as users,
      (SELECT COUNT(*) FROM calls WHERE company_id = c.id) as calls,
      (SELECT COUNT(*) FROM calls WHERE company_id = c.id AND status='done') as done
    FROM companies c ORDER BY c.created DESC
  `).all();
  const leads = listLeads();
  const totalCalls = Number((db.prepare("SELECT COUNT(*) as n FROM calls").get() as { n: number }).n);
  const totalUsers = Number((db.prepare("SELECT COUNT(*) as n FROM users").get() as { n: number }).n);
  return { companies, leads, totalCalls, totalUsers };
}
