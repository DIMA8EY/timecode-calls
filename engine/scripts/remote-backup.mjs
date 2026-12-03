import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";

const hex=(b)=>Buffer.from(b).toString("hex");
const hmac=(key,value)=>crypto.createHmac("sha256",key).update(value).digest();
export function encryptBackup(data,keyBase64,nonce=crypto.randomBytes(12)) {
  const key=Buffer.from(keyBase64,"base64");
  if(key.length!==32) throw new Error("REMOTE_BACKUP_ENCRYPTION_KEY must decode to 32 bytes");
  const cipher=crypto.createCipheriv("aes-256-gcm",key,nonce);
  const body=Buffer.concat([cipher.update(data),cipher.final()]);
  return Buffer.concat([Buffer.from("TCBK01"),nonce,cipher.getAuthTag(),body]);
}
function authorization(method,url,headers,secret,region,payloadHash) {
  const host=url.host, date=headers["x-amz-date"], short=date.slice(0,8);
  const signed="host;x-amz-content-sha256;x-amz-date"+(headers["x-amz-meta-sha256"]?";x-amz-meta-sha256":"");
  const canonicalHeaders=`host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${date}\n`+(headers["x-amz-meta-sha256"]?`x-amz-meta-sha256:${headers["x-amz-meta-sha256"]}\n`:"");
  const request=[method,url.pathname,"",canonicalHeaders,signed,payloadHash].join("\n");
  const scope=`${short}/${region}/s3/aws4_request`;
  const toSign=["AWS4-HMAC-SHA256",date,scope,hex(crypto.createHash("sha256").update(request).digest())].join("\n");
  const signing=hmac(hmac(hmac(hmac(Buffer.from("AWS4"+secret),short),region),"s3"),"aws4_request");
  return `AWS4-HMAC-SHA256 Credential=${process.env.REMOTE_BACKUP_ACCESS_KEY}/${scope}, SignedHeaders=${signed}, Signature=${hex(hmac(signing,toSign))}`;
}

export async function uploadEncryptedBackup(directory,created=new Date()) {
  const required=["REMOTE_BACKUP_ENDPOINT","REMOTE_BACKUP_BUCKET","REMOTE_BACKUP_REGION","REMOTE_BACKUP_ACCESS_KEY","REMOTE_BACKUP_SECRET_KEY","REMOTE_BACKUP_ENCRYPTION_KEY"];
  if(required.some(k=>!process.env[k])) return {enabled:false};
  const endpoint=new URL(process.env.REMOTE_BACKUP_ENDPOINT);
  if(endpoint.protocol!=="https:" && process.env.REMOTE_BACKUP_ALLOW_HTTP!=="1") throw new Error("Remote backup endpoint must use HTTPS");
  const region=process.env.REMOTE_BACKUP_REGION;
  const bucket=process.env.REMOTE_BACKUP_BUCKET;
  const stamp=created.toISOString().slice(0,10);
  const key=`timecode/${stamp}.tar.gz.enc`;
  const temp=path.join(directory,`.remote-${stamp}-${process.pid}.tar.gz`);
  const encryptedPath=path.join(directory,`.remote-${stamp}-${process.pid}.tar.gz.enc`);
  try {
    await new Promise((resolve,reject)=>{
      const child=spawn("tar",["-czf",temp,"-C",directory,`backup-${stamp}`],{stdio:["ignore","ignore","pipe"]});
      child.once("error",reject); child.once("close",code=>code===0?resolve():reject(new Error(`archive failed: ${code}`)));
    });
    const encryptionKey=Buffer.from(process.env.REMOTE_BACKUP_ENCRYPTION_KEY,"base64");
    if(encryptionKey.length!==32) throw new Error("REMOTE_BACKUP_ENCRYPTION_KEY must decode to 32 bytes");
    const nonce=crypto.randomBytes(12);
    fs.writeFileSync(encryptedPath,Buffer.concat([Buffer.from("TCBK01"),nonce]),{mode:0o600});
    const cipher=crypto.createCipheriv("aes-256-gcm",encryptionKey,nonce);
    await pipeline(fs.createReadStream(temp),cipher,fs.createWriteStream(encryptedPath,{flags:"a",mode:0o600}));
    fs.appendFileSync(encryptedPath,cipher.getAuthTag());
    const digestHash=crypto.createHash("sha256");
    for await(const part of fs.createReadStream(encryptedPath)) digestHash.update(part);
    const digest=hex(digestHash.digest());
    const fileSize=fs.statSync(encryptedPath).size;
    const date=created.toISOString().replace(/[:-]|\.\d{3}/g,"");
    const url=new URL(endpoint);
    url.pathname=`${url.pathname.replace(/\/$/,"")}/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
    const payloadHash=digest;
    const headers={"x-amz-date":date,"x-amz-content-sha256":payloadHash,"x-amz-meta-sha256":digest,"content-type":"application/octet-stream","content-length":String(fileSize)};
    headers.authorization=authorization("PUT",url,headers,process.env.REMOTE_BACKUP_SECRET_KEY,region,payloadHash);
    const put=await fetch(url,{method:"PUT",headers,body:fs.createReadStream(encryptedPath),duplex:"half",signal:AbortSignal.timeout(30*60*1000)});
    if(!put.ok) throw new Error(`remote backup upload failed: ${put.status}`);
    const headUrl=new URL(url);
    const empty=hex(crypto.createHash("sha256").update(Buffer.alloc(0)).digest());
    const headDate=new Date().toISOString().replace(/[:-]|\.\d{3}/g,"");
    const headHeaders={"x-amz-date":headDate,"x-amz-content-sha256":empty};
    headHeaders.authorization=authorization("HEAD",headUrl,headHeaders,process.env.REMOTE_BACKUP_SECRET_KEY,region,empty);
    const head=await fetch(headUrl,{method:"HEAD",headers:headHeaders,signal:AbortSignal.timeout(20000)});
    if(!head.ok || Number(head.headers.get("content-length"))!==fileSize || head.headers.get("x-amz-meta-sha256")!==digest)
      throw new Error("remote backup verification failed");
    return {enabled:true,object:key,bytes:fileSize};
  } finally { fs.rmSync(temp,{force:true}); fs.rmSync(encryptedPath,{force:true}); }
}
