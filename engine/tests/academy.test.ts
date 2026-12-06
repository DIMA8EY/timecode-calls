import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTENT_VERSION, assignments, commissionExample, courseForClient, examQuestions, examSnapshot,
  modules, policy, scoreLead, scenarios, serializeStudyResult, studyQuestions, studyQuizForClient,
  trainerPublic, validateAcademyContent,
} from "../src/academy-content.js";

const mockLlm = vi.hoisted(() => ({ response: "", calls: 0 }));
vi.mock("../src/llm.js", () => ({
  llmName: () => "test-yandexgpt",
  completeWithLimit: async () => { mockLlm.calls++; return mockLlm.response; },
  completeStructuredJson: async () => { mockLlm.calls++; return mockLlm.response; },
}));

let tempDir = "";
let store: typeof import("../src/store.js");
let academy: typeof import("../src/academy.js");
let assessment: typeof import("../src/academy-assessment.js");
let certificates: typeof import("../src/academy-certificate.js");
let scoreExamPoints: typeof import("../src/academy-assessment.js")["scoreExamPoints"];
let isExamPassingScore: typeof import("../src/academy-assessment.js")["isExamPassingScore"];

function makePartner(label: string) {
  const stamp = Date.now();
  const email = `academy-${label}@example.test`;
  const app = store.db.prepare(`INSERT INTO partner_applications
    (created,name,email,telegram,company,partner_type,note,agreement_version,agreement_at,status)
    VALUES(?,?,?,?,?,?,'', '6.0',?,'active')`).run(stamp, `Учебный партнёр ${label}`, email, `@academy_${label}`, null, "ИП", stamp);
  const applicationId = Number(app.lastInsertRowid);
  const partner = store.db.prepare("INSERT INTO partners(application_id,created,code,status) VALUES(?,?,?,'active')")
    .run(applicationId, stamp, `academy-${label}`);
  return Number(partner.lastInsertRowid);
}

function examPractice() {
  return {
    company_fit: "В компании 10 менеджеров, регулярные звонки и записи есть.",
    decision_maker: "Сначала обращусь к руководителю отдела продаж — РОП.",
    first_contact: "Я партнёр Timecode, по вашему запросу уточню, как устроена проверка качества.",
    objection_response: "Понимаю сомнение. Не буду обещать рост; при интересе согласую знакомство с основателем.",
  };
}

function validExamAssessment() {
  const quote = "«10 менеджеров, регулярные звонки и записи есть»";
  const checks = ["company_fit", "decision_maker", "facts_vs_hypotheses", "identity_and_purpose", "personalization", "relevant_value", "understood_objection", "correct_response", "respects_boundaries", "appropriate_next_step", "handoff_or_exit", "factual_accuracy"];
  return JSON.stringify({ status: "evaluated", checks: Object.fromEntries(checks.map((key) => [key, true])), evidence: Object.fromEntries(checks.map((key) => [key, quote])), critical_errors: [], strengths: [], mistakes: [], recommendations: [], improved_answer: "" });
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-academy-"));
  process.env.DATA_DIR = tempDir;
  process.env.SKIP_DOTENV = "1";
  process.env.NO_LISTEN = "1";
  process.env.ACADEMY_CERTIFICATION_ENABLED = "0";
  delete process.env.YANDEX_GPT_KEY;
  delete process.env.YANDEX_GPT_API_KEY;
  [store, academy, assessment, certificates] = await Promise.all([
    import("../src/store.js"), import("../src/academy.js"), import("../src/academy-assessment.js"), import("../src/academy-certificate.js"),
  ]);
  scoreExamPoints = assessment.scoreExamPoints;
  isExamPassingScore = assessment.isExamPassingScore;
});

afterAll(() => { try { store?.db.close(); } catch { /* already closed */ } if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true }); });

