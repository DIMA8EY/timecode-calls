import { byCode } from "./rubric.js";
import type { Finding, Transcript, Verdict } from "./types.js";

const VERDICTS: Verdict[] = ["ok", "warn", "bad", "na"];

/** Нормализация для сверки цитаты: регистр, ё, пунктуация и пробелы не считаются. */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Защита от выдумок.
 *
 * Правило одно: вывод живёт, только если его цитату удалось найти в расшифровке
 * дословно. Модель не может сослаться на слова, которых не было. Если цитата
 * не подтвердилась — вердикт понижается до na с пометкой, а не выбрасывается
 * молча: пользователь должен видеть, что здесь система отказалась утверждать.
 */
/** Цитата должна целиком лежать в одной реплике и совпадать по границам слов: «нет» не найдётся внутри «интернет», а фраза не склеится из двух говорящих. */
function quoteAt(q: string, t: Transcript, managerOnly: boolean): number | null {
  const needle = ` ${q} `;
  // Сначала проверяем отдельные сегменты, затем фразы, разделённые на 2–3
  // соседних сегмента. Так timestamp указывает на начало самой цитаты.
  for (let span = 1; span <= 3; span++) {
    for (let i = 0; i + span <= t.lines.length; i++) {
      const first = t.lines[i]!;
      if (managerOnly && first.who !== "manager") continue;
      const group = t.lines.slice(i, i + span);
      if (group.some((line) => line.who !== first.who)) continue;
      const text = group.map((line) => norm(line.text)).join(" ");
      if (` ${text.trim()} `.includes(needle)) return first.at;
    }
  }
  return null;
}

export function guard(raw: unknown[], t: Transcript): { findings: Finding[]; rejected: number } {
  const seen = new Set<string>();
  const findings: Finding[] = [];
  let rejected = 0;

  for (const item of raw) {
    const f = item as Partial<Finding>;
    const code = typeof f.code === "string" ? f.code.trim().toUpperCase() : "";

    // Пункта нет в карте — модель придумала критерий.
    if (!byCode.has(code) || seen.has(code)) { rejected++; continue; }
    seen.add(code);

    const verdict: Verdict = VERDICTS.includes(f.verdict as Verdict) ? (f.verdict as Verdict) : "na";
    const quote = typeof f.quote === "string" ? f.quote.trim() : "";
    const why = typeof f.why === "string" ? f.why.trim() : "";
    // «Как надо было» нужен только там, где менеджер сделал не так или не сделал.
    const better = (verdict === "bad" || verdict === "warn") && typeof f.better === "string" ? f.better.trim().slice(0, 300) : "";
    const extra = better ? { better } : {};

    // na не требует цитаты: это честное «данных нет».
    if (verdict === "na") {
      findings.push({ code, verdict, quote: "", at: null, why: why || "в записи нет данных по этому пункту" });
      continue;
    }

    // Вердикт «не сделал» подтверждается отсутствием, цитировать нечего —
    // но тогда и ссылаться на слова нельзя: пустая цитата допустима только здесь.
    if (!quote) {
      if (verdict === "bad") {
        findings.push({ code, verdict, quote: "", at: null, why: why || "нужного в разговоре не прозвучало", ...extra });
      } else {
        rejected++;
        findings.push({ code, verdict: "na", quote: "", at: null, why: why,
          demoted: "вывод снят: положительная оценка без цитаты не принимается" });
      }
      continue;
    }

    const q = norm(quote);
    const matchedAt = q.length >= 3 ? quoteAt(q, t, verdict !== "bad") : null;
    if (matchedAt == null) {
      rejected++;
      findings.push({ code, verdict: "na", quote: "", at: null, why,
        demoted: verdict !== "bad" && quoteAt(q, t, false) != null ? "вывод снят: фраза не подтверждается словами менеджера" : "вывод снят: такая фраза не найдена в расшифровке" });
      continue;
    }

    // Время берём из самой расшифровки, а не из числа, предложенного моделью.
    findings.push({ code, verdict, quote, at: Math.max(0, Math.round(matchedAt)), why, ...extra });
  }

  return { findings, rejected };
}
