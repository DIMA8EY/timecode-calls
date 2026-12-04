import crypto from "node:crypto";
import { db, partnerDashboardFor } from "./store.js";
import { completeWithLimit, llmName, type Msg } from "./llm.js";
import {
  CONTENT_VERSION, policy, modules, knowledge, studyQuestions, examQuestions, assignments, scenarios,
  examCases, assignmentPrompt, trainerPrompt, examinerPrompt, getLesson, getAssignment,
  getScenario, getExamCase, courseForClient, studyQuizForClient, examSnapshot,
  serializeStudyResult, serializeExamResult, commissionExample, scoreLead, assignmentPublic,
  trainerPublic, examCasePublic, checkLessonChoice, type Question, type Option, type Assignment, type Scenario,
} from "./academy-content.js";

export const ACADEMY_CONSENT_VERSION = "academy-processing-1.0";
const PASS_SCORE = policy.certification.pass_score;
const now = () => Date.now();
const id = () => crypto.randomUUID();
const json = (value: unknown) => JSON.stringify(value);
const parse = <T>(value: string | null | undefined, fallback: T): T => { try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; } };

export class AcademyError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function activePartner(partnerId: number) {
  const dashboard = partnerDashboardFor(partnerId);
  if (!dashboard) throw new AcademyError("Кабинет партнёра недоступен", 401);
  db.prepare("INSERT OR IGNORE INTO academy_partner_state(partner_id,content_version,created,updated) VALUES(?,?,?,?)").run(partnerId, CONTENT_VERSION, now(), now());
  return dashboard;
}

function event(partnerId: number, name: string, details: Record<string, unknown> = {}) {
  db.prepare("INSERT INTO academy_events(partner_id,event,created,details_json) VALUES(?,?,?,?)").run(partnerId, name, now(), json(details));
}

function latestResult(table: string, partnerId: number, itemId: string) {
  if (!/^(academy_assignment_attempts|academy_trainer_results)$/.test(table)) throw new Error("Unsafe table name");
  return db.prepare(`SELECT score,status,critical_errors_json,criteria_json,model,created FROM ${table} WHERE partner_id=? AND ${table === "academy_assignment_attempts" ? "assignment_id" : "scenario_id"}=? ORDER BY created DESC,id DESC LIMIT 1`).get(partnerId, itemId) as { score: number; status: string; critical_errors_json: string; criteria_json: string; model: string; created: number } | undefined;
}

function moduleRequirements(partnerId: number) {
  const completedLessons = new Set((db.prepare("SELECT lesson_id FROM academy_lessons WHERE partner_id=?").all(partnerId) as { lesson_id: string }[]).map((r) => r.lesson_id));
  const quizRows = db.prepare("SELECT module_id,score,passed,created FROM academy_quiz_attempts WHERE partner_id=? AND completed_at IS NOT NULL ORDER BY created DESC").all(partnerId) as { module_id: string; score: number; passed: number; created: number }[];
  const quizByModule = new Map<string, { score: number; passed: boolean }>();
  for (const q of quizRows) if (!quizByModule.has(q.module_id)) quizByModule.set(q.module_id, { score: q.score, passed: q.passed === 1 });
  return modules.map((m) => {
    const lessonDone = m.lessons.filter((l) => completedLessons.has(l.id)).length;
    const moduleAssignments = assignments.filter((a) => a.module_id === m.id);
    const assignmentStates = moduleAssignments.map((a) => latestResult("academy_assignment_attempts", partnerId, a.id));
    const assignmentsPassed = moduleAssignments.length === 0 || assignmentStates.every((a) => a?.status === "passed" && a.score >= PASS_SCORE);
    const requiredScenarioId = m.id === "m01" ? "s01" : m.id === "m04" ? "s04" : null;
    const requiredScenario = requiredScenarioId ? latestResult("academy_trainer_results", partnerId, requiredScenarioId) : undefined;
    const trainerPassed = !requiredScenarioId || (requiredScenario?.status === "passed" && requiredScenario.score >= PASS_SCORE);
    const quiz = quizByModule.get(m.id);
    const quizPassed = m.id === "m07" || (quiz?.passed === true && quiz.score >= PASS_SCORE);
    const done = lessonDone === m.lessons.length && assignmentsPassed && trainerPassed && quizPassed;
    return { id: m.id, title: m.title, target_minutes: m.target_minutes, lessonsCompleted: lessonDone, lessonsTotal: m.lessons.length, quizScore: quiz?.score ?? null, quizPassed, assignmentPassed: assignmentsPassed, requiredTrainerPassed: trainerPassed, completed: done, state: done ? "completed" : lessonDone ? "in_progress" : "not_started" };
  });
}