describe("Timecode Academy v1.0 approved content", () => {
  it("loads all approved content and preserves voluntary commercial access", () => {
    expect(() => validateAcademyContent()).not.toThrow();
    expect(CONTENT_VERSION).toBe("1.0.0");
    expect(modules).toHaveLength(7);
    expect(modules.flatMap((m) => m.lessons)).toHaveLength(30);
    expect(studyQuestions).toHaveLength(60);
    expect(examQuestions).toHaveLength(24);
    expect(assignments).toHaveLength(6);
    expect(trainerPublic()).toHaveLength(20);
    expect(policy.course.voluntary).toBe(true);
    expect(policy.course.commercial_access_depends_on_academy).toBe(false);
      expect(policy.commission).toMatchObject({ payout_working_days: 5, tier_thresholds: { "25_percent_after_rub": 29990, "30_percent_after_rub": 59870, threshold_payment_uses_previous_rate: true } });
    expect(policy.commission.partner_eligibility).toContain("ИП и российские ООО");
    expect(policy.offer.example_tariff_rub).toBe(29990);
    expect(modules.find((m) => m.id === "m07")!.lessons[1]!.body).toContain("временно закрыта до пилотной проверки");
  });

  it("does not expose inline, quiz, or exam answer keys to the browser", () => {
    const course = courseForClient();
    expect(JSON.stringify(course)).not.toContain("correct_index");
    expect(JSON.stringify(course)).not.toContain("correct_option_id");
    for (const module of modules.filter((m) => m.id !== "m07")) {
      const quiz = studyQuizForClient(module.id)!;
      expect(quiz).toHaveLength(10);
      expect(quiz.every((q) => !("correct_option_id" in q) && !("explanation" in q))).toBe(true);
    }
    const exam = examSnapshot();
    expect(exam).toHaveLength(10);
    expect(new Set(exam.map((q) => q.exam_id)).size).toBe(10);
    expect(exam.map((q) => q.module_id).sort()).toEqual(["m01", "m01", "m02", "m02", "m03", "m04", "m04", "m05", "m06", "m06"].sort());
    expect(JSON.stringify(exam)).not.toContain("correct_option_id");
    expect(JSON.stringify(exam)).not.toContain("explanation");
  });

  it("scores module tests server-side and returns 100 for the official answer key", () => {
    const quiz = studyQuizForClient("m01")!;
    const ids = quiz.map((q) => String(q.id));
    const answers = Object.fromEntries(ids.map((id) => [id, studyQuestions.find((source) => source.id === id)!.correct_option_id]));
    const result = serializeStudyResult(ids, answers);
    expect(result).toMatchObject({ correct: 10, count: 10, score: 100 });
    expect(() => serializeStudyResult(ids, Object.fromEntries(ids.map((id) => [id, "invalid"])))).toThrow();
  });

  it("uses the approved direct and inviter commission rates and does not invent tiers", () => {
    const expected = [[6000, 3000], [7500, 2100], [9000, 1500]];
    [20, 25, 30].forEach((rate, i) => {
      const calc = commissionExample([30000], rate);
      expect([calc.direct, calc.inviter]).toEqual(expected[i]);
      expect(calc.total).toBe(calc.direct + calc.inviter);
    });
    expect(commissionExample([30000, 30000, 30000], 25)).toMatchObject({ direct: 22500, inviter: 6300, total: 28800 });
    expect(() => commissionExample([30000], 22)).toThrow();
  });

  it("marks unknown lead signals as unknown instead of assuming they are true", () => {
    const result = scoreLead({ sales_team: true, recordings: false });
    expect(result.score).toBe(20);
    expect(result.unknown).toContain("regular_calls");
    expect(result.unknown).toContain("responsible_manager");
    expect(result.unknown).toContain("quality_control_need");
  });

  it("keeps nested lesson choices answer-free in the client copy and scores them on the server", async () => {
    const client = courseForClient();
    const nestedLesson = client.modules.flatMap((m) => m.lessons).find((lesson) => lesson.id === "m04l06")!;
    expect(JSON.stringify(nestedLesson.interaction)).not.toContain("correct_index");
    const partner = makePartner("nested-choice");
    expect(academy.checkInlineQuiz(partner, "m04l06", 1)).toMatchObject({ correct: true, selectedIndex: 1 });
  });
});

