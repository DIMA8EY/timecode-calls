import { describe, it, expect } from "vitest";
import { guard } from "../src/guard.js";
import { RUBRIC } from "../src/rubric.js";
import type { Transcript } from "../src/types.js";

const t: Transcript = { duration: 30, engine: "t", lines: [{ at: 0, who: "manager", text: "Здравствуйте, у нас лучшая цена на рынке" }] };
const code = RUBRIC[0]!.code, code2 = RUBRIC[1]!.code, code3 = RUBRIC[2]!.code;

describe("«как надо было»", () => {
  it("сохраняется только для bad и warn, обрезается и не нужен для ok", () => {
    const long = "а".repeat(500);
    const { findings } = guard([
      { code, verdict: "bad", quote: "", at: 0, why: "нет", better: "  Подскажите, чем могу помочь?  " },
      { code: code2, verdict: "warn", quote: "лучшая цена на рынке", at: 3, why: "давление", better: long },
      { code: code3, verdict: "ok", quote: "Здравствуйте", at: 0, why: "ок", better: "это не нужно" },
    ], t);
    const by = new Map(findings.map((f) => [f.code, f]));
    expect(by.get(code)!.better).toBe("Подскажите, чем могу помочь?");
    expect(by.get(code2)!.better!.length).toBe(300);
    expect(by.get(code3)!.better).toBeUndefined();
  });
});