function award(partnerId: number, code: string, details: Record<string, unknown> = {}) {
  const result = db.prepare("INSERT OR IGNORE INTO academy_achievements(partner_id,code,earned_at,details_json) VALUES(?,?,?,?)").run(partnerId, code, now(), json(details));
  if (Number(result.changes)) event(partnerId, "achievement_earned", { code });
}

function refreshAchievements(partnerId: number) {
  const statuses = moduleRequirements(partnerId);
  const moduleCodes: Record<string, string> = { m01: "product_expert", m02: "client_hunter", m03: "lead_generator", m04: "first_contact", m05: "negotiator", m06: "deal_connector" };
  for (const s of statuses) if (s.completed && moduleCodes[s.id]) award(partnerId, moduleCodes[s.id]!);
  const paidClients = Number((db.prepare("SELECT COUNT(DISTINCT company_id) AS n FROM partner_commissions WHERE partner_id=? AND status<>'reversed'").get(partnerId) as { n: number }).n);
  if (paidClients >= 1) award(partnerId, "first_sale", { uniquePaidClients: paidClients });
  if (paidClients >= 10) award(partnerId, "sales_pro", { uniquePaidClients: paidClients });
  if (paidClients >= 50) award(partnerId, "elite_partner", { uniquePaidClients: paidClients });
  if (paidClients >= 100) award(partnerId, "legend", { uniquePaidClients: paidClients });
  if (db.prepare("SELECT 1 FROM academy_certificates WHERE partner_id=? LIMIT 1").get(partnerId)) award(partnerId, "certified_partner");
}

export function academyOverview(partnerId: number) {
  const dashboard = activePartner(partnerId);
  refreshAchievements(partnerId);
  const state = db.prepare("SELECT consent_version,consent_at,content_version,latest_lesson_id,updated FROM academy_partner_state WHERE partner_id=?").get(partnerId) as { consent_version: string | null; consent_at: number | null; content_version: string; latest_lesson_id: string | null; updated: number };
  const completedLessonIds = (db.prepare("SELECT lesson_id FROM academy_lessons WHERE partner_id=? ORDER BY completed_at").all(partnerId) as { lesson_id: string }[]).map((r) => r.lesson_id);
  const lessonCount = Number((db.prepare("SELECT COUNT(*) AS n FROM academy_lessons WHERE partner_id=?").get(partnerId) as { n: number }).n);
  const moduleStatus = moduleRequirements(partnerId);
  const certificate = db.prepare("SELECT id,score,content_version,issued_at,public_opt_in_at,revoked_at FROM academy_certificates WHERE partner_id=? ORDER BY issued_at DESC LIMIT 1").get(partnerId) as { id: string; score: number; content_version: string; issued_at: number; public_opt_in_at: number | null; revoked_at: number | null } | undefined;
  const recent = db.prepare("SELECT event,created FROM academy_events WHERE partner_id=? ORDER BY created DESC,id DESC LIMIT 1").get(partnerId) as { event: string; created: number } | undefined;
  const unlocked = new Set((db.prepare("SELECT code FROM academy_achievements WHERE partner_id=?").all(partnerId) as { code: string }[]).map((a) => a.code));
  const achievementDefs = (knowledge.achievements as { code: string; title: string; criteria: string; icon: string }[]).map((a) => ({ ...a, earned: unlocked.has(a.code), earnedAt: unlocked.has(a.code) ? (db.prepare("SELECT earned_at FROM academy_achievements WHERE partner_id=? AND code=?").get(partnerId, a.code) as { earned_at: number } | undefined)?.earned_at ?? null : null }));
  const allCoreComplete = moduleStatus.filter((m) => m.id !== "m07").every((m) => m.completed);
  return {
    version: CONTENT_VERSION,
    voluntary: true,
    commercialAccessDependsOnAcademy: false,
    progress: { completedLessons: lessonCount, totalLessons: 30, percent: Math.round(lessonCount * 100 / 30), modulesCompleted: moduleStatus.filter((m) => m.completed).length, totalModules: 7 },
    modules: moduleStatus,
    completedLessonIds,
    latestLessonId: state.latest_lesson_id,
    latestActivity: recent?.created ?? state.updated,
    consent: { version: state.consent_version, acceptedAt: state.consent_at },
    certification: { eligibleToCertify: allCoreComplete, enabled: process.env.ACADEMY_CERTIFICATION_ENABLED === "1", passScore: PASS_SCORE, attemptsUnlimited: true, hardTimeLimit: false, certificate: certificate ? { id: certificate.id, score: certificate.score, version: certificate.content_version, issuedAt: certificate.issued_at, public: Boolean(certificate.public_opt_in_at && !certificate.revoked_at), revoked: Boolean(certificate.revoked_at) } : null },
    achievements: achievementDefs,
    commercial: { partnerName: dashboard.partner.name, referralCode: dashboard.partner.code },
    limitations: { firstQualifiedLeadAchievement: "not_trackable_in_current_partner_lead_flow" },
  };
}

