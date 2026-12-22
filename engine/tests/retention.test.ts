import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("retention policy", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-retention-"));
  let store: typeof import("../src/store.js");
  let company: Awaited<ReturnType<typeof import("../src/store.js")["registerCompany"]>>;
  beforeAll(async () => {
    process.env.DATA_DIR = dir;
    vi.resetModules();
    store = await import("../src/store.js");
    company = await store.registerCompany("Retention test", "Owner", `retention-${Date.now()}@example.test`, "password-123");
  });
  afterAll(() => { store.db.close(); delete process.env.DATA_DIR; fs.rmSync(dir, { recursive: true, force: true }); });

  it("restricts training audio to its owner or company leaders and expires it after 90 days", async () => {
    const mgr=await store.addUser(company.company_id,"Manager",`training-${Date.now()}@example.test`,"mgr","password-123");
    const other=await store.registerCompany("Other","Owner",`other-${Date.now()}@example.test`,"password-123");
    const id=store.saveTraining(mgr,{score:50,model:"test",transcript:{duration:10,lines:[]},findings:[]});
    store.saveTrainingAudio(mgr,id,Buffer.from([0x1a,0x45,0xdf,0xa3,1,2,3]));
    const audio=store.trainingAudioOf(mgr,id)!;
    expect(store.trainingAudioOf(company,id)).not.toBeNull();
    expect(store.trainingAudioOf(other,id)).toBeNull();
    expect(()=>store.saveTrainingAudio(mgr,id,Buffer.from([0x1a,0x45,0xdf,0xa3]))).toThrow();
    store.db.prepare("UPDATE trainings SET audio_created_at=? WHERE id=?").run(Date.now()-91*86400000,id);
    store.runRetentionSweep();
    expect(store.trainingAudioOf(mgr,id)).toBeNull();
    expect(fs.existsSync(audio.file)).toBe(false);
  });

  it("keeps legacy rows held until inventory approval, then applies independent object deadlines", () => {
    const id = store.createCall(company.company_id, company.id, company.id, "synthetic.mp3", 10);
    const audio = store.audioFile(`${id}.mp3`);
    fs.writeFileSync(audio, "synthetic only");
    store.setAudio(id, `${id}.mp3`);
    expect(store.db.prepare("SELECT action,outcome FROM data_access_events WHERE object_id=? ORDER BY id DESC LIMIT 1").get(id)).toEqual({action:"audio_upload_saved",outcome:"ok"});
    store.finishCall(id, { duration: 10, score: 50, lossAt: null, rejected: 0, model: "test", mock: false, transcript: { lines: [] }, findings: [{ code: "E1" }] });
    const now = Date.now();
    store.db.prepare("UPDATE calls SET audio_created_at=?,transcript_created_at=?,findings_created_at=? WHERE id=?").run(now-91*86400000,now-366*86400000,now-366*86400000,id);
    const result = store.runRetentionSweep(now);
    expect(result).toMatchObject({ audio: 1, transcripts: 1, reports: 1, errors: 0 });
    expect(fs.existsSync(audio)).toBe(false);
    const row = store.db.prepare("SELECT audio,transcript,findings,score,loss_at,rejected,model FROM calls WHERE id=?").get(id);
    expect(row).toEqual({ audio: null, transcript: null, findings: null, score:null, loss_at:null, rejected:null, model:null });
  });

  it("reports missing audio references without exposing filenames and records metadata-only access", () => {
    const id=store.createCall(company.company_id,company.id,company.id,"private synthetic name.mp3",5);
    store.db.prepare("UPDATE calls SET audio='missing-synthetic.mp3' WHERE id=?").run(id);
    const inventory=store.storageIntegrityInventory();
    expect(inventory.missingReferences).toBe(1);
    expect(inventory.items.find(item=>item.entity_type==="call" && item.entity_id===id)).toMatchObject({audio_referenced:1,audio_exists:0});
    expect(JSON.stringify(inventory)).not.toContain("missing-synthetic");
    store.logDataAccess(company.company_id,company.id,"call",id,"audio_stream","authorized");
    const event=store.db.prepare("SELECT company_id,actor_id,object_type,object_id,action,outcome FROM data_access_events ORDER BY id DESC LIMIT 1").get();
    expect(event).toEqual({company_id:company.company_id,actor_id:company.id,object_type:"call",object_id:id,action:"audio_stream",outcome:"authorized"});
    expect(JSON.stringify(event)).not.toContain("private synthetic");
  });

  it("does not process legacy-held or legal-held records", () => {
    const id = store.createCall(company.company_id, company.id, company.id, "held.mp3", 10);
    store.db.prepare("UPDATE calls SET retention_legacy_hold=1,legal_hold=1,audio='held.mp3',audio_created_at=1 WHERE id=?").run(id);
    fs.writeFileSync(store.audioFile("held.mp3"), "synthetic only");
    const result = store.runRetentionSweep(Date.now());
    expect(result.audio).toBe(0);
    expect(fs.existsSync(store.audioFile("held.mp3"))).toBe(true);
  });

  it("keeps new audio and logs it until the approved 90-day deadline", () => {
    const missingBefore=store.storageIntegrityInventory().missingReferences;
    const id=store.createCall(company.company_id,company.id,company.id,"new-audio.mp3",5);
    const source=path.join(dir,`source-${id}.mp3`);
    fs.writeFileSync(source,"synthetic only");
    const file=store.persistAudio(id,source,".mp3");
    fs.rmSync(source);
    expect(store.db.prepare("SELECT retention_legacy_hold FROM calls WHERE id=?").get(id)).toEqual({retention_legacy_hold:0});
    const result=store.runRetentionSweep(Date.now()+89*86400000);
    expect(result.audio).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    expect(store.storageIntegrityInventory().missingReferences).toBe(missingBefore);
    const expired=store.runRetentionSweep(Date.now()+91*86400000);
    expect(expired.audio).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("queues the 7-day, 24-hour and export-start notices once per owner and subscription expiry", () => {
    const until=Date.now()+8*86400000;
    store.db.prepare("UPDATE companies SET plan='start',plan_until=? WHERE id=?").run(until,company.company_id);
    const seven=store.dueSubscriptionNotices(until-7*86400000);
    expect(seven.map(n=>n.kind)).toContain("7d");
    expect(store.dueSubscriptionNotices(until-7*86400000)).toHaveLength(seven.length);
    const item=seven.find(n=>n.kind==="7d")!;
    store.markSubscriptionNotice(item,true,until-7*86400000);
    expect(store.dueSubscriptionNotices(until-7*86400000).some(n=>n.kind==="7d")).toBe(false);
    expect(store.dueSubscriptionNotices(until-86400000).some(n=>n.kind==="24h")).toBe(true);
    expect(store.dueSubscriptionNotices(until+1000).some(n=>n.kind==="export_started")).toBe(true);
    expect(store.dueSubscriptionNotices(until+73*3600000).some(n=>n.kind==="export_started")).toBe(false);
  });
});
