import { describe, expect, it } from "vitest";
import { cleanClientReply } from "../src/trainer.js";

describe("client reply", () => {
  it("removes model role continuations", () => {
    expect(cleanClientReply("А что за концепция? Пользователь: Мы предлагаем ИИ. Ассистент: Дорого.")).toBe("А что за концепция?");
    expect(cleanClientReply("Клиент: Сколько стоит?")).toBe("Сколько стоит?");
    expect(cleanClientReply("А сколько стоит внедрение?")).toBe("А сколько стоит внедрение?");
  });
});
