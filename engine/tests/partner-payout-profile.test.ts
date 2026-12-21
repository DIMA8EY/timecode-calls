import { beforeAll, afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"partner-profile-"));
process.env.DATA_DIR=dir;
let store:typeof import("../src/store.js");
beforeAll(async()=>{store=await import("../src/store.js");});
afterAll(()=>{store?.db.close();fs.rmSync(dir,{recursive:true,force:true});});
describe("реквизиты партнёра",()=>{
  for(const type of ["Самозанятый (НПД)","ИП","ИП (НПД)","ООО"]) it(type+" требует проверенных реквизитов",()=>{
    const company=type==="ООО", email=encodeURIComponent(type)+"@test.example";
    const a=store.addPartnerApplication({name:"Тест Партнёр",email,telegram:"",company:company?"ООО Тест":"",partnerType:type,inn:"",note:"",agreementVersion:store.PARTNER_AGREEMENT_VERSION,consentVersion:"3.0"});
    const id=Number((store.db.prepare("SELECT id FROM partners WHERE application_id=?").get(a.applicationId) as {id:number}).id);
    const payload={legalName:company?"ООО Тест":"Иванов Иван Иванович",inn:company?"1234567890":"123456789012",registrationNumber:type.startsWith("Самозанятый")?"":company?"1234567890123":"123456789012345",kpp:"123456789",representative:"Иванов Иван",bankAccount:"12345678901234567890",bik:"123456789"};
    expect(()=>store.createPartnerPayoutRequestFor(id)).toThrow();
    expect(()=>store.savePartnerPayoutProfile(id,{...payload,bik:"123"})).toThrow();
    store.savePartnerPayoutProfile(id,payload);
    expect(store.partnerPayoutProfile(id)?.review_status).toBe("pending");
    if(type.startsWith("Самозанятый")) expect(()=>store.savePartnerNpdInn(id,"123456789013")).toThrow();
    expect(store.reviewPartnerPayoutProfile(id,true,"")).toBe(true);
    expect(store.partnerPayoutProfile(id)?.review_status).toBe("verified");
    store.savePartnerPayoutProfile(id,payload);
    expect(store.partnerPayoutProfile(id)?.review_status).toBe("pending");
    expect(store.reviewPartnerPayoutProfile(id,false,"Уточните счёт")).toBe(true);
    expect(store.partnerPayoutProfile(id)?.review_note).toBe("Уточните счёт");
  });
});