export function academyContent() { return { course: courseForClient(), knowledge }; }
export function academyLessonContent(lessonId: string) { const lesson = getLesson(lessonId); return lesson ? { version: CONTENT_VERSION, lesson } : null; }

export function acceptAcademyNotice(partnerId: number, version: unknown, accepted: unknown) {
  activePartner(partnerId);
  if (version !== ACADEMY_CONSENT_VERSION || accepted !== true) throw new AcademyError("Подтвердите ознакомление с правилами учебных сессий");
  db.prepare("UPDATE academy_partner_state SET consent_version=?,consent_at=?,updated=? WHERE partner_id=?").run(ACADEMY_CONSENT_VERSION, now(), now(), partnerId);
  event(partnerId, "academy_notice_accepted", { version: ACADEMY_CONSENT_VERSION });
  return { accepted: true, version: ACADEMY_CONSENT_VERSION };
}

export function completeLesson(partnerId: number, lessonId: string) {
  activePartner(partnerId);
  const lesson = getLesson(lessonId);
  if (!lesson) throw new AcademyError("Урок не найден", 404);
  if (lessonId.startsWith("m07")) throw new AcademyError("Итоговый модуль завершается только после экзамена", 409);
  const interaction = lesson.interaction || {};
  const requiredAssignments = Array.isArray(interaction.assignment_ids) ? interaction.assignment_ids as string[] : [];
  for (const assignmentId of requiredAssignments) {
    const result = latestResult("academy_assignment_attempts", partnerId, assignmentId);
    if (result?.status !== "passed" || result.score < PASS_SCORE) throw new AcademyError("Сначала выполните и сдайте задание этого урока", 409);
  }
  const requiredScenarios = (Array.isArray(interaction.scenario_ids) ? interaction.scenario_ids as string[] : []).filter((id) => id === "s01" || id === "s04");
  for (const scenarioId of requiredScenarios) {
    const result = latestResult("academy_trainer_results", partnerId, scenarioId);
    if (result?.status !== "passed" || result.score < PASS_SCORE) throw new AcademyError("Сначала пройдите обязательную учебную симуляцию", 409);
  }
  const stamp = now();
  db.prepare("INSERT OR IGNORE INTO academy_lessons(partner_id,lesson_id,completed_at) VALUES(?,?,?)").run(partnerId, lesson.id, stamp);
  db.prepare("UPDATE academy_partner_state SET latest_lesson_id=?,updated=? WHERE partner_id=?").run(lesson.id, stamp, partnerId);
  event(partnerId, "lesson_completed", { lessonId: lesson.id });
  refreshAchievements(partnerId);
  return academyOverview(partnerId);
}

export function checkInlineQuiz(partnerId: number, lessonId: string, selected: unknown) {
  activePartner(partnerId);
  let result;
  try { result = checkLessonChoice(lessonId, selected); }
  catch (e) { throw new AcademyError(e instanceof Error ? e.message : "Неверный ответ"); }
  if (!result) throw new AcademyError("Интерактивный вопрос не найден", 404);
  event(partnerId, "lesson_interaction_checked", { lessonId, correct: result.correct });
  return result;
}

export function startStudyQuiz(partnerId: number, moduleId: string) {
  activePartner(partnerId);
  const snapshot = studyQuizForClient(moduleId);
  if (!snapshot) throw new AcademyError("Модуль или тест не найден", 404);
  const attemptId = id(), stamp = now();
  db.prepare("INSERT INTO academy_quiz_attempts(id,partner_id,module_id,content_version,question_snapshot_json,created) VALUES(?,?,?,?,?,?)").run(attemptId, partnerId, moduleId, CONTENT_VERSION, json(snapshot), stamp);
  event(partnerId, "study_quiz_started", { moduleId });
  return { attemptId, moduleId, version: CONTENT_VERSION, questions: snapshot };
}

