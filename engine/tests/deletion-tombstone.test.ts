import { afterAll,beforeAll,describe,expect,it,vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("повторное применение tombstones при восстановлении",()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"timecode-tombstone-"));
  let store:typeof import("../src/store.js");
  let company:Awaited<ReturnType<typeof import("../src/store.js")["registerCompany"]>>;
  beforeAll(async()=>{
    process.env.DATA_DIR=path.join(root,"data");
    process.env.DELETION_LEDGER_PATH=path.join(root,"control","deletion-ledger.jsonl");
    vi.resetModules(); store=await import("../src/store.js");
    company=await store.registerCompany("Synthetic","Owner",`tombstone-${Date.now()}@example.test`,"password-123");
  });
  afterAll(()=>{store.db.close();delete process.env.DATA_DIR;delete process.env.DELETION_LEDGER_PATH;fs.rmSync(root,{recursive:true,force:true});});

  it("удаляет данные из восстановленного снимка по отдельному журналу без клиентского содержимого",()=>{
    const id=store.createCall(company.company_id,company.id,company.id,"synthetic.mp3",3);
    const created=Number((store.db.prepare("SELECT created FROM calls WHERE id=?").get(id) as {created:number}).created);
    const audio=store.audioFile("synthetic.mp3");fs.writeFileSync(audio,"synthetic audio");store.setAudio(id,"synthetic.mp3");
    const ledger=process.env.DELETION_LEDGER_PATH!;fs.mkdirSync(path.dirname(ledger),{recursive:true});
    fs.writeFileSync(ledger,JSON.stringify({version:1,entity:"call",entityId:id,companyId:company.company_id,created,scope:"all",at:Date.now()})+"\n",{mode:0o600});
    store.replayDeletionTombstones();
    expect(store.db.prepare("SELECT 1 FROM calls WHERE id=?").get(id)).toBeUndefined();
    expect(fs.existsSync(audio)).toBe(false);
    expect(fs.readFileSync(ledger,"utf8")).not.toContain("synthetic audio");
  });
});
