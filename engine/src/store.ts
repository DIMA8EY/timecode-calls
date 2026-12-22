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
import { highRiskFailures } from "./score.js";
import type { Transcript } from "./types.js";

export const AUDIT_VOLUME_LIMIT_SECONDS = 100 * 60;
export const PARTNER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DATA_BASIS_ACK_VERSION = "1.0";
export const PARTNER_AGREEMENT_VERSION = "6.4";
export const PARTNER_TIER_THRESHOLDS = { silver: 29_990, gold: 59_870 } as const;

function tierThresholdsForAgreement(version: string) {
  if (version === "6.3" || version === "6.4") return PARTNER_TIER_THRESHOLDS;
  if (version === "6.2") return { silver: 20_000, gold: 59_870 };
  if (version === "6.1") return { silver: 20_000, gold: 60_000 };
  return { silver: 30_000, gold: 60_000 };
}

const dir = path.resolve(process.env.DATA_DIR || "data");
fs.mkdirSync(dir, { recursive: true });
// node:sqlite грузим через require: сборщик тестов не знает этот встроенный модуль.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => DB };
export const db = new DatabaseSync(path.join(dir, "moment.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
export function claimOnboarding(scope: "client" | "partner", accountId: number): boolean {
  return db.prepare("INSERT OR IGNORE INTO onboarding_seen(scope,account_id,seen_at) VALUES(?,?,?)").run(scope,accountId,Date.now()).changes === 1;
}

db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, blocked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS company_data_basis_acknowledgements (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  version TEXT NOT NULL, accepted_by INTEGER NOT NULL REFERENCES users(id), accepted_at INTEGER NOT NULL,
  UNIQUE(company_id, version)
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL,
  pass_hash TEXT NOT NULL, consent_at INTEGER, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS staff_login_tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  manager_id INTEGER REFERENCES users(id), uploaded_by INTEGER REFERENCES users(id),
  filename TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL,
  error TEXT, duration INTEGER, score INTEGER, loss_at INTEGER, rejected INTEGER,
  model TEXT, mock INTEGER DEFAULT 0, transcript TEXT, findings TEXT,
  audio_created_at INTEGER, transcript_created_at INTEGER, findings_created_at INTEGER,
  retention_legacy_hold INTEGER NOT NULL DEFAULT 0, legal_hold INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS trainings (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  user_id INTEGER NOT NULL REFERENCES users(id), created INTEGER NOT NULL,
  score INTEGER, model TEXT, transcript TEXT, findings TEXT,
  transcript_created_at INTEGER, findings_created_at INTEGER,
  retention_legacy_hold INTEGER NOT NULL DEFAULT 0, legal_hold INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS retention_events (
  id INTEGER PRIMARY KEY, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL, data_kind TEXT NOT NULL, action TEXT NOT NULL,
  created_at INTEGER NOT NULL, result TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY, created INTEGER NOT NULL, name TEXT NOT NULL, contact TEXT NOT NULL,
  company TEXT, team_size TEXT, note TEXT, consent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_applications (
  id INTEGER PRIMARY KEY, created INTEGER NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
  telegram TEXT NOT NULL, company TEXT, partner_type TEXT NOT NULL, note TEXT,
  agreement_version TEXT NOT NULL, agreement_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', blocked_from_status TEXT, blocked_partner_status TEXT
);
CREATE INDEX IF NOT EXISTS partner_applications_status ON partner_applications(status, created);
CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY, application_id INTEGER NOT NULL UNIQUE REFERENCES partner_applications(id),
  created INTEGER NOT NULL, code TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active', blocked_from_status TEXT
);
CREATE TABLE IF NOT EXISTS company_referrals (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id), partner_id INTEGER NOT NULL REFERENCES partners(id), code TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_commissions (
  id INTEGER PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id), company_id INTEGER NOT NULL REFERENCES companies(id),
  payment_id TEXT NOT NULL UNIQUE, payment_amount INTEGER NOT NULL, rate INTEGER NOT NULL, amount INTEGER NOT NULL,
  created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'available', note TEXT
);
CREATE INDEX IF NOT EXISTS partner_commissions_partner ON partner_commissions(partner_id, created);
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
for (const migration of [
  "ALTER TABLE companies ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE partner_applications ADD COLUMN blocked_from_status TEXT",
  "ALTER TABLE partner_applications ADD COLUMN blocked_partner_status TEXT",
  "ALTER TABLE partners ADD COLUMN blocked_from_status TEXT",
]) { try { db.exec(migration); } catch { /* колонка уже есть */ } }
// Просроченные сессии никто не удаляет сам: чистим при старте и раз в час.
const purgeSessions = () => { db.prepare("DELETE FROM sessions WHERE expires < ?").run(Date.now()); db.prepare("DELETE FROM staff_login_tokens WHERE expires < ?").run(Date.now()); };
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
export async function registerCompany(company: string, name: string, email: string, password: string, referralCode = "", consentVersion = "3.0", dataBasisVersion = DATA_BASIS_ACK_VERSION, role: "owner" | "rop" = "owner"): Promise<User> {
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
      "INSERT INTO users (company_id, email, name, role, pass_hash, consent_at, consent_version, created, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)"
    ).run(Number(c.lastInsertRowid), em, name.trim(), role, hash, now(), consentVersion, now());
    db.prepare("INSERT INTO company_data_basis_acknowledgements(company_id,version,accepted_by,accepted_at) VALUES(?,?,?,?)")
      .run(Number(c.lastInsertRowid), dataBasisVersion, Number(u.lastInsertRowid), now());
    const referredLead = db.prepare("SELECT referral_code FROM leads WHERE lower(trim(contact))=? AND referral_code IS NOT NULL AND referral_code<>'' ORDER BY created ASC,id ASC LIMIT 1").get(em) as {referral_code:string}|undefined;
    const code = (referredLead?.referral_code || referralCode).trim().slice(0, 40);
    if (code) {
      const partner = db.prepare("SELECT id FROM partners WHERE code = ? AND status = 'active'").get(code) as { id: number } | undefined;
      if (partner) db.prepare("INSERT OR IGNORE INTO company_referrals (company_id,partner_id,code,created) VALUES (?,?,?,?)").run(Number(c.lastInsertRowid), partner.id, code, now());
    }
    db.exec("COMMIT");
    return { id: Number(u.lastInsertRowid), company_id: Number(c.lastInsertRowid), email: em, name: name.trim(), role };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function hasDataBasisAcknowledgement(companyId: number): boolean {
  return !!db.prepare("SELECT 1 FROM company_data_basis_acknowledgements WHERE company_id=? AND version=?")
    .get(companyId, DATA_BASIS_ACK_VERSION);
}

export function acceptDataBasisAcknowledgement(user: User, version: string): boolean {
  if (user.role !== "owner" || version !== DATA_BASIS_ACK_VERSION) return false;
  db.prepare("INSERT OR IGNORE INTO company_data_basis_acknowledgements(company_id,version,accepted_by,accepted_at) VALUES(?,?,?,?)")
    .run(user.company_id, version, user.id, now());
  return hasDataBasisAcknowledgement(user.company_id);
}

/* ---------- подтверждение почты ---------- */
try { db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1'); } catch { /* колонка уже есть: прежние пользователи считаются подтверждёнными */ }
db.exec('CREATE TABLE IF NOT EXISTS email_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS password_reset_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL)');
db.exec(`CREATE TABLE IF NOT EXISTS problems (
 id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), code TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'new', assigned_rop_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
 owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL, due_at INTEGER, comment TEXT NOT NULL DEFAULT '',
 created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(company_id,code));
CREATE TABLE IF NOT EXISTS problem_managers (
 problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE, manager_id INTEGER NOT NULL,
 manager_name TEXT NOT NULL, PRIMARY KEY(problem_id,manager_id));
CREATE TABLE IF NOT EXISTS problem_actions (
 id INTEGER PRIMARY KEY, problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
 actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL, actor_name TEXT NOT NULL, kind TEXT NOT NULL,
 status TEXT, note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS problem_rechecks (
 id INTEGER PRIMARY KEY, problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
 scheduled INTEGER NOT NULL, baseline_calls INTEGER NOT NULL, baseline_bad INTEGER NOT NULL,
 result_calls INTEGER, result_bad INTEGER, verdict TEXT, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS problems_company ON problems(company_id,status,updated);
`);
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
export const VERIFY_TTL_MS = 48 * 3600 * 1000;
export const STAFF_LOGIN_TTL_MS = 30 * 60 * 1000;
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

export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
export function createPasswordResetToken(email: string): { token: string; user: { email: string; name: string } } | null {
  const em = email.trim().toLowerCase();
  const row = db.prepare("SELECT id,email,name FROM users WHERE lower(email)=? AND active=1").get(em) as
    { id: number; email: string; name: string } | undefined;
  if (!row) return null;
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM password_reset_tokens WHERE user_id=? OR expires<?").run(row.id, now());
  db.prepare("INSERT INTO password_reset_tokens(token_hash,user_id,expires) VALUES(?,?,?)").run(sha(token), row.id, now() + PASSWORD_RESET_TTL_MS);
  return { token, user: { email: row.email, name: row.name } };
}
export function cancelPasswordResetToken(token: string) {
  db.prepare("DELETE FROM password_reset_tokens WHERE token_hash=?").run(sha(token));
}
export async function consumePasswordResetToken(token: string, next: string): Promise<boolean> {
  if (next.length < 8) throw new UserError("Новый пароль короче 8 символов");
  if (next.length > 200) throw new UserError("Новый пароль слишком длинный");
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const passHash = await hashPassword(next);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(`SELECT t.user_id,u.active FROM password_reset_tokens t
      JOIN users u ON u.id=t.user_id JOIN companies c ON c.id=u.company_id
      WHERE t.token_hash=? AND t.expires>=?`).get(sha(token), now()) as { user_id: number; active: number } | undefined;
    if (!row || row.active === 0) {
      db.prepare("DELETE FROM password_reset_tokens WHERE token_hash=?").run(sha(token));
      db.exec("COMMIT");
      return false;
    }
    db.prepare("UPDATE users SET pass_hash=? WHERE id=?").run(passHash, row.user_id);
    db.prepare("DELETE FROM password_reset_tokens WHERE user_id=?").run(row.user_id);
    db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.user_id);
    db.exec("COMMIT");
    return true;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/** Одноразовая ссылка для первого входа созданного сотрудника. */
export function createStaffLoginToken(userId: number): string {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM staff_login_tokens WHERE user_id = ?').run(userId);
  db.prepare('INSERT INTO staff_login_tokens (token_hash,user_id,expires) VALUES (?,?,?)').run(sha(token), userId, now() + STAFF_LOGIN_TTL_MS);
  return token;
}
export function cancelStaffLoginToken(token: string) {
  db.prepare('DELETE FROM staff_login_tokens WHERE token_hash=?').run(sha(token));
}
export function consumeStaffLoginToken(token: string): { user: User; session: string } | null {
  const hash = sha(String(token));
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT u.id,u.company_id,u.email,u.name,u.role,t.expires,u.active
      FROM staff_login_tokens t JOIN users u ON u.id=t.user_id JOIN companies c ON c.id=u.company_id AND c.blocked=0 WHERE t.token_hash=?`).get(hash) as
      (User & {expires:number;active:number}) | undefined;
    db.prepare('DELETE FROM staff_login_tokens WHERE token_hash=?').run(hash);
    if (!row || row.expires < now() || row.active === 0) { db.exec('COMMIT'); return null; }
    const session = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)').run(session,row.id,now()+SESSION_TTL_MS);
    db.exec('COMMIT');
    const {expires:_expires,active:_active,...user}=row;
    return {user,session};
  } catch (e) { db.exec('ROLLBACK'); throw e; }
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
  if (companyIsBlocked(row.company_id)) throw new UserError("COMPANY_BLOCKED");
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
    `SELECT u.id, u.company_id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id JOIN companies c ON c.id=u.company_id AND c.blocked=0
     WHERE s.token = ? AND s.expires > ? AND u.active = 1`
  ).get(token, now()) as User | undefined;
  return row ?? null;
}
export function companyIsBlocked(companyId: number): boolean {
  return Number((db.prepare("SELECT blocked FROM companies WHERE id=?").get(companyId) as {blocked:number}|undefined)?.blocked ?? 0) === 1;
}
export function blockedCompanySession(token: string | undefined): boolean {
  if (!token) return false;
  return !!db.prepare("SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id JOIN companies c ON c.id=u.company_id WHERE s.token=? AND s.expires>? AND c.blocked=1").get(token,now());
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
export function companyName(companyId: number): string {
  return String((db.prepare("SELECT name FROM companies WHERE id=?").get(companyId) as {name:string}|undefined)?.name || "");
}

export async function changePassword(userId: number, current: string, next: string, keepToken: string | undefined): Promise<void> {
  const row = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(userId) as { pass_hash: string } | undefined;
  if (!row || !(await checkPassword(current, row.pass_hash))) throw new UserError("Текущий пароль неверный");
  if (next.length < 8) throw new UserError("Новый пароль короче 8 символов");
  if (next === current) throw new UserError("Новый пароль совпадает со старым");
  db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(await hashPassword(next), userId);
  // Пароль сменён — все ранее отправленные одноразовые ссылки на вход тоже отзываются.
  db.prepare("DELETE FROM staff_login_tokens WHERE user_id = ?").run(userId);
  // Выходим со всех остальных устройств: если пароль утёк, старые сессии не должны жить.
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(userId, keepToken ?? "");
}

/* ---------- звонки ---------- */
type CallRow = {
  crm_source?: string|null; crm_manager_id?: string|null;
  id: number; manager_id: number | null; manager_name?: string | null; filename: string; created: number; status: string;
  error: string | null; duration: number | null; score: number | null; loss_at: number | null;
  rejected: number | null; model: string | null; mock: number; audio: string | null; transcript: string | null; findings: string | null;
};

export const FREE_MINUTES_LIMIT = TRIAL.minutes;

/** Сколько минут распознавания ещё можно потратить. Звонки, которые не удалось обработать, лимит не расходуют. */
export function minutesLeft(companyId: number): number { return quota(companyId).left; }

export type CompanyPlan = { plan: Plan | null; until: number | null; periodStart: number | null; periodEnd: number | null };
/** Текущий оплаченный тариф. Истёк срок — компания возвращается к пробному режиму. */
export function companyPlan(companyId: number): CompanyPlan {
  const r = db.prepare("SELECT plan, plan_until FROM companies WHERE id = ?").get(companyId) as { plan: string | null; plan_until: number | null } | undefined;
  const plan = planById(r?.plan);
  if (!plan || !r?.plan_until || r.plan_until <= now()) return { plan: null, until: r?.plan_until ?? null, periodStart: null, periodEnd: null };
  const period = db.prepare("SELECT plan,starts,ends FROM subscription_periods WHERE company_id=? AND starts<=? AND ends>? ORDER BY starts DESC LIMIT 1").get(companyId,now(),now()) as {plan:string;starts:number;ends:number}|undefined;
  if (period) return { plan: planById(period.plan) ?? plan, until:r.plan_until, periodStart:period.starts, periodEnd:period.ends };
  const hasPeriods = db.prepare("SELECT 1 FROM subscription_periods WHERE company_id=? LIMIT 1").get(companyId);
  if (hasPeriods) return {plan:null,until:r.plan_until,periodStart:null,periodEnd:null};
  return { plan, until: r.plan_until, periodStart:r.plan_until-PERIOD_MS, periodEnd:r.plan_until };
}
export const EXPORT_GRACE_MS = 72 * 60 * 60 * 1000;
export function companyAccess(companyId: number, at = now()) {
  const { plan, until } = companyPlan(companyId);
  if (plan && until) return { state: "active" as const, until, exportUntil: until + EXPORT_GRACE_MS };
  if (until != null) {
    const stored = (db.prepare("SELECT retention_export_until FROM companies WHERE id=?").get(companyId) as {retention_export_until:number|null}|undefined)?.retention_export_until;
    const exportUntil = stored ?? until + EXPORT_GRACE_MS;
    return { state: at <= exportUntil ? "export" as const : "expired" as const, until, exportUntil };
  }
  return { state: "trial" as const, until: null, exportUntil: null };
}
export function dueSubscriptionNotices(at = now()) {
  const rows = db.prepare(`SELECT c.id company_id,c.plan_until,c.retention_export_until,u.id user_id,u.email,u.name,c.name company
    FROM companies c JOIN users u ON u.company_id=c.id AND u.active=1
    WHERE c.plan_until IS NOT NULL AND u.role IN ('owner','rop')`).all() as Array<{company_id:number;plan_until:number;retention_export_until:number|null;user_id:number;email:string;name:string;company:string}>;
  const out: Array<{companyId:number;userId:number;email:string;name:string;company:string;kind:"7d"|"24h"|"export_started";until:number;exportUntil:number}> = [];
  const insert = db.prepare("INSERT OR IGNORE INTO subscription_notices(company_id,user_id,kind,plan_until,status,created) VALUES(?,?,?,?,'pending',?)");
  const pending = db.prepare("SELECT status FROM subscription_notices WHERE company_id=? AND user_id=? AND kind=? AND plan_until=?");
  for (const r of rows) {
    const remaining = r.plan_until - at;
    const exportUntil = r.retention_export_until ?? r.plan_until + EXPORT_GRACE_MS;
    const candidates: Array<["7d"|"24h"|"export_started",boolean]> = [
      ["7d", remaining <= 7*86400000 && remaining > 86400000],
      ["24h", remaining <= 86400000 && remaining > 0],
      ["export_started", remaining <= 0 && at <= exportUntil && (r.retention_export_until != null || remaining > -EXPORT_GRACE_MS)],
    ];
    for (const [kind,due] of candidates) if (due) {
      insert.run(r.company_id,r.user_id,kind,r.plan_until,at);
      if ((pending.get(r.company_id,r.user_id,kind,r.plan_until) as {status:string}|undefined)?.status === "pending")
        out.push({companyId:r.company_id,userId:r.user_id,email:r.email,name:r.name,company:r.company,kind,until:r.plan_until,exportUntil});
    }
  }
  return out;
}
export function markSubscriptionNotice(n:{companyId:number;userId:number;kind:string;until:number}, sent:boolean, at=now()) {
  if (sent) db.prepare("UPDATE subscription_notices SET status='sent',sent_at=? WHERE company_id=? AND user_id=? AND kind=? AND plan_until=? AND status='pending'").run(at,n.companyId,n.userId,n.kind,n.until);
}
export function logExport(companyId:number,userId:number,outcome:string,at=now()) {
  db.prepare("INSERT INTO export_events(company_id,user_id,created,outcome) VALUES(?,?,?,?)").run(companyId,userId,at,outcome);
}
/** Точное число оставшихся секунд лимита анализа звонков. */
function quotaSecondsLeft(companyId: number): number {
  const { plan, periodStart, periodEnd } = companyPlan(companyId);
  if (!plan && db.prepare("SELECT 1 FROM subscription_periods WHERE company_id=? LIMIT 1").get(companyId)) return 0;
  const since = plan ? periodStart ?? 0 : 0;
  const end = plan ? periodEnd ?? now() : Number.MAX_SAFE_INTEGER;
  const callsSec = Number((db.prepare("SELECT COALESCE(SUM(duration), 0) as sec FROM calls WHERE company_id = ? AND status != 'error' AND created >= ? AND created < ?").get(companyId, since, end) as { sec: number }).sec);
  return Math.max(0, (plan?.minutes ?? TRIAL.minutes) * 60 - callsSec);
}
/** Минуты тарифа: в пробном режиме это общий баланс загруженных звонков и тренажёра. */
export function quota(companyId: number): { limit: number; used: number; left: number; trial: boolean } {
  const { plan } = companyPlan(companyId);
  const limit = plan?.minutes ?? TRIAL.minutes;
  const left = Math.floor(quotaSecondsLeft(companyId) / 60);
  return { limit, used: limit - left, left, trial: !plan };
}
export function managerLimit(companyId: number): number { return companyPlan(companyId).plan?.managers ?? TRIAL.managers; }

/** В пробном режиме тренажёр расходует тот же минутный баланс, что и загруженные звонки. */
export function trainerQuota(companyId: number): { limit: number; used: number; usedSeconds: number; left: number; trial: boolean; active: boolean; periodEnd: number | null } {
  const active = companyPlan(companyId);
  db.prepare("UPDATE trainer_sessions SET status='expired',ended_at=last_at WHERE company_id=? AND status='active' AND last_at<?").run(companyId,now()-15000);
  let limit = TRIAL.trainerMinutes, periodEnd: number | null = null, since = 0, until = Number.MAX_SAFE_INTEGER;
  if (active.plan) {
    const startsAt = (db.prepare("SELECT trainer_quota_starts_at FROM companies WHERE id=?").get(companyId) as {trainer_quota_starts_at:number|null}|undefined)?.trainer_quota_starts_at ?? 0;
    if (active.periodStart === null || active.periodStart < startsAt) return { limit: active.plan.trainerMinutes, used: 0, usedSeconds: 0, left: 0, trial: false, active: false, periodEnd: startsAt || active.periodEnd };
    limit = active.plan.trainerMinutes; since = active.periodStart; until = active.periodEnd ?? active.until ?? Number.MAX_SAFE_INTEGER; periodEnd = until;
  } else {
    if (db.prepare("SELECT 1 FROM subscription_periods WHERE company_id=? LIMIT 1").get(companyId)) return { limit: TRIAL.trainerMinutes, used: 0, usedSeconds: 0, left: 0, trial: true, active: false, periodEnd: null };
    const created = (db.prepare("SELECT created FROM companies WHERE id=?").get(companyId) as {created:number}|undefined)?.created ?? 0;
    const firstPaid = db.prepare("SELECT MIN(starts) first_start FROM subscription_periods WHERE company_id=?").get(companyId) as {first_start:number|null};
    since = created; until = firstPaid.first_start ?? Number.MAX_SAFE_INTEGER;
  }
  const legacySec = Number((db.prepare("SELECT COALESCE(SUM(duration),0) sec FROM trainings WHERE company_id=? AND trainer_session_id IS NULL AND created>=? AND created<?").get(companyId, since, until) as {sec:number}).sec);
  const sessionRows = db.prepare("SELECT used_seconds,last_at,reserved_seconds,status FROM trainer_sessions WHERE company_id=? AND started_at>=? AND started_at<?").all(companyId,since,until) as Array<{used_seconds:number;last_at:number;reserved_seconds:number;status:string}>;
  const sessionSec = sessionRows.reduce((n,row)=>n+Math.min(row.reserved_seconds,row.used_seconds+(row.status==="active"?Math.max(0,Math.floor((now()-row.last_at)/1000)):0)),0);
  const usedSec = legacySec + sessionSec;
  const used = Math.ceil(usedSec / 60);
  return { limit, used: Math.min(limit, used), usedSeconds: usedSec, left: Math.max(0, limit - used), trial: !active.plan, active: true, periodEnd };
}

/** Резервирует весь свободный остаток за единственной активной сессией компании. */
export function startTrainerSession(user: User, at = now()): { id: string; leftSeconds: number; limit: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const active = db.prepare("SELECT id,last_at FROM trainer_sessions WHERE company_id=? AND status='active'").get(user.company_id) as {id:string;last_at:number}|undefined;
    if(active){
      if(at-active.last_at<=15000) throw new UserError("В компании уже идёт тренировка. Завершите её или дождитесь закрытия неактивной сессии.");
      db.prepare("UPDATE trainer_sessions SET status='expired',ended_at=last_at WHERE id=? AND status='active'").run(active.id);
    }
    const q=trainerQuota(user.company_id),leftSeconds=Math.max(0,q.limit*60-q.usedSeconds);
    if(leftSeconds<=0) throw new UserError(!q.active&&q.periodEnd?"Квота тренажёра начнёт действовать в следующем расчётном месяце.":q.trial?"Пробные минуты голосового тренажёра закончились.":"Квота голосового тренажёра за этот расчётный месяц закончилась.");
    const cp=companyPlan(user.company_id),periodStart=cp.plan?cp.periodStart??at:0,id=crypto.randomUUID();
    db.prepare("INSERT INTO trainer_sessions(id,company_id,user_id,started_at,last_at,period_start,reserved_seconds,status) VALUES(?,?,?,?,?,?,?,'active')")
      .run(id,user.company_id,user.id,at,at,periodStart,leftSeconds);
    db.exec("COMMIT");return {id,leftSeconds,limit:q.limit};
  }catch(e){db.exec("ROLLBACK");throw e;}
}
/** Учитывает время по серверным часам и останавливает сессию на границе резерва. */
export function heartbeatTrainerSession(user:User,id:string,at=now()):{active:boolean;leftSeconds:number}{
  db.exec("BEGIN IMMEDIATE");
  try{
    const row=db.prepare("SELECT last_at,reserved_seconds,used_seconds,status FROM trainer_sessions WHERE id=? AND company_id=? AND user_id=?").get(id,user.company_id,user.id) as {last_at:number;reserved_seconds:number;used_seconds:number;status:string}|undefined;
    if(!row) throw new UserError("Сессия тренажёра не найдена. Начните новый разговор.");
    if(row.status!=="active"){db.exec("COMMIT");return {active:false,leftSeconds:0};}
    if(at-row.last_at>15000){db.prepare("UPDATE trainer_sessions SET status='expired',ended_at=last_at WHERE id=? AND status='active'").run(id);db.exec("COMMIT");return {active:false,leftSeconds:0};}
    const effectiveAt=Math.max(row.last_at,at),used=Math.min(row.reserved_seconds,row.used_seconds+Math.max(0,Math.floor((effectiveAt-row.last_at)/1000))),active=used<row.reserved_seconds;
    db.prepare("UPDATE trainer_sessions SET used_seconds=?,last_at=?,status=?,ended_at=? WHERE id=? AND status='active'").run(used,effectiveAt,active?"active":"exhausted",active?null:effectiveAt,id);
    db.exec("COMMIT");return {active,leftSeconds:Math.max(0,row.reserved_seconds-used)};
  }catch(e){db.exec("ROLLBACK");throw e;}
}
/** Завершает сессию один раз; повторный вызов возвращает уже списанное время. */
export function endTrainerSession(user:User,id:string,at=now()):number{
  db.exec("BEGIN IMMEDIATE");
  try{
    const row=db.prepare("SELECT last_at,reserved_seconds,used_seconds,status FROM trainer_sessions WHERE id=? AND company_id=? AND user_id=?").get(id,user.company_id,user.id) as {last_at:number;reserved_seconds:number;used_seconds:number;status:string}|undefined;
    if(!row) throw new UserError("Сессия тренажёра не найдена.");
    if(row.status!=="active"){db.exec("COMMIT");return row.used_seconds;}
    const effectiveAt=Math.max(row.last_at,at),used=Math.min(row.reserved_seconds,row.used_seconds+Math.max(0,Math.floor((effectiveAt-row.last_at)/1000)));
    db.prepare("UPDATE trainer_sessions SET used_seconds=?,last_at=?,status='ended',ended_at=? WHERE id=? AND status='active'").run(used,effectiveAt,effectiveAt,id);
    db.exec("COMMIT");return used;
  }catch(e){db.exec("ROLLBACK");throw e;}
}

/** Включает тариф на 30 дней от конца текущего (или от сейчас). */
export function activatePlan(companyId: number, planId: string, periods = 1, paymentId: string | null = null): number {
  const plan = planById(planId);
  if (!plan) throw new UserError("Неизвестный тариф");
  const cur = companyPlan(companyId);
  // Любая покупка продлевает подписку с конца уже оплаченного периода; смена тарифа
  // применяется сразу, но не сжигает оставшееся оплаченное время.
  const base = cur.until && cur.until > now() ? cur.until : now();
  const count = Math.max(1, periods | 0);
  const until = base + PERIOD_MS * count;
  const insert = db.prepare("INSERT INTO subscription_periods(company_id,plan,starts,ends,payment_id) VALUES(?,?,?,?,?)");
  for(let i=0;i<count;i++) insert.run(companyId,plan.id,base+PERIOD_MS*i,base+PERIOD_MS*(i+1),i===0?paymentId:null);
  db.prepare("UPDATE companies SET plan = ?, plan_until = ?, trainer_quota_starts_at=?, retention_export_until=NULL WHERE id = ?").run(plan.id, until, base, companyId);
  return until;
}
export function createCall(companyId: number, uploadedBy: number, managerId: number | null, filename: string, reservedSeconds = 0, crm?: { source: string; employeeId: string; callId: string }): number {
  db.exec("BEGIN IMMEDIATE"); // проверка лимита и вставка — одним шагом, иначе параллельные загрузки обходят лимит
  try {
    const q = quota(companyId);
    const required = Math.max(0, reservedSeconds);
    const available=quotaSecondsLeft(companyId);
    if (available <= 0) throw new UserError(q.trial ? "Пробные минуты анализа звонков закончились." : "Лимит анализа звонков за этот период закончился.");
    if (required > 0 && available < required) throw new UserError(q.trial ? "Пробных минут анализа звонков недостаточно для этого файла." : "Оставшихся минут анализа звонков недостаточно для этого файла. Перейдите на старший тариф в разделе «Тарифы».");
    const r = db.prepare(
      "INSERT INTO calls (company_id, manager_id, uploaded_by, filename, created, status, duration, crm_source, crm_manager_id, external_id, retention_legacy_hold) VALUES (?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?, 0)"
    ).run(companyId, managerId, uploadedBy, filename, now(), reservedSeconds || null, crm?.source ?? null, crm?.employeeId || null, crm?.callId ?? null);
    db.exec("COMMIT");
    return Number(r.lastInsertRowid);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function finishCall(id: number, d: {
  duration: number; score: number | null; lossAt: number | null; rejected: number; model: string; mock: boolean;
  transcript: unknown; findings: unknown; transcriptCreatedAt?: number; findingsCreatedAt?: number; kind?: "talk" | "no_contact"; reason?: string;
}) {
  db.prepare(
    `UPDATE calls SET status='done', error=NULL, duration=?, score=?, loss_at=?, rejected=?, model=?, mock=?, transcript=?, findings=?,
      transcript_created_at=?, findings_created_at=?, kind=?, reason=? WHERE id=?`
  ).run(d.duration, d.score, d.lossAt, d.rejected, d.model, d.mock ? 1 : 0, JSON.stringify(d.transcript), JSON.stringify(d.findings), d.transcriptCreatedAt ?? now(), d.findingsCreatedAt ?? now(), d.kind ?? "talk", d.reason ?? null, id);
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
  [ // 5: возможность продолжить незавершённый платёж
    "ALTER TABLE payments ADD COLUMN confirmation_url TEXT",
  ],
  [ // 6: удалить ложные отметки потери на нулевой секунде
    "UPDATE calls SET loss_at = NULL WHERE loss_at <= 0",
  ],
  [ // 7: обезличенные события воронки
    `CREATE TABLE IF NOT EXISTS analytics_events (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, event TEXT NOT NULL, created INTEGER NOT NULL,
      utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_content TEXT, utm_term TEXT,
      UNIQUE(scope, event)
    )`,
    "CREATE INDEX IF NOT EXISTS analytics_events_event ON analytics_events(event, created)",
  ],
  [ // 8: ручные выплаты партнёрам
    "ALTER TABLE partner_commissions ADD COLUMN paid_at INTEGER",
    "ALTER TABLE partner_commissions ADD COLUMN payout_ref TEXT",
  ],
  [ // 9: сотрудники CRM и уникальность импортированных звонков
    "ALTER TABLE calls ADD COLUMN crm_source TEXT",
    "ALTER TABLE calls ADD COLUMN crm_manager_id TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS calls_crm_unique ON calls(company_id, crm_source, external_id) WHERE crm_source IS NOT NULL AND external_id IS NOT NULL",
    `CREATE TABLE IF NOT EXISTS crm_manager_links (
      company_id INTEGER NOT NULL REFERENCES companies(id), crm_source TEXT NOT NULL, crm_manager_id TEXT NOT NULL,
      manager_id INTEGER NOT NULL REFERENCES users(id), created INTEGER NOT NULL,
      PRIMARY KEY(company_id, crm_source, crm_manager_id)
    )`,
  ],
  [ // 10: версия текста согласия для регистрации и заявок
    "ALTER TABLE users ADD COLUMN consent_version TEXT",
    "ALTER TABLE leads ADD COLUMN consent_version TEXT",
  ],
  [ // 11: отдельное согласие партнёра на обработку персональных данных
    "ALTER TABLE partner_applications ADD COLUMN consent_version TEXT",
    "ALTER TABLE partner_applications ADD COLUMN consent_at INTEGER",
  ],
  [ // 12: запросы партнёров на выплату начисленных комиссий
    `CREATE TABLE IF NOT EXISTS partner_payout_requests (
      id INTEGER PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id), amount INTEGER NOT NULL CHECK(amount > 0),
      created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','rejected')),
      processed_at INTEGER, payout_ref TEXT, note TEXT NOT NULL DEFAULT ''
    )`,
    "CREATE INDEX IF NOT EXISTS partner_payout_requests_partner ON partner_payout_requests(partner_id, created)",
    "ALTER TABLE partner_commissions ADD COLUMN payout_request_id INTEGER REFERENCES partner_payout_requests(id)",
  ],
  [ // 13: минуты тренажёра входят в общий пробный баланс
    "ALTER TABLE trainings ADD COLUMN duration INTEGER NOT NULL DEFAULT 0",
    "UPDATE trainings SET duration = CASE WHEN json_valid(transcript) THEN MAX(1, COALESCE(CAST(json_extract(transcript, '$.duration') AS INTEGER), 1)) ELSE 1 END WHERE duration = 0",
  ],
  [ // 14: риск помечается только при отсутствии следующего шага, на конце разговора
    "UPDATE calls SET loss_at = NULL WHERE COALESCE(kind,'talk')='talk'",
    `UPDATE calls
      SET loss_at = MAX(0, MIN(
        COALESCE((SELECT CAST(json_extract(line.value, '$.at') AS INTEGER)
          FROM json_each(CASE WHEN json_valid(calls.transcript) THEN calls.transcript ELSE '{}' END, '$.lines') AS line
          ORDER BY CAST(line.key AS INTEGER) DESC LIMIT 1), duration - 1),
        duration - 1))
      WHERE status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0
        AND json_valid(transcript) AND json_valid(findings)
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(calls.findings) THEN calls.findings ELSE '[]' END) AS f
          WHERE json_extract(f.value, '$.code')='E1' AND json_extract(f.value, '$.verdict')='bad')`,
  ],
  [ // 15: настройки подключений к CRM (секреты шифруются приложением)
    `CREATE TABLE IF NOT EXISTS crm_connections (
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK(source IN ('bitrix24','amocrm')),
      config TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      last_sync INTEGER,
      last_error TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(company_id, source)
    )`,
  ],
  [ // 16: экспортный период после подписки и идемпотентные уведомления
    `CREATE TABLE IF NOT EXISTS subscription_notices (
      company_id INTEGER NOT NULL REFERENCES companies(id), user_id INTEGER NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL CHECK(kind IN ('7d','24h','export_started')), plan_until INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent')), created INTEGER NOT NULL,
      sent_at INTEGER, PRIMARY KEY(company_id,user_id,kind,plan_until)
    )`,
    `CREATE TABLE IF NOT EXISTS export_events (
      id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      created INTEGER NOT NULL, outcome TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS subscription_notices_status ON subscription_notices(status, created)",
  ],
  [ // 17: дать уже истёкшим на момент внедрения подпискам 72 часа на экспорт
    "ALTER TABLE companies ADD COLUMN retention_export_until INTEGER",
    `UPDATE companies SET retention_export_until=${Date.now()+EXPORT_GRACE_MS} WHERE plan_until IS NOT NULL AND plan_until <= ${Date.now()}`,
  ],
  [ // 18: журнал доступа к данным и проверки целостности аудиохранилища
    `CREATE TABLE IF NOT EXISTS data_access_events (
      id INTEGER PRIMARY KEY, created INTEGER NOT NULL, company_id INTEGER NOT NULL,
      actor_id INTEGER NOT NULL, object_type TEXT NOT NULL, object_id INTEGER,
      action TEXT NOT NULL, outcome TEXT NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS data_access_events_company_created ON data_access_events(company_id,created)",
  ],
  [ // 19: отдельная авторизация партнёров, не связанная с публичным реферальным кодом
    `CREATE TABLE IF NOT EXISTS partner_login_tokens (
      token_hash TEXT PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, expires INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS partner_sessions (
      token_hash TEXT PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, expires INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS partner_sessions_expiry ON partner_sessions(expires)",
  ],
  [ // 20: атрибуция заявки на демо при последующей регистрации с того же email
    "ALTER TABLE leads ADD COLUMN referral_code TEXT",
  ],
  [ // 21: фиксированные оплаченные периоды и доказательство акцепта заказа
    `CREATE TABLE IF NOT EXISTS subscription_periods(id INTEGER PRIMARY KEY,company_id INTEGER NOT NULL REFERENCES companies(id),plan TEXT NOT NULL,starts INTEGER NOT NULL,ends INTEGER NOT NULL,payment_id TEXT UNIQUE)`,
    `WITH RECURSIVE legacy(company_id,plan,starts,ends) AS (
      SELECT id,plan,plan_until-${PERIOD_MS},plan_until FROM companies WHERE plan IS NOT NULL AND plan_until IS NOT NULL
      UNION ALL SELECT company_id,plan,starts-${PERIOD_MS},starts FROM legacy WHERE starts>(CAST(strftime('%s','now') AS INTEGER)*1000)
    ) INSERT INTO subscription_periods(company_id,plan,starts,ends)
      SELECT company_id,plan,starts,ends FROM legacy l WHERE NOT EXISTS(SELECT 1 FROM subscription_periods p WHERE p.company_id=l.company_id)`,
    "CREATE INDEX IF NOT EXISTS subscription_periods_company_start ON subscription_periods(company_id,starts,ends)",
    "ALTER TABLE payments ADD COLUMN order_id TEXT",
    `CREATE TABLE IF NOT EXISTS offer_acceptances(id INTEGER PRIMARY KEY,company_id INTEGER NOT NULL REFERENCES companies(id),user_id INTEGER NOT NULL REFERENCES users(id),order_id TEXT NOT NULL UNIQUE,payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),offer_version TEXT NOT NULL,tariff_version TEXT NOT NULL,dpa_version TEXT NOT NULL,plan TEXT NOT NULL,price INTEGER NOT NULL,minutes INTEGER NOT NULL,managers INTEGER NOT NULL,accepted_at INTEGER NOT NULL)`,
  ],
  [ // 22: возвраты, проверка НПД и отдельные начисления пригласившему партнёру
    "ALTER TABLE partner_applications ADD COLUMN inn TEXT",
    "ALTER TABLE partner_applications ADD COLUMN invited_by_code TEXT",
    "ALTER TABLE partners ADD COLUMN invited_by_partner_id INTEGER REFERENCES partners(id)",
    `CREATE TABLE IF NOT EXISTS partner_npd_checks(id INTEGER PRIMARY KEY,partner_id INTEGER REFERENCES partners(id),application_id INTEGER REFERENCES partner_applications(id),checked_at INTEGER NOT NULL,request_date TEXT NOT NULL,status INTEGER NOT NULL CHECK(status IN (0,1)),source TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS partner_receipts(id INTEGER PRIMARY KEY,partner_id INTEGER NOT NULL REFERENCES partners(id),payout_request_id INTEGER NOT NULL UNIQUE REFERENCES partner_payout_requests(id),receipt_ref TEXT NOT NULL,received_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS subpartner_commissions(id INTEGER PRIMARY KEY,parent_partner_id INTEGER NOT NULL REFERENCES partners(id),child_partner_id INTEGER NOT NULL REFERENCES partners(id),base_commission_id INTEGER NOT NULL UNIQUE REFERENCES partner_commissions(id),amount INTEGER NOT NULL,created INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'available',payout_request_id INTEGER REFERENCES partner_payout_requests(id),paid_at INTEGER,payout_ref TEXT)`,
    `CREATE TABLE IF NOT EXISTS commission_events(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,commission_id INTEGER NOT NULL,payment_id TEXT NOT NULL,event TEXT NOT NULL,delta INTEGER NOT NULL,created INTEGER NOT NULL,refund_id TEXT,UNIQUE(kind,commission_id,refund_id))`,
    `CREATE TABLE IF NOT EXISTS partner_adjustments(id INTEGER PRIMARY KEY,partner_id INTEGER NOT NULL REFERENCES partners(id),kind TEXT NOT NULL,commission_id INTEGER NOT NULL,refund_id TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount<0),created INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'available',payout_request_id INTEGER REFERENCES partner_payout_requests(id),UNIQUE(kind,commission_id,refund_id))`,
    `CREATE TABLE IF NOT EXISTS payment_refunds(id INTEGER PRIMARY KEY,payment_id TEXT NOT NULL REFERENCES payments(id),amount_kopecks INTEGER NOT NULL CHECK(amount_kopecks>0),request_key TEXT NOT NULL UNIQUE,provider_id TEXT UNIQUE,status TEXT NOT NULL CHECK(status IN ('prepared','submitted','pending','succeeded','canceled')),requested_by INTEGER NOT NULL REFERENCES users(id),reason TEXT NOT NULL,created INTEGER NOT NULL,confirmed_at INTEGER)`,
    "CREATE INDEX IF NOT EXISTS payment_refunds_payment ON payment_refunds(payment_id,status)",
  ],
  [ // 23: история принятия новых условий партнёрами
    `CREATE TABLE IF NOT EXISTS partner_agreement_acceptances(id INTEGER PRIMARY KEY,partner_id INTEGER NOT NULL REFERENCES partners(id),version TEXT NOT NULL,accepted_at INTEGER NOT NULL,UNIQUE(partner_id,version))`,
    "ALTER TABLE partner_payout_requests ADD COLUMN approved_at INTEGER",
    "ALTER TABLE partner_payout_requests ADD COLUMN documents_ref TEXT",
  ],
  [ // 24: добровольная Timecode Academy, строго отдельно от коммерческих прав и финансов
    `CREATE TABLE IF NOT EXISTS academy_partner_state(
      partner_id INTEGER PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
      consent_version TEXT, consent_at INTEGER,
      content_version TEXT NOT NULL DEFAULT '1.0.0',
      latest_lesson_id TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS academy_lessons(
      partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      lesson_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
      PRIMARY KEY(partner_id,lesson_id)
    )`,
    `CREATE TABLE IF NOT EXISTS academy_quiz_attempts(
      id TEXT PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      module_id TEXT NOT NULL, content_version TEXT NOT NULL,
      question_snapshot_json TEXT NOT NULL, created INTEGER NOT NULL,
      completed_at INTEGER, score INTEGER, passed INTEGER, result_json TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS academy_quiz_partner ON academy_quiz_attempts(partner_id,module_id,created)`,
    `CREATE TABLE IF NOT EXISTS academy_assignment_attempts(
      id INTEGER PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      assignment_id TEXT NOT NULL, content_version TEXT NOT NULL, score REAL NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('passed','not_passed','needs_retry')),
      critical_errors_json TEXT NOT NULL, criteria_json TEXT NOT NULL,
      model TEXT NOT NULL, created INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS academy_assignment_latest ON academy_assignment_attempts(partner_id,assignment_id,created)`,
    `CREATE TABLE IF NOT EXISTS academy_trainer_results(
      id INTEGER PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      scenario_id TEXT NOT NULL, content_version TEXT NOT NULL, score INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('passed','not_passed','needs_retry')),
      critical_errors_json TEXT NOT NULL, criteria_json TEXT NOT NULL,
      model TEXT NOT NULL, created INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS academy_trainer_latest ON academy_trainer_results(partner_id,scenario_id,created)`,
    `CREATE TABLE IF NOT EXISTS academy_exam_attempts(
      id TEXT PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      content_version TEXT NOT NULL, question_snapshot_json TEXT NOT NULL, case_id TEXT NOT NULL,
      created INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('started','needs_retry','evaluated')),
      theory_score INTEGER, practice_score INTEGER, total_score INTEGER, passed INTEGER,
      critical_errors_json TEXT NOT NULL DEFAULT '[]', result_json TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS academy_exam_partner ON academy_exam_attempts(partner_id,created)`,
    `CREATE TABLE IF NOT EXISTS academy_certificates(
      id TEXT PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      exam_attempt_id TEXT NOT NULL UNIQUE REFERENCES academy_exam_attempts(id),
      score INTEGER NOT NULL CHECK(score>=90 AND score<=100), content_version TEXT NOT NULL,
      issued_at INTEGER NOT NULL, public_token TEXT UNIQUE, public_opt_in_at INTEGER, revoked_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS academy_achievements(
      id INTEGER PRIMARY KEY, partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      code TEXT NOT NULL, earned_at INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}',
      UNIQUE(partner_id,code)
    )`,
    `CREATE TABLE IF NOT EXISTS academy_events(
      id INTEGER PRIMARY KEY, partner_id INTEGER REFERENCES partners(id) ON DELETE SET NULL,
      event TEXT NOT NULL, created INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}'
    )`,
    `CREATE INDEX IF NOT EXISTS academy_events_created ON academy_events(created,event)`,
  ],
  [ // 25: атрибуция заявок с лендинга для оценки рекламных источников
    "ALTER TABLE leads ADD COLUMN utm_source TEXT",
    "ALTER TABLE leads ADD COLUMN utm_medium TEXT",
    "ALTER TABLE leads ADD COLUMN utm_campaign TEXT",
    "ALTER TABLE leads ADD COLUMN utm_content TEXT",
    "ALTER TABLE leads ADD COLUMN utm_term TEXT",
    "ALTER TABLE leads ADD COLUMN utm_region TEXT",
  ],
  [ // 26: запросы владельцев на проверку возврата платежа
    `CREATE TABLE IF NOT EXISTS refund_requests (
      id INTEGER PRIMARY KEY, payment_id TEXT NOT NULL REFERENCES payments(id),
      company_id INTEGER NOT NULL REFERENCES companies(id), requested_by INTEGER NOT NULL REFERENCES users(id),
      reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','handled')),
      created INTEGER NOT NULL, handled_at INTEGER, handled_by INTEGER REFERENCES users(id), notified_at INTEGER
    )`,
    "CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_one_open_payment ON refund_requests(payment_id) WHERE status='pending'",
    "CREATE INDEX IF NOT EXISTS refund_requests_created ON refund_requests(status,created)",
  ],
  [ // 27: имена сотрудников CRM и защищённая привязка callback Bitrix24
    `CREATE TABLE IF NOT EXISTS crm_employees (
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      source TEXT NOT NULL, employee_id TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL,
      PRIMARY KEY(company_id,source,employee_id)
    )`,
    `CREATE TABLE IF NOT EXISTS bitrix_event_endpoints (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      endpoint_id TEXT NOT NULL UNIQUE, application_token_hash TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
    )`,
  ],
  [ // 28: подключение Mango Office по подписанным событиям API Realtime
    `CREATE TABLE IF NOT EXISTS mango_connections (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      endpoint_id TEXT NOT NULL UNIQUE,
      config TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      last_sync INTEGER,
      last_error TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
  ],
  [ // 29: пилотная интеграция SIPuni
    `CREATE TABLE IF NOT EXISTS sipuni_connections (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      config TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      last_sync INTEGER,
      last_error TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
  ],
  [ // 30: импорт записей по Data API UIS / CoMagic
    `CREATE TABLE IF NOT EXISTS uis_connections (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      config TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      last_sync INTEGER,
      last_error TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
  ],
  [ // 31: импорт записей из Zadarma PBX API
    `CREATE TABLE IF NOT EXISTS zadarma_connections (
      company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      config TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      last_sync INTEGER,
      last_error TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    )`,
  ],
  [ // 32: одноразовое состояние OAuth-подключения CRM
    `CREATE TABLE IF NOT EXISTS crm_oauth_states (
      state_hash TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK(source IN ('bitrix24','amocrm')),
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      portal_domain TEXT NOT NULL,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS crm_oauth_states_expiry ON crm_oauth_states(expires)",
  ],
  [ // 33: одноразовая привязка установки приложения Bitrix24 к кабинету Таймкода
    `CREATE TABLE IF NOT EXISTS bitrix_pair_codes (
      code_hash TEXT PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS bitrix_pair_codes_expiry ON bitrix_pair_codes(expires)",
    `CREATE TABLE IF NOT EXISTS bitrix_pending_installs (
      member_id TEXT PRIMARY KEY,
      portal_domain TEXT NOT NULL,
      client_endpoint TEXT NOT NULL,
      credentials TEXT NOT NULL,
      application_token_hash TEXT NOT NULL,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS bitrix_pending_installs_expiry ON bitrix_pending_installs(expires)",
  ],
  [ // 34: отдельные поручения менеджерам и одноразовые уведомления о передаче
    `CREATE TABLE IF NOT EXISTS problem_task_assignments (
      problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
      manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '', due_at INTEGER,
      created INTEGER NOT NULL, updated INTEGER NOT NULL,
      completed_at INTEGER, completion_note TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(problem_id,manager_id)
    )`,
    `INSERT OR IGNORE INTO problem_task_assignments(problem_id,manager_id,assigned_by,note,due_at,created,updated)
     SELECT pm.problem_id,pm.manager_id,p.assigned_rop_id,COALESCE((
       SELECT a.note FROM problem_actions a JOIN users u ON u.id=a.actor_id
       WHERE a.problem_id=p.id AND u.role='rop' AND a.kind IN ('work','assign') AND TRIM(a.note)<>''
       ORDER BY a.created DESC,a.id DESC LIMIT 1
     ),''),p.due_at,p.updated,p.updated
     FROM problem_managers pm JOIN problems p ON p.id=pm.problem_id WHERE p.status!='closed'`,
    "CREATE INDEX IF NOT EXISTS problem_task_assignments_manager ON problem_task_assignments(manager_id,updated)",
    `CREATE TABLE IF NOT EXISTS problem_notifications (
      id INTEGER PRIMARY KEY,
      company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
      source_action_id INTEGER NOT NULL REFERENCES problem_actions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL, delivered_at INTEGER,
      UNIQUE(recipient_id,source_action_id)
    )`,
    "CREATE INDEX IF NOT EXISTS problem_notifications_pending ON problem_notifications(recipient_id,delivered_at,id)",
  ],
  [ // 35: реквизиты партнёра и проверка перед выплатой
    `CREATE TABLE IF NOT EXISTS partner_payout_profiles (
      partner_id INTEGER PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
      legal_name TEXT NOT NULL, registration_number TEXT NOT NULL DEFAULT '',
      kpp TEXT NOT NULL DEFAULT '', representative TEXT NOT NULL DEFAULT '',
      bank_account TEXT NOT NULL, bik TEXT NOT NULL,
      review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','verified','needs_changes')),
      review_note TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, reviewed_at INTEGER
    )`,
  ],
  [ // 36: отдельная дата начала квоты тренажёра для ранее оплаченных подписок
    "ALTER TABLE companies ADD COLUMN trainer_quota_starts_at INTEGER",
    `UPDATE companies SET trainer_quota_starts_at = COALESCE(
      (SELECT p.ends FROM subscription_periods p WHERE p.company_id=companies.id AND p.starts<=${now()} AND p.ends>${now()} ORDER BY p.starts DESC LIMIT 1), plan_until
    ) WHERE plan IS NOT NULL AND trainer_quota_starts_at IS NULL`,
  ],
  [ // 37: серверные голосовые сессии с резервированием квоты и идемпотентным списанием
    "ALTER TABLE trainings ADD COLUMN trainer_session_id TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS trainings_trainer_session ON trainings(trainer_session_id) WHERE trainer_session_id IS NOT NULL",
    `CREATE TABLE IF NOT EXISTS trainer_sessions (
      id TEXT PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL, last_at INTEGER NOT NULL, period_start INTEGER NOT NULL,
      reserved_seconds INTEGER NOT NULL, used_seconds INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','ended','exhausted','expired')),
      ended_at INTEGER
    )`,
    "CREATE UNIQUE INDEX IF NOT EXISTS trainer_sessions_one_active_company ON trainer_sessions(company_id) WHERE status='active'",
    "CREATE INDEX IF NOT EXISTS trainer_sessions_period ON trainer_sessions(company_id,period_start,status)",
  ],
  [ // 38: сохраняем согласованный лимит тренажёра в снимке принятого заказа
    "ALTER TABLE offer_acceptances ADD COLUMN trainer_minutes INTEGER NOT NULL DEFAULT 0",
  ],
  [ // 39: срок платёжного заказа
    "ALTER TABLE payments ADD COLUMN periods INTEGER NOT NULL DEFAULT 1",
  ],
  [ // 40: срок тарифа, принятый в заказе
    "ALTER TABLE offer_acceptances ADD COLUMN periods INTEGER NOT NULL DEFAULT 1",
  ],
  [ // 41: постоянные пароли партнёров, храним только scrypt-хеш
    `CREATE TABLE IF NOT EXISTS partner_credentials (
      partner_id INTEGER PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
      pass_hash TEXT NOT NULL, updated INTEGER NOT NULL
    )`,
  ],
  [ // 42: руководители сотрудников и передача отдельных проблем
    "ALTER TABLE users ADD COLUMN supervisor_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
    `CREATE TABLE IF NOT EXISTS problem_routes (
      problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
      manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      assigned_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '', due_at INTEGER, updated INTEGER NOT NULL,
      PRIMARY KEY(problem_id,manager_id)
    )`,
    "CREATE INDEX IF NOT EXISTS problem_routes_recipient ON problem_routes(recipient_id,problem_id)",
  ],
  [
    "ALTER TABLE problem_task_assignments ADD COLUMN trainer_client_id TEXT",
    "ALTER TABLE problem_routes ADD COLUMN trainer_client_id TEXT",
    "ALTER TABLE problem_task_assignments ADD COLUMN reviewed_at INTEGER",
    "ALTER TABLE problem_task_assignments ADD COLUMN baseline_calls INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE problem_task_assignments ADD COLUMN baseline_bad INTEGER NOT NULL DEFAULT 0",
  ],
  [ // 44: отличаем тестовые платежи от боевых в существующих базах
    "ALTER TABLE payments ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0",
  ],
];
export function migrate(): number {
  let v = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  while (v < MIGRATIONS.length) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const sql of MIGRATIONS[v]!) {
        try { db.exec(sql); }
        catch (e) {
          // A legacy schema may already contain an idempotently-added column before its user_version was recorded.
          if (/^ALTER TABLE \w+ ADD COLUMN \w+/i.test(sql) && String(e).includes("duplicate column name")) continue;
          throw e;
        }
      }
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    v++;
  }
  return v;
}

/* ---------- записи звонков ---------- */
// Аудио лежит в каталоге данных на сервере, доступ только через кабинет по правам роли.
for (const ddl of [
  "ALTER TABLE calls ADD COLUMN audio TEXT",
  "ALTER TABLE calls ADD COLUMN kind TEXT",      // talk | no_contact: до ЛПР не дозвонились, в статистику не идёт
  "ALTER TABLE calls ADD COLUMN reason TEXT",
  "ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE clients ADD COLUMN photo TEXT",
]) { try { db.exec(ddl); } catch { /* колонка уже есть */ } }
migrate();
const onboardingMigrationNeeded = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='onboarding_seen'").get();
db.exec("CREATE TABLE IF NOT EXISTS onboarding_seen (scope TEXT NOT NULL, account_id INTEGER NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY(scope,account_id))");
if (onboardingMigrationNeeded) {
  db.exec("INSERT OR IGNORE INTO onboarding_seen SELECT 'client', id, created FROM users; INSERT OR IGNORE INTO onboarding_seen SELECT 'partner', id, created FROM partners;");
}
const purgePartnerSessions = () => { db.prepare("DELETE FROM partner_sessions WHERE expires < ?").run(Date.now()); db.prepare("DELETE FROM partner_login_tokens WHERE expires < ?").run(Date.now()); };
purgePartnerSessions();
setInterval(purgePartnerSessions, 3600 * 1000).unref();
// Old rows are held for inventory and owner approval; never swept automatically on first rollout.
for (const ddl of [
  "ALTER TABLE calls ADD COLUMN audio_created_at INTEGER",
  "ALTER TABLE calls ADD COLUMN transcript_created_at INTEGER",
  "ALTER TABLE calls ADD COLUMN findings_created_at INTEGER",
  "ALTER TABLE calls ADD COLUMN retention_legacy_hold INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE calls ADD COLUMN legal_hold INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE trainings ADD COLUMN transcript_created_at INTEGER",
  "ALTER TABLE trainings ADD COLUMN findings_created_at INTEGER",
  "ALTER TABLE trainings ADD COLUMN audio TEXT",
  "ALTER TABLE trainings ADD COLUMN audio_created_at INTEGER",
  "ALTER TABLE trainings ADD COLUMN retention_legacy_hold INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE trainings ADD COLUMN legal_hold INTEGER NOT NULL DEFAULT 0",
]) { try { db.exec(ddl); } catch { /* already migrated */ } }
export const audioDir = path.join(dir, "audio");
fs.mkdirSync(audioDir, { recursive: true });
export const audioFile = (name: string) => path.join(audioDir, path.basename(name));
/** Persist the original upload before queuing any slow or fallible processing. */
export function persistAudio(id: number, source: string, extension: string): string {
  if (!/^\.[a-z0-9]{1,8}$/i.test(extension)) throw new Error("Некорректный формат аудио");
  const name = `${id}${extension.toLowerCase()}`;
  const target = audioFile(name);
  const pending = audioFile(`.${id}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL);
    const stat = fs.statSync(pending);
    if (!stat.isFile() || stat.size === 0) throw new Error("Пустая аудиозапись не сохранена");
    fs.chmodSync(pending, 0o600);
    const fd = fs.openSync(pending, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(pending, target);
    try {
      const dirFd = fs.openSync(audioDir, "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* Some filesystems do not support syncing directory handles. */ }
    setAudio(id, name);
    return target;
  } catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  }
}
type DeletionTombstone={version:1;entity:"call"|"training";entityId:number;companyId:number;created:number;scope:"all"|"audio"|"transcript"|"analysis"|"result";at:number};
const deletionLedger=path.resolve(process.env.DELETION_LEDGER_PATH||path.join(dir,"deletion-ledger.jsonl"));
function appendDeletionTombstone(t:DeletionTombstone) {
  fs.mkdirSync(path.dirname(deletionLedger),{recursive:true,mode:0o700});
  const fd=fs.openSync(deletionLedger,"a",0o600);
  try { fs.writeSync(fd,JSON.stringify(t)+"\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function replayDeletionTombstones() {
  if(!fs.existsSync(deletionLedger)) return;
  const content=fs.readFileSync(deletionLedger,"utf8");
  for(const line of content.split(/\r?\n/)) {
    if(!line) continue;
    const t=JSON.parse(line) as DeletionTombstone;
    if(t.version!==1||!Number.isInteger(t.entityId)||!Number.isInteger(t.companyId)||!Number.isFinite(t.created)||!Number.isFinite(t.at)) throw new Error("Некорректная запись журнала запретов удаления");
    const validScope=t.entity==="call"?["all","audio","transcript","analysis"].includes(t.scope):t.entity==="training"?["all","audio","transcript","result"].includes(t.scope):false;
    if(!validScope) throw new Error("Неизвестный тип объекта или область удаления в журнале запретов");
    if(t.entity==="call") {
      const row=db.prepare("SELECT audio FROM calls WHERE id=? AND company_id=? AND created=?").get(t.entityId,t.companyId,t.created) as {audio:string|null}|undefined;
      if(!row) continue;
      if(t.scope==="all") { if(row.audio) fs.rmSync(audioFile(row.audio),{force:true}); db.prepare("DELETE FROM calls WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created); }
      else if(t.scope==="audio") { if(row.audio) fs.rmSync(audioFile(row.audio),{force:true}); db.prepare("UPDATE calls SET audio=NULL,audio_created_at=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created); }
      else if(t.scope==="transcript") db.prepare("UPDATE calls SET transcript=NULL,transcript_created_at=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created);
      else if(t.scope==="analysis") db.prepare("UPDATE calls SET findings=NULL,findings_created_at=NULL,score=NULL,loss_at=NULL,rejected=NULL,model=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created);
    } else if(t.entity==="training") {
      const row=db.prepare("SELECT audio FROM trainings WHERE id=? AND company_id=? AND created=?").get(t.entityId,t.companyId,t.created) as {audio:string|null}|undefined;
      if(!row) continue;
      if(t.scope==="all") { if(row.audio) fs.rmSync(audioFile(row.audio),{force:true}); db.prepare("DELETE FROM trainings WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created); }
      else if(t.scope==="audio") { if(row.audio) fs.rmSync(audioFile(row.audio),{force:true}); db.prepare("UPDATE trainings SET audio=NULL,audio_created_at=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created); }
      else if(t.scope==="transcript") db.prepare("UPDATE trainings SET transcript=NULL,transcript_created_at=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created);
      else if(t.scope==="result") db.prepare("UPDATE trainings SET findings=NULL,score=NULL,model=NULL,findings_created_at=NULL WHERE id=? AND company_id=? AND created=?").run(t.entityId,t.companyId,t.created);
    }
  }
}
// Reapply durable deletion instructions before the HTTP server can expose restored database contents.
replayDeletionTombstones();
function audioAvailable(name: string | null): boolean {
  if (!name) return false;
  try { return fs.statSync(audioFile(name)).isFile(); } catch { return false; }
}
export function setAudio(id: number, name: string) {
  const safeName = path.basename(name);
  if (safeName !== name) throw new Error("Некорректное имя аудиозаписи");
  const stored = fs.statSync(audioFile(safeName));
  if (!stored.isFile() || stored.size === 0) throw new Error("Аудиофайл не сохранён полностью");
  const at=now();
  const changed=db.prepare("UPDATE calls SET audio = ?, audio_created_at = ? WHERE id = ?").run(safeName,at,id).changes;
  if(changed) {
    const owner=db.prepare("SELECT company_id,uploaded_by FROM calls WHERE id=?").get(id) as {company_id:number;uploaded_by:number}|undefined;
    if(owner) logDataAccess(owner.company_id,owner.uploaded_by,"call",id,"audio_upload_saved","ok");
  }
}
export function audioOf(user: User, id: number): { file: string; name: string; filename: string } | null {
  const row = db.prepare("SELECT audio, manager_id, filename FROM calls WHERE id = ? AND company_id = ?").get(id, user.company_id) as
    { audio: string | null; manager_id: number | null; filename: string } | undefined;
  if (!row?.audio) return null;
  if (user.role === "mgr" && row.manager_id !== user.id) return null;
  const file = audioFile(row.audio);
  return audioAvailable(row.audio) ? { file, name: row.audio, filename: row.filename } : null;
}

const CALL_SELECT =`SELECT c.*, COALESCE(u.name, CASE WHEN uploader.role = 'owner' THEN uploader.name END) AS manager_name FROM calls c LEFT JOIN users u ON u.id = c.manager_id LEFT JOIN users uploader ON uploader.id = c.uploaded_by`;

/** Менеджер видит только свои звонки, руководитель и владелец — все в компании. */
export type CallFilters = { manager?: number; status?: string; kind?: string; excludeNoContact?: boolean; minScore?: number; maxScore?: number; minDuration?: number; maxDuration?: number; from?: number; to?: number; q?: string };
function callWhere(user: User, f: CallFilters) {
  const terms = ["c.company_id = ?"], args: (number | string)[] = [user.company_id];
  if (user.role === "mgr") { terms.push("c.manager_id = ?"); args.push(user.id); }
  else if (f.manager) { terms.push("COALESCE(c.manager_id, CASE WHEN uploader.role='owner' THEN c.uploaded_by END) = ?"); args.push(f.manager); }
  if (f.status) { terms.push("c.status = ?"); args.push(f.status); }
  if (f.kind) { terms.push("c.kind = ?"); args.push(f.kind); }
  if (f.excludeNoContact) terms.push("COALESCE(c.kind,'talk') != 'no_contact'");
  if (f.minScore != null) { terms.push("c.score >= ?"); args.push(f.minScore); }
  if (f.maxScore != null) { terms.push("c.score <= ?"); args.push(f.maxScore); }
  if (f.minDuration != null) { terms.push("c.duration >= ?"); args.push(f.minDuration); }
  if (f.maxDuration != null) { terms.push("c.duration <= ?"); args.push(f.maxDuration); }
  if (f.from != null) { terms.push("c.created >= ?"); args.push(f.from); }
  if (f.to != null) { terms.push("c.created < ?"); args.push(f.to); }
  if (f.q) { terms.push("(c.filename LIKE ? OR u.name LIKE ? OR uploader.name LIKE ? OR c.transcript LIKE ?)"); const q = `%${f.q.slice(0, 100)}%`; args.push(q, q, q, q); }
  return { where: terms.join(" AND "), args };
}
export function listCalls(user: User, offset = 0, limit = 50, filters: CallFilters = {}): (Omit<CallRow, "transcript" | "findings"> & {criteria:{code:string;verdict:string;demoted?:string}[]})[] {
  const { where, args } = callWhere(user, filters);
  const rows = db.prepare(`${CALL_SELECT} WHERE ${where} ORDER BY c.created DESC LIMIT ? OFFSET ?`).all(...args, Math.min(Math.max(1, limit | 0), 100), Math.max(0, offset | 0)) as CallRow[];
  return rows.map(({ transcript: _t, findings, ...rest }) => ({ ...rest, audio: audioAvailable(rest.audio) ? rest.audio : null, criteria: ((safeParse(findings) ?? []) as {code:string;verdict:string;demoted?:string}[]).map((f)=>({code:f.code,verdict:f.verdict,demoted:f.demoted})) }));
}
export function countCalls(user: User, filters: CallFilters = {}): number {
  const { where, args } = callWhere(user, filters);
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM calls c LEFT JOIN users u ON u.id = c.manager_id LEFT JOIN users uploader ON uploader.id = c.uploaded_by WHERE ${where}`).get(...args) as { n: number }).n);
}
export function completedRealCallCount(companyId: number): number {
  return Number((db.prepare("SELECT COUNT(*) n FROM calls WHERE company_id=? AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND score IS NOT NULL").get(companyId) as { n: number }).n);
}
export function callsSummary(user:User,filters:CallFilters={}){
  const {where,args}=callWhere(user,filters);
  const rows=db.prepare(`SELECT c.score,c.loss_at,c.findings FROM calls c LEFT JOIN users u ON u.id=c.manager_id LEFT JOIN users uploader ON uploader.id=c.uploaded_by WHERE ${where} AND c.status='done' AND COALESCE(c.kind,'talk')='talk' AND c.mock=0`).all(...args) as {score:number|null;loss_at:number|null;findings:string|null}[];
  let scored=0,totalScore=0,next=0,lost=0,highRiskCalls=0;
  for(const row of rows){if(row.score!=null){scored++;totalScore+=row.score;}if(row.loss_at!=null)lost++;
    const findings=(safeParse(row.findings)??[]) as {code:string;verdict:string;demoted?:string}[];
    if(highRiskFailures(findings).length)highRiskCalls++;
    const e=findings.find(x=>x.code==="E1");if(e?.verdict==="ok")next++;
  }
  const avgCheck=getAvgCheck(user.company_id);
  return {calls:rows.length,average:scored?Math.round(totalScore/scored):null,nextStepShare:rows.length?Math.round(next/rows.length*100):null,lostDeals:lost,highRiskCalls,potentialLoss:avgCheck?highRiskCalls*avgCheck:null};
}
export function getCall(user: User, id: number) {
  const row = db.prepare(`${CALL_SELECT} WHERE c.id = ? AND c.company_id = ?`).get(id, user.company_id) as CallRow | undefined;
  if (!row) return null;
  if (user.role === "mgr" && row.manager_id !== user.id) return null;
  const available = audioAvailable(row.audio);
  const crmLinked=!!(row.crm_source && row.crm_manager_id && row.manager_id && db.prepare(
    "SELECT 1 FROM crm_manager_links WHERE company_id=? AND crm_source=? AND crm_manager_id=? AND manager_id=?"
  ).get(user.company_id,row.crm_source,row.crm_manager_id,row.manager_id));
  const crmEmployee=row.crm_source && row.crm_manager_id ? db.prepare(
    "SELECT display_name FROM crm_employees WHERE company_id=? AND source=? AND employee_id=?"
  ).get(user.company_id,row.crm_source,row.crm_manager_id) as {display_name:string}|undefined : undefined;
  return { ...row, crm_employee_name:crmEmployee?.display_name || null, crm_linked:crmLinked, audio: available ? row.audio : null, audio_missing: !!row.audio && !available, transcript: safeParse(row.transcript), findings: safeParse(row.findings) };
}
/** Привязка уже загруженного звонка к менеджеру без повторного распознавания. */
export function assignCallManager(actor: User, callId: number, managerId: number | null) {
  if (actor.role === "mgr") throw new UserError("Назначать менеджера может только владелец или руководитель");
  const call = db.prepare("SELECT id FROM calls WHERE id=? AND company_id=?").get(callId, actor.company_id);
  if (!call) throw new UserError("Звонок не найден");
  if (managerId !== null && (!Number.isInteger(managerId) || !managerBelongs(actor.company_id, managerId))) throw new UserError("Менеджер не найден в компании");
  db.prepare("UPDATE calls SET manager_id=? WHERE id=? AND company_id=?").run(managerId, callId, actor.company_id);
}
export function retryCall(user: User, id: number): { file: string; filename: string } | null {
  const row = db.prepare("SELECT audio,filename,manager_id,status FROM calls WHERE id=? AND company_id=?").get(id, user.company_id) as { audio:string|null; filename:string; manager_id:number|null; status:string } | undefined;
  if (!row || user.role === "mgr" && row.manager_id !== user.id || row.status !== "error" || !row.audio) return null;
  const file = audioFile(row.audio);
  if (!fs.existsSync(file)) return null;
  db.prepare("UPDATE calls SET status='processing',error=NULL,kind=NULL,reason=NULL WHERE id=?").run(id);
  return { file, filename: row.filename };
}
export function deleteCall(user: User, id: number): boolean {
  if (user.role === "mgr") return false;
  const a = db.prepare("SELECT audio,created FROM calls WHERE id = ? AND company_id = ?").get(id, user.company_id) as { audio: string | null;created:number } | undefined;
  if (!a) return false;
  appendDeletionTombstone({version:1,entity:"call",entityId:id,companyId:user.company_id,created:a.created,scope:"all",at:now()});
  if (a.audio) {
    try { fs.rmSync(audioFile(a.audio), { force: true }); }
    catch {
      logDataAccess(user.company_id,user.id,"call",id,"delete","audio_delete_error");
      throw new UserError("Не удалось удалить аудиофайл; запись оставлена без изменений. Повторите попытку или обратитесь в поддержку.");
    }
  }
  const ok = Number(db.prepare("DELETE FROM calls WHERE id = ? AND company_id = ?").run(id, user.company_id).changes) > 0;
  logDataAccess(user.company_id,user.id,"call",id,"delete",ok?"deleted":"record_missing");
  return ok;
}

/** Метаданные доступа без имён файлов, контактов, транскрипций или содержимого аудио. */
export function logDataAccess(companyId:number,actorId:number,objectType:string,objectId:number|null,action:string,outcome:string) {
  db.prepare("INSERT INTO data_access_events(created,company_id,actor_id,object_type,object_id,action,outcome) VALUES(?,?,?,?,?,?,?)")
    .run(now(),companyId,actorId,objectType,objectId,action,outcome);
}

/** Только счётчики для закрытого технического контроля; без идентификаторов звонков и имён файлов. */
export function storageIntegrityInventory(offset=0,limit=100) {
  const companies = db.prepare(`SELECT co.id company_id,
    COUNT(c.id) call_rows,
    SUM(CASE WHEN c.audio IS NOT NULL THEN 1 ELSE 0 END) audio_references,
    SUM(CASE WHEN c.retention_legacy_hold=1 THEN 1 ELSE 0 END) legacy_held_rows,
    SUM(CASE WHEN c.legal_hold=1 THEN 1 ELSE 0 END) legal_held_rows
    FROM companies co LEFT JOIN calls c ON c.company_id=co.id GROUP BY co.id ORDER BY co.id`).all() as Array<Record<string,unknown>>;
  const referenced = new Set((db.prepare("SELECT audio FROM calls WHERE audio IS NOT NULL UNION ALL SELECT audio FROM trainings WHERE audio IS NOT NULL").all() as {audio:string}[]).map(r=>path.basename(r.audio)));
  let audioFiles=0, orphanFiles=0;
  try { for(const name of fs.readdirSync(audioDir)) { const p=audioFile(name); if(!fs.statSync(p).isFile()) continue; audioFiles++; if(!referenced.has(path.basename(name))) orphanFiles++; } } catch { /* route will expose an unavailable flag */ }
  let missingReferences=0;
  const refs=db.prepare("SELECT audio FROM calls WHERE audio IS NOT NULL UNION ALL SELECT audio FROM trainings WHERE audio IS NOT NULL").all() as {audio:string}[];
  for(const r of refs) if(!audioAvailable(r.audio)) missingReferences++;
  const totalObjects=Number((db.prepare("SELECT (SELECT COUNT(*) FROM calls)+(SELECT COUNT(*) FROM trainings) n").get() as {n:number}).n);
  const items=db.prepare(`SELECT entity_type,entity_id,company_id,created,source,audio_ref,audio_exists,
      transcript_present,transcript_created_at,result_present,result_created_at,legacy_hold,legal_hold
    FROM (
      SELECT 'call' entity_type,c.id entity_id,c.company_id,c.created,COALESCE(c.crm_source,'upload') source,
        c.audio audio_ref,CASE WHEN c.audio IS NOT NULL THEN 1 ELSE 0 END audio_exists,
        CASE WHEN c.transcript IS NOT NULL THEN 1 ELSE 0 END transcript_present,c.transcript_created_at,
        CASE WHEN c.findings IS NOT NULL THEN 1 ELSE 0 END result_present,c.findings_created_at result_created_at,
        c.retention_legacy_hold legacy_hold,c.legal_hold
      FROM calls c
      UNION ALL
      SELECT 'training',t.id,t.company_id,t.created,'trainer',t.audio,CASE WHEN t.audio IS NOT NULL THEN 1 ELSE 0 END,
        CASE WHEN t.transcript IS NOT NULL THEN 1 ELSE 0 END,t.transcript_created_at,
        CASE WHEN t.findings IS NOT NULL THEN 1 ELSE 0 END,t.findings_created_at,t.retention_legacy_hold,t.legal_hold
      FROM trainings t
    ) ORDER BY created DESC,entity_type,entity_id LIMIT ? OFFSET ?`).all(Math.min(100,Math.max(1,limit|0)),Math.max(0,offset|0)) as Array<Record<string,unknown>>;
  for(const item of items) { item.audio_referenced=item.audio_ref!=null?1:0; item.audio_exists=item.audio_ref!=null&&audioAvailable(String(item.audio_ref))?1:0; delete item.audio_ref; }
  return { generatedAt:now(), audioFiles, orphanFiles, references:refs.length, missingReferences, totalObjects, offset:Math.max(0,offset|0), limit:Math.min(100,Math.max(1,limit|0)), companies, items };
}

/** Execute only against records created after policy rollout or explicitly approved legacy inventory. */
export function runRetentionSweep(at = now()) {
  const counts = { audio: 0, transcripts: 0, reports: 0, trainingTranscripts: 0, trainingResults: 0, errors: 0 };
  const cutoffAudio = at - 90 * 86400000;
  const cutoffTranscript = at - 365 * 86400000;
  const cutoffTrainingText = at - 30 * 86400000;
  const cutoffTrainingResult = at - 365 * 86400000;
  const calls = db.prepare(`SELECT id,company_id,created,audio,transcript,findings,audio_created_at,transcript_created_at,findings_created_at
    FROM calls WHERE retention_legacy_hold=0 AND legal_hold=0`).all() as Array<{id:number;company_id:number;created:number;audio:string|null;transcript:string|null;findings:string|null;audio_created_at:number|null;transcript_created_at:number|null;findings_created_at:number|null}>;
  for (const c of calls) {
    if (c.audio && c.audio_created_at != null && c.audio_created_at <= cutoffAudio) {
      try {
        appendDeletionTombstone({version:1,entity:"call",entityId:c.id,companyId:c.company_id,created:c.created,scope:"audio",at});
        let missing = false;
        try { fs.rmSync(audioFile(c.audio), { force: false }); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") missing = true; else throw e; }
        db.prepare("UPDATE calls SET audio=NULL WHERE id=? AND company_id=?").run(c.id,c.company_id);
        db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('call',?,?, 'audio','delete',?,?)").run(c.id,c.company_id,at,missing?"already_missing":"deleted");
        counts.audio++;
      } catch {
        counts.errors++;
        db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('call',?,?, 'audio','delete',?,'error')").run(c.id,c.company_id,at);
      }
    }
    if (c.transcript && c.transcript_created_at != null && c.transcript_created_at <= cutoffTranscript) {
      appendDeletionTombstone({version:1,entity:"call",entityId:c.id,companyId:c.company_id,created:c.created,scope:"transcript",at});
      db.prepare("UPDATE calls SET transcript=NULL,transcript_created_at=NULL WHERE id=? AND company_id=?").run(c.id,c.company_id);
      db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('call',?,?, 'transcript','delete',?,'deleted')").run(c.id,c.company_id,at);
      counts.transcripts++;
    }
    if (c.findings && c.findings_created_at != null && c.findings_created_at <= cutoffTranscript) {
      appendDeletionTombstone({version:1,entity:"call",entityId:c.id,companyId:c.company_id,created:c.created,scope:"analysis",at});
      db.prepare("UPDATE calls SET findings=NULL,findings_created_at=NULL,score=NULL,loss_at=NULL,rejected=NULL,model=NULL WHERE id=? AND company_id=?").run(c.id,c.company_id);
      db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('call',?,?, 'analysis','delete',?,'deleted')").run(c.id,c.company_id,at);
      counts.reports++;
    }
  }
  const trainings = db.prepare(`SELECT id,company_id,created,audio,audio_created_at,transcript,findings,transcript_created_at,findings_created_at
    FROM trainings WHERE retention_legacy_hold=0 AND legal_hold=0`).all() as Array<{id:number;company_id:number;created:number;audio:string|null;audio_created_at:number|null;transcript:string|null;findings:string|null;transcript_created_at:number|null;findings_created_at:number|null}>;
  for (const t of trainings) {
    if(t.audio && t.audio_created_at!=null && t.audio_created_at<=cutoffAudio) {
      try {
        appendDeletionTombstone({version:1,entity:"training",entityId:t.id,companyId:t.company_id,created:t.created,scope:"audio",at});
        fs.rmSync(audioFile(t.audio),{force:true});
        db.prepare("UPDATE trainings SET audio=NULL,audio_created_at=NULL WHERE id=? AND company_id=?").run(t.id,t.company_id);
        counts.audio++;
      } catch { counts.errors++; }
    }
    if (t.transcript && t.transcript_created_at != null && t.transcript_created_at <= cutoffTrainingText) {
      appendDeletionTombstone({version:1,entity:"training",entityId:t.id,companyId:t.company_id,created:t.created,scope:"transcript",at});
      db.prepare("UPDATE trainings SET transcript=NULL,transcript_created_at=NULL WHERE id=? AND company_id=?").run(t.id,t.company_id);
      db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('training',?,?, 'transcript','delete',?,'deleted')").run(t.id,t.company_id,at);
      counts.trainingTranscripts++;
    }
    if (t.findings && t.findings_created_at != null && t.findings_created_at <= cutoffTrainingResult) {
      appendDeletionTombstone({version:1,entity:"training",entityId:t.id,companyId:t.company_id,created:t.created,scope:"result",at});
      db.prepare("UPDATE trainings SET findings=NULL,score=NULL,model=NULL,findings_created_at=NULL WHERE id=? AND company_id=?").run(t.id,t.company_id);
      db.prepare("INSERT INTO retention_events(entity_type,entity_id,company_id,data_kind,action,created_at,result) VALUES('training',?,?, 'result','delete',?,'deleted')").run(t.id,t.company_id,at);
      counts.trainingResults++;
    }
  }
  // Temporary upload/conversion leftovers only; never inspect or log their contents.
  try {
    for (const n of fs.readdirSync(audioDir)) if (n.startsWith(".") && n.endsWith(".tmp")) {
      const p=audioFile(n); if (at-fs.statSync(p).mtimeMs>86400000) fs.rmSync(p,{force:true});
    }
  } catch { counts.errors++; }
  return counts;
}

export function retentionInventory() {
  return db.prepare(`SELECT company_id, COUNT(*) AS call_count,
    SUM(CASE WHEN audio IS NOT NULL THEN 1 ELSE 0 END) AS audio_refs,
    SUM(CASE WHEN transcript IS NOT NULL THEN 1 ELSE 0 END) AS transcripts,
    SUM(CASE WHEN findings IS NOT NULL THEN 1 ELSE 0 END) AS reports,
    SUM(CASE WHEN retention_legacy_hold=1 THEN 1 ELSE 0 END) AS held_legacy
    FROM calls GROUP BY company_id ORDER BY company_id`).all();
}

db.exec(`CREATE TABLE IF NOT EXISTS ownership_invites (
 token_hash TEXT PRIMARY KEY, company_id INTEGER NOT NULL, actor_id INTEGER NOT NULL,
 target_id INTEGER NOT NULL, expires INTEGER NOT NULL
);`);

db.exec(`CREATE TABLE IF NOT EXISTS founder_invites (
 token_hash TEXT PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL,
 expires INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS founder_invites_email ON founder_invites(company_id,email);
`);

db.exec(`CREATE TABLE IF NOT EXISTS coowner_invites (
 token_hash TEXT PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, email TEXT NOT NULL,
 expires INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS coowner_invites_email ON coowner_invites(company_id,email);
`);

/** РОП приглашает основателя в новую компанию; тот сам создаёт владельческую учётку. */
export function createFounderInvite(actor: User, email: string): { token: string; email: string; company: string; inviter: string } {
  if (actor.role !== "rop") throw new UserError("Пригласить основателя может руководитель компании");
  const em = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new UserError("Укажите корректную почту основателя");
  if (db.prepare("SELECT 1 FROM users WHERE company_id=? AND role='owner' AND active=1").get(actor.company_id)) throw new UserError("В этой компании уже есть владелец. Передайте доступ через раздел «Команда».");
  if (db.prepare("SELECT 1 FROM users WHERE lower(email)=?").get(em)) throw new UserError("Эта почта уже зарегистрирована. Основателю нужно войти в существующий аккаунт или обратиться к владельцу.");
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM founder_invites WHERE company_id=? AND email=?").run(actor.company_id, em);
  db.prepare("INSERT INTO founder_invites(token_hash,company_id,actor_id,email,expires,created) VALUES(?,?,?,?,?,?)")
    .run(sha(token), actor.company_id, actor.id, em, now() + VERIFY_TTL_MS, now());
  return { token, email: em, company: companyName(actor.company_id), inviter: actor.name };
}
export function cancelFounderInvite(token: string) {
  db.prepare("DELETE FROM founder_invites WHERE token_hash=?").run(sha(token));
}
export function listFounderInvites(companyId: number) {
  return db.prepare("SELECT email,expires,created FROM founder_invites WHERE company_id=? AND expires>? ORDER BY created DESC")
    .all(companyId, now()) as {email:string;expires:number;created:number}[];
}
export async function acceptFounderInvite(token: string, name: string, password: string, consentVersion: string): Promise<User | null> {
  const rawToken = String(token);
  if (!/^[a-f0-9]{64}$/.test(rawToken)) return null;
  const cleanName = name.trim().slice(0, 80);
  if (!cleanName) throw new UserError("Укажите ваше имя");
  if (password.length < 8) throw new UserError("Пароль должен содержать не менее 8 символов");
  if (password.length > 200) throw new UserError("Пароль слишком длинный");
  if (consentVersion !== "3.0") throw new UserError("Примите согласие на обработку персональных данных");
  const hash = await hashPassword(password);
  db.exec("BEGIN IMMEDIATE");
  try {
    const invite = db.prepare("SELECT i.company_id,i.actor_id,i.email,i.expires,c.blocked FROM founder_invites i JOIN companies c ON c.id=i.company_id WHERE i.token_hash=?").get(sha(rawToken)) as {company_id:number;actor_id:number;email:string;expires:number;blocked:number}|undefined;
    if (!invite || invite.expires < now()) { db.exec("ROLLBACK"); return null; }
    if (invite.blocked) { db.exec("ROLLBACK"); return null; }
    const inviter = db.prepare("SELECT role,active FROM users WHERE id=? AND company_id=?").get(invite.actor_id, invite.company_id) as {role:Role;active:number}|undefined;
    if (!inviter || inviter.active === 0 || inviter.role !== "rop") { db.prepare("DELETE FROM founder_invites WHERE token_hash=?").run(sha(rawToken)); db.exec("COMMIT"); return null; }
    if (db.prepare("SELECT 1 FROM users WHERE lower(email)=?").get(invite.email)) { db.prepare("DELETE FROM founder_invites WHERE token_hash=?").run(sha(rawToken)); db.exec("COMMIT"); return null; }
    if (db.prepare("SELECT 1 FROM users WHERE company_id=? AND role='owner' AND active=1").get(invite.company_id)) { db.prepare("DELETE FROM founder_invites WHERE token_hash=?").run(sha(rawToken)); db.exec("COMMIT"); return null; }
    const created = now();
    const row = db.prepare("INSERT INTO users(company_id,email,name,role,pass_hash,consent_at,consent_version,created,email_verified) VALUES(?,?,?,'owner',?,?,?, ?,1)")
      .run(invite.company_id, invite.email, cleanName, hash, created, consentVersion, created);
    db.prepare("DELETE FROM founder_invites WHERE token_hash=?").run(sha(rawToken));
    db.exec("COMMIT");
    return { id:Number(row.lastInsertRowid), company_id:invite.company_id, email:invite.email, name:cleanName, role:"owner" };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

/** Приглашение совладельца: существующие владельцы сохраняют доступ. */
export function requestOwnership(actor: User, email: string): { token: string; email: string; name: string } {
  if (actor.role !== "owner") throw new UserError("Пригласить совладельца может только владелец");
  const em = email.trim().toLowerCase();
  const target = db.prepare("SELECT id, company_id, role, active FROM users WHERE lower(email)=?").get(em) as { id:number; company_id:number; role:Role; active:number } | undefined;
  if (!target || target.company_id !== actor.company_id) throw new UserError("Пользователь с такой почтой не найден в вашей компании. Сначала добавьте его в команду.");
  if (target.id === actor.id || target.role === "owner" || target.active === 0) throw new UserError("Нельзя передать кабинет этому пользователю");
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM ownership_invites WHERE company_id=? AND target_id=?").run(actor.company_id,target.id);
  db.prepare("INSERT INTO ownership_invites (token_hash,company_id,actor_id,target_id,expires) VALUES (?,?,?,?,?)").run(sha(token),actor.company_id,actor.id,target.id,now()+VERIFY_TTL_MS);
  const name = (db.prepare("SELECT name FROM users WHERE id=?").get(target.id) as {name:string}).name;
  return {token,email:em,name};
}
export function cancelOwnership(token: string) {
  db.prepare("DELETE FROM ownership_invites WHERE token_hash=?").run(sha(token));
}
export function createCoownerInvite(actor: User, email: string): { kind: "new"; token: string; email: string; company: string } | { kind: "existing"; token: string; email: string; name: string } {
  if (actor.role !== "owner") throw new UserError("Пригласить совладельца может только владелец");
  const em = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new UserError("Укажите корректную почту совладельца");
  const target = db.prepare("SELECT id,company_id,role,active,name FROM users WHERE lower(email)=?").get(em) as
    {id:number;company_id:number;role:Role;active:number;name:string}|undefined;
  if (target) {
    if (target.company_id !== actor.company_id) throw new UserError("Эта почта уже привязана к другому кабинету");
    if (target.id === actor.id || target.role === "owner" || target.active === 0) throw new UserError("Нельзя пригласить этого пользователя совладельцем");
    const invite = requestOwnership(actor, em);
    return { kind: "existing", token: invite.token, email: em, name: target.name };
  }
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM coowner_invites WHERE company_id=? AND email=?").run(actor.company_id, em);
  db.prepare("INSERT INTO coowner_invites(token_hash,company_id,actor_id,email,expires,created) VALUES(?,?,?,?,?,?)")
    .run(sha(token), actor.company_id, actor.id, em, now() + VERIFY_TTL_MS, now());
  return { kind: "new", token, email: em, company: companyName(actor.company_id) };
}
export function describeOwnershipInvite(token: string): { kind: "new" | "existing"; email: string; name?: string } | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = sha(token);
  const existing = db.prepare(`SELECT u.email,u.name FROM ownership_invites i
    JOIN users u ON u.id=i.target_id AND u.company_id=i.company_id AND u.active=1
    JOIN users a ON a.id=i.actor_id AND a.company_id=i.company_id AND a.active=1 AND a.role='owner'
    JOIN companies c ON c.id=i.company_id AND c.blocked=0
    WHERE i.token_hash=? AND i.expires>=? AND u.role<>'owner'`).get(hash, now()) as {email:string;name:string}|undefined;
  if (existing) return { kind: "existing", email: existing.email, name: existing.name };
  const fresh = db.prepare(`SELECT i.email FROM coowner_invites i
    JOIN users a ON a.id=i.actor_id AND a.company_id=i.company_id AND a.active=1 AND a.role='owner'
    JOIN companies c ON c.id=i.company_id AND c.blocked=0
    WHERE i.token_hash=? AND i.expires>=?`).get(hash, now()) as {email:string}|undefined;
  return fresh ? { kind: "new", email: fresh.email } : null;
}
export async function acceptOwnershipWithPassword(token: string, password: string): Promise<{ user: User; session: string } | null> {
  if (!/^[a-f0-9]{64}$/.test(token) || !password || password.length > 200) return null;
  const hash = sha(token);
  const candidate = db.prepare(`SELECT i.token_hash,i.company_id,i.actor_id,i.target_id,i.expires,u.pass_hash
    FROM ownership_invites i JOIN users u ON u.id=i.target_id AND u.company_id=i.company_id AND u.active=1 AND u.role<>'owner'
    JOIN users a ON a.id=i.actor_id AND a.company_id=i.company_id AND a.active=1 AND a.role='owner'
    JOIN companies c ON c.id=i.company_id AND c.blocked=0 WHERE i.token_hash=? AND i.expires>=?`).get(hash, now()) as
    {token_hash:string;company_id:number;actor_id:number;target_id:number;expires:number;pass_hash:string}|undefined;
  if (!candidate || !(await checkPassword(password.slice(0, 200), candidate.pass_hash))) return null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const invite = db.prepare(`SELECT i.token_hash,i.company_id,i.actor_id,i.target_id,i.expires,
      u.id,u.email,u.name,u.role,u.active
      FROM ownership_invites i JOIN users u ON u.id=i.target_id AND u.company_id=i.company_id
      JOIN users a ON a.id=i.actor_id AND a.company_id=i.company_id AND a.active=1 AND a.role='owner'
      JOIN companies c ON c.id=i.company_id AND c.blocked=0
      WHERE i.token_hash=? AND i.expires>=?`).get(hash, now()) as
      ({token_hash:string;company_id:number;actor_id:number;target_id:number;expires:number}&User&{active:number})|undefined;
    if (!invite || invite.id !== candidate.target_id || invite.active === 0 || invite.role === "owner") { db.exec("ROLLBACK"); return null; }
    db.prepare("UPDATE users SET role='owner',email_verified=1 WHERE id=?").run(invite.target_id);
    db.prepare("DELETE FROM ownership_invites WHERE token_hash=?").run(invite.token_hash);
    const session = crypto.randomBytes(32).toString("hex");
    db.prepare("INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)").run(session, invite.id, now() + SESSION_TTL_MS);
    db.exec("COMMIT");
    return { user: { id:invite.id, company_id:invite.company_id, email:invite.email, name:invite.name, role:"owner" }, session };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}
/** Compatibility helper for internal callers; public invite acceptance uses acceptOwnershipWithPassword. */
export function acceptOwnership(token: string): boolean {
  const invite = db.prepare("SELECT * FROM ownership_invites WHERE token_hash=?").get(sha(token)) as {token_hash:string;company_id:number;actor_id:number;target_id:number;expires:number}|undefined;
  if (!invite || invite.expires < now()) return false;
  db.exec("BEGIN");
  try {
    const actor = db.prepare("SELECT role,active FROM users WHERE id=? AND company_id=?").get(invite.actor_id,invite.company_id) as {role:Role;active:number}|undefined;
    const target = db.prepare("SELECT role,active FROM users WHERE id=? AND company_id=?").get(invite.target_id,invite.company_id) as {role:Role;active:number}|undefined;
    if (!actor?.active || !target?.active || actor.role !== "owner" || target.role === "owner") { db.exec("ROLLBACK"); return false; }
    db.prepare("UPDATE users SET role='owner',email_verified=1 WHERE id=?").run(invite.target_id);
    db.prepare("DELETE FROM ownership_invites WHERE token_hash=?").run(invite.token_hash);
    db.exec("COMMIT");
    return true;
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}
export function cancelCoownerInvite(token: string) {
  db.prepare("DELETE FROM coowner_invites WHERE token_hash=?").run(sha(token));
}
export async function acceptCoownerInvite(token: string, name: string, password: string, consentVersion: string): Promise<User | null> {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const cleanName = name.trim().slice(0, 80);
  if (!cleanName) throw new UserError("Укажите ваше имя");
  if (password.length < 8) throw new UserError("Пароль должен содержать не менее 8 символов");
  if (password.length > 200) throw new UserError("Пароль слишком длинный");
  if (consentVersion !== "3.0") throw new UserError("Примите согласие на обработку персональных данных");
  const passHash = await hashPassword(password);
  const hash = sha(token);
  db.exec("BEGIN IMMEDIATE");
  try {
    const invite = db.prepare(`SELECT i.company_id,i.actor_id,i.email,i.expires,c.blocked
      FROM coowner_invites i JOIN companies c ON c.id=i.company_id WHERE i.token_hash=?`).get(hash) as
      {company_id:number;actor_id:number;email:string;expires:number;blocked:number}|undefined;
    if (!invite || invite.expires < now() || invite.blocked) { db.exec("ROLLBACK"); return null; }
    const actor = db.prepare("SELECT role,active FROM users WHERE id=? AND company_id=?").get(invite.actor_id,invite.company_id) as {role:Role;active:number}|undefined;
    if (!actor?.active || actor.role !== "owner" || db.prepare("SELECT 1 FROM users WHERE lower(email)=?").get(invite.email)) {
      db.prepare("DELETE FROM coowner_invites WHERE token_hash=?").run(hash);
      db.exec("COMMIT");
      return null;
    }
    const created = now();
    const row = db.prepare(`INSERT INTO users(company_id,email,name,role,pass_hash,consent_at,consent_version,created,email_verified)
      VALUES(?,?,?,'owner',?,?,?,?,1)`).run(invite.company_id,invite.email,cleanName,passHash,created,consentVersion,created);
    db.prepare("DELETE FROM coowner_invites WHERE token_hash=?").run(hash);
    db.exec("COMMIT");
    return { id:Number(row.lastInsertRowid), company_id:invite.company_id, email:invite.email, name:cleanName, role:"owner" };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

/* ---------- команда ---------- */
export function listUsers(companyId: number) {
  return db.prepare("SELECT id, name, email, role, active, created, supervisor_id FROM users WHERE company_id = ? ORDER BY created").all(companyId);
}

export function setManagerSupervisor(actor: User, managerId: number, supervisorId: number | null) {
  if (actor.role !== "owner") throw new UserError("Руководителя назначает владелец");
  const manager = member(actor.company_id, managerId);
  if (!manager || manager.role !== "mgr") throw new UserError("Менеджер не найден");
  if (supervisorId != null) {
    const supervisor = member(actor.company_id, supervisorId);
    if (!supervisor || supervisor.role !== "rop" || !supervisor.active) throw new UserError("Активный руководитель не найден");
  }
  db.prepare("UPDATE users SET supervisor_id=? WHERE id=? AND company_id=?").run(supervisorId, managerId, actor.company_id);
}
/** Руководитель может исправить имя менеджера, владелец — любого сотрудника кроме других владельцев. */
export function renameManagedUser(actor: User, targetId: number, name: string) {
  const target = member(actor.company_id, targetId);
  if (!target || target.id === actor.id || target.role === "owner" || actor.role === "mgr" || (actor.role === "rop" && target.role !== "mgr")) throw new UserError("Нет прав изменить имя сотрудника");
  renameUser(targetId, name);
  db.prepare("UPDATE problem_managers SET manager_name=? WHERE manager_id=? AND problem_id IN (SELECT id FROM problems WHERE company_id=?)").run(name.trim().slice(0, 80), targetId, actor.company_id);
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
  if (t.id === actor.id) throw new UserError("Свою роль владельца изменить нельзя");
  if (role !== "rop" && role !== "mgr") throw new UserError("Роль: руководитель или менеджер");
  if (t.role === "owner" && role !== "rop") throw new UserError("Совладельца можно вернуть только в роль руководителя");
  if (t.role === "owner") {
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE users SET role = 'rop' WHERE id = ?").run(targetId);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
      db.prepare("DELETE FROM ownership_invites WHERE actor_id = ?").run(targetId);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return;
  }
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, targetId);
}
/** Удаляет сотрудника насовсем: почта освобождается, его звонки остаются в компании без менеджера. */
export function deleteUser(actor: User, targetId: number) {
  const t = member(actor.company_id, targetId);
  if (!t || (actor.role !== "owner" && !(actor.role === "rop" && t.role === "mgr"))) throw new UserError("Удалять менеджера может владелец или руководитель");
  if (t.id === actor.id || t.role === "owner") throw new UserError("Владельца удалить нельзя");
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE calls SET manager_id = NULL WHERE manager_id = ?").run(targetId);
    db.prepare("DELETE FROM crm_manager_links WHERE manager_id = ?").run(targetId);
    db.prepare("UPDATE calls SET uploaded_by = NULL WHERE uploaded_by = ?").run(targetId);
    db.prepare("UPDATE clients SET created_by = ? WHERE created_by = ?").run(actor.id, targetId);
    const trainingAudio=db.prepare("SELECT audio FROM trainings WHERE user_id=? AND audio IS NOT NULL").all(targetId) as {audio:string}[];
    for(const t of trainingAudio) fs.rmSync(audioFile(t.audio),{force:true});
    db.prepare("DELETE FROM trainings WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM user_settings WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
    db.prepare("DELETE FROM users WHERE id = ?").run(targetId);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function managerBelongs(companyId: number, userId: number): boolean {
  return !!db.prepare("SELECT 1 FROM users WHERE id = ? AND company_id = ?").get(userId, companyId);
}

/* ---------- тренировки ---------- */
export function saveTraining(user: User, d: { score: number; model: string; transcript: unknown; findings: unknown; durationSec?: number; trainerSessionId?: string }) {
  const transcript = d.transcript as { duration?: unknown } | null;
  // Предпочитаем длительность разговора из расшифровки: длительность открытой вкладки включает простой.
  const transcriptDuration = Number(transcript?.duration);
  const requested = Math.max(1, Math.min(7200, Math.ceil(transcriptDuration > 0 ? transcriptDuration : Number(d.durationSec) || 1)));
  db.exec("BEGIN IMMEDIATE");
  try {
    const created = now();
    let billable=requested;
    if(d.trainerSessionId){
      const session=db.prepare("SELECT used_seconds,status FROM trainer_sessions WHERE id=? AND company_id=? AND user_id=?").get(d.trainerSessionId,user.company_id,user.id) as {used_seconds:number;status:string}|undefined;
      if(!session||session.status==="active") throw new UserError("Сначала завершите сессию тренажёра.");
      if(db.prepare("SELECT 1 FROM trainings WHERE trainer_session_id=?").get(d.trainerSessionId)) throw new UserError("Разбор этой сессии уже сохранён.");
      billable=session.used_seconds;
    }else{
      const trainer=trainerQuota(user.company_id),remaining=Math.max(0,trainer.limit*60-trainer.usedSeconds);
      if(remaining<=0) throw new UserError(trainer.trial?"Пробные минуты тренажёра закончились.":"Квота тренажёра за этот расчётный месяц закончилась.");
      if(requested>remaining) throw new UserError(`Для завершения тренировки нужно ${Math.ceil(requested/60)} мин, осталось ${Math.floor(remaining/60)} мин тренажёра.`);
    }
    const inserted = db.prepare("INSERT INTO trainings (company_id, user_id, created, score, model, transcript, findings, duration, transcript_created_at, findings_created_at, retention_legacy_hold, trainer_session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)")
      .run(user.company_id, user.id, created, d.score, d.model, JSON.stringify(d.transcript), JSON.stringify(d.findings), billable, created, created, d.trainerSessionId ?? null);
    db.exec("COMMIT");
    return Number(inserted.lastInsertRowid);
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
export function listTrainings(user: User) {
  const scope = user.role === "mgr" ? " AND t.user_id = ?" : "";
  const args: number[] = user.role === "mgr" ? [user.company_id, user.id] : [user.company_id];
  return db.prepare(
    `SELECT t.id, t.created, t.score, t.model, u.name AS user_name FROM trainings t JOIN users u ON u.id = t.user_id
     WHERE t.company_id = ?${scope} ORDER BY t.created DESC LIMIT 100`
  ).all(...args);
}
export function trainingDetail(user:User,id:number) {
  const row=db.prepare("SELECT t.*,u.name user_name FROM trainings t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.company_id=? AND (?<>'mgr' OR t.user_id=?)")
    .get(id,user.company_id,user.role,user.id) as {transcript:string|null;findings:string|null;[key:string]:unknown}|undefined;
  return row ? {...row,audio:undefined,has_audio:audioAvailable(row.audio as string|null),transcript:safeParse(row.transcript),findings:safeParse(row.findings)} : null;
}

export function deleteTraining(user:User,id:number):boolean {
  if(user.role==="mgr") return false;
  const row=db.prepare("SELECT audio,created,legal_hold FROM trainings WHERE id=? AND company_id=?").get(id,user.company_id) as {audio:string|null;created:number;legal_hold:number}|undefined;
  if(!row) return false;
  if(row.legal_hold) throw new UserError("Тренировка находится под юридическим удержанием.");
  appendDeletionTombstone({version:1,entity:"training",entityId:id,companyId:user.company_id,created:row.created,scope:"all",at:now()});
  if(row.audio) {
    try { fs.rmSync(audioFile(row.audio),{force:true}); }
    catch {
      logDataAccess(user.company_id,user.id,"training",id,"delete","audio_delete_error");
      throw new UserError("Не удалось удалить аудиофайл. Повторите попытку или обратитесь в поддержку.");
    }
  }
  const ok=Number(db.prepare("DELETE FROM trainings WHERE id=? AND company_id=?").run(id,user.company_id).changes)>0;
  logDataAccess(user.company_id,user.id,"training",id,"delete",ok?"deleted":"record_missing");
  return ok;
}

export function saveTrainingAudio(user:User,id:number,data:Buffer) {
  const row=db.prepare("SELECT id,audio FROM trainings WHERE id=? AND company_id=? AND user_id=?").get(id,user.company_id,user.id) as {id:number;audio:string|null}|undefined;
  if(!row || row.audio) throw new UserError("Запись недоступна или уже сохранена");
  if(data.length<4 || !data.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) throw new UserError("Ожидается запись WebM");
  const name=`training-${id}-${crypto.randomBytes(8).toString("hex")}.webm`;
  const file=audioFile(name);
  fs.writeFileSync(file,data,{flag:"wx",mode:0o600});
  try {
    const changed=db.prepare("UPDATE trainings SET audio=?,audio_created_at=? WHERE id=? AND company_id=? AND user_id=? AND audio IS NULL").run(name,now(),id,user.company_id,user.id).changes;
    if(!changed) throw new UserError("Запись уже сохранена");
  } catch(e) { fs.rmSync(file,{force:true}); throw e; }
}

export function trainingAudioOf(user:User,id:number) {
  const row=db.prepare("SELECT audio FROM trainings WHERE id=? AND company_id=? AND (?<>'mgr' OR user_id=?)").get(id,user.company_id,user.role,user.id) as {audio:string|null}|undefined;
  return row?.audio && audioAvailable(row.audio) ? {file:audioFile(row.audio),name:row.audio,filename:"training.webm"} : null;
}
export function conversationIndex(user:User, f:CallFilters, type:string, offset:number,limit:number) {
  const {where,args}=callWhere(user,f);
  const parts:string[]=[]; const values:(number|string)[]=[];
  if(type!=="training"){
    const extra=type==="talk"?" AND COALESCE(c.kind,'talk')='talk'":type==="no_contact"?" AND c.kind='no_contact'":"";
    parts.push(`SELECT c.id,c.created,'call' AS source FROM calls c LEFT JOIN users u ON u.id=c.manager_id LEFT JOIN users uploader ON uploader.id=c.uploaded_by WHERE ${where}${extra}`);
    values.push(...args);
  }
  if(type===""||type==="training"){
    let sql="SELECT t.id,t.created,'training' AS source FROM trainings t JOIN users u ON u.id=t.user_id WHERE t.company_id=?";
    values.push(user.company_id);
    if(user.role==="mgr"){sql+=" AND t.user_id=?";values.push(user.id);}
    else if(f.manager){sql+=" AND t.user_id=?";values.push(f.manager);}
    if(f.from!=null){sql+=" AND t.created>=?";values.push(f.from);}
    if(f.to!=null){sql+=" AND t.created<?";values.push(f.to);}
    if(f.q){sql+=" AND u.name LIKE ?";values.push("%"+f.q.slice(0,100)+"%");}
    if(f.minScore!=null){sql+=" AND t.score>=?";values.push(f.minScore);}
    if(f.maxScore!=null){sql+=" AND t.score<=?";values.push(f.maxScore);}
    if(f.minDuration!=null){sql+=" AND t.duration>=?";values.push(f.minDuration);}
    if(f.maxDuration!=null){sql+=" AND t.duration<=?";values.push(f.maxDuration);}
    if(f.status && f.status!=="done")sql+=" AND 0";
    parts.push(sql);
  }
  if(!parts.length)return {items:[],total:0};
  const union=parts.join(" UNION ALL ");
  const total=Number((db.prepare(`SELECT COUNT(*) n FROM (${union})`).get(...values) as {n:number}).n);
  const ids=db.prepare(`SELECT * FROM (${union}) ORDER BY created DESC,source,id DESC LIMIT ? OFFSET ?`).all(...values,Math.min(100,Math.max(1,limit|0)),Math.max(0,offset|0)) as {id:number;source:string;created:number}[];
  const items=ids.map(x=>{
    if(x.source==="training"){
      const t=db.prepare("SELECT t.id,t.created,t.score,t.duration,t.findings,u.name manager_name,t.user_id manager_id FROM trainings t JOIN users u ON u.id=t.user_id WHERE t.id=?").get(x.id) as {
        findings:string|null; [key:string]:unknown
      };
      const {findings,...rest}=t;
      const parsed=safeParse(findings);
      const criteria=Array.isArray(parsed)?parsed.map((f:{code:string;verdict:string;demoted?:string})=>({code:f.code,verdict:f.verdict,demoted:f.demoted})):[];
      return {...rest,source:"training",status:"done",criteria};
    }
    const c=db.prepare(`${CALL_SELECT} WHERE c.id=?`).get(x.id) as CallRow;
    const {transcript:_transcript,findings,...rest}=c;
    return {...rest,source:"call",criteria:((safeParse(findings)??[]) as {code:string;verdict:string;demoted?:string}[]).map(f=>({code:f.code,verdict:f.verdict,demoted:f.demoted}))};
  });
  return {items,total};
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
  const allTime=days===0, span = days * 24 * 3600 * 1000, t = now(), cutoff=allTime?0:t-span;
  const rows = db.prepare(
    `SELECT u.id, u.name,
       (SELECT COUNT(*) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ?) AS calls,
       (SELECT AVG(c.score) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ?) AS avg,
       CASE WHEN ?=0 THEN NULL ELSE (SELECT AVG(c.score) FROM calls c WHERE c.manager_id = u.id AND c.status = 'done' AND COALESCE(c.kind,'talk') = 'talk' AND c.created >= ? AND c.created < ?) END AS prev,
       (SELECT COUNT(*) FROM trainings x WHERE x.user_id = u.id AND x.created >= ?) AS trainings
     FROM users u WHERE u.company_id = ? AND u.role = 'mgr'`
  ).all(cutoff, cutoff, days, t - 2 * span, t - span, cutoff, user.company_id) as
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
    `SELECT c.id, COALESCE(c.manager_id, CASE WHEN uploader.role='owner' THEN c.uploaded_by END) AS manager_id,
      c.created, c.score, c.loss_at, c.findings, c.mock FROM calls c LEFT JOIN users uploader ON uploader.id=c.uploaded_by
      WHERE c.company_id = ?${mine} AND c.status='done' AND COALESCE(c.kind,'talk') = 'talk' ORDER BY c.created DESC LIMIT 5000`
  ).all(...args) as { id: number; manager_id: number | null; created: number; score: number; loss_at: number | null; findings: string; mock:number }[];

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
  // Условный риск за 30 дней: каждый реальный звонок с провалом одного из двух самых весомых критериев × средний чек.
  const since30 = now() - 30 * 24 * 3600 * 1000;
  const highRisk = done.filter((c) => c.mock===0 && c.created >= since30 && highRiskFailures((safeParse(c.findings)??[]) as {code:string;verdict:string;demoted?:string}[]).length>0);
  const avgCheck = getAvgCheck(user.company_id);
  const money = { avgCheck, lostCalls: highRisk.length, potentialLoss: highRisk.length * avgCheck };
  const today=new Date(),weekStart=new Date(today); weekStart.setHours(0,0,0,0); weekStart.setDate(weekStart.getDate()-((weekStart.getDay()+6)%7));
  const start=weekStart.getTime(),previousStart=start-7*weekMs;
  const current=done.filter(c=>c.created>=start),previous=done.filter(c=>c.created>=previousStart&&c.created<start);
  const nextStep=current.filter(c=>((safeParse(c.findings)??[]) as {code:string;verdict:string}[]).some(f=>f.code==="E1"&&f.verdict==="ok")).length;
  const currentScored=current.filter(c=>c.score!=null),previousScored=previous.filter(c=>c.score!=null);
  const currentAvg=currentScored.length?Math.round(currentScored.reduce((n,c)=>n+c.score,0)/currentScored.length):null;
  const previousAvg=previousScored.length?Math.round(previousScored.reduce((n,c)=>n+c.score,0)/previousScored.length):null;
  const currentPeriod={from:start,to:now(),calls:current.length,average:currentAvg,nextStepShare:current.length?Math.round(nextStep/current.length*100):null,delta:currentAvg!=null&&previousAvg!=null?currentAvg-previousAvg:null};
  const trainingCount=Number((db.prepare(`SELECT COUNT(*) n FROM trainings WHERE company_id=?${user.role==="mgr"?" AND user_id=?":""} AND created>=?`)
    .get(...(user.role==="mgr"?[user.company_id,user.id,start]:[user.company_id,start])) as {n:number}).n);
  return { total, avg, managers, weeks, weakest, processing, callLimit, callsUsed: allCalls, noContact, attempts: total + noContact, money,currentPeriod,trainingCount };
}

/** Управленческий аудит строится только на завершённых реальных разговорах с подтверждённым разбором. */
export function auditReport(user: User, from?: number, to?: number, managerId?: number, allTime = false) {
  if (user.role === "mgr") throw new UserError("Нет доступа");
  const explicitRange = from != null && to != null;
  const managers = db.prepare("SELECT id,name FROM users WHERE company_id=? AND role='mgr' ORDER BY name").all(user.company_id) as {id:number;name:string}[];
  if (managerId != null && !managers.some(m=>m.id===managerId)) throw new UserError("Менеджер не найден");
  const dateFilter = (explicitRange ? " AND created >= ? AND created < ?" : "") + (managerId != null ? " AND manager_id = ?" : "");
  const queryArgs: number[] = explicitRange ? [user.company_id, from!, to!] : [user.company_id];
  if (managerId != null) queryArgs.push(managerId);
  const candidates = db.prepare(`SELECT id, created, duration, score, loss_at, findings, transcript FROM calls
    WHERE company_id = ?${dateFilter} AND status='done' AND kind='talk' AND mock=0 AND duration > 0 AND score IS NOT NULL
    ORDER BY created DESC LIMIT 5001`).all(...queryArgs) as { id:number; created:number; duration:number|null; score:number; loss_at:number|null; findings:string|null; transcript:string|null }[];
  const truncated = candidates.length > 5000;
  const rows: typeof candidates = [];
  let selectedSeconds = 0;
  for (const c of candidates.slice(0, 5000)) {
    const seconds = c.duration ?? 0;
    if (!explicitRange && !allTime && (seconds > AUDIT_VOLUME_LIMIT_SECONDS || selectedSeconds + seconds > AUDIT_VOLUME_LIMIT_SECONDS)) continue;
    rows.push(c);
    selectedSeconds += seconds;
  }
  const counts = new Map<string, {title:string; bad:number; seen:number; cites:{callId:number; at:number|null; quote:string; created:number}[]}>();
  let withoutStep = 0, highRiskCalls = 0, duration = 0;
  for (const c of rows) {
    duration += c.duration ?? 0;
    const rawFindings = (safeParse(c.findings) ?? []) as {code:string; verdict:string; quote?:string; at?:number|null; demoted?:string}[];
    // Перепроверяем цитаты по сохранённой расшифровке: старые или повреждённые записи не должны стать «доказательством».
    const transcript = (safeParse(c.transcript) ?? { lines: [] }) as Transcript;
    const fs = guard(rawFindings, transcript).findings as typeof rawFindings;
    const nextStep = fs.find(f => f.code === "E1");
    if (nextStep?.verdict === "bad") withoutStep++;
    if (highRiskFailures(fs).length) highRiskCalls++;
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
  const lostCalls = rows.filter(c=>c.loss_at!==null).length;
  const selectedDates = rows.map(c=>c.created).sort((a,b)=>a-b);
  const trend: {from:number; score:number|null; calls:number}[] = [];
  const trendFrom = explicitRange ? from! : selectedDates[0];
  const trendTo = explicitRange ? to! : (selectedDates.length ? selectedDates[selectedDates.length-1]!+1 : undefined);
  if (trendFrom != null && trendTo != null && trendTo > trendFrom) {
    const bucket = trendTo-trendFrom<=14*86400000 ? 86400000 : Math.max(7*86400000, Math.ceil((trendTo-trendFrom)/ (52*7*86400000))*7*86400000);
    for (let start=trendFrom;start<trendTo;start+=bucket) {
      const points=rows.filter(c=>c.created>=start&&c.created<start+bucket);
      trend.push({from:start,calls:points.length,score:points.length?Math.round(points.reduce((sum,c)=>sum+c.score,0)/points.length):null});
    }
  }
  return {ready, minimumCalls:3, calls:rows.length, duration, truncated, volumeLimitSeconds:AUDIT_VOLUME_LIMIT_SECONDS, allTime,
    managers, managerId:managerId??null, trend, trendUnit: explicitRange && to!-from!<=14*86400000 ? "day" : "week",
    periodFrom:explicitRange?from:selectedDates[0]??null, periodTo:explicitRange?to!-1:selectedDates[selectedDates.length-1]??null,
    averageScore:rows.length?Math.round(rows.reduce((s,c)=>s+c.score,0)/rows.length):null,
    topErrors:top, withoutNextStep:rows.length?Math.round(withoutStep/rows.length*100):null, withoutNextStepCalls:withoutStep,
    potentialLoss:avgCheck>0?highRiskCalls*avgCheck:null, lostCalls, highRiskCalls, avgCheck, recommendations};
}

/** Детерминированный список повторяющихся ошибок по сохранённым разметкам, без новых AI-запросов. */
export function problemCandidates(user: User, days = 30, managerIds?: number[]) {
  if (user.role === "mgr") throw new UserError("Нет доступа");
  if (managerIds && !managerIds.length) return [];
  const since = now() - Math.max(1, Math.min(365, days)) * 86400000;
  const rows = db.prepare(`SELECT c.id,c.manager_id,c.created,c.duration,c.loss_at,c.findings,u.name manager_name
    FROM calls c LEFT JOIN users u ON u.id=c.manager_id
    WHERE c.company_id=? AND c.status='done' AND COALESCE(c.kind,'talk')='talk' AND c.mock=0 AND c.created>=?${managerIds ? ` AND c.manager_id IN (${managerIds.map(()=>"?").join(",")})` : ""}
    ORDER BY c.created DESC LIMIT 10000`).all(user.company_id, since, ...(managerIds??[])) as
    {id:number;manager_id:number|null;created:number;duration:number|null;loss_at:number|null;findings:string|null;manager_name:string|null}[];
  const criteria = new Map(RUBRIC.map((x) => [x.code, x]));
  const groups = new Map<string, { calls: Set<number>; managers: Map<number,string>; examples: {callId:number;created:number;manager:string;quote:string;at:number|null}[]; bad:number; loss:number }>();
  for (const row of rows) for (const f of (safeParse(row.findings) ?? []) as {code:string;verdict:string;quote:string;at:number|null;demoted?:string}[]) {
    if (f.verdict !== "bad" || !criteria.has(f.code)) continue;
    const g = groups.get(f.code) ?? {calls:new Set<number>(),managers:new Map<number,string>(),examples:[],bad:0,loss:0};
    if (!g.calls.has(row.id)) { g.calls.add(row.id); g.bad++; if (row.loss_at != null || highRiskFailures([f]).length) g.loss++; }
    if (row.manager_id != null) g.managers.set(row.manager_id,row.manager_name ?? "Сотрудник удалён");
    if (g.examples.length < 3 && !g.examples.some(e=>e.callId===row.id)) g.examples.push({callId:row.id,created:row.created,manager:row.manager_name ?? "Сотрудник не указан",quote:f.quote||"",at:f.at??null});
    groups.set(f.code,g);
  }
  return [...groups.entries()].filter(([,g]) => g.calls.size >= (managerIds ? 1 : 2)).map(([code,g]) => {
    const criterion=criteria.get(code)!; const share=rows.length ? g.calls.size / rows.length : 0;
    return {code,title:criterion.title,description:`Критерий «${criterion.title}» не выполнен в повторяющихся разговорах.`,frequency:Math.round(share*100),calls:g.calls.size,sample:rows.length,managers:[...g.managers.values()],managerIds:[...g.managers.keys()],examples:g.examples,period:{from:since,to:now()},confidence:rows.length<5?"мало данных":"достаточно данных",status:"new",potentialLoss:getAvgCheck(user.company_id)>0?g.loss*getAvgCheck(user.company_id):null};
  }).sort((a,b)=>(b.confidence==="достаточно данных"?1:0)-(a.confidence==="достаточно данных"?1:0)||b.frequency-a.frequency||(criteria.get(b.code)?.weight??0)-(criteria.get(a.code)?.weight??0)||b.managers.length-a.managers.length||b.calls-a.calls);
}

const PROBLEM_STATES = ["new","assigned","in_progress","action_done","waiting_recheck","improved","unchanged","worse","insufficient_data","closed"];
export function listProblems(user: User) {
  if (user.role === "mgr") throw new UserError("Нет доступа");
  const live = problemCandidates(user);
  for (const p of live) db.prepare("INSERT OR IGNORE INTO problems(company_id,code,created,updated) VALUES(?,?,?,?)").run(user.company_id,p.code,now(),now());
  processDueProblemRechecks(user.company_id);
  const records = db.prepare(`SELECT p.*,u.name assigned_rop_name FROM problems p LEFT JOIN users u ON u.id=p.assigned_rop_id WHERE p.company_id=? AND (?='owner' OR p.assigned_rop_id=? OR EXISTS(SELECT 1 FROM problem_routes pr WHERE pr.problem_id=p.id AND pr.recipient_id=?)) ORDER BY p.updated DESC`).all(user.company_id,user.role,user.id,user.id) as any[];
  const scopedLive=new Map<string,ReturnType<typeof problemCandidates>>();
  const supervisors=db.prepare("SELECT id,name FROM users WHERE company_id=? AND role='rop' AND active=1 ORDER BY name").all(user.company_id) as {id:number;name:string}[];
  return records.map((p) => {
    const routes=db.prepare(`SELECT pr.*,u.name recipient_name,u.role recipient_role,m.name manager_name,ta.completed_at,ta.completion_note,ta.note task_note
      FROM problem_routes pr JOIN users u ON u.id=pr.recipient_id JOIN users m ON m.id=pr.manager_id
      LEFT JOIN problem_task_assignments ta ON ta.problem_id=pr.problem_id AND ta.manager_id=pr.manager_id
      WHERE pr.problem_id=? AND (?='owner' OR pr.recipient_id=?) ORDER BY m.name`).all(p.id,user.role,user.id) as {manager_id:number}[];
    const managers=db.prepare("SELECT manager_id id,manager_name name FROM problem_managers WHERE problem_id=? ORDER BY manager_name").all(p.id) as {id:number;name:string}[];
    const people=(db.prepare(`SELECT u.id,u.name,u.supervisor_id,s.name supervisor_name FROM users u LEFT JOIN users s ON s.id=u.supervisor_id AND s.company_id=u.company_id AND s.role='rop' AND s.active=1 WHERE u.company_id=? AND u.role='mgr' AND u.active=1 ORDER BY u.name`).all(user.company_id) as {id:number;name:string;supervisor_id:number|null;supervisor_name:string|null}[])
      .filter(u=>user.role==="owner" || routes.some(r=>r.manager_id===u.id) ||
        (p.assigned_rop_id===user.id && (u.supervisor_id===user.id || (u.supervisor_id==null && managers.some(m=>m.id===u.id)))));
    const scope=people.map(u=>u.id).sort((a,b)=>a-b),key=scope.join(",");
    if(user.role!=="owner"&&!scopedLive.has(key)) scopedLive.set(key,problemCandidates(user,30,scope));
    const detected=(user.role==="owner"?live:scopedLive.get(key)??[]).find(x=>x.code===p.code);
    return {...detected,...p,title:detected?.title??RUBRIC.find(r=>r.code===p.code)?.title??p.code,
      detectedManagers:detected?.managers??[],people:people.map(u=>({...u,detected:(detected?.managerIds??[]).includes(u.id)})),
      supervisors:user.role==="owner"?supervisors:[],taskResults:problemTaskResults(user.company_id,p.id,p.code).filter(t=>user.role==="owner"||people.some(u=>u.id===t.manager_id)),routes,managers:user.role==="owner"?managers:managers.filter(m=>people.some(u=>u.id===m.id)),
      history:db.prepare(`SELECT actor_name,kind,status,note,created FROM problem_actions WHERE problem_id=?${user.role==="rop"&&routes.length?" AND actor_id=?":""} ORDER BY created DESC,id DESC LIMIT 30`)
        .all(p.id,...(user.role==="rop"&&routes.length?[user.id]:[])),
      rechecks:user.role==="rop"&&routes.length?[]:db.prepare("SELECT * FROM problem_rechecks WHERE problem_id=? ORDER BY scheduled DESC LIMIT 10").all(p.id)};
  });
}
function processDueProblemRechecks(companyId:number){
  const due=db.prepare(`SELECT r.id,r.problem_id,r.baseline_calls,r.baseline_bad,r.created,p.code FROM problem_rechecks r JOIN problems p ON p.id=r.problem_id WHERE p.company_id=? AND r.verdict IS NULL AND r.scheduled<=?`).all(companyId,now()) as {id:number;problem_id:number;baseline_calls:number;baseline_bad:number;created:number;code:string}[];
  for(const r of due){
    const managers=db.prepare("SELECT manager_id FROM problem_managers WHERE problem_id=?").all(r.problem_id) as {manager_id:number}[];
    if(!managers.length) continue;
    const ids=managers.map(x=>x.manager_id),marks=ids.map(()=>"?").join(",");
    const rows=db.prepare(`SELECT findings FROM calls WHERE company_id=? AND manager_id IN (${marks}) AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0 AND score IS NOT NULL AND created>?`).all(companyId,...ids,r.created) as {findings:string|null}[];
    let bad=0;
    for(const row of rows){const fs=(safeParse(row.findings)??[]) as {code:string;verdict:string}[];if(fs.some(f=>f.code===r.code&&f.verdict==="bad"))bad++;}
    if(rows.length<5){
      db.prepare("UPDATE problem_rechecks SET result_calls=?,result_bad=?,verdict='insufficient_data' WHERE id=?").run(rows.length,bad,r.id);
      db.prepare("UPDATE problems SET status='insufficient_data',updated=? WHERE id=?").run(now(),r.problem_id);
      db.prepare("INSERT INTO problem_actions(problem_id,actor_id,actor_name,kind,status,note,created) VALUES(?,NULL,'Таймкод','recheck','insufficient_data',?,?)").run(r.problem_id,`${rows.length}/5 новых звонков; результата нет`,now());
      continue;
    }
    const before=r.baseline_calls?r.baseline_bad/r.baseline_calls:0,after=bad/rows.length;
    const verdict=after<before?"improved":after===before?"unchanged":"worse";
    db.prepare("UPDATE problem_rechecks SET result_calls=?,result_bad=?,verdict=? WHERE id=?").run(rows.length,bad,verdict,r.id);
    db.prepare("UPDATE problems SET status=?,updated=? WHERE id=?").run(verdict,now(),r.problem_id);
    db.prepare("INSERT INTO problem_actions(problem_id,actor_id,actor_name,kind,status,note,created) VALUES(?,NULL,'Таймкод','recheck',?,?,?)").run(r.problem_id,verdict,`${r.baseline_bad}/${r.baseline_calls} → ${bad}/${rows.length}`,now());
  }
}
export function listMyProblemTasks(user: User) {
  if(user.role!=="mgr") throw new UserError("Нет доступа");
  return db.prepare(`SELECT p.id,p.code,p.status,pta.due_at,pta.trainer_client_id,p.updated,manager.name manager_name,pta.note,
      pta.created assigned_at,pta.completed_at,pta.completion_note
    FROM problem_task_assignments pta JOIN problems p ON p.id=pta.problem_id
    JOIN users manager ON manager.id=pta.manager_id
    WHERE p.company_id=? AND pta.manager_id=? AND p.status!='closed'
    ORDER BY pta.completed_at IS NOT NULL,pta.due_at IS NULL,pta.due_at,pta.created DESC`)
    .all(user.company_id,user.id).map((raw:any)=>{const live=problemCandidatesForManager(user,raw.code);return {...raw,title:live?.title??raw.code,required:live?.required??"Повторить навык по указанному критерию",example:live?.examples?.[0]??null};});
}
function problemCandidatesForManager(user:User,code:string){
  const rows=db.prepare("SELECT findings FROM calls WHERE company_id=? AND manager_id=? AND status='done' AND COALESCE(kind,'talk')='talk' ORDER BY created DESC LIMIT 100").all(user.company_id,user.id) as {findings:string|null}[];
  const crit=RUBRIC.find(x=>x.code===code); if(!crit)return null;
  const example=rows.flatMap(x=>(safeParse(x.findings)??[]) as {code:string;verdict:string;quote:string;at:number|null}[]).find(x=>x.code===code&&x.verdict==="bad"&&x.quote);
  return {title:crit.title,required:crit.looksFor,examples:example?[{quote:example.quote,at:example.at}]:[]};
}
export function completeMyProblemTask(user:User,id:number,note:string){
  if(user.role!=="mgr") throw new UserError("Нет доступа");
  const row=db.prepare(`SELECT p.id,p.status,p.assigned_rop_id,p.code,ta.completed_at FROM problems p JOIN problem_task_assignments ta ON ta.problem_id=p.id WHERE p.id=? AND p.company_id=? AND ta.manager_id=?`).get(id,user.company_id,user.id) as {id:number;status:string;assigned_rop_id:number|null;code:string;completed_at:number|null}|undefined;
  if(!row) throw new UserError("Задача не найдена");
  if(row.completed_at)return;
  const name=user.name,stamp=now(),completionNote=note.slice(0,500);
  const baseline=db.prepare("SELECT findings FROM calls WHERE company_id=? AND manager_id=? AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0 AND score IS NOT NULL AND created>=?").all(user.company_id,user.id,stamp-30*86400000) as {findings:string|null}[];
  const bad=baseline.filter(x=>((safeParse(x.findings)??[]) as {code:string;verdict:string}[]).some(f=>f.code===row.code&&f.verdict==="bad")).length;
  db.prepare("UPDATE problem_task_assignments SET reviewed_at=?,baseline_calls=?,baseline_bad=? WHERE problem_id=? AND manager_id=?").run(stamp,baseline.length,bad,id,user.id);
  db.prepare("UPDATE problem_task_assignments SET completed_at=?,completion_note=?,updated=? WHERE problem_id=? AND manager_id=?").run(stamp,completionNote,stamp,id,user.id);
  const action=db.prepare("INSERT INTO problem_actions(problem_id,actor_id,actor_name,kind,status,note,created) VALUES(?,?,?,?,?,?,?)").run(id,user.id,name,"manager_completed",row.status,completionNote,stamp);
  db.prepare("UPDATE problems SET updated=? WHERE id=?").run(stamp,id);
  const route=db.prepare("SELECT recipient_id,assigned_by FROM problem_routes WHERE problem_id=? AND manager_id=?").get(id,user.id) as {recipient_id:number;assigned_by:number}|undefined;
  const recipient=route?.recipient_id??row.assigned_rop_id;
  if(route || (recipient && recipient!==user.id)){
    const title=RUBRIC.find(x=>x.code===row.code)?.title??row.code;
    if(recipient && recipient!==user.id) db.prepare("INSERT OR IGNORE INTO problem_notifications(company_id,recipient_id,problem_id,source_action_id,kind,title,message,created) VALUES(?,?,?,?,?,?,?,?)")
      .run(user.company_id,recipient,id,Number(action.lastInsertRowid),"manager_completed","Менеджер отметил задачу",`${name} отметил прохождение критерия «${title}».${completionNote?" Комментарий: "+completionNote:""}`,stamp);
    if(route && route.assigned_by!==recipient && route.assigned_by!==user.id) {
      db.prepare("INSERT OR IGNORE INTO problem_notifications(company_id,recipient_id,problem_id,source_action_id,kind,title,message,created) VALUES(?,?,?,?,?,?,?,?)")
        .run(user.company_id,route.assigned_by,id,Number(action.lastInsertRowid),"manager_completed","Менеджер отметил задачу",`${name} · ${title}${completionNote?" · "+completionNote:""}`,stamp);
    }
  }
}

/** Сравнение по сохранённой разметке после отметки об отработке. */
export function problemTaskResults(companyId:number,problemId:number,code:string){
  const tasks=db.prepare(`SELECT t.manager_id,u.name,t.reviewed_at,t.baseline_calls,t.baseline_bad,t.completed_at
    FROM problem_task_assignments t JOIN users u ON u.id=t.manager_id WHERE t.problem_id=? AND u.company_id=?`).all(problemId,companyId) as {manager_id:number;name:string;reviewed_at:number|null;baseline_calls:number;baseline_bad:number;completed_at:number|null}[];
  return tasks.map(t=>{
    const rows=t.reviewed_at?db.prepare("SELECT findings FROM calls WHERE company_id=? AND manager_id=? AND created>? AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0 AND score IS NOT NULL").all(companyId,t.manager_id,t.reviewed_at) as {findings:string|null}[]:[];
    const bad=rows.filter(x=>((safeParse(x.findings)??[]) as {code:string;verdict:string}[]).some(f=>f.code===code&&f.verdict==="bad")).length;
    return {...t,new_calls:rows.length,new_bad:bad};
  });
}

export function reviewProblemTask(user:User,id:number,managerId:number){
  if(user.role!=="owner" && user.role!=="rop") throw new UserError("Нет доступа");
  const task=db.prepare(`SELECT t.manager_id,p.code FROM problem_task_assignments t JOIN problems p ON p.id=t.problem_id
    JOIN users u ON u.id=t.manager_id WHERE p.id=? AND p.company_id=? AND u.company_id=? AND t.manager_id=? AND p.status!='closed'`).get(id,user.company_id,user.company_id,managerId) as {manager_id:number;code:string}|undefined;
  if(!task || (user.role==="rop" && !db.prepare("SELECT 1 FROM problem_task_assignments WHERE problem_id=? AND manager_id=? AND assigned_by=?").get(id,managerId,user.id))) throw new UserError("Поручение не найдено");
  const stamp=now(), rows=db.prepare("SELECT findings FROM calls WHERE company_id=? AND manager_id=? AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0 AND score IS NOT NULL AND created>=?").all(user.company_id,managerId,stamp-30*86400000) as {findings:string|null}[];
  const bad=rows.filter(x=>((safeParse(x.findings)??[]) as {code:string;verdict:string}[]).some(f=>f.code===task.code&&f.verdict==="bad")).length;
  db.prepare("UPDATE problem_task_assignments SET reviewed_at=?,baseline_calls=?,baseline_bad=?,completed_at=COALESCE(completed_at,?) WHERE problem_id=? AND manager_id=? AND reviewed_at IS NULL").run(stamp,rows.length,bad,stamp,id,managerId);
}

/** Передаёт поручение сотруднику через его руководителя или напрямую при отсутствии руководителя. */
export function routeProblemTask(actor:User,id:number,managerIds:number[],note:string,dueAt?:number,ropId?:number,direct=false,trainerClientId?:string) {
  if(actor.role!=="owner" && actor.role!=="rop") throw new UserError("Нет доступа");
  const problem=db.prepare("SELECT id,code,status,assigned_rop_id FROM problems WHERE id=? AND company_id=?").get(id,actor.company_id) as {id:number;code:string;status:string;assigned_rop_id:number|null}|undefined;
  if(!problem || problem.status==="closed") throw new UserError("Открытая проблема не найдена");
  const ids=[...new Set(Array.isArray(managerIds)?managerIds.map(Number):[])];
  if(!ids.length || ids.length>100 || ids.some(n=>!Number.isSafeInteger(n)||n<1)) throw new UserError("Выберите сотрудников");
  const message=String(note??"").trim().slice(0,1000);
  if(!message) throw new UserError("Напишите короткое поручение");
  if(dueAt!=null && (!Number.isFinite(dueAt)||dueAt<=0)) throw new UserError("Проверьте срок");
  if(direct && actor.role!=="owner") throw new UserError("Нет доступа");
  if(trainerClientId && !builtinClient(trainerClientId) && !customClient(actor.company_id,trainerClientId)) throw new UserError("Клиент тренажёра не найден в компании");
  if(ropId!=null && (direct || actor.role!=="owner" || !Number.isSafeInteger(ropId) || !db.prepare("SELECT id FROM users WHERE id=? AND company_id=? AND role='rop' AND active=1").get(ropId,actor.company_id))) throw new UserError("Руководитель не найден");
  const people=ids.map(managerId=>{
    const person=db.prepare(`SELECT u.id,u.name,s.id supervisor_id FROM users u LEFT JOIN users s
      ON s.id=u.supervisor_id AND s.company_id=u.company_id AND s.role='rop' AND s.active=1
      WHERE u.id=? AND u.company_id=? AND u.role='mgr' AND u.active=1`).get(managerId,actor.company_id) as {id:number;name:string;supervisor_id:number|null}|undefined;
    if(!person) throw new UserError("Активный менеджер не найден");
    const route=db.prepare("SELECT recipient_id FROM problem_routes WHERE problem_id=? AND manager_id=?").get(id,managerId) as {recipient_id:number}|undefined;
    if(actor.role==="rop" && (route ? route.recipient_id!==actor.id : person.supervisor_id!==actor.id || problem.assigned_rop_id!==actor.id)) throw new UserError("Поручение не передано вам");
    return {...person,recipient:actor.role==="owner"?(direct?person.id:ropId??person.supervisor_id??person.id):person.id};
  });
  const stamp=now(), title=RUBRIC.find(r=>r.code===problem.code)?.title??problem.code;
  db.exec("BEGIN IMMEDIATE");
  try {
    const action=db.prepare("INSERT INTO problem_actions(problem_id,actor_id,actor_name,kind,status,note,created) VALUES(?,?,?,?,?,?,?)")
      .run(id,actor.id,actor.name,"assign","in_progress",message,stamp);
    const actionId=Number(action.lastInsertRowid);
    for(const person of people) {
      const inherited=actor.role==="rop"?db.prepare("SELECT trainer_client_id,due_at FROM problem_routes WHERE problem_id=? AND manager_id=?").get(id,person.id) as {trainer_client_id:string|null;due_at:number|null}|undefined:undefined;
      if(actor.role==="owner") {
        if(person.recipient!==person.id) db.prepare("DELETE FROM problem_task_assignments WHERE problem_id=? AND manager_id=? AND assigned_by=?")
          .run(id,person.id,actor.id);
        db.prepare(`INSERT INTO problem_routes(problem_id,manager_id,recipient_id,assigned_by,note,due_at,updated) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(problem_id,manager_id) DO UPDATE SET recipient_id=excluded.recipient_id,assigned_by=excluded.assigned_by,note=excluded.note,due_at=excluded.due_at,updated=excluded.updated`)
          .run(id,person.id,person.recipient,actor.id,message,dueAt??null,stamp);
      }
      db.prepare(`INSERT INTO problem_managers(problem_id,manager_id,manager_name) VALUES(?,?,?)
        ON CONFLICT(problem_id,manager_id) DO UPDATE SET manager_name=excluded.manager_name`).run(id,person.id,person.name);
      const direct=person.recipient===person.id;
      if(direct) db.prepare(`INSERT INTO problem_task_assignments(problem_id,manager_id,assigned_by,note,due_at,created,updated)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(problem_id,manager_id) DO UPDATE SET assigned_by=excluded.assigned_by,note=excluded.note,
        due_at=excluded.due_at,updated=excluded.updated,completed_at=NULL,completion_note=''`).run(id,person.id,actor.id,message,dueAt??inherited?.due_at??null,stamp,stamp);
      if(direct) db.prepare("UPDATE problem_task_assignments SET trainer_client_id=?,reviewed_at=NULL WHERE problem_id=? AND manager_id=?").run(trainerClientId??inherited?.trainer_client_id??null,id,person.id);
      else if(actor.role==="owner") db.prepare("UPDATE problem_routes SET trainer_client_id=? WHERE problem_id=? AND manager_id=?").run(trainerClientId??null,id,person.id);
      if(person.recipient!==actor.id) {
        const recipients=people.filter(p=>p.recipient===person.recipient).map(p=>p.name).join(", ");
        db.prepare(`INSERT OR IGNORE INTO problem_notifications(company_id,recipient_id,problem_id,source_action_id,kind,title,message,created)
        VALUES(?,?,?,?,?,?,?,?)`).run(actor.company_id,person.recipient,id,actionId,direct?"manager_task":"rop_assignment",
          direct?"Новое поручение":"Проблема сотрудника",`«${title}» · ${recipients}. ${message}`,stamp);
      }
    }
    db.prepare("UPDATE problems SET status='in_progress',updated=? WHERE id=?").run(stamp,id);
    db.exec("COMMIT");
  } catch(e) { db.exec("ROLLBACK"); throw e; }
}

/** Active assignments addressed to this person, retained until completion or closure. */
export function pendingProblemInbox(user:User) {
  if(user.role==="rop") return db.prepare(`SELECT pr.problem_id id,p.code,pr.note,pr.due_at,pr.trainer_client_id,
    pr.manager_id,m.name manager_name,pr.updated assigned_at
    FROM problem_routes pr JOIN problems p ON p.id=pr.problem_id JOIN users m ON m.id=pr.manager_id
    WHERE p.company_id=? AND pr.recipient_id=? AND p.status!='closed'
      AND NOT EXISTS(SELECT 1 FROM problem_task_assignments t WHERE t.problem_id=pr.problem_id AND t.manager_id=pr.manager_id AND t.assigned_by=?
        AND t.updated>=pr.updated)
    ORDER BY pr.due_at IS NULL,pr.due_at,pr.updated DESC`).all(user.company_id,user.id,user.id).map((r:any)=>({...r,title:RUBRIC.find(c=>c.code===r.code)?.title??r.code}));
  if(user.role==="mgr") return db.prepare(`SELECT t.problem_id id,p.code,t.note,t.due_at,t.trainer_client_id,t.created assigned_at
    FROM problem_task_assignments t JOIN problems p ON p.id=t.problem_id
    WHERE p.company_id=? AND t.manager_id=? AND t.completed_at IS NULL AND p.status!='closed'
    ORDER BY t.due_at IS NULL,t.due_at,t.created DESC`).all(user.company_id,user.id).map((r:any)=>({...r,title:RUBRIC.find(c=>c.code===r.code)?.title??r.code}));
  return [];
}

export function takeProblemNotifications(user:User){
  if(user.role!=="owner"&&user.role!=="rop"&&user.role!=="mgr") return [];
  const rows=db.prepare(`SELECT n.id,n.kind,n.title,n.message,n.problem_id problemId,n.created
    FROM problem_notifications n JOIN problems p ON p.id=n.problem_id
    WHERE n.company_id=? AND n.recipient_id=? AND n.delivered_at IS NULL AND p.status!='closed'
      AND ((n.kind='rop_assignment' AND (p.assigned_rop_id=n.recipient_id OR EXISTS(SELECT 1 FROM problem_routes pr WHERE pr.problem_id=p.id AND pr.recipient_id=n.recipient_id)))
        OR (n.kind='manager_task' AND EXISTS(SELECT 1 FROM problem_task_assignments ta WHERE ta.problem_id=n.problem_id AND ta.manager_id=n.recipient_id))
        OR (n.kind='manager_completed' AND (p.assigned_rop_id=n.recipient_id OR EXISTS(SELECT 1 FROM problem_routes pr WHERE pr.problem_id=p.id AND (pr.recipient_id=n.recipient_id OR pr.assigned_by=n.recipient_id)))))
    ORDER BY n.id LIMIT 20`).all(user.company_id,user.id) as {id:number;kind:string;title:string;message:string;problemId:number;created:number}[];
  for(const row of rows) db.prepare("UPDATE problem_notifications SET delivered_at=? WHERE id=? AND delivered_at IS NULL").run(now(),row.id);
  return rows;
}

export function updateProblem(user: User, id: number, input: {status?:string;ropId?:number|null;dueAt?:number|null;comment?:string;managerIds?:number[];action?:string;recheckDays?:number}) {
  const row=db.prepare("SELECT * FROM problems WHERE id=? AND company_id=?").get(id,user.company_id) as {id:number;code:string;status:string;assigned_rop_id:number|null}|undefined;
  if (!row || user.role==="mgr") throw new UserError("Проблема не найдена");
  if (user.role==="rop" && row.assigned_rop_id!==user.id &&
      !db.prepare("SELECT 1 FROM problem_routes WHERE problem_id=? AND recipient_id=?").get(id,user.id)) throw new UserError("Проблема не назначена вам");
  if(user.role==="rop" && (input.recheckDays || input.status==="closed") &&
      db.prepare("SELECT 1 FROM problem_routes WHERE problem_id=? LIMIT 1").get(id)) throw new UserError("Общую проверку и закрытие выполняет владелец");
  if ((input.action==="assign" || input.managerIds!==undefined || input.ropId!==undefined) &&
      db.prepare("SELECT 1 FROM problem_routes WHERE problem_id=? LIMIT 1").get(id)) throw new UserError("Используйте передачу поручения сотруднику");
  if (input.ropId !== undefined) {
    if (user.role!=="owner") throw new UserError("Нет прав назначить руководителя");
    if (input.ropId!==null && !db.prepare("SELECT 1 FROM users WHERE id=? AND company_id=? AND role='rop'").get(input.ropId,user.company_id)) throw new UserError("РОП не найден");
  }
  const rawManagerIds=Array.isArray(input.managerIds)?input.managerIds.map(Number):[];
  if(rawManagerIds.some(x=>!Number.isSafeInteger(x)||x<1)||rawManagerIds.length>100) throw new UserError("Проверьте выбранных менеджеров");
  const requestedManagerIds=[...new Set(rawManagerIds)];
  if(user.role==="owner"&&input.action==="transfer"&&!input.ropId) throw new UserError("Выберите руководителя, которому передать проблему");
  if(input.action==="assign"){
    if(user.role!=="rop") throw new UserError("Передавать задачу менеджеру может только руководитель");
    if(!requestedManagerIds.length) throw new UserError("Выберите менеджера, которому передать задачу");
    const marks=requestedManagerIds.map(()=>"?").join(",");
    const valid=Number((db.prepare(`SELECT COUNT(*) n FROM users WHERE company_id=? AND role='mgr' AND id IN (${marks})`).get(user.company_id,...requestedManagerIds) as {n:number}).n);
    if(valid!==requestedManagerIds.length) throw new UserError("Проверьте выбранных менеджеров");
  }
  if (input.status && !PROBLEM_STATES.includes(input.status)) throw new UserError("Неизвестный статус");
  if(input.status&&["improved","unchanged","worse","insufficient_data"].includes(input.status)) throw new UserError("Результат устанавливается только автоматическим перезамером");
  if(input.status==="closed"&&!db.prepare("SELECT 1 FROM problem_rechecks WHERE problem_id=? AND verdict IS NOT NULL LIMIT 1").get(id)) throw new UserError("Закрыть проблему можно после перезамера");
  if(input.status==="waiting_recheck"&&!input.recheckDays) throw new UserError("Укажите срок перезамера в днях");
  if(input.recheckDays&&!((input.managerIds?.length??0)>0||Number((db.prepare("SELECT COUNT(*) n FROM problem_managers WHERE problem_id=?").get(id) as {n:number}).n)>0)) throw new UserError("Сначала назначьте затронутых менеджеров для сравнимого перезамера");
  const stamp=now(); const next=input.status??(input.ropId!==undefined?"assigned":row.status);
  const ownerComment=user.role==="owner"&&input.comment?.trim()?input.comment.trim().slice(0,1000):null;
  db.prepare("UPDATE problems SET status=?,assigned_rop_id=COALESCE(?,assigned_rop_id),due_at=COALESCE(?,due_at),comment=COALESCE(?,comment),updated=? WHERE id=? AND company_id=?")
    .run(next,input.ropId??null,input.dueAt??null,ownerComment,stamp,id,user.company_id);
  if(input.managerIds){
    db.prepare("DELETE FROM problem_managers WHERE problem_id=?").run(id);
    const ins=db.prepare("INSERT INTO problem_managers(problem_id,manager_id,manager_name) SELECT ?,id,name FROM users WHERE id=? AND company_id=? AND role='mgr'");
    for(const mid of requestedManagerIds.slice(0,100)) ins.run(id,mid,user.company_id);
  }
  const who=db.prepare("SELECT name FROM users WHERE id=?").get(user.id) as {name:string}|undefined;
  const actorName=who?.name??"Удалённый пользователь", actionKind=input.action??(input.ropId!==undefined?"assigned":"status"), note=input.comment?.trim().slice(0,1000)??"";
  const action=db.prepare("INSERT INTO problem_actions(problem_id,actor_id,actor_name,kind,status,note,created) VALUES(?,?,?,?,?,?,?)")
    .run(id,user.id,actorName,actionKind,next,note,stamp);
  const actionId=Number(action.lastInsertRowid), criterionTitle=RUBRIC.find(x=>x.code===row.code)?.title??row.code;
  if(user.role==="owner"&&actionKind==="transfer"&&input.ropId){
    db.prepare("INSERT OR IGNORE INTO problem_notifications(company_id,recipient_id,problem_id,source_action_id,kind,title,message,created) VALUES(?,?,?,?,?,?,?,?)")
      .run(user.company_id,input.ropId,id,actionId,"rop_assignment","Основатель передал проблему",`${actorName} передал проблему «${criterionTitle}».${note?" Поручение: "+note:""}`,stamp);
  }
  if(user.role==="rop"&&actionKind==="assign"){
    db.prepare("DELETE FROM problem_task_assignments WHERE problem_id=? AND manager_id NOT IN ("+requestedManagerIds.join(",")+")").run(id);
    const upsertTask=db.prepare(`INSERT INTO problem_task_assignments(problem_id,manager_id,assigned_by,note,due_at,created,updated,completed_at,completion_note)
      VALUES(?,?,?,?,?,?,?,NULL,'') ON CONFLICT(problem_id,manager_id) DO UPDATE SET
      assigned_by=excluded.assigned_by,note=excluded.note,due_at=excluded.due_at,updated=excluded.updated,completed_at=NULL,completion_note=''`);
    const notify=db.prepare("INSERT OR IGNORE INTO problem_notifications(company_id,recipient_id,problem_id,source_action_id,kind,title,message,created) VALUES(?,?,?,?,?,?,?,?)");
    for(const managerId of requestedManagerIds.slice(0,100)){
      upsertTask.run(id,managerId,user.id,note,input.dueAt??null,stamp,stamp);
      notify.run(user.company_id,managerId,id,actionId,"manager_task","Новое поручение от руководителя",`${actorName} поручил отработать критерий «${criterionTitle}».${note?" Что сделать: "+note:""}`,stamp);
    }
    db.prepare("DELETE FROM problem_notifications WHERE problem_id=? AND kind='manager_task' AND delivered_at IS NULL AND recipient_id NOT IN ("+requestedManagerIds.join(",")+")").run(id);
  }
  if(input.recheckDays){
    const assigned=db.prepare("SELECT manager_id FROM problem_managers WHERE problem_id=?").all(id) as {manager_id:number}[];
    if(!assigned.length) throw new UserError("Сначала назначьте затронутых менеджеров для сравнимого перезамера");
    const mids=assigned.map(x=>x.manager_id), marks=mids.map(()=>"?").join(",");
    const baseline=db.prepare(`SELECT findings FROM calls WHERE company_id=? AND manager_id IN (${marks}) AND status='done' AND COALESCE(kind,'talk')='talk' AND mock=0 AND duration>0 AND score IS NOT NULL`).all(user.company_id,...mids) as {findings:string|null}[];
    const bad=baseline.filter(x=>((safeParse(x.findings)??[]) as {code:string;verdict:string}[]).some(f=>f.code===row.code&&f.verdict==='bad')).length;
    if(baseline.length<5){
      db.prepare("INSERT INTO problem_rechecks(problem_id,scheduled,baseline_calls,baseline_bad,result_calls,result_bad,verdict,created) VALUES(?,?,?,?,0,0,'insufficient_data',?)").run(id,stamp+Math.max(1,Math.min(90,input.recheckDays))*86400000,baseline.length,bad,stamp);
      db.prepare("UPDATE problems SET status='insufficient_data',updated=? WHERE id=?").run(stamp,id);
    } else {
      db.prepare("INSERT INTO problem_rechecks(problem_id,scheduled,baseline_calls,baseline_bad,created) VALUES(?,?,?,?,?)").run(id,stamp+Math.max(1,Math.min(90,input.recheckDays))*86400000,baseline.length,bad,stamp);
      db.prepare("UPDATE problems SET status='waiting_recheck',updated=? WHERE id=?").run(stamp,id);
    }
  }
  return true;
}

/* ---------- аналитика: радар по этапам, воронка, длительность ---------- */
const VERDICT_WEIGHT: Record<string, number> = { ok: 1, warn: 0.5, bad: 0 };

export function analytics(user: User, days: number, managerId: number | null) {
  const span = days * 24 * 3600 * 1000, since = days === 0 ? 0 : now() - span;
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
  const weekMs = 7 * 24 * 3600 * 1000, end = now();
  const interval = days === 0 && rows.length ? Math.max(weekMs, Math.ceil((end - rows[0]!.created) / (52 * weekMs)) * weekMs) : weekMs;
  const buckets = days === 0 ? Math.max(1, Math.ceil((end - (rows[0]?.created ?? end)) / interval)) : Math.min(13, Math.max(1, Math.ceil(days / 7)));
  const trend: { from: number; calls: number; score: number | null }[] = [];
  for (let i = buckets - 1; i >= 0; i--) {
    const from = end - (i + 1) * interval, to = end - i * interval;
    const inW = rows.filter((c) => c.created >= from && c.created < to);
    trend.push({ from, calls: inW.length, score: inW.length ? Math.round(inW.reduce((s, c) => s + c.score, 0) / inW.length) : null });
  }
  const weakest = [...crit.entries()].map(([code, e]) => ({ code, title: byCode.get(code)?.title ?? code, share: Math.round((e.bad / e.seen) * 100), seen: e.seen, failed:e.bad }))
    .sort((a, b) => b.share - a.share || b.seen - a.seen).slice(0, 5);
  const avg = n ? Math.round(rows.reduce((s, c) => s + c.score, 0) / n) : null;
  const managers = user.role === "mgr" ? [] : (db.prepare("SELECT id, name FROM users WHERE company_id = ? AND role = 'mgr' ORDER BY name").all(user.company_id) as { id: number; name: string }[]);
  return { days, calls: n, avg, avgDuration: dn ? Math.round(dsum / dn) : null, radar, funnel, hist, trend, weakest, level: levelOf(avg), managers, managerId: scoped ?? null };
}

/* ---------- заявки с сайта ---------- */
export function addLead(d: { name: string; contact: string; company: string; teamSize: string; note: string; consentVersion: string; referralCode?: string; utm?: Record<string, unknown> }): string | null {
  const name = d.name.trim().slice(0, 120), contact = d.contact.trim().slice(0, 160);
  if (!name) throw new UserError("Укажите, как к вам обращаться");
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(contact);
  const phoneDigits = (contact.match(/\d/g) || []).length;
  const validPhone = /^\+?[\d().\-\s]+$/.test(contact) && phoneDigits >= 7 && phoneDigits <= 15;
  if (!validEmail && !validPhone) throw new UserError("Укажите корректный телефон или адрес почты, чтобы мы могли связаться");
  const rawCode=String(d.referralCode||"").trim().slice(0,40);
  const code=rawCode && db.prepare("SELECT 1 FROM partners WHERE code=? AND status='active'").get(rawCode) ? rawCode : null;
  const cleanUtm = (key: string) => typeof d.utm?.[key] === "string" ? String(d.utm[key]).replace(/[^\p{L}\p{N}_ .:/-]/gu, "").slice(0, 160) || null : null;
  const acceptedAt = now();
  db.prepare("INSERT INTO leads (created, name, contact, company, team_size, note, consent_at, consent_version, referral_code, utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_region) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(acceptedAt, name, contact, d.company.trim().slice(0, 160), d.teamSize.slice(0, 40), d.note.trim().slice(0, 1000), acceptedAt, d.consentVersion, code, cleanUtm("utm_source"), cleanUtm("utm_medium"), cleanUtm("utm_campaign"), cleanUtm("utm_content"), cleanUtm("utm_term"), cleanUtm("utm_region"));
  return code;
}
export function listLeads() {
  return db.prepare("SELECT l.id, l.created, l.name, l.contact, l.company, l.team_size, l.note, l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term, l.utm_region, a.name AS partner_name FROM leads l LEFT JOIN partners p ON p.code=l.referral_code LEFT JOIN partner_applications a ON a.id=p.application_id ORDER BY l.created DESC LIMIT 500").all();
}
export function deleteLead(id: number): boolean {
  return Number(db.prepare("DELETE FROM leads WHERE id=?").run(id).changes) > 0;
}
export function addPartnerApplication(d: { name: string; email: string; telegram: string; company: string; partnerType: string; note: string; agreementVersion: string; consentVersion: string; inn: string; invitedByCode?: string }) {
  const name = d.name.trim().slice(0, 160), email = d.email.trim().toLowerCase().slice(0, 240), telegram = d.telegram.trim().slice(0, 120);
  if (name.length < 2) throw new UserError("Укажите имя");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new UserError("Укажите корректный email");
  if (telegram && !/^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(telegram)) throw new UserError("Укажите Telegram в формате @username");
  const allowedTypes = ["Самозанятый", "Самозанятый (НПД)", "ИП (НПД)", "ИП", "ООО"];
  const partnerType = d.partnerType.trim();
  const company = d.company.trim().slice(0, 240);
  const inn = d.inn.trim();
  if (db.prepare("SELECT 1 FROM partner_applications a LEFT JOIN partners p ON p.application_id=a.id WHERE lower(a.email)=? AND (a.status='blocked' OR p.status='blocked') LIMIT 1").get(email)) throw new UserError("Регистрация этой почты приостановлена. Обратитесь в поддержку.");
  if (!allowedTypes.includes(partnerType)) throw new UserError("Выберите форму участия");
  if (partnerType === "ООО" && !company) throw new UserError("Укажите название ООО");
  if (inn && !new RegExp(`^\\d{${partnerType === "ООО" ? 10 : 12}}$`).test(inn)) throw new UserError("Проверьте длину ИНН для выбранной формы участия");
  const activateImmediately = d.agreementVersion === PARTNER_AGREEMENT_VERSION;
  const invitedBy = d.invitedByCode?.trim() || null;
  if (invitedBy && !db.prepare("SELECT id FROM partners WHERE code=? AND status='active'").get(invitedBy)) throw new UserError("Код пригласившего партнёра не найден");
  const stamp = now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result=db.prepare("INSERT INTO partner_applications (created,name,email,telegram,company,partner_type,note,agreement_version,agreement_at,consent_version,consent_at,status,inn,invited_by_code) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(stamp, name, email, telegram, company, partnerType, "", d.agreementVersion, stamp, d.consentVersion, stamp, activateImmediately?"approved":"pending", inn || null, invitedBy);
    let code="";
    if(activateImmediately){
      do { code=crypto.randomBytes(5).toString("hex"); } while(db.prepare("SELECT 1 FROM partners WHERE code=?").get(code));
      const parent=invitedBy ? db.prepare("SELECT id FROM partners WHERE code=? AND status='active'").get(invitedBy) as {id:number}|undefined : undefined;
      db.prepare("INSERT INTO partners (application_id,created,code,status,invited_by_partner_id) VALUES (?,?,?,'active',?)").run(Number(result.lastInsertRowid),stamp,code,parent?.id??null);
    }
    db.exec("COMMIT");
    return {code,applicationId:Number(result.lastInsertRowid),partnerType};
  } catch(e) { db.exec("ROLLBACK"); throw e; }
}
export function listPartnerApplications() {
  return db.prepare("SELECT a.id,a.created,a.name,a.email,a.telegram,a.company,a.partner_type,a.note,a.agreement_version,a.agreement_at,a.consent_version,a.consent_at,a.status,a.blocked_from_status,a.inn,a.invited_by_code,p.id AS partner_id,p.code,p.status AS partner_status,p.blocked_from_status AS partner_blocked_from_status,p.created AS activated_at,b.legal_name,b.registration_number,b.kpp,b.representative,b.bank_account,b.bik,b.review_status,b.review_note FROM partner_applications a LEFT JOIN partners p ON p.application_id=a.id LEFT JOIN partner_payout_profiles b ON b.partner_id=p.id ORDER BY a.created DESC LIMIT 500").all();
}
export function partnerApplication(id: number) {
  return db.prepare("SELECT a.id,a.name,a.email,a.status,a.agreement_version,a.consent_version,p.code FROM partner_applications a LEFT JOIN partners p ON p.application_id=a.id WHERE a.id=?").get(id) as {id:number;name:string;email:string;status:string;agreement_version:string;consent_version:string|null;code:string|null}|undefined;
}
export function partnerInn(partnerId:number): string | null {
  return (db.prepare("SELECT a.inn FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=?").get(partnerId) as {inn:string|null}|undefined)?.inn ?? null;
}
export function partnerIdForCommission(id:number):number|null {
  return (db.prepare("SELECT partner_id FROM partner_commissions WHERE id=?").get(id) as {partner_id:number}|undefined)?.partner_id ?? null;
}
export function partnerIdForPayout(id:number):number|null {
  return (db.prepare("SELECT partner_id FROM partner_payout_requests WHERE id=?").get(id) as {partner_id:number}|undefined)?.partner_id ?? null;
}
export function applicationInn(id:number): string | null {
  return (db.prepare("SELECT inn FROM partner_applications WHERE id=?").get(id) as {inn:string|null}|undefined)?.inn ?? null;
}
export function applicationPartnerType(id:number): string | null {
  return (db.prepare("SELECT partner_type FROM partner_applications WHERE id=?").get(id) as {partner_type:string}|undefined)?.partner_type ?? null;
}
export function partnerTypeForPayout(requestId:number): string | null {
  return (db.prepare("SELECT a.partner_type FROM partner_payout_requests r JOIN partners p ON p.id=r.partner_id JOIN partner_applications a ON a.id=p.application_id WHERE r.id=?").get(requestId) as {partner_type:string}|undefined)?.partner_type ?? null;
}
export function partnerRequiresNpd(partnerType:string): boolean {
  return ["Самозанятый", "Самозанятый (НПД)", "ИП (НПД)"].includes(partnerType);
}
export function partnerRequiresBusinessInn(partnerType:string): boolean {
  return ["ИП", "ООО"].includes(partnerType);
}
export function partnerPayoutProfile(partnerId:number) {
  return db.prepare("SELECT legal_name,registration_number,kpp,representative,bank_account,bik,review_status,review_note,updated,reviewed_at FROM partner_payout_profiles WHERE partner_id=?").get(partnerId) as {legal_name:string;registration_number:string;kpp:string;representative:string;bank_account:string;bik:string;review_status:string;review_note:string;updated:number;reviewed_at:number|null}|undefined;
}
export function savePartnerPayoutProfile(partnerId:number, input:Record<string,unknown>) {
  const partner=db.prepare("SELECT a.partner_type FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active'").get(partnerId) as {partner_type:string}|undefined;
  if(!partner) throw new UserError("Кабинет партнёра не найден");
  const type=partner.partner_type, company=type==="ООО", ip=type==="ИП"||type==="ИП (НПД)";
  const field=(key:string,max:number)=>String(input[key]??"").trim().slice(0,max);
  const inn=field("inn",12), name=field("legalName",240), reg=field("registrationNumber",15), kpp=field("kpp",9), representative=field("representative",160), account=field("bankAccount",20), bik=field("bik",9);
  if(!new RegExp("^[0-9]{"+(company?10:12)+"}$").test(inn)) throw new UserError("Проверьте ИНН");
  if(name.length<3) throw new UserError(company?"Укажите полное название ООО":"Укажите полное ФИО");
  if((company||ip)&&!new RegExp("^[0-9]{"+(company?13:15)+"}$").test(reg)) throw new UserError(company?"ОГРН должен содержать 13 цифр":"ОГРНИП должен содержать 15 цифр");
  if(company&&(!/^[0-9]{9}$/.test(kpp)||representative.length<3)) throw new UserError("Укажите КПП и ФИО представителя ООО");
  if(!/^[0-9]{20}$/.test(account)||!/^[0-9]{9}$/.test(bik)) throw new UserError("Проверьте номер счёта (20 цифр) и БИК (9 цифр)");
  db.exec("BEGIN IMMEDIATE");
  try {
    const oldInn=partnerInn(partnerId);
    if(oldInn!==inn && partnerRequiresNpd(type)) db.prepare("UPDATE partner_npd_checks SET status=0 WHERE partner_id=?").run(partnerId);
    db.prepare("UPDATE partner_applications SET inn=?,company=CASE WHEN ?=1 THEN ? ELSE company END WHERE id=(SELECT application_id FROM partners WHERE id=?)").run(inn,company?1:0,name,partnerId);
    db.prepare(`INSERT INTO partner_payout_profiles(partner_id,legal_name,registration_number,kpp,representative,bank_account,bik,updated)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(partner_id) DO UPDATE SET legal_name=excluded.legal_name,registration_number=excluded.registration_number,kpp=excluded.kpp,representative=excluded.representative,bank_account=excluded.bank_account,bik=excluded.bik,updated=excluded.updated,review_status='pending',review_note='',reviewed_at=NULL`)
      .run(partnerId,name,company||ip?reg:"",company?kpp:"",company?representative:"",account,bik,now());
    db.exec("COMMIT");
  } catch(e) { db.exec("ROLLBACK"); throw e; }
}
export function reviewPartnerPayoutProfile(partnerId:number, approved:boolean, note:string):boolean {
  if(!approved&&!note.trim()) return false;
  return Number(db.prepare("UPDATE partner_payout_profiles SET review_status=?,review_note=?,reviewed_at=? WHERE partner_id=? AND review_status='pending'")
    .run(approved?"verified":"needs_changes",note.trim().slice(0,500),now(),partnerId).changes)>0;
}
export function recordNpdCheck(partnerId:number, date:string, active:boolean): void {
  db.prepare("INSERT INTO partner_npd_checks(partner_id,checked_at,request_date,status,source) VALUES(?,?,?,?,?)").run(partnerId,now(),date,active?1:0,"FNS API");
}
export function savePartnerNpdInn(partnerId:number,inn:string):void {
  if(!/^\d{12}$/.test(inn)) throw new UserError("Введите ИНН из 12 цифр");
  const partnerType=(db.prepare("SELECT a.partner_type FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active'").get(partnerId) as {partner_type:string}|undefined)?.partner_type;
  if(!partnerType || !partnerRequiresNpd(partnerType)) throw new UserError("Для выбранной формы участия проверка НПД не нужна");
  if(partnerType==="ИП (НПД)" || partnerPayoutProfile(partnerId)) throw new UserError("Обновите ИНН через форму реквизитов");
  const updated=db.prepare("UPDATE partner_applications SET inn=? WHERE id=(SELECT application_id FROM partners WHERE id=? AND status='active')").run(inn,partnerId);
  if(!Number(updated.changes)) throw new UserError("Кабинет партнёра не найден");
  db.prepare("UPDATE partner_npd_checks SET status=0 WHERE partner_id=?").run(partnerId);
}
export function savePartnerBusinessInn(partnerId:number,inn:string):void {
  const partner=db.prepare("SELECT a.partner_type,a.company FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active'").get(partnerId) as {partner_type:string;company:string|null}|undefined;
  if(!partner || !partnerRequiresBusinessInn(partner.partner_type)) throw new UserError("Для этой формы участия ввод ИНН организации недоступен");
  if(partnerPayoutProfile(partnerId)) throw new UserError("Обновите ИНН через форму реквизитов");
  const digits=partner.partner_type === "ООО" ? 10 : 12;
  if(!new RegExp(`^\\d{${digits}}$`).test(inn)) throw new UserError(`Введите ИНН ${partner.partner_type === "ООО" ? "ООО из 10" : "ИП из 12"} цифр`);
  if(partner.partner_type === "ООО" && !partner.company?.trim()) throw new UserError("В профиле не указано название ООО. Напишите в поддержку кабинета.");
  const updated=db.prepare("UPDATE partner_applications SET inn=? WHERE id=(SELECT application_id FROM partners WHERE id=? AND status='active')").run(inn,partnerId);
  if(!Number(updated.changes)) throw new UserError("Кабинет партнёра не найден");
}
export function partnerNpdStatus(partnerId:number):{verified:boolean;checkedAt:number|null;inn:string|null} {
  const row=db.prepare("SELECT c.status,c.checked_at FROM partner_npd_checks c WHERE c.partner_id=? ORDER BY c.checked_at DESC,c.id DESC LIMIT 1").get(partnerId) as {status:number;checked_at:number}|undefined;
  const inn=partnerInn(partnerId);
  return {verified:row?.status===1,checkedAt:row?.checked_at??null,inn};
}
export function recordNpdCheckForApplication(applicationId:number,date:string,active:boolean):void {
  const partner=db.prepare("SELECT id FROM partners WHERE application_id=?").get(applicationId) as {id:number}|undefined;
  if(partner) recordNpdCheck(partner.id,date,active);
}
export function recordPartnerReceipt(partnerId:number,requestId:number,receiptRef:string):boolean {
  if(!receiptRef.trim()) return false;
  const partnerType=(db.prepare("SELECT a.partner_type FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=?").get(partnerId) as {partner_type:string}|undefined)?.partner_type;
  if(!partnerType || !partnerRequiresNpd(partnerType)) return false;
  const request=db.prepare("SELECT status FROM partner_payout_requests WHERE id=? AND partner_id=?").get(requestId,partnerId) as {status:string}|undefined;
  if(request?.status!=="paid") return false;
  return Number(db.prepare("INSERT OR IGNORE INTO partner_receipts(partner_id,payout_request_id,receipt_ref,received_at) VALUES(?,?,?,?)").run(partnerId,requestId,receiptRef.trim().slice(0,200),now()).changes)>0;
}
export function setPartnerApplicationStatus(id: number, status: "approved" | "rejected") {
  const existing = db.prepare("SELECT id,status,partner_type,inn,company,invited_by_code,agreement_version,agreement_at FROM partner_applications WHERE id = ?").get(id) as { id: number;status:string;partner_type:string;inn:string|null;company:string|null;invited_by_code:string|null;agreement_version:string;agreement_at:number } | undefined;
  if (!existing || existing.status === "blocked") return false;
  if (status === "approved") {
    const innLength=existing.partner_type === "ООО" ? 10 : 12;
    if(!["Самозанятый","Самозанятый (НПД)","ИП (НПД)","ИП","ООО"].includes(existing.partner_type) || (existing.inn && !new RegExp(`^\\d{${innLength}}$`).test(existing.inn))) throw new UserError("Некорректный статус или ИНН партнёра");
    if(existing.partner_type === "ООО" && !existing.company?.trim()) throw new UserError("Не указано полное наименование ООО");
  }
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE partner_applications SET status = ? WHERE id = ?").run(status, id);
    if (status === "approved") {
      const has = db.prepare("SELECT id FROM partners WHERE application_id = ?").get(id);
      if (has) db.prepare("UPDATE partners SET status = 'active' WHERE application_id = ?").run(id);
      else {
        let code = "";
        do { code = crypto.randomBytes(5).toString("hex"); } while (db.prepare("SELECT 1 FROM partners WHERE code = ?").get(code));
        const parent = existing.invited_by_code ? db.prepare("SELECT id FROM partners WHERE code=? AND status='active'").get(existing.invited_by_code) as {id:number}|undefined : undefined;
        db.prepare("INSERT INTO partners (application_id,created,code,status,invited_by_partner_id) VALUES (?,?,?,'active',?)").run(id, now(), code, parent?.id ?? null);
        if(['5.0','6.0','6.1','6.2','6.3','6.4'].includes(existing.agreement_version)) db.prepare("INSERT OR IGNORE INTO partner_agreement_acceptances(partner_id,version,accepted_at) VALUES((SELECT id FROM partners WHERE application_id=?),?,?)").run(id,existing.agreement_version,existing.agreement_at);
      }
    }
    if (status === "rejected") db.prepare("UPDATE partners SET status = 'disabled' WHERE application_id = ?").run(id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return true;
}

export function setPartnerApplicationBlocked(id: number, blocked: boolean): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    const app = db.prepare("SELECT status,blocked_from_status,blocked_partner_status FROM partner_applications WHERE id=?").get(id) as {status:string;blocked_from_status:string|null;blocked_partner_status:string|null}|undefined;
    if (!app) { db.exec("ROLLBACK"); return false; }
    if (blocked) {
      if (app.status === "blocked") { db.exec("ROLLBACK"); return false; }
      db.prepare("UPDATE partner_applications SET status='blocked',blocked_from_status=?,blocked_partner_status=NULL WHERE id=?").run(app.status,id);
      const partner = db.prepare("SELECT id,status FROM partners WHERE application_id=?").get(id) as {id:number;status:string}|undefined;
      if (partner && partner.status !== "blocked") {
        db.prepare("UPDATE partner_applications SET blocked_partner_status=? WHERE id=?").run(partner.status,id);
        db.prepare("UPDATE partners SET status='blocked',blocked_from_status=NULL WHERE id=?").run(partner.id);
      }
    } else {
      if (app.status !== "blocked") { db.exec("ROLLBACK"); return false; }
      const restored = app.blocked_from_status || (db.prepare("SELECT 1 FROM partners WHERE application_id=?").get(id) ? "approved" : "pending");
      db.prepare("UPDATE partner_applications SET status=?,blocked_from_status=NULL WHERE id=?").run(restored,id);
      if (app.blocked_partner_status) db.prepare("UPDATE partners SET status=?,blocked_from_status=NULL WHERE application_id=? AND status='blocked'").run(app.blocked_partner_status,id);
    }
    db.exec("COMMIT");
    return true;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function setPartnerBlocked(id: number, blocked: boolean): boolean {
  const partner = db.prepare("SELECT p.status,a.status AS application_status FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=?").get(id) as {status:string;application_status:string}|undefined;
  if (!partner || partner.application_status === "blocked") return false;
  if (blocked) {
    if (partner.status !== "active") return false;
    return Number(db.prepare("UPDATE partners SET status='blocked',blocked_from_status=? WHERE id=? AND status='active'").run(partner.status,id).changes) > 0;
  }
  if (partner.status !== "blocked") return false;
  return Number(db.prepare("UPDATE partners SET status=COALESCE(blocked_from_status,'active'),blocked_from_status=NULL WHERE id=? AND status='blocked'").run(id).changes) > 0;
}

type AdminForeignKey = { table: string; from: string; to: string };
const quoteSqlName = (name: string) => `"${name.replace(/"/g, '""')}"`;
function adminForeignKeyGraph(): Map<string, AdminForeignKey[]> {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[];
  const graph = new Map<string, AdminForeignKey[]>();
  for (const {name} of names) {
    const refs = db.prepare(`PRAGMA foreign_key_list(${quoteSqlName(name)})`).all() as {table:string;from:string;to:string}[];
    for (const ref of refs) {
      const children = graph.get(ref.table) || [];
      children.push({table:name,from:ref.from,to:ref.to || "id"});
      graph.set(ref.table,children);
    }
  }
  return graph;
}
function deleteAdminTreeRow(table: string, rowid: number, graph: Map<string,AdminForeignKey[]>, visited: Set<string>): void {
  const visitKey = `${table}:${rowid}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);
  const row = db.prepare(`SELECT * FROM ${quoteSqlName(table)} WHERE rowid=?`).get(rowid) as Record<string,unknown>|undefined;
  if (!row) return;
  for (const child of graph.get(table) || []) {
    const parentValue = row[child.to];
    if (parentValue === undefined || parentValue === null) continue;
    const childRows = db.prepare(`SELECT rowid AS admin_rowid FROM ${quoteSqlName(child.table)} WHERE ${quoteSqlName(child.from)}=?`).all(parentValue as any) as {admin_rowid:number}[];
    for (const item of childRows) deleteAdminTreeRow(child.table,item.admin_rowid,graph,visited);
  }
  db.prepare(`DELETE FROM ${quoteSqlName(table)} WHERE rowid=?`).run(rowid);
}
function deleteAdminTree(table: string, where: string, value: number): number {
  const rows = db.prepare(`SELECT rowid AS admin_rowid FROM ${quoteSqlName(table)} WHERE ${where}`).all(value) as {admin_rowid:number}[];
  const graph = adminForeignKeyGraph(), visited = new Set<string>();
  for (const row of rows) deleteAdminTreeRow(table,row.admin_rowid,graph,visited);
  return rows.length;
}

export function deletePartnerApplication(id: number): boolean {
  const partner = db.prepare("SELECT id FROM partners WHERE application_id=?").get(id) as {id:number}|undefined;
  if (!db.prepare("SELECT 1 FROM partner_applications WHERE id=?").get(id)) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (partner) db.prepare("UPDATE partners SET invited_by_partner_id=NULL WHERE invited_by_partner_id=? AND id<>?").run(partner.id,partner.id);
    deleteAdminTree("partner_applications","id=?",id);
    db.exec("COMMIT");
    return true;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function deletePartner(id: number): boolean {
  const partner = db.prepare("SELECT id,application_id FROM partners WHERE id=?").get(id) as {id:number;application_id:number}|undefined;
  if (!partner) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE partners SET invited_by_partner_id=NULL WHERE invited_by_partner_id=? AND id<>?").run(id,id);
    deleteAdminTree("partners","id=?",id);
    db.prepare("UPDATE partner_applications SET status='pending',blocked_from_status=NULL,blocked_partner_status=NULL WHERE id=?").run(partner.application_id);
    db.exec("COMMIT");
    return true;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function setCompanyBlocked(id: number, blocked: boolean): boolean {
  if (blocked && db.prepare("SELECT 1 FROM users WHERE company_id=? AND lower(email)=lower(?)").get(id,ADMIN_EMAIL)) throw new UserError("Нельзя заблокировать компанию с административной учётной записью");
  return Number(db.prepare("UPDATE companies SET blocked=? WHERE id=? AND blocked<>?").run(blocked?1:0,id,blocked?1:0).changes) > 0;
}

export function deleteCompany(id: number): boolean {
  if (!db.prepare("SELECT 1 FROM companies WHERE id=?").get(id)) return false;
  if (db.prepare("SELECT 1 FROM users WHERE company_id=? AND lower(email)=lower(?)").get(id,ADMIN_EMAIL)) throw new UserError("Нельзя удалить компанию с административной учётной записью");
  const audio = db.prepare("SELECT audio filename FROM calls WHERE company_id=? AND audio IS NOT NULL UNION ALL SELECT audio filename FROM trainings WHERE company_id=? AND audio IS NOT NULL").all(id,id) as {filename:string}[];
  db.exec("BEGIN IMMEDIATE");
  try {
    deleteAdminTree("companies","id=?",id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  for (const item of audio) {
    const stillReferenced = db.prepare("SELECT 1 FROM calls WHERE audio=? UNION ALL SELECT 1 FROM trainings WHERE audio=? LIMIT 1").get(item.filename,item.filename);
    if (!stillReferenced) { try { fs.rmSync(audioFile(item.filename),{force:true}); } catch { /* следующий проход инвентаризации покажет остаток */ } }
  }
  return true;
}
export function recordPartnerCommission(companyId: number, paymentId: string, paymentAmount: number): boolean {
  const ref = db.prepare("SELECT partner_id FROM company_referrals WHERE company_id = ?").get(companyId) as { partner_id: number } | undefined;
  if (!ref || paymentAmount <= 0) return false;
  const child=db.prepare("SELECT p.status,a.agreement_version FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=?").get(ref.partner_id) as {status:string;agreement_version:string}|undefined;
  if(child?.status!=='active') return false;
  const newTerms=['5.0','6.0','6.1','6.2','6.3','6.4'].includes(child.agreement_version);
  const companyPayments = db.prepare("SELECT COUNT(*) AS n, MIN(COALESCE(payments.paid_at,partner_commissions.created)) AS first_at FROM partner_commissions LEFT JOIN payments ON payments.id=partner_commissions.payment_id WHERE partner_commissions.company_id = ? AND partner_commissions.status <> 'reversed'").get(companyId) as { n:number; first_at:number|null };
  const renewal = Number(companyPayments.n) > 0;
  const firstPaymentAnniversary = companyPayments.first_at == null ? null : addUtcCalendarMonths(Number(companyPayments.first_at), 12);
  // The 12-month earning window is half-open: a renewal at the anniversary is outside the window.
  const withinReferralPeriod = newTerms || !renewal || (firstPaymentAnniversary != null && now() < firstPaymentAnniversary);
  if (!withinReferralPeriod) return false;
  // Продление оплачивается по отдельной ставке 5%, заменяющей уровень 20/25/30.
  // Уровень для первой оплаты нового клиента определяется по обороту ДО текущего платежа.
  // Порог, достигнутый текущей оплатой, повышает ставку для последующих новых клиентов.
  const salesBefore = Number((db.prepare("SELECT COALESCE(SUM(payment_amount),0) AS total FROM partner_commissions WHERE partner_id = ? AND status <> 'reversed'").get(ref.partner_id) as {total:number}).total);
  // Текущий платёж получает уровень, уже заработанный ДО этой оплаты.
  // Платёж, которым партнёр достигает порога, открывает повышенную ставку для следующих новых клиентов.
  const tierThresholds = tierThresholdsForAgreement(child.agreement_version);
  const rate = !newTerms && renewal ? 5 : salesBefore >= tierThresholds.gold ? 30 : salesBefore >= tierThresholds.silver ? 25 : 20;
  const amount = Math.round(paymentAmount * rate / 100);
  const inserted=db.prepare("INSERT OR IGNORE INTO partner_commissions (partner_id,company_id,payment_id,payment_amount,rate,amount,created,status) VALUES (?,?,?,?,?,?,?,'available')")
    .run(ref.partner_id, companyId, paymentId, paymentAmount, rate, amount, now());
  if(Number(inserted.changes)>0){
    const commissionId=Number(inserted.lastInsertRowid);
    db.prepare("INSERT INTO commission_events(kind,commission_id,payment_id,event,delta,created) VALUES('main',?,?,'accrual',?,?)").run(commissionId,paymentId,amount,now());
    const parent=db.prepare("SELECT invited_by_partner_id AS id FROM partners WHERE id=?").get(ref.partner_id) as {id:number|null}|undefined;
        const parentActive=parent?.id ? db.prepare("SELECT p.id FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active' AND a.agreement_version IN ('5.0','6.0','6.1','6.2','6.3','6.4')").get(parent.id) as {id:number}|undefined : undefined;
    if(newTerms && parentActive && parentActive.id!==ref.partner_id){
      const parentRate=rate===20?10:rate===25?7:5;
      const bonus=Math.round(paymentAmount*parentRate/100);
      if(bonus>0){
        const sub=db.prepare("INSERT OR IGNORE INTO subpartner_commissions(parent_partner_id,child_partner_id,base_commission_id,amount,created) VALUES(?,?,?,?,?)").run(parentActive.id,ref.partner_id,commissionId,bonus,now());
        if(Number(sub.changes)>0) db.prepare("INSERT INTO commission_events(kind,commission_id,payment_id,event,delta,created) VALUES('sub',?,?,'accrual',?,?)").run(Number(sub.lastInsertRowid),paymentId,bonus,now());
      }
    }
  }
  return true;
}

/** Adds calendar months in UTC, clamping month-end dates (for example Feb 29 -> Feb 28). */
function addUtcCalendarMonths(timestamp: number, months: number): number {
  const source = new Date(timestamp);
  const targetMonthIndex = source.getUTCFullYear() * 12 + source.getUTCMonth() + months;
  const targetYear = Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  source.setUTCDate(1);
  source.setUTCFullYear(targetYear, targetMonth, Math.min(new Date(timestamp).getUTCDate(), lastDay));
  return source.getTime();
}
/** Called only after GET /refunds/{id} confirmed succeeded and matching amount/payment. */
export function applyConfirmedRefund(refundId:number,providerId:string):boolean {
  const r=db.prepare("SELECT payment_id,amount_kopecks,status FROM payment_refunds WHERE id=? AND provider_id=?").get(refundId,providerId) as {payment_id:string;amount_kopecks:number;status:string}|undefined;
  if(!r || r.status==='succeeded') return false;
  const paid=db.prepare("SELECT amount,status FROM payments WHERE id=?").get(r.payment_id) as {amount:number;status:string}|undefined;
  if(!paid || paid.status!=='paid') throw new UserError("Исходный платёж не подтверждён");
  db.exec("BEGIN IMMEDIATE");
  try{
    const changed=db.prepare("UPDATE payment_refunds SET status='succeeded',confirmed_at=? WHERE id=? AND status IN ('submitted','pending')").run(now(),refundId);
    if(!Number(changed.changes)){db.exec("ROLLBACK");return false;}
    const total=Number((db.prepare("SELECT COALESCE(SUM(amount_kopecks),0) AS v FROM payment_refunds WHERE payment_id=? AND status='succeeded'").get(r.payment_id) as {v:number}).v);
    if(total>paid.amount*100) throw new UserError("Сумма возвратов превышает платёж");
    const main=db.prepare("SELECT id,partner_id,amount,rate,status FROM partner_commissions WHERE payment_id=?").get(r.payment_id) as {id:number;partner_id:number;amount:number;rate:number;status:string}|undefined;
    if(main){
      // Pending payout is invalid after a refund: return its rows to the available balance for recalculation.
      const requests=db.prepare("SELECT DISTINCT payout_request_id AS id FROM partner_commissions WHERE payment_id=? AND status='requested' AND payout_request_id IS NOT NULL").all(r.payment_id) as {id:number}[];
      const subRequest=db.prepare("SELECT s.payout_request_id AS id FROM subpartner_commissions s WHERE s.base_commission_id=? AND s.status='requested' AND s.payout_request_id IS NOT NULL").get(main.id) as {id:number}|undefined;
      if(subRequest&&!requests.some(q=>q.id===subRequest.id)) requests.push(subRequest);
      for(const q of requests){
        db.prepare("UPDATE partner_payout_requests SET status='rejected',processed_at=?,note='Возврат платежа: требуется новая сверка' WHERE id=? AND status='pending'").run(now(),q.id);
        db.prepare("UPDATE partner_commissions SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(q.id);
        db.prepare("UPDATE subpartner_commissions SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(q.id);
        db.prepare("UPDATE partner_adjustments SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(q.id);
      }
      const previous=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS v FROM partner_adjustments WHERE kind='main' AND commission_id=?").get(main.id) as {v:number}).v);
      const target=Math.round(main.amount*total/(paid.amount*100));
      const delta=-target-previous;
      if(delta<0){
        db.prepare("INSERT INTO partner_adjustments(partner_id,kind,commission_id,refund_id,amount,created) VALUES(?,'main',?,?,?,?)").run(main.partner_id,main.id,providerId,delta,now());
        db.prepare("INSERT INTO commission_events(kind,commission_id,payment_id,event,delta,created,refund_id) VALUES('main',?,?,'refund',?,?,?)").run(main.id,r.payment_id,delta,now(),providerId);
      }
      const sub=db.prepare("SELECT id,parent_partner_id,amount,status FROM subpartner_commissions WHERE base_commission_id=?").get(main.id) as {id:number;parent_partner_id:number;amount:number;status:string}|undefined;
      if(sub){
        const old=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS v FROM partner_adjustments WHERE kind='sub' AND commission_id=?").get(sub.id) as {v:number}).v);
        const subTarget=Math.round(sub.amount*total/(paid.amount*100));
        const subDelta=-subTarget-old;
        if(subDelta<0){
          db.prepare("INSERT INTO partner_adjustments(partner_id,kind,commission_id,refund_id,amount,created) VALUES(?,'sub',?,?,?,?)").run(sub.parent_partner_id,sub.id,providerId,subDelta,now());
          db.prepare("INSERT INTO commission_events(kind,commission_id,payment_id,event,delta,created,refund_id) VALUES('sub',?,?,'refund',?,?,?)").run(sub.id,r.payment_id,subDelta,now(),providerId);
        }
      }
      db.prepare("UPDATE partner_commissions SET payment_amount=? WHERE id=?").run(Math.round((paid.amount*100-total)/100),main.id);
    }
    db.exec("COMMIT");return true;
  }catch(e){db.exec("ROLLBACK");throw e;}
}
export function createRefundRequest(actor:User,paymentId:string,reason:string) {
  if(actor.role!=="owner") throw new UserError("Запросить возврат может только владелец компании");
  const cleanReason=reason.trim().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,"").slice(0,1000);
  if(cleanReason.length<5) throw new UserError("Опишите причину запроса (не менее 5 символов)");
  const payment=db.prepare("SELECT id,plan,amount,status,paid_at FROM payments WHERE id=? AND company_id=?").get(paymentId,actor.company_id) as {id:string;plan:string;amount:number;status:string;paid_at:number|null}|undefined;
  if(!payment||payment.status!=="paid") throw new UserError("Можно запросить проверку только по завершённому платежу своей компании");
  if(db.prepare("SELECT 1 FROM refund_requests WHERE payment_id=? AND status='pending'").get(paymentId)) throw new UserError("По этому платежу уже есть открытый запрос");
  const company=db.prepare("SELECT name FROM companies WHERE id=?").get(actor.company_id) as {name:string}|undefined;
  const created=now();
  try {
    const result=db.prepare("INSERT INTO refund_requests(payment_id,company_id,requested_by,reason,created) VALUES(?,?,?,?,?)").run(paymentId,actor.company_id,actor.id,cleanReason,created);
    return {id:Number(result.lastInsertRowid),paymentId:payment.id,plan:payment.plan,amount:payment.amount,paidAt:payment.paid_at,reason:cleanReason,created,company:company?.name??"",ownerName:actor.name,ownerEmail:actor.email};
  } catch(e) {
    if(String(e).toLowerCase().includes("unique")) throw new UserError("По этому платежу уже есть открытый запрос");
    throw e;
  }
}
export function listRefundRequests() {
  return db.prepare(`SELECT r.id,r.payment_id,r.company_id,r.requested_by,r.reason,r.status,r.created,r.handled_at,r.notified_at,
      c.name AS company,u.name AS owner_name,u.email AS owner_email,p.plan,p.amount,p.paid_at
    FROM refund_requests r JOIN companies c ON c.id=r.company_id JOIN users u ON u.id=r.requested_by JOIN payments p ON p.id=r.payment_id
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.created DESC LIMIT 200`).all();
}
export function listOwnRefundRequests(companyId:number,userId:number) {
  return db.prepare("SELECT id,payment_id,status,created,handled_at FROM refund_requests WHERE company_id=? AND requested_by=? ORDER BY created DESC LIMIT 20").all(companyId,userId);
}
export function markRefundRequestNotified(id:number) {
  return db.prepare("UPDATE refund_requests SET notified_at=? WHERE id=? AND notified_at IS NULL").run(now(),id).changes>0;
}
export function handleRefundRequest(actor:User,id:number) {
  if(!isAdmin(actor)) throw new UserError("Нет доступа");
  return db.prepare("UPDATE refund_requests SET status='handled',handled_at=?,handled_by=? WHERE id=? AND status='pending'").run(now(),actor.id,id).changes>0;
}
export function listPartnerCommissions() {
  return db.prepare("SELECT c.*, p.code, a.name, a.email, a.telegram FROM partner_commissions c JOIN partners p ON p.id=c.partner_id JOIN partner_applications a ON a.id=p.application_id ORDER BY c.created DESC LIMIT 500").all();
}
export function partnerByCode(code: string) {
  return db.prepare("SELECT p.id,p.code,p.status,a.name,a.email,a.telegram FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.code=? AND p.status='active'").get(code) as { id:number; code:string; status:string; name:string; email:string; telegram:string } | undefined;
}
export function partnerDashboard(code: string) {
  const p = partnerByCode(code); if (!p) return null;
  return partnerDashboardFor(Number((db.prepare("SELECT id FROM partners WHERE code=?").get(code) as {id:number}).id));
}
export function partnerDashboardFor(partnerId: number) {
  const p = db.prepare("SELECT p.id,p.code,p.status,a.name,a.email,a.telegram,a.agreement_version,a.partner_type,a.company,a.inn FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active'").get(partnerId) as {id:number;code:string;status:string;name:string;email:string;telegram:string;agreement_version:string;partner_type:string;company:string|null;inn:string|null}|undefined;
  if (!p) return null;
  const rows = db.prepare("SELECT payment_amount,rate,amount,created,status,paid_at,payout_ref FROM partner_commissions WHERE partner_id=? ORDER BY created DESC").all(p.id) as {payment_amount:number;rate:number;amount:number;created:number;status:string;paid_at:number|null;payout_ref:string|null}[];
  const subRows=db.prepare("SELECT amount,created,status FROM subpartner_commissions WHERE parent_partner_id=? ORDER BY created DESC").all(p.id) as {amount:number;created:number;status:string}[];
  const adjustments=db.prepare("SELECT amount,created,status,kind,refund_id FROM partner_adjustments WHERE partner_id=? ORDER BY created DESC").all(p.id) as {amount:number;created:number;status:string;kind:string;refund_id:string}[];
  const payoutRequests = db.prepare("SELECT id,amount,created,status,approved_at,processed_at,payout_ref,note FROM partner_payout_requests WHERE partner_id=? ORDER BY created DESC LIMIT 20").all(p.id);
  const sales=rows.filter(x=>x.status!=='reversed').reduce((s,x)=>s+x.payment_amount,0);
  const tierThresholds=tierThresholdsForAgreement(p.agreement_version);
  const tierRate=sales>=tierThresholds.gold?30:sales>=tierThresholds.silver?25:20;
  const pendingRequest=payoutRequests.find((r:any)=>r.status==='pending')||null;
  const all=[...rows,...subRows,...adjustments];
  return { partner:p, payoutProfile:partnerPayoutProfile(p.id)??null, npd:partnerNpdStatus(p.id), stats:{ clients:Number((db.prepare("SELECT COUNT(*) AS n FROM company_referrals WHERE partner_id=?").get(p.id) as {n:number}).n), paidClients:Number((db.prepare("SELECT COUNT(DISTINCT company_id) AS n FROM partner_commissions WHERE partner_id=?").get(p.id) as {n:number}).n), sales, tierRate, nextTierAt:tierRate===20?tierThresholds.silver:tierRate===25?tierThresholds.gold:null, accrued:all.filter(x=>x.status!=='reversed').reduce((s,x)=>s+x.amount,0), paid:all.filter(x=>x.status==='paid').reduce((s,x)=>s+x.amount,0), available:all.filter(x=>x.status==='available').reduce((s,x)=>s+x.amount,0), requested:all.filter(x=>x.status==='requested').reduce((s,x)=>s+x.amount,0)}, commissions:rows, subCommissions:subRows, adjustments, payoutRequests, pendingPayoutRequest:pendingRequest };
}
export function acceptPartnerAgreementFor(partnerId:number,version:string):boolean {
  if(version!==PARTNER_AGREEMENT_VERSION) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated=db.prepare("UPDATE partner_applications SET agreement_version=?,agreement_at=? WHERE id=(SELECT application_id FROM partners WHERE id=? AND status='active')").run(version,now(),partnerId);
    if(!Number(updated.changes)){db.exec('ROLLBACK');return false;}
    db.prepare("INSERT OR IGNORE INTO partner_agreement_acceptances(partner_id,version,accepted_at) VALUES(?,?,?)").run(partnerId,version,now());
    db.exec('COMMIT');return true;
  } catch(e){db.exec('ROLLBACK');throw e;}
}
export function markPartnerPaid(_id:number,_payoutRef:string):boolean {
  // Legacy direct settlement path disabled: use a verified payout request, NPD check, and receipt journal.
  return false;
}
export function createPartnerPayoutRequest(code:string) {
  const partner=partnerByCode(code.trim());
  if(!partner) throw new UserError("Партнёр не найден");
  const id=Number((db.prepare("SELECT id FROM partners WHERE code=?").get(code.trim()) as {id:number}).id);
  return createPartnerPayoutRequestFor(id);
}
export function createPartnerPayoutRequestFor(partnerId:number) {
  const partner=db.prepare("SELECT p.id,p.code,p.status,a.name,a.email,a.telegram,a.partner_type,a.agreement_version FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE p.id=? AND p.status='active'").get(partnerId) as {id:number;code:string;status:string;name:string;email:string;telegram:string;partner_type:string;agreement_version:string}|undefined;
  if(!partner) throw new UserError("Партнёр не найден");
  if(partner.agreement_version==="6.4" && partnerRequiresNpd(partner.partner_type) && !partnerNpdStatus(partner.id).verified) throw new UserError("Подтвердите действующий статус НПД в кабинете перед запросом выплаты");
  if((partner.partner_type==="ИП"||partner.partner_type==="ООО"||partner.partner_type==="ИП (НПД)"||(partner.agreement_version==="6.4" && partnerRequiresNpd(partner.partner_type))) && partnerPayoutProfile(partner.id)?.review_status!=="verified") throw new UserError("Заполните реквизиты и дождитесь их проверки");
  if(partnerRequiresBusinessInn(partner.partner_type) && !partnerInn(partner.id)) throw new UserError("Добавьте ИНН для выбранной формы участия в кабинете перед запросом выплаты");
  db.exec("BEGIN IMMEDIATE");
  try {
    const pending=db.prepare("SELECT id,amount,created,status FROM partner_payout_requests WHERE partner_id=? AND status='pending' ORDER BY created DESC LIMIT 1").get(partner.id) as {id:number;amount:number;created:number;status:string}|undefined;
    if(pending){db.exec("COMMIT");return {request:pending,created:false,partner};}
    if(partnerRequiresNpd(partner.partner_type)) {
      const outstanding=Number((db.prepare("SELECT COUNT(*) AS n FROM partner_payout_requests r LEFT JOIN partner_receipts c ON c.payout_request_id=r.id WHERE r.partner_id=? AND r.status='paid' AND c.id IS NULL").get(partner.id) as {n:number}).n);
      if(outstanding) throw new UserError("Сначала передайте чек «Мой налог» по предыдущей выплате");
    }
    const main=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM partner_commissions WHERE partner_id=? AND status='available'").get(partner.id) as {total:number}).total);
    const sub=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM subpartner_commissions WHERE parent_partner_id=? AND status='available'").get(partner.id) as {total:number}).total);
    const offsets=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM partner_adjustments WHERE partner_id=? AND status='available'").get(partner.id) as {total:number}).total);
    const amount=main+sub+offsets;
    if(amount<=0) throw new UserError("Нет начислений, доступных для запроса выплаты");
    const result=db.prepare("INSERT INTO partner_payout_requests (partner_id,amount,created,status) VALUES (?,?,?,'pending')").run(partner.id,amount,now());
    const id=Number(result.lastInsertRowid);
    const moved=db.prepare("UPDATE partner_commissions SET status='requested',payout_request_id=? WHERE partner_id=? AND status='available'").run(id,partner.id);
    const movedSub=db.prepare("UPDATE subpartner_commissions SET status='requested',payout_request_id=? WHERE parent_partner_id=? AND status='available'").run(id,partner.id);
    db.prepare("UPDATE partner_adjustments SET status='requested',payout_request_id=? WHERE partner_id=? AND status='available'").run(id,partner.id);
    if(Number(moved.changes)+Number(movedSub.changes)===0) throw new UserError("Нет начислений, доступных для запроса выплаты");
    db.exec("COMMIT");
    return {request:{id,amount,created:now(),status:'pending'},created:true,partner};
  } catch(e){db.exec("ROLLBACK");throw e;}
}
const tokenHash = (token:string) => crypto.createHash("sha256").update(token).digest("hex");
const PARTNER_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export type PartnerPasswordIssue = {password:string;passHash:string;partner:{id:number;name:string;email:string}};
export type PreviousPartnerPassword = {passHash:string|null;updated:number|null};
export async function preparePartnerPassword(email:string):Promise<PartnerPasswordIssue|null> {
  const normalized=email.trim().toLowerCase();
  const partner=db.prepare("SELECT p.id,a.name,a.email FROM partners p JOIN partner_applications a ON a.id=p.application_id WHERE lower(a.email)=? AND p.status='active'").get(normalized) as {id:number;name:string;email:string}|undefined;
  if(!partner) return null;
  const random=crypto.randomBytes(10);
  const password=Array.from(random, value => PARTNER_PASSWORD_ALPHABET[value & 31]).join("");
  return {password,passHash:await hashPassword(password),partner};
}
export function savePartnerPassword(partnerId:number,passHash:string):PreviousPartnerPassword|null {
  if(!/^([a-f0-9]{32}):([a-f0-9]{128})$/.test(passHash)) return null;
  const stamp=now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const active=db.prepare("SELECT 1 FROM partners WHERE id=? AND status='active'").get(partnerId);
    if(!active){db.exec("COMMIT");return null;}
    const previous=db.prepare("SELECT pass_hash,updated FROM partner_credentials WHERE partner_id=?").get(partnerId) as {pass_hash:string;updated:number}|undefined;
    db.prepare("INSERT INTO partner_credentials(partner_id,pass_hash,updated) VALUES(?,?,?) ON CONFLICT(partner_id) DO UPDATE SET pass_hash=excluded.pass_hash,updated=excluded.updated").run(partnerId,passHash,stamp);
    db.exec("COMMIT");
    return {passHash:previous?.pass_hash??null,updated:previous?.updated??null};
  } catch(e){db.exec("ROLLBACK");throw e;}
}
export function restorePartnerPassword(partnerId:number,currentHash:string,previous:PreviousPartnerPassword) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current=db.prepare("SELECT pass_hash FROM partner_credentials WHERE partner_id=?").get(partnerId) as {pass_hash:string}|undefined;
    if(current?.pass_hash===currentHash){
      if(previous.passHash) db.prepare("UPDATE partner_credentials SET pass_hash=?,updated=? WHERE partner_id=?").run(previous.passHash,previous.updated??now(),partnerId);
      else db.prepare("DELETE FROM partner_credentials WHERE partner_id=?").run(partnerId);
    }
    db.exec("COMMIT");
  } catch(e){db.exec("ROLLBACK");throw e;}
}
export function revokePartnerSessions(partnerId:number) { db.prepare("DELETE FROM partner_sessions WHERE partner_id=?").run(partnerId); }
export async function createPartnerPassword(email:string) {
  const issue=await preparePartnerPassword(email);
  if(!issue) return null;
  const previous=savePartnerPassword(issue.partner.id,issue.passHash);
  if(!previous) return null;
  revokePartnerSessions(issue.partner.id);
  return {password:issue.password,partner:issue.partner};
}
export async function partnerLogin(email:string, password:string) {
  const normalized=email.trim().toLowerCase();
  const row=db.prepare("SELECT p.id,c.pass_hash FROM partners p JOIN partner_applications a ON a.id=p.application_id LEFT JOIN partner_credentials c ON c.partner_id=p.id WHERE lower(a.email)=? AND p.status='active'").get(normalized) as {id:number;pass_hash:string|null}|undefined;
  const passwordValid=await checkPassword(password.slice(0,200),row?.pass_hash??DUMMY_HASH);
  if(!row||!row.pass_hash||!passwordValid) return null;
  const stamp=now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const active=db.prepare("SELECT 1 FROM partners WHERE id=? AND status='active'").get(row.id);
    if(!active){db.exec("COMMIT");return null;}
    const session=crypto.randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO partner_sessions(token_hash,partner_id,created,expires) VALUES(?,?,?,?)").run(tokenHash(session),row.id,stamp,stamp+PARTNER_SESSION_TTL_MS);
    db.exec("COMMIT");return {token:session,partnerId:row.id};
  } catch(e){db.exec("ROLLBACK");throw e;}
}
export function partnerIdBySession(token:string|undefined) {
  if(!token||!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const row=db.prepare("SELECT s.partner_id FROM partner_sessions s JOIN partners p ON p.id=s.partner_id WHERE s.token_hash=? AND s.expires>? AND p.status='active'").get(tokenHash(token),now()) as {partner_id:number}|undefined;
  return row?.partner_id ?? null;
}
export function revokePartnerSession(token:string|undefined) {
  if(token&&/^[A-Za-z0-9_-]{40,60}$/.test(token)) db.prepare("DELETE FROM partner_sessions WHERE token_hash=?").run(tokenHash(token));
}
export function listPartnerPayoutRequests() {
  return db.prepare("SELECT r.*,a.name,a.email,a.partner_type,p.code,c.receipt_ref FROM partner_payout_requests r JOIN partners p ON p.id=r.partner_id JOIN partner_applications a ON a.id=p.application_id LEFT JOIN partner_receipts c ON c.payout_request_id=r.id ORDER BY r.created DESC LIMIT 500").all();
}
export function approvePartnerPayoutRequest(id:number,documentsRef:string):boolean {
  if(!documentsRef.trim()) return false;
  const partnerId=partnerIdForPayout(id), type=partnerTypeForPayout(id);
  const version=Number(id) ? (db.prepare("SELECT a.agreement_version FROM partner_payout_requests r JOIN partners p ON p.id=r.partner_id JOIN partner_applications a ON a.id=p.application_id WHERE r.id=?").get(id) as {agreement_version:string}|undefined)?.agreement_version : undefined;
  if(partnerId && type && (type==="ИП"||type==="ИП (НПД)"||type==="ООО"||(version==="6.4" && partnerRequiresNpd(type))) && partnerPayoutProfile(partnerId)?.review_status!=="verified") return false;
  return Number(db.prepare("UPDATE partner_payout_requests SET approved_at=?,documents_ref=? WHERE id=? AND status='pending' AND approved_at IS NULL").run(now(),documentsRef.trim().slice(0,200),id).changes)>0;
}
export function setPartnerPayoutRequestStatus(id:number,status:'paid'|'rejected',payoutRef:string,note='') {
  if(status==='paid'&&!payoutRef.trim()) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    const request=db.prepare("SELECT id,status FROM partner_payout_requests WHERE id=?").get(id) as {id:number;status:string}|undefined;
    if(!request||request.status!=='pending'){db.exec("ROLLBACK");return false;}
    const stamp=now();
    if(status==='paid'){
      const request=db.prepare("SELECT amount,approved_at FROM partner_payout_requests WHERE id=? AND status='pending'").get(id) as {amount:number;approved_at:number|null}|undefined;
      if(!request?.approved_at){db.exec("ROLLBACK");return false;}
      const amount=Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS v FROM partner_commissions WHERE payout_request_id=? AND status='requested'").get(id) as {v:number}).v)
        +Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS v FROM subpartner_commissions WHERE payout_request_id=? AND status='requested'").get(id) as {v:number}).v)
        +Number((db.prepare("SELECT COALESCE(SUM(amount),0) AS v FROM partner_adjustments WHERE payout_request_id=? AND status='requested'").get(id) as {v:number}).v);
      if(amount!==request.amount){db.exec("ROLLBACK");return false;}
      const updated=db.prepare("UPDATE partner_commissions SET status='paid',paid_at=?,payout_ref=? WHERE payout_request_id=? AND status='requested'").run(stamp,payoutRef.trim().slice(0,160),id);
      const sub=db.prepare("UPDATE subpartner_commissions SET status='paid',paid_at=?,payout_ref=? WHERE payout_request_id=? AND status='requested'").run(stamp,payoutRef.trim().slice(0,160),id);
      db.prepare("UPDATE partner_adjustments SET status='paid' WHERE payout_request_id=? AND status='requested'").run(id);
      if(Number(updated.changes)+Number(sub.changes)===0){db.exec("ROLLBACK");return false;}
      db.prepare("UPDATE partner_payout_requests SET status='paid',processed_at=?,payout_ref=?,note=? WHERE id=? AND status='pending'").run(stamp,payoutRef.trim().slice(0,160),note.trim().slice(0,500),id);
    }else{
      const updated=db.prepare("UPDATE partner_commissions SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(id);
      const sub=db.prepare("UPDATE subpartner_commissions SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(id);
      db.prepare("UPDATE partner_adjustments SET status='available',payout_request_id=NULL WHERE payout_request_id=? AND status='requested'").run(id);
      if(Number(updated.changes)+Number(sub.changes)===0){db.exec("ROLLBACK");return false;}
      db.prepare("UPDATE partner_payout_requests SET status='rejected',processed_at=?,note=? WHERE id=? AND status='pending'").run(stamp,note.trim().slice(0,500),id);
    }
    db.exec("COMMIT");return true;
  }catch(e){db.exec("ROLLBACK");throw e;}
}

const ADMIN_EMAIL = "dimasu2008@mail.ru";
export function isAdmin(user: User): boolean { return user.email === ADMIN_EMAIL && isEmailVerified(user.id); }

/** Агрегаты для внутренней админки. Использует сохранённые оценки звонков. */
export function companyInsights(){
  const rows=db.prepare(`SELECT company_id,created,score FROM calls WHERE status='done' AND COALESCE(kind,'talk')='talk'
    AND mock=0 AND duration>0 AND score IS NOT NULL ORDER BY created`).all() as {company_id:number;created:number;score:number}[];
  const grouped=new Map<number,typeof rows>();
  for(const row of rows){const list=grouped.get(row.company_id)??[];list.push(row);grouped.set(row.company_id,list);}
  const day=86400000;
  return [...grouped.entries()].map(([companyId,list])=>{
    const first=list[0]!.created,last=list[list.length-1]!.created,span=last-first;
    const activeDays=new Set(list.map(x=>Math.floor(x.created/day))).size;
    const initial=list.filter(x=>x.created<first+7*day),recent=list.filter(x=>x.created>=last-7*day);
    const average=(a:typeof rows)=>a.length?Math.round(a.reduce((s,x)=>s+x.score,0)/a.length):null;
    const startScore=average(initial),endScore=average(recent);
    const comparable=span>=14*day&&initial.length>=5&&recent.length>=5;
    const change=comparable&&startScore!==null&&endScore!==null?endScore-startScore:null;
    return {companyId,first,last,activeDays,calls:list.length,startScore,endScore,initialCalls:initial.length,recentCalls:recent.length,change,
      candidate:span>=29*day&&list.length>=30&&comparable&&change!==null&&change>=10};
  });
}

const ANALYTICS_EVENTS = new Set(["registration", "first_call_uploaded", "first_report", "demo_booked", "payment"]);
export type AnalyticsEvent = typeof ANALYTICS_EVENTS extends Set<infer T> ? T : never;
export function recordAnalyticsEvent(user: User | null, event: string, utm?: Record<string, unknown>, companyId?: number): boolean {
  if (!ANALYTICS_EVENTS.has(event)) return false;
  const cid = companyId ?? user?.company_id;
  const scope = user ? `u:${user.id}` : cid ? `c:${cid}` : null;
  if (!scope) return false;
  const clean = (key: string) => typeof utm?.[key] === "string" ? String(utm[key]).replace(/[^\w .:/-]/g, "").slice(0, 160) || null : null;
  const r = db.prepare(`INSERT OR IGNORE INTO analytics_events
    (scope,event,created,utm_source,utm_medium,utm_campaign,utm_content,utm_term) VALUES (?,?,?,?,?,?,?,?)`)
    .run(scope, event, now(), clean("utm_source"), clean("utm_medium"), clean("utm_campaign"), clean("utm_content"), clean("utm_term"));
  return Number(r.changes) > 0;
}

export function adminData() {
  const companies = db.prepare(`
    SELECT c.id, c.name, c.created, c.blocked,
      c.plan, c.plan_until,
      (SELECT email FROM users WHERE company_id = c.id AND role = 'owner' ORDER BY id LIMIT 1) as owner_email,
      (SELECT COUNT(*) FROM users WHERE company_id = c.id) as users,
      (SELECT COUNT(*) FROM calls WHERE company_id = c.id) as calls,
      (SELECT COUNT(*) FROM calls WHERE company_id = c.id AND status='done') as done
    FROM companies c ORDER BY c.created DESC
  `).all() as { id:number; name:string; created:number; blocked:number; plan:string|null; plan_until:number|null; owner_email:string|null; users:number; calls:number; done:number }[];
  const companiesWithUsage = companies.map((c) => {
    const current = companyPlan(c.id), q = quota(c.id);
    return {
      id: c.id, name: c.name, created: c.created, blocked: c.blocked === 1, owner_email: c.owner_email,
      users: Number(c.users), calls: Number(c.calls), done: Number(c.done),
      hasUploadedCalls: Number(c.calls) > 0,
      plan: current.plan?.name ?? "Пробный",
      amount: current.plan?.price ?? 0,
      minutesLimit: q.limit,
      minutesUsed: q.used,
      minutesLeft: Math.max(0, q.left),
      periodUntil: current.until,
    };
  });
  const leads = listLeads();
  const totalCalls = Number((db.prepare("SELECT COUNT(*) as n FROM calls").get() as { n: number }).n);
  const totalUsers = Number((db.prepare("SELECT COUNT(*) as n FROM users").get() as { n: number }).n);
  return { companies: companiesWithUsage, leads, totalCalls, totalUsers };
}