export function submitStudyQuiz(partnerId: number, attemptId: string, answers: unknown) {
  activePartner(partnerId);
  const attempt = db.prepare("SELECT module_id,question_snapshot_json,score,passed,result_json,completed_at FROM academy_quiz_attempts WHERE id=? AND partner_id=?").get(attemptId, partnerId) as { module_id: string; question_snapshot_json: string; score: number | null; passed: number | null; result_json: string | null; completed_at: number | null } | undefined;
  if (!attempt) throw new AcademyError("Попытка не найдена", 404);
  if (attempt.completed_at) return { ...parse(attempt.result_json, {}), score: attempt.score, passed: attempt.passed === 1, repeated: true };
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new AcademyError("Ответы теста имеют неверный формат");
  const snapshot = parse<{ id: string }[]>(attempt.question_snapshot_json, []);
  const ids = snapshot.map((q) => q.id);
  let result;
  try { result = serializeStudyResult(ids, answers as Record<string, unknown>); }
  catch (e) { throw new AcademyError(e instanceof Error ? e.message : "Неверные ответы"); }
  const passed = result.score >= PASS_SCORE;
  const details = { correct: result.correct, count: result.count, score: result.score, details: result.details };
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed = db.prepare("UPDATE academy_quiz_attempts SET completed_at=?,score=?,passed=?,result_json=? WHERE id=? AND partner_id=? AND completed_at IS NULL").run(now(), result.score, passed ? 1 : 0, json(details), attemptId, partnerId);
    if (!Number(changed.changes)) { db.exec("ROLLBACK"); throw new AcademyError("Попытка уже обработана", 409); }
    event(partnerId, "study_quiz_submitted", { moduleId: attempt.module_id, score: result.score, passed });
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ } throw e; }
  refreshAchievements(partnerId);
  return { ...details, passed, review: result.details.map((item) => { const q = studyQuestions.find((x) => x.id === item.id)!; return { ...item, question: q.question, options: q.options }; }) };
}

export function moduleQuizResult(partnerId: number, moduleId: string) {
  activePartner(partnerId);
  const row = db.prepare("SELECT score,passed,created FROM academy_quiz_attempts WHERE partner_id=? AND module_id=? AND completed_at IS NOT NULL ORDER BY created DESC LIMIT 1").get(partnerId, moduleId) as { score: number; passed: number; created: number } | undefined;
  return row ? { score: row.score, passed: row.passed === 1, created: row.created } : null;
}

export function calculatorExamples() {
  return [20, 25, 30].map((rate) => ({ ...commissionExample([30000], rate), threePayments: commissionExample([30000, 30000, 30000], rate) }));
}

export function calculateCommission(amounts: unknown, rate: unknown) {
  if (!Array.isArray(amounts) || typeof rate !== "number") throw new AcademyError("Передайте суммы оплат и ставку");
  try { return commissionExample(amounts as number[], rate); }
  catch (e) { throw new AcademyError(e instanceof Error ? e.message : "Неверный расчёт"); }
}

export function calculateLeadScore(signals: unknown) {
  if (!signals || typeof signals !== "object" || Array.isArray(signals)) throw new AcademyError("Выберите известные признаки компании");
  return scoreLead(signals as Record<string, unknown>);
}

export function academyAdminOverview() {
  const partnerIds = (db.prepare("SELECT partner_id FROM academy_partner_state ORDER BY partner_id").all() as { partner_id: number }[]).map((row) => row.partner_id);
  return {
    version: CONTENT_VERSION,
    totals: {
      partners: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_partner_state").get() as { n: number }).n),
      lessonCompletions: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_lessons").get() as { n: number }).n),
      quizAttempts: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_quiz_attempts").get() as { n: number }).n),
      assignmentAttempts: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_assignment_attempts").get() as { n: number }).n),
      trainerResults: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_trainer_results").get() as { n: number }).n),
      examAttempts: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_exam_attempts").get() as { n: number }).n),
      certificates: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_certificates").get() as { n: number }).n),
      aiRetries: Number((db.prepare("SELECT COUNT(*) AS n FROM academy_exam_attempts WHERE status='needs_retry'").get() as { n: number }).n),
    },
    modules: modules.map((m) => ({ id: m.id, title: m.title, completions: partnerIds.filter((partnerId) => moduleRequirements(partnerId).find((status) => status.id === m.id)?.completed).length })),
    certificationEnabled: process.env.ACADEMY_CERTIFICATION_ENABLED === "1",
    latestEvents: (db.prepare("SELECT event,created,details_json FROM academy_events ORDER BY created DESC,id DESC LIMIT 50").all() as { event: string; created: number; details_json: string }[]).map((e) => ({ event: e.event, created: e.created, details: parse(e.details_json, {}) })),
  };
}

export function publicAssignment(id: string) { return assignmentPublic(id); }
export function publicTrainerScenarios(id?: string) { return trainerPublic(id); }
export function publicExamCase(id: string) { return examCasePublic(id); }

