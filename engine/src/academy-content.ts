import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../academy-content");
const readJson = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(ROOT, "content", name), "utf8")) as T;

export type Option = { id: string; text: string };
export type Question = { id: string; module_id: string; type: string; question: string; options: Option[]; correct_option_id: string; explanation: string };
export type Lesson = { id: string; title: string; target_minutes: number; body: string; interaction: Record<string, unknown> | null };
export type Module = { id: string; title: string; target_minutes: number; achievement: string; goal: string; lessons: Lesson[] };
export type Assignment = { id: string; module_id: string; task: string; criteria: { name: string; max_points: number }[]; reference?: string; target_score: number; critical_errors_block_completion: boolean };
export type Scenario = { id: string; title: string; role: string; context: string; opening: string; reactions: string[]; task: string; strong_answer: string; typical_error: string; criteria: string[]; fictional: boolean; mode: string };
export type ExamCase = { id: string; title: string; role: string; company: string; context: string; objection: string; reference: string; tasks: string[]; fictional: boolean };

export const policy = JSON.parse(fs.readFileSync(path.join(ROOT, "policy.json"), "utf8")) as {
  version: string;
  course: { voluntary: boolean; commercial_access_depends_on_academy: boolean; target_minutes: number };
  certification: { pass_score: number; theory_weight: number; practice_weight: number; theory_question_count: number; theory_points_per_question: number; practice_criteria_count: number; practice_points_per_criterion: number; attempts_unlimited: boolean; hard_time_limit: boolean };
  commission: {
    direct_rates: number[];
    inviter_rates_by_direct_rate: Record<string, number>;
    recurring: boolean;
    fixed_12_month_limit: boolean;
    payout_working_days: number;
    payout_clock_start: string;
    tier_thresholds: { "25_percent_after_rub": number; "30_percent_after_rub": number; threshold_payment_uses_previous_rate: boolean };
    partner_eligibility: string;
  };
  offer: { trial_minutes: number; example_tariff_rub: number; example_tariff_minutes: number; verify_before_publication: boolean };
};
const coursePackage = readJson<{ version: string; language: string; modules: Module[] }>("course.json");
export const modules = coursePackage.modules;
export const knowledge = readJson<Record<string, unknown>>("knowledge.json");
export const studyQuestions = readJson<Question[]>("questions.json");
export const examQuestions = readJson<Question[]>("exam_questions.json");
export const assignments = readJson<Assignment[]>("assignments.json");
export const scenarios = readJson<Scenario[]>("trainer.json");
export const examCases = readJson<ExamCase[]>("exam_cases.json");
export const evaluationFixtures = readJson<Record<string, unknown>[]>("evaluation_fixtures.json");
export const trainerPrompt = fs.readFileSync(path.join(ROOT, "prompts", "TRAINER.md"), "utf8");
export const assignmentPrompt = fs.readFileSync(path.join(ROOT, "prompts", "ASSIGNMENT_GRADER.md"), "utf8");
export const examinerPrompt = fs.readFileSync(path.join(ROOT, "prompts", "EXAMINER.md"), "utf8");
export const examSchema = JSON.parse(fs.readFileSync(path.join(ROOT, "prompts", "EXAM_SCHEMA.json"), "utf8")) as Record<string, unknown>;
export const CONTENT_VERSION = String(policy.version);

function uniqueIds<T extends { id?: string; code?: string }>(items: T[], name: string): void {
  const ids = items.map((item) => item.id ?? item.code ?? "");
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) throw new Error(`Timecode Academy: invalid identifiers in ${name}`);
}