describe("server-side certification score", () => {
  const checkNames = ["company_fit", "decision_maker", "facts_vs_hypotheses", "identity_and_purpose", "personalization", "relevant_value", "understood_objection", "correct_response", "respects_boundaries", "appropriate_next_step", "handoff_or_exit", "factual_accuracy"];
  const checksFor = (count: number) => Object.fromEntries(checkNames.map((name, i) => [name, i < count]));

  it.each([
    [10, 10, 90, true],
    [9, 11, 91, true],
    [8, 12, 92, true],
    [7, 12, 88, false],
    [6, 12, 84, false],
    [10, 9, 85, false],
  ])("%i верных теоретических и %i практических признаков дают %i баллов", (theory, practice, total, passed) => {
    expect(scoreExamPoints(theory, checksFor(practice), 0)).toMatchObject({ totalScore: total, passed });
  });

  it("принимает порог 90 и блокирует сдачу при критической ошибке", () => {
    expect(isExamPassingScore(89, 0)).toBe(false);
    expect(isExamPassingScore(90, 0)).toBe(true);
    expect(scoreExamPoints(9, checksFor(10), 0)).toMatchObject({ totalScore: 86, passed: false });
    expect(scoreExamPoints(10, checksFor(10), 0)).toMatchObject({ totalScore: 90, passed: true });
    expect(scoreExamPoints(10, checksFor(10), 1)).toMatchObject({ totalScore: 90, passed: false });
  });

  it("отклоняет результат с неполным или некорректным набором признаков", () => {
    expect(() => scoreExamPoints(10, { only_one: true }, 0)).toThrow(/неполные данные/i);
    expect(() => scoreExamPoints(10, { ...checksFor(12), factual_accuracy: "yes" as unknown as boolean }, 0)).toThrow(/неполные данные/i);
  });
});

