import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

describe("резервная копия записей", () => {
  it("сохраняет базу вместе с аудио и не трогает рабочий файл", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-backup-"));
    try {
      const data = path.join(root, "data"), backups = path.join(root, "backups");
      fs.mkdirSync(path.join(data, "audio"), { recursive: true });
      const db = new DatabaseSync(path.join(data, "moment.db"));
      db.exec("CREATE TABLE calls (audio TEXT); INSERT INTO calls VALUES ('1.mp3')");
      db.close();
      fs.writeFileSync(path.join(data, "audio", "1.mp3"), "sample audio");
      const script = path.resolve("scripts/backup.mjs");
      execFileSync(process.execPath, [script], { env: { ...process.env, DATA_DIR: data, BACKUP_DIR: backups }, timeout: 30_000 });
      const day = new Date().toISOString().slice(0, 10);
      const snapshot = path.join(backups, `backup-${day}`);
      expect(fs.readFileSync(path.join(snapshot, "audio", "1.mp3"), "utf8")).toBe("sample audio");
      expect(fs.readFileSync(path.join(data, "audio", "1.mp3"), "utf8")).toBe("sample audio");
      const restored = path.join(root, "restored.db");
      fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(path.join(snapshot, "moment.db.gz"))));
      const check = new DatabaseSync(restored);
      expect(check.prepare("SELECT audio FROM calls").get()).toEqual({ audio: "1.mp3" });
      check.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