export function validateAcademyContent(): void {
  const flatLessons = modules.flatMap((m) => m.lessons);
  const achievements = Array.isArray(knowledge.achievements) ? knowledge.achievements as { code: string }[] : [];
  uniqueIds(modules, "modules");
  uniqueIds(flatLessons, "lessons");
  uniqueIds(studyQuestions, "study questions");
  uniqueIds(examQuestions, "exam questions");
  uniqueIds(assignments, "assignments");
  uniqueIds(scenarios, "trainer scenarios");
  uniqueIds(examCases, "exam cases");
  uniqueIds(achievements, "achievements");
  if (modules.length !== 7 || flatLessons.length !== 30 || studyQuestions.length !== 60 || examQuestions.length !== 24 || scenarios.length !== 20 || examCases.length !== 6 || assignments.length !== 6 || evaluationFixtures.length !== 8 || achievements.length !== 12) {
    throw new Error("Timecode Academy: approved package counts do not match the versioned content");
  }
  const moduleIds = new Set(modules.map((m) => m.id));
  const lessonIds = new Set(flatLessons.map((l) => l.id));
  if (flatLessons.some((l) => !l.title.trim() || !l.body.trim()) || studyQuestions.some((q) => !q.question.trim() || q.options.length < 2 || !q.options.some((o) => o.id === q.correct_option_id))) throw new Error("Timecode Academy: incomplete lesson or quiz item");
  if (studyQuestions.some((q) => !moduleIds.has(q.module_id)) || examQuestions.some((q) => !moduleIds.has(q.module_id))) throw new Error("Timecode Academy: question references an unknown module");
  if (assignments.some((a) => !moduleIds.has(a.module_id) || a.criteria.length === 0 || !a.task.trim())) throw new Error("Timecode Academy: invalid assignment reference");
  for (const module of modules) for (const lesson of module.lessons) {
    const interaction = lesson.interaction || {};
    for (const key of ["assignment_ids", "scenario_ids", "script_ids", "objection_ids"]) {
      const ids = interaction[key];
      if (Array.isArray(ids) && ids.some((id) => typeof id !== "string")) throw new Error(`Timecode Academy: invalid ${key} reference in ${lesson.id}`);
    }
  }
  if (policy.course.voluntary !== true || policy.course.commercial_access_depends_on_academy !== false) throw new Error("Timecode Academy: commercial access must remain independent");
}
validateAcademyContent();

const questionMap = (items: Question[]) => new Map(items.map((q) => [q.id, q]));
const studyMap = questionMap(studyQuestions);
const examMap = questionMap(examQuestions);
const lessonMap = new Map(modules.flatMap((m) => m.lessons).map((l) => [l.id, l]));
const assignmentMap = new Map(assignments.map((a) => [a.id, a]));
const scenarioMap = new Map(scenarios.map((s) => [s.id, s]));
const caseMap = new Map(examCases.map((c) => [c.id, c]));

export const getLesson = (id: string) => lessonMap.get(id);
export const getAssignment = (id: string) => assignmentMap.get(id);
export const getScenario = (id: string) => scenarioMap.get(id);
export const getExamCase = (id: string) => caseMap.get(id);

const privateAnswerKeys = new Set(["correct_index", "correct_option_id", "correct_answer", "answer_key", "explanation", "feedback", "is_correct"]);
function sanitizeInteraction(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeInteraction);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !privateAnswerKeys.has(key))
    .map(([key, child]) => [key, sanitizeInteraction(child)]));
}

export function checkLessonChoice(lessonId: string, selected: unknown) {
  const lesson = lessonMap.get(lessonId);
  if (!lesson || !lesson.interaction) return null;
  const promptValue: unknown = lesson.interaction.type === "single_select" ? lesson.interaction : lesson.interaction.situation;
  if (!promptValue || typeof promptValue !== "object") return null;
  const prompt = promptValue as Record<string, unknown>;
  const correct = prompt.correct_index;
  const options = prompt.options;
  if (typeof selected !== "number" || !Number.isInteger(selected) || !Array.isArray(options) || selected < 0 || selected >= options.length || typeof correct !== "number") throw new Error("Выберите один из вариантов ответа");
  return { correct: selected === correct, feedback: String(prompt.feedback || "Сверь ответ с материалом урока."), selectedIndex: selected };
}

function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function questionView(q: Question, key: "id" | "exam_id" = "id") {
  const options = shuffled(q.options).map((o) => ({ id: o.id, text: o.text }));
  return { [key]: q.id, module_id: q.module_id, type: q.type, question: q.question, options };
}

export function courseForClient() {
  return {
    version: CONTENT_VERSION,
    modules: modules.map((m) => ({
      id: m.id, title: m.title, target_minutes: m.target_minutes, achievement: m.achievement, goal: m.goal,
      lessons: m.lessons.map((l) => {
        // У некоторых учебных кейсов варианты ответа вложены глубже самого интерактива.
        const interaction = sanitizeInteraction(l.interaction || {});
        return { id: l.id, title: l.title, target_minutes: l.target_minutes, body: l.body, interaction };
      }),
    })),
  };
}

export function studyQuizForClient(moduleId: string) {
  if (!modules.some((m) => m.id === moduleId)) return null;
  const questions = studyQuestions.filter((q) => q.module_id === moduleId);
  if (questions.length !== 10) return null;
  return shuffled(questions).map((q) => questionView(q));
}