describe("isolated academy services", () => {
  it("persists lesson and quiz progress per partner without touching commercial records", () => {
    const first = makePartner("one"), second = makePartner("two");
    const financeBefore = Number((store.db.prepare("SELECT COUNT(*) AS n FROM partner_commissions").get() as { n: number }).n);
    const referralsBefore = Number((store.db.prepare("SELECT COUNT(*) AS n FROM company_referrals").get() as { n: number }).n);
    const firstOverview = academy.academyOverview(first);
    expect(firstOverview.voluntary).toBe(true);
    expect(firstOverview.commercialAccessDependsOnAcademy).toBe(false);
    expect(academy.completeLesson(first, "m01l01").completedLessonIds).toContain("m01l01");
    expect(academy.academyOverview(second).completedLessonIds).not.toContain("m01l01");

    const attempt = academy.startStudyQuiz(first, "m01");
    const correct = Object.fromEntries(attempt.questions.map((q) => [q.id, studyQuestions.find((s) => s.id === q.id)!.correct_option_id]));
    expect(academy.submitStudyQuiz(first, attempt.attemptId, correct)).toMatchObject({ score: 100, passed: true });
    expect(academy.submitStudyQuiz(first, attempt.attemptId, correct)).toMatchObject({ repeated: true, score: 100 });
    expect(Number((store.db.prepare("SELECT COUNT(*) AS n FROM partner_commissions").get() as { n: number }).n)).toBe(financeBefore);
    expect(Number((store.db.prepare("SELECT COUNT(*) AS n FROM company_referrals").get() as { n: number }).n)).toBe(referralsBefore);
  });

  it("awards one-time commercial achievements by unique non-reversed paying companies", () => {
    const partner = makePartner("commercial-achievements");
    const insertCompany = store.db.prepare("INSERT INTO companies(name,created) VALUES(?,?)");
    const insertCommission = store.db.prepare("INSERT INTO partner_commissions(partner_id,company_id,payment_id,payment_amount,rate,amount,created,status) VALUES(?,?,?,?,?,?,?,?)");
    const addCompany = (index: number, status = "available") => {
      const companyId = Number(insertCompany.run(`Академическая компания ${index}`, Date.now()).lastInsertRowid);
      insertCommission.run(partner, companyId, `academy-commission-${partner}-${index}`, 29990, 20, 5998, Date.now(), status);
      return companyId;
    };

    const firstCompanyId = addCompany(1);
    insertCommission.run(partner, firstCompanyId, `academy-commission-${partner}-repeat`, 29990, 20, 5998, Date.now(), "paid");
    const cancelledCompanyId = addCompany(0, "reversed");
    let earned = academy.academyOverview(partner).achievements.filter((item: any) => item.earned).map((item: any) => item.code);
    expect(earned).toContain("first_sale");
    expect(earned).not.toContain("sales_pro");
    expect(earned).not.toContain("legend");

    insertCommission.run(partner, cancelledCompanyId, `academy-commission-${partner}-restored`, 29990, 20, 5998, Date.now(), "available");
    for (let i = 2; i <= 10; i++) addCompany(i);
    earned = academy.academyOverview(partner).achievements.filter((item: any) => item.earned).map((item: any) => item.code);
    expect(earned).toContain("sales_pro");
    expect(earned).not.toContain("elite_partner");

    for (let i = 11; i <= 50; i++) addCompany(i);
    earned = academy.academyOverview(partner).achievements.filter((item: any) => item.earned).map((item: any) => item.code);
    expect(earned).toContain("elite_partner");
    expect(earned).not.toContain("legend");

    for (let i = 51; i <= 100; i++) addCompany(i);
    earned = academy.academyOverview(partner).achievements.filter((item: any) => item.earned).map((item: any) => item.code);
    expect(earned).toContain("legend");
    expect(Number((store.db.prepare("SELECT COUNT(*) AS n FROM academy_achievements WHERE partner_id=? AND code='legend'").get(partner) as { n: number }).n)).toBe(1);
  });

  it("saves only assignment scores and compact criteria, not learner text", async () => {
    const partner = makePartner("assignment");
    const callsBefore = mockLlm.calls;
    await expect(assessment.submitAssignment(partner, "a01", "не отправлять до согласия"))
      .rejects.toThrow(/ознакомьтесь с правилами/i);
    expect(mockLlm.calls).toBe(callsBefore);
    academy.acceptAcademyNotice(partner, academy.ACADEMY_CONSENT_VERSION, true);
    const learnerAnswer = "COURSE_ANSWER_SECRET: Timecode Calls анализирует записи завершённых переговоров и помогает руководителю системно видеть повторяющиеся ошибки в общении менеджеров. Это упрощает контроль качества и помогает выбрать тему для обучения команды. Сервис не обещает рост продаж и не принимает решения вместо руководителя. Предлагаю бесплатно проверить до ста минут записей, если у вас есть подходящие материалы и такой анализ будет полезен. После теста обсудим результаты и решим, нужен ли следующий шаг.";
    const assignment = assignments.find((a) => a.id === "a01")!;
    mockLlm.response = JSON.stringify({ status: "evaluated", criteria: assignment.criteria.map((c) => ({ name: c.name, score: c.max_points, evidence: "«Timecode Calls анализирует записи завершённых переговоров»" })), critical_errors: [], strengths: [], mistakes: [], recommendations: [], improved_answer: "" });
    const result = await assessment.submitAssignment(partner, "a01", learnerAnswer);
    expect(result).toMatchObject({ status: "evaluated", passed: true, score: 100 });
    const row = store.db.prepare("SELECT criteria_json FROM academy_assignment_attempts WHERE partner_id=? AND assignment_id='a01'").get(partner) as { criteria_json: string };
    expect(row.criteria_json).not.toContain("COURSE_ANSWER_SECRET");
    expect(JSON.stringify(assessment.assignmentHistory(partner, "a01"))).not.toContain("COURSE_ANSWER_SECRET");
  });

  it("asks for the required 40–70 word presentation before calling the grader", async () => {
    const partner = makePartner("short-assignment");
    academy.acceptAcademyNotice(partner, academy.ACADEMY_CONSENT_VERSION, true);
    const callsBefore = mockLlm.calls;
    await expect(assessment.submitAssignment(partner, "a01", "чм")).resolves.toMatchObject({ status: "needs_retry", passed: false, reason: expect.stringMatching(/40–70 слов/) });
    expect(mockLlm.calls).toBe(callsBefore);
  });

  it("allows retry after invalid model evidence, then scores the exam once without storing written answers", async () => {
    const partner = makePartner("exam");
    academy.acceptAcademyNotice(partner, academy.ACADEMY_CONSENT_VERSION, true);
    const attempt = assessment.startExam(partner);
    expect(attempt.questions).toHaveLength(10);
    const answers = Object.fromEntries(attempt.questions.map((q) => [q.exam_id, examQuestions.find((source) => source.id === q.exam_id)!.correct_option_id]));
    const practice = examPractice();
    mockLlm.response = JSON.stringify({ status: "evaluated", checks: {}, evidence: {}, critical_errors: [] });
    await expect(assessment.submitExam(partner, attempt.attemptId, answers, practice)).rejects.toThrow(/Повторите|повторную/i);
    expect(assessment.examHistory(partner)[0]?.status).toBe("needs_retry");

    const answerSecret = "EXAM_ANSWER_SECRET";
    practice.first_contact += ` ${answerSecret}`;
    mockLlm.response = validExamAssessment();
    const result = await assessment.submitExam(partner, attempt.attemptId, answers, practice);
    expect(result).toMatchObject({ status: "evaluated", totalScore: 100, examPassed: true, certificate: null, certificationEnabled: false });
    const saved = store.db.prepare("SELECT question_snapshot_json,result_json FROM academy_exam_attempts WHERE id=?").get(attempt.attemptId) as { question_snapshot_json: string; result_json: string };
    expect(saved.question_snapshot_json).not.toContain(answerSecret);
    expect(saved.result_json).not.toContain(answerSecret);
    expect(await assessment.submitExam(partner, attempt.attemptId, answers, practice)).toMatchObject({ repeated: true, totalScore: 100 });
  });

  it("keeps partner trainer separate from customer minutes and permits scoring after a simulated refusal", async () => {
    const partner = makePartner("trainer");
    academy.acceptAcademyNotice(partner, academy.ACADEMY_CONSENT_VERSION, true);
    const trainingBefore = Number((store.db.prepare("SELECT COUNT(*) AS n FROM trainings").get() as { n: number }).n);
    const session = await assessment.startTrainerSession(partner, "s01", "text");
    const turn = await assessment.trainerTurn(partner, session.sessionId, "Не звоните, пожалуйста.");
    expect(turn).toMatchObject({ ended: true, reason: "clear_refusal" });
    const scenario = scenarios.find((s) => s.id === "s01")!;
    mockLlm.response = JSON.stringify({ status: "evaluated", criteria: scenario.criteria.map((name) => ({ name, score: 20, evidence: "«Не звоните, пожалуйста»" })), critical_errors: [], strengths: [], mistakes: [], recommendations: [], improved_answer: "" });
    const result = await assessment.finishTrainerSession(partner, session.sessionId);
    expect(result).toMatchObject({ scenarioId: "s01", passed: true, score: 100 });
    await expect(assessment.finishTrainerSession(partner, session.sessionId)).rejects.toThrow(/уже оценена/i);
    expect(Number((store.db.prepare("SELECT COUNT(*) AS n FROM trainings").get() as { n: number }).n)).toBe(trainingBefore);
    expect(assessment.trainerCapabilities().speechRecognition).toBe(false);
  });

  it("creates a readable Cyrillic PDF and opt-in verification links that can be revoked", async () => {
    const partner = makePartner("certificate");
    const examId = `manual-${partner}`;
    store.db.prepare("INSERT INTO academy_exam_attempts(id,partner_id,content_version,question_snapshot_json,case_id,created,status,theory_score,practice_score,total_score,passed) VALUES(?,?,?,?,?,?, 'evaluated',36,54,90,1)")
      .run(examId, partner, CONTENT_VERSION, "[]", "c01", Date.now());
    const certId = `TCA-${String(partner).padStart(16, "0")}`;
    store.db.prepare("INSERT INTO academy_certificates(id,partner_id,exam_attempt_id,score,content_version,issued_at) VALUES(?,?,?,?,?,?)")
      .run(certId, partner, examId, 90, CONTENT_VERSION, Date.now());
    const pdf = await certificates.certificatePdf(partner, "https://timecode-calls.test");
    expect(pdf.bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const published = certificates.setCertificatePublic(partner, certId, true, true);
    expect(published.public).toBe(true);
    const token = published.url!.split("/").pop()!;
    expect(certificates.publicCertificate(token)).toMatchObject({ id: certId, score: 90, name: `Учебный партнёр certificate` });
    certificates.setCertificatePublic(partner, certId, false, false);
    expect(certificates.publicCertificate(token)).toBeNull();
  }, 15000);

  it("rejects local and private network addresses before fetching assignment sources", async () => {
    expect(assessment.isAllowedPublicIp("8.8.8.8")).toBe(true);
    expect(assessment.isAllowedPublicIp("127.0.0.1")).toBe(false);
    expect(assessment.isAllowedPublicIp("10.1.2.3")).toBe(false);
    expect(assessment.isAllowedPublicIp("169.254.169.254")).toBe(false);
    expect(assessment.isAllowedPublicIp("::1")).toBe(false);
    await expect(assessment.fetchPinnedHttps("https://127.0.0.1/metadata")).rejects.toThrow(/публичн/i);
    await expect(assessment.fetchPinnedHttps("http://example.com/")).rejects.toThrow(/HTTPS/i);
  });
});
