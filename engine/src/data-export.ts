import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as store from "./store.js";

const parsed = (value: string | null) => {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
};

/** Подготавливает закрытый временный tar.gz только по запросу; вызывающий обязан вызвать cleanup. */
export async function buildCompanyExport(companyId: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "timecode-export-"));
  fs.chmodSync(root, 0o700);
  const payload = path.join(root, "payload");
  const audioRoot = path.join(payload, "audio");
  fs.mkdirSync(audioRoot, { recursive: true, mode: 0o700 });
  const archive = path.join(root, "timecode-export.tar.gz");
  try {
    const calls = store.db.prepare(`SELECT id,manager_id,uploaded_by,filename,created,status,duration,score,loss_at,rejected,model,kind,reason,transcript,findings,audio
      FROM calls WHERE company_id=? ORDER BY created,id`).all(companyId) as Array<Record<string, any>>;
    const missingAudio: number[] = [];
    const callRecords = calls.map((c) => {
      let audioPath: string | null = null;
      if (typeof c.audio === "string") {
        const source = store.audioFile(c.audio);
        if (fs.existsSync(source) && fs.statSync(source).isFile()) {
          const ext = path.extname(c.audio).toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
          audioPath = `audio/call-${c.id}${ext}`;
          fs.copyFileSync(source, path.join(audioRoot, `call-${c.id}${ext}`), fs.constants.COPYFILE_EXCL);
        } else missingAudio.push(Number(c.id));
      }
      return { id:c.id,managerId:c.manager_id,uploadedBy:c.uploaded_by,filename:c.filename,created:c.created,status:c.status,duration:c.duration,score:c.score,lossAt:c.loss_at,rejected:c.rejected,model:c.model,kind:c.kind,reason:c.reason,transcript:parsed(c.transcript),findings:parsed(c.findings),audioPath,audioMissing:typeof c.audio==="string"&&!audioPath };
    });
    const trainings = (store.db.prepare(`SELECT id,user_id,created,duration,score,model,transcript,findings,audio FROM trainings WHERE company_id=? ORDER BY created,id`).all(companyId) as Array<Record<string,any>>)
      .map((t) => {
        let audioPath:string|null=null;
        if(typeof t.audio==="string" && fs.existsSync(store.audioFile(t.audio))) {
          audioPath=`audio/training-${t.id}.webm`;
          fs.copyFileSync(store.audioFile(t.audio),path.join(audioRoot,`training-${t.id}.webm`),fs.constants.COPYFILE_EXCL);
        }
        return { id:t.id,userId:t.user_id,created:t.created,duration:t.duration,score:t.score,model:t.model,transcript:parsed(t.transcript),findings:parsed(t.findings),audioPath };
      });
    fs.writeFileSync(path.join(payload,"calls.json"),JSON.stringify(callRecords),{mode:0o600});
    fs.writeFileSync(path.join(payload,"trainings.json"),JSON.stringify(trainings),{mode:0o600});
    fs.writeFileSync(path.join(payload,"manifest.json"),JSON.stringify({format:"Timecode Calls export v1",created:new Date().toISOString(),companyId,callCount:callRecords.length,trainingCount:trainings.length,missingAudioCallIds:missingAudio},null,2),{mode:0o600});
    await new Promise<void>((resolve,reject) => {
      const child=spawn("tar",["-czf",archive,"-C",payload,"."],{stdio:["ignore","ignore","pipe"]});
      let stderr="";
      child.stderr.on("data",(b:Buffer)=>{ if(stderr.length<500) stderr+=b.toString(); });
      child.once("error",reject);
      child.once("close",code=>code===0?resolve():reject(new Error(`archive creation failed (${code}): ${stderr.slice(0,200)}`)));
    });
    return { archive, cleanup: () => fs.rmSync(root,{recursive:true,force:true}), callCount:callRecords.length, trainingCount:trainings.length, missingAudio:missingAudio.length };
  } catch (error) {
    fs.rmSync(root,{recursive:true,force:true});
    throw error;
  }
}

/** Убирает забытые временные выгрузки после аварийного завершения процесса. */
export function cleanupStaleExports(at = Date.now()) {
  let removed=0;
  for(const name of fs.readdirSync(os.tmpdir())) {
    if(!name.startsWith("timecode-export-")) continue;
    const target=path.join(os.tmpdir(),name);
    try { if(at-fs.statSync(target).mtimeMs>60*60*1000){fs.rmSync(target,{recursive:true,force:true});removed++;} } catch { /* повторит при следующем запуске */ }
  }
  return removed;
}