export function examSnapshot() {
  const quota: Record<string, number> = { m01: 2, m02: 2, m03: 1, m04: 2, m05: 1, m06: 2 };
  const selected = Object.entries(quota).flatMap(([moduleId, count]) => shuffled(examQuestions.filter((q) => q.module_id === moduleId)).slice(0, count));
  return shuffled(selected).map((q) => questionView(q, "exam_id"));
}

export function examKeysForIds(ids: string[]) {
  return ids.map((id) => examMap.get(id));
}

export function scoreQuestions(snapshot: { id: string; module_id: string; type: string; question: string; options: Option[] }[], answers: Record<string, unknown>) {
  if (Object.keys(answers).length !== snapshot.length || snapshot.some((q) => typeof answers[q.id] !== "string" || !q.options.some((o) => o.id === answers[q.id]))) throw new Error("Заполните все ответы текущей попытки");
  const details = snapshot.map((q) => {
    const source = studyMap.get(q.id) ?? examMap.get(q.id);
    if (!source) throw new Error("Неизвестный вопрос текущей попытки");
    return { id: q.id, correct: source.correct_option_id === answers[q.id], correct_option_id: source.correct_option_id, explanation: source.explanation };
  });
  const correct = details.filter((x) => x.correct).length;
  return { correct, count: details.length, score: Math.round(correct * 100 / details.length), details };
}

export function commissionExample(paymentAmounts: number[], directRate: number) {
  if (!Array.isArray(paymentAmounts) || !paymentAmounts.length || paymentAmounts.length > 120 || !policy.commission.direct_rates.includes(directRate) || paymentAmounts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 100_000_000)) throw new Error("Проверь сумму и действующую ставку");
  const inviterRate = policy.commission.inviter_rates_by_direct_rate[String(directRate)];
  if (inviterRate == null) throw new Error("Для ставки не найден дополнительный процент");
  const payments = paymentAmounts.reduce((a, b) => a + b, 0);
  return { payments, directRate, direct: Math.floor(payments * directRate / 100), inviterRate, inviter: Math.floor(payments * inviterRate / 100), total: Math.floor(payments * directRate / 100) + Math.floor(payments * inviterRate / 100), currency: "RUB" };
}

export function scoreLead(signals: Record<string, unknown>) {
  const weights = { sales_team: 20, regular_calls: 25, recordings: 25, responsible_manager: 15, quality_control_need: 15 } as const;
  const known: string[] = [], unknown: string[] = [];
  let score = 0;
  for (const [field, weight] of Object.entries(weights)) {
    if (signals[field] === true) { score += weight; known.push(field); }
    else if (signals[field] === false) known.push(field);
    else unknown.push(field);
  }
  return { score, known, unknown, priority: score >= 75 ? "Высокий приоритет" : score >= 50 ? "Уточнить" : "Низкий приоритет по имеющимся данным", note: "Это учебная эвристика, а не подтверждение потребности или готовности купить." };
}

export function serializeStudyResult(questionIds: string[], answers: Record<string, unknown>) {
  const snapshot = questionIds.map((id) => studyMap.get(id)).filter((q): q is Question => !!q).map((q) => ({ id: q.id, module_id: q.module_id, type: q.type, question: q.question, options: q.options }));
  return scoreQuestions(snapshot, answers);
}

export function serializeExamResult(questionIds: string[], answers: Record<string, unknown>) {
  const snapshot = questionIds.map((id) => examMap.get(id)).filter((q): q is Question => !!q).map((q) => ({ id: q.id, module_id: q.module_id, type: q.type, question: q.question, options: q.options }));
  return scoreQuestions(snapshot, answers);
}

export function assignmentPublic(id: string) {
  const a = assignmentMap.get(id);
  if (!a) return null;
  return { id: a.id, module_id: a.module_id, task: a.task, criteria: a.criteria, target_score: a.target_score };
}

export function trainerPublic(id?: string) {
  const items = id ? [scenarioMap.get(id)].filter((s): s is Scenario => !!s) : scenarios;
  return items.map(({ id, title, role, context, opening, task, fictional, mode }) => ({ id, title, role, context, opening, task, fictional, mode }));
}

export function examCasePublic(id: string) {
  const c = caseMap.get(id);
  if (!c) return null;
  return { id: c.id, title: c.title, role: c.role, company: c.company, context: c.context, objection: c.objection, tasks: c.tasks, fictional: c.fictional };
}

