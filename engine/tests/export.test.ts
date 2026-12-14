import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import zlib from "node:zlib";

let server: http.Server;
let store: typeof import("../src/store.js");
let base="";
let serial=0;
async function call(method:string,url:string,cookie?:string) {
  const headers:Record<string,string>={"x-forwarded-for":`10.2.0.${++serial}`};
  if(cookie) headers.cookie=cookie;
  if(method!=="GET") headers["x-requested-with"]="moment";
  const r=await fetch(base+url,{method,headers,redirect:"manual"});
  const bytes=Buffer.from(await r.arrayBuffer());
  const set=r.headers.get("set-cookie");
  return {status:r.status,headers:r.headers,bytes,json:()=>JSON.parse(bytes.toString("utf8")),cookie:set?.split(";")[0]};
}
async function signup(email:string) {
  const r=await fetch(base+"/api/auth/register",{method:"POST",headers:{"content-type":"application/json","x-requested-with":"moment","x-forwarded-for":`10.3.0.${++serial}`},body:JSON.stringify({company:"Export " + email,name:"Owner",email,password:"password123",role:"owner",consent:true,consentVersion:"3.0",dataBasisConfirmed:true,dataBasisVersion:"1.0"})});
  const cookie=r.headers.get("set-cookie")?.split(";")[0]||"";
  const body=await r.json() as {user:{id:number;company_id:number}};
  store.confirmEmail(store.createEmailToken(body.user.id));
  return {cookie,...body.user};
}

describe("72-hour export access",()=>{
  let dir="";
  beforeAll(async()=>{
    dir=fs.mkdtempSync(path.join(os.tmpdir(),"timecode-export-http-"));
    process.env.DATA_DIR=dir; process.env.NO_LISTEN="1"; process.env.SKIP_DOTENV="1"; process.env.TRUST_PROXY="1";
  delete process.env.YANDEX_GPT_KEY;
    store=await import("../src/store.js");
    server=(await import("../src/server.js")).server;
    await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
    base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async()=>{ await new Promise<void>(ok=>server.close(()=>ok())); store.db.close(); fs.rmSync(dir,{recursive:true,force:true}); delete process.env.DATA_DIR; });

  it("permits one company owner to download its data during the 72-hour window and blocks normal product APIs",async()=>{
    const owner=await signup("retention-export@example.test");
    const other=await signup("retention-other@example.test");
    store.createCall(owner.company_id,owner.id,owner.id,"synthetic.mp3",12);
    store.createCall(other.company_id,other.id,other.id,"other.mp3",9);
    const until=Date.now()-60*60*1000;
    store.db.prepare("UPDATE companies SET plan='start',plan_until=? WHERE id=?").run(until,owner.company_id);
    const me=await call("GET","/api/me",owner.cookie);
    expect(me.json().access).toMatchObject({state:"export",until,exportUntil:until+72*60*60*1000});
    expect((await call("GET","/api/calls",owner.cookie)).status).toBe(403);
    const download=await call("GET","/api/export/download",owner.cookie);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/gzip");
    const tar=zlib.gunzipSync(download.bytes).toString("binary");
    expect(tar).toContain("calls.json");
    expect(tar).toContain(`\"id\":${store.db.prepare("SELECT id FROM calls WHERE company_id=?").get(owner.company_id) && (store.db.prepare("SELECT id FROM calls WHERE company_id=?").get(owner.company_id) as {id:number}).id}`);
    expect(tar).not.toContain("other.mp3");
    expect(Number((store.db.prepare("SELECT COUNT(*) n FROM export_events WHERE company_id=? AND outcome='prepared'").get(owner.company_id) as {n:number}).n)).toBe(1);
  });

  it("closes export after 72 hours but leaves subscription renewal endpoint available",async()=>{
    const owner=await signup("retention-export-expired@example.test");
    store.db.prepare("UPDATE companies SET plan='start',plan_until=? WHERE id=?").run(Date.now()-73*60*60*1000,owner.company_id);
    expect((await call("GET","/api/export/download",owner.cookie)).status).toBe(410);
    expect((await call("GET","/api/calls",owner.cookie)).status).toBe(403);
    expect((await call("GET","/api/billing/status",owner.cookie)).status).toBe(200);
  });
});
