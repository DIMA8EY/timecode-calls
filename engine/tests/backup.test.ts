import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import { uploadEncryptedBackup } from "../scripts/remote-backup.mjs";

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
      expect(JSON.parse(fs.readFileSync(path.join(snapshot,"manifest.json"),"utf8"))).toMatchObject({databaseCopied:true,databaseIntegrity:"ok",audioComplete:true,complete:true,referenced:1,copied:1,missingCount:0});
      expect(fs.readFileSync(path.join(snapshot, "audio", "1.mp3"), "utf8")).toBe("sample audio");
      expect(fs.readFileSync(path.join(data, "audio", "1.mp3"), "utf8")).toBe("sample audio");
      const restored = path.join(root, "restored.db");
      fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(path.join(snapshot, "moment.db.gz"))));
      const check = new DatabaseSync(restored);
      expect(check.prepare("SELECT audio FROM calls").get()).toEqual({ audio: "1.mp3" });
      check.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("отклоняет неполную копию и сохраняет последнюю полную за эту дату", () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"timecode-backup-missing-"));
    try {
      const data=path.join(root,"data"),backups=path.join(root,"backups"); fs.mkdirSync(path.join(data,"audio"),{recursive:true});
      const db=new DatabaseSync(path.join(data,"moment.db")); db.exec("CREATE TABLE calls (audio TEXT); INSERT INTO calls VALUES ('lost.mp3')"); db.close();
      const day=new Date().toISOString().slice(0,10),final=path.join(backups,`backup-${day}`); fs.mkdirSync(final,{recursive:true}); fs.writeFileSync(path.join(final,"marker"),"last-known-good");
      const stale=path.join(backups,`incomplete-${day}-1`); fs.mkdirSync(stale,{recursive:true}); fs.writeFileSync(path.join(stale,"marker"),"old diagnostic");
      const old=new Date(Date.now()-15*86400000); fs.utimesSync(stale,old,old);
      const script=path.resolve("scripts/backup.mjs");
      expect(()=>execFileSync(process.execPath,[script],{env:{...process.env,DATA_DIR:data,BACKUP_DIR:backups},timeout:30_000,stdio:"pipe"})).toThrow();
      expect(fs.readFileSync(path.join(final,"marker"),"utf8")).toBe("last-known-good");
      expect(fs.existsSync(stale)).toBe(false);
      const partial=fs.readdirSync(backups).find(name=>name.startsWith("incomplete-"));
      expect(partial).toBeTruthy();
      expect(JSON.parse(fs.readFileSync(path.join(backups,partial!,"manifest.json"),"utf8"))).toMatchObject({databaseCopied:true,databaseIntegrity:"ok",audioComplete:false,complete:false,referenced:1,missingCount:1});
      expect(fs.readdirSync(backups).some(name=>name.startsWith(".backup-")&&name.endsWith(".tmp"))).toBe(false);
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  });
  it("uploads a client-side-encrypted backup and verifies object size and hash", async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"timecode-remote-backup-"));
    const prior=Object.fromEntries(["REMOTE_BACKUP_ENDPOINT","REMOTE_BACKUP_BUCKET","REMOTE_BACKUP_REGION","REMOTE_BACKUP_ACCESS_KEY","REMOTE_BACKUP_SECRET_KEY","REMOTE_BACKUP_ENCRYPTION_KEY","REMOTE_BACKUP_ALLOW_HTTP"].map(k=>[k,process.env[k]]));
    let bytes=0, digest="", putAuth="";
    const server=http.createServer((req,res)=>{
      if(req.method==="PUT") { putAuth=String(req.headers.authorization||""); digest=String(req.headers["x-amz-meta-sha256"]||""); req.on("data",b=>bytes+=b.length); req.on("end",()=>{res.writeHead(200);res.end();}); return; }
      if(req.method==="HEAD") {res.writeHead(200,{"content-length":String(bytes),"x-amz-meta-sha256":digest});res.end();return;}
      res.writeHead(404);res.end();
    });
    try {
      const backup=path.join(root,"backup-2026-12-03"); fs.mkdirSync(backup); fs.writeFileSync(path.join(backup,"snapshot.bin"),"synthetic snapshot");
      await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
      Object.assign(process.env,{REMOTE_BACKUP_ENDPOINT:`http://127.0.0.1:${(server.address() as any).port}`,REMOTE_BACKUP_BUCKET:"private-test",REMOTE_BACKUP_REGION:"test-1",REMOTE_BACKUP_ACCESS_KEY:"test-access",REMOTE_BACKUP_SECRET_KEY:"synthetic-secret",REMOTE_BACKUP_ENCRYPTION_KEY:Buffer.alloc(32,7).toString("base64"),REMOTE_BACKUP_ALLOW_HTTP:"1"});
      const result=await uploadEncryptedBackup(root,new Date("2026-12-03T03:00:00.000Z"));
      expect(result).toMatchObject({enabled:true,object:"timecode/2026-12-03.tar.gz.enc"});
      if(!result.enabled) throw new Error("remote storage unexpectedly disabled");
      expect(bytes).toBe(result.bytes); expect(putAuth).toContain("AWS4-HMAC-SHA256"); expect(digest).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await new Promise<void>(ok=>server.close(()=>ok())); fs.rmSync(root,{recursive:true,force:true});
      for(const [k,v] of Object.entries(prior)) if(v===undefined) delete process.env[k]; else process.env[k]=v as string;
    }
  });
});
