// Проверка миграции на согласованной SQLite-копии без записи в исходную базу.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const source=path.resolve(process.argv[2]||'');
if(!process.argv[2]||!fs.statSync(source).isFile()) throw new Error('Укажите существующий файл SQLite');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'timecode-migration-check-'));
const copy=path.join(temp,'moment.db');
const tables=['companies','users','payments','subscription_periods','partner_applications','partners','company_referrals','partner_commissions','subpartner_commissions','calls','trainings'];
const snapshot=(db)=>{
  const present=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
  return Object.fromEntries(tables.map(name=>[name,present.has(name)?Number(db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n):null]));
};
try{
  const original=new DatabaseSync(source,{readOnly:true});
  original.exec(`VACUUM INTO '${copy.replace(/'/g,"''")}'`);
  const before=snapshot(original),from=Number(original.prepare('PRAGMA user_version').get().user_version);
  original.close();
  process.env.DATA_DIR=temp;
  const store=await import('../dist/src/store.js');
  const after=snapshot(store.db),to=Number(store.db.prepare('PRAGMA user_version').get().user_version);
  const integrity=Object.values(store.db.prepare('PRAGMA integrity_check').get())[0];
  store.db.close();
  const preserved=Object.entries(before).every(([name,count])=>count===null||after[name]===count);
  console.log(JSON.stringify({source:path.basename(path.dirname(source))+'/'+path.basename(source),from,to,preserved,integrity,before,after}));
  if(!preserved||integrity!=='ok') process.exitCode=1;
}finally{
  // Каталог создан mkdtemp в системном tmp; исходную базу и рабочие каталоги не трогаем.
  if(path.resolve(temp).startsWith(path.resolve(os.tmpdir())+path.sep)) fs.rmSync(temp,{recursive:true,force:true});
}
