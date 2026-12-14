import { UserError } from "./errors.js";
import { RUBRIC, MAX_SCORE } from "./rubric.js";
import type { Finding, Scored, Transcript, Verdict } from "./types.js";

/** Доля веса, которую даёт каждый вердикт. */
const SHARE: Record<Verdict, number> = { ok: 1, warn: 0.5, bad: 0, na: 0 };

/**
 * Оценка считается кодом, а не моделью. Модель только расставляет вердикты
 * по пунктам; арифметика детерминирована, поэтому один и тот же разговор
 * всегда даёт одно и то же число.
 *
 * Пункты с вердиктом na исключаются из знаменателя: если в записи нет данных,
 * это не вина менеджера и не повод занижать оценку.
 */
export function score(findings: Finding[]): Scored {
  const map = new Map(findings.map((f) => [f.code, f]));
  const counts: Record<Verdict, number> = { ok: 0, warn: 0, bad: 0, na: 0 };
  const blocks = new Map<string, { got: number; max: number }>();
  let got = 0;
  let max = 0;

  for (const c of RUBRIC) {
    const f = map.get(c.code);
    const v: Verdict = f ? f.verdict : "na";
    counts[v]++;
    const b = blocks.get(c.block) ?? { got: 0, max: 0 };
    if (v !== "na") {
      const pts = c.weight * SHARE[v];
      got += pts;
      max += c.weight;
      b.got += pts;
      b.max += c.weight;
    }
    blocks.set(c.block, b);
  }

  const answered = RUBRIC.filter((c) => map.has(c.code)).length / RUBRIC.length;
  const evaluatedCriteria = RUBRIC.filter((c) => {
    const f = map.get(c.code);
    return !!f && f.verdict !== "na" && !f.demoted;
  });
  const evaluatedWeight = evaluatedCriteria.reduce((sum, c) => sum + c.weight, 0);
  return {
    score: max === 0 ? 0 : Math.round((got / max) * 100),
    max: MAX_SCORE,
    byBlock: [...blocks].map(([block, b]) => ({ block, got: Math.round(b.got), max: b.max })),
    counts,
    answered,
    evaluated: evaluatedCriteria.length,
    totalCriteria: RUBRIC.length,
    evidenceCoverage: MAX_SCORE === 0 ? 0 : evaluatedWeight / MAX_SCORE,
  };
}

/** Два самых весомых провала — сигнал возможного риска сделки, не факт потери. */
const HIGH_RISK_CODES = new Set(
  [...RUBRIC].sort((a, b) => b.weight - a.weight || a.code.localeCompare(b.code)).slice(0, 2).map((c) => c.code),
);
export function highRiskFailures(findings: { code: string; verdict: string; demoted?: string }[]) {
  return findings.filter((f) => HIGH_RISK_CODES.has(f.code) && f.verdict === "bad" && !f.demoted);
}

/** Минимальная доля пунктов карты, по которым модель должна ответить. Иначе один «выполнено» превращается в оценку 100. */
export const MIN_ANSWERED = 0.6;
export function assertComplete(s: Scored): void {
  if (s.answered < MIN_ANSWERED) throw new UserError("Разбор получился неполным: модель ответила не по всем пунктам карты. Загрузите запись ещё раз.");
}

/** Риск на завершении разговора: следующий шаг не подтверждён. Это не доказательство потери сделки. */
export function lossMoment(findings: Finding[], t: Transcript): number | null {
  const nextStep = findings.find((f) => f.code === "E1");
  if (!nextStep || nextStep.verdict !== "bad") return null;
  const lastAt = t.lines.reduce((max, line) => Math.max(max, line.at), 0);
  return Math.min(Math.max(0, Math.round(lastAt)), Math.max(0, t.duration - 1));
}
