import { describe, it, expect, beforeAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { guard } from "../src/guard.js";
import { score, assertComplete } from "../src/score.js";
import { RUBRIC } from "../src/rubric.js";
import { ffmpegPath, toMp3 } from "../src/convert.js";
import type { Finding, Transcript } from "../src/types.js";

const t: Transcript = {
  duration: 60, engine: "test",
  lines: [
    { at: 0, who: "manager", text: "Добрый день, это Пётр из компании Ромашка." },
    { at: 8, who: "client", text: "У нас нет интернета, перезвоните позже." },
    { at: 15, who: "manager", text: "Назначим встречу на завтра в десять." },
  ],
};
const f = (code: string, verdict: string, quote: string) => ({ code, verdict, quote, at: 5, why: "x" });

describe("guard: проверка цитат", () => {
  it("слово внутри другого слова не считается цитатой", () => {
    const { findings } = guard([f("A1", "ok", "нет")], t);
    expect(findings[0]!.verdict).toBe("na"); // «нет» есть только у клиента
  });
  it("«ок» подтверждается только словами менеджера, не клиента", () => {
    const own = guard([f("A1", "ok", "Назначим встречу на завтра в десять")], t).findings[0]!;
    expect(own.verdict).toBe("ok");
    const foreign = guard([f("A1", "ok", "У нас нет интернета перезвоните позже")], t);
    expect(foreign.findings[0]!.verdict).toBe("na");
    expect(foreign.findings[0]!.demoted).toMatch(/менеджера/);
    expect(foreign.rejected).toBe(1);
  });
  it("«плохо» можно подтвердить репликой клиента", () => {
    const r = guard([f("A1", "bad", "У нас нет интернета")], t);
    expect(r.findings[0]!.verdict).toBe("bad");
    expect(r.rejected).toBe(0);
  });
  it("цитата из двух реплик разных людей не склеивается", () => {
    const r = guard([f("A1", "ok", "компании Ромашка У нас нет интернета")], t);
    expect(r.findings[0]!.verdict).toBe("na");
  });
  it("склеивает короткие соседние сегменты одной реплики и берёт её время из расшифровки", () => {
    const split: Transcript = { ...t, lines: [
      { at: 4, who: "manager", text: "Добрый день, меня зовут" },
      { at: 5, who: "manager", text: "Пётр, компания Ромашка." },
    ] };
    const result = guard([f("A1", "ok", "Добрый день меня зовут Пётр компания Ромашка")], split);
    expect(result.findings[0]!.verdict).toBe("ok");
    expect(result.findings[0]!.at).toBe(4);
  });
  it("слишком короткая цитата отклоняется", () => {
    expect(guard([f("A1", "ok", "до")], t).findings[0]!.verdict).toBe("na");
  });
});

describe("score: полнота разбора", () => {
  const fnd = (n: number): Finding[] => RUBRIC.slice(0, n).map((c) => ({ code: c.code, verdict: "ok" as const, quote: "q", at: null, why: "" }));
  it("считает долю пунктов, по которым модель ответила", () => {
    expect(score(fnd(RUBRIC.length)).answered).toBe(1);
    expect(score(fnd(0)).answered).toBe(0);
  });
  it("неполный разбор не пропускается: один «ок» не даёт 100", () => {
    expect(score(fnd(1)).score).toBe(100);
    expect(() => assertComplete(score(fnd(1)))).toThrow(/неполным/);
  });
  it("полный разбор проходит, явное «нет данных» считается ответом", () => {
    const na = RUBRIC.map((c) => ({ code: c.code, verdict: "na" as const, quote: "", at: null, why: "нет данных" }));
    expect(() => assertComplete(score(na))).not.toThrow();
    expect(score(na).evaluated).toBe(0);
    expect(score(na).evidenceCoverage).toBe(0);
    expect(() => assertComplete(score(fnd(RUBRIC.length)))).not.toThrow();
  });
  it("показывает фактическое покрытие веса, не включая na", () => {
    const mixed = [
      { code: "E1", verdict: "bad" as const, quote: "", at: null, why: "нет шага" },
      ...RUBRIC.filter((c) => c.code !== "E1").map((c) => ({ code: c.code, verdict: "na" as const, quote: "", at: null, why: "нет данных" })),
    ];
    const result = score(mixed);
    expect(result.evaluated).toBe(1);
    expect(result.evidenceCoverage).toBe(RUBRIC.find((c) => c.code === "E1")!.weight / result.max);
  });
});

describe("схема БД", () => {
  beforeAll(() => { process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-schema-")); });
  it("сохраняет активный период при миграции заранее продлённой подписки", async () => {
    const s=await import("../src/store.js");
    const owner=await s.registerCompany("Предоплата", "Тест", "prepaid-migration@example.ru", "password123");
    const period=(await import("../src/plans.js")).PERIOD_MS;
    s.db.prepare("UPDATE companies SET plan='start',plan_until=? WHERE id=?").run(Date.now()+period*3,owner.company_id);
    s.db.prepare("DELETE FROM subscription_periods WHERE company_id=?").run(owner.company_id);
    s.db.exec("PRAGMA user_version = 20");
    s.migrate();
    expect(s.companyPlan(owner.company_id).plan?.id).toBe("start");
    expect((s.db.prepare("SELECT COUNT(*) AS n FROM subscription_periods WHERE company_id=?").get(owner.company_id) as {n:number}).n).toBeGreaterThan(1);
  });
  it("версия базы доводится до последней миграции и не меняется при повторе", async () => {
    process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "moment-mig-"));
    const s = await import("../src/store.js");
    const v = Number((s.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    expect(v).toBe(s.MIGRATIONS.length);
    expect(s.migrate()).toBe(s.MIGRATIONS.length);
  });
  it("миграция переносит риск E1 на конец разговора и убирает старые отметки по другим критериям", async () => {
    const s = await import("../src/store.js");
    const owner = await s.registerCompany("Миграция риска", "Тест", "risk-migration@example.ru", "password123");
    const transcript = JSON.stringify({ duration: 60, lines: [{ at: 2, who: "manager", text: "Алло" }, { at: 54, who: "client", text: "До свидания" }] });
    const insert = s.db.prepare("INSERT INTO calls(company_id,filename,created,status,duration,score,loss_at,rejected,model,mock,transcript,findings,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const e1 = insert.run(owner.company_id, "e1.mp3", 1, "done", 60, 40, 8, 0, "test", 0, transcript, JSON.stringify([{ code: "E1", verdict: "bad" }]), "talk");
    const other = insert.run(owner.company_id, "b1.mp3", 1, "done", 60, 40, 8, 0, "test", 0, transcript, JSON.stringify([{ code: "B1", verdict: "bad" }]), "talk");
    s.db.exec("PRAGMA user_version = 13");
    s.migrate();
    expect((s.db.prepare("SELECT loss_at FROM calls WHERE id=?").get(Number(e1.lastInsertRowid)) as { loss_at: number }).loss_at).toBe(54);
    expect((s.db.prepare("SELECT loss_at FROM calls WHERE id=?").get(Number(other.lastInsertRowid)) as { loss_at: number | null }).loss_at).toBeNull();
  });
});

describe("amr и другие форматы", () => {
  const bin = ffmpegPath();
  let dir = "";
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "moment-amr-")); });
  it.skipIf(!bin)("amr переводится в mp3 с сохранением звука", async () => {
    const src = path.join(dir, "t.amr"), out = path.join(dir, "t.mp3");
    execFileSync(bin!, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "8000", "-ac", "1", "-c:a", "libopencore_amrnb", src]);
    await toMp3(src, out);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
    expect(fs.readFileSync(out).subarray(0, 3).toString("latin1")).toMatch(/^(ID3|\xff[\xfb\xf3\xf2])/);
  });
  it.skipIf(!bin)("повреждённый файл даёт понятную ошибку без деталей ffmpeg", async () => {
    const bad = path.join(dir, "bad.amr"); fs.writeFileSync(bad, "not audio");
    const quiet = console.error; console.error = () => {};
    try { await expect(toMp3(bad, path.join(dir, "bad.mp3"))).rejects.toThrow(/повреждён/); } finally { console.error = quiet; }
  });
});
