import { createHmac } from 'node:crypto';
import { db,one,all,run,open,seal,token,digest } from './store.mjs';

export function transaction(fn) {
  if(db.isTransaction)return fn();
  db.exec('BEGIN IMMEDIATE');
  try {const value=fn(); db.exec('COMMIT');return value;}
  catch(error){db.exec('ROLLBACK');throw error;}
}
export function reject(message,status=400){throw Object.assign(Error(message),{status});}
function columns(table,definitions){
  const existing=new Set(all('PRAGMA table_info('+table+')').map(row=>row.name));
  for(const [column,type] of Object.entries(definitions)) if(!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
transaction(()=>{
  columns('payments',{site:'TEXT',client_ref:'TEXT',return_options:'TEXT',sandbox:'INTEGER NOT NULL DEFAULT 0',link:'TEXT',source:'TEXT',fulfilled:'INTEGER',return_url:'TEXT'});
  columns('links',{state:"TEXT NOT NULL DEFAULT 'active'",expires:'INTEGER',capacity:'INTEGER',site:'TEXT',min_amount:'INTEGER',max_amount:'INTEGER'});
  columns('merchants',{brand:"TEXT NOT NULL DEFAULT '{}'",verified:'INTEGER',totp:'TEXT',suspended:'INTEGER DEFAULT 0'});
  db.exec(`
    CREATE TABLE IF NOT EXISTS sites(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL REFERENCES merchants,name TEXT NOT NULL,domain TEXT NOT NULL,endpoint TEXT,secret TEXT NOT NULL,sandbox INTEGER NOT NULL,created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS site_returns(site TEXT PRIMARY KEY REFERENCES sites,urls TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS site_keys(hash TEXT PRIMARY KEY,site TEXT NOT NULL REFERENCES sites,label TEXT,scope TEXT,expires INTEGER,last_used INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS scoped_reference ON payments(site,client_ref);
    DROP INDEX IF EXISTS confirmed_ref;
    CREATE UNIQUE INDEX IF NOT EXISTS confirmed_bank_ref ON payments(merchant,utr) WHERE status='paid' AND sandbox=0;
    CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY,merchant INTEGER NOT NULL,payment TEXT,kind TEXT NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS history_account ON history(merchant,id);
    CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,site TEXT NOT NULL REFERENCES sites,payload TEXT NOT NULL,tries INTEGER DEFAULT 0,due INTEGER NOT NULL,result TEXT DEFAULT 'Queued',sent INTEGER);
    CREATE TABLE IF NOT EXISTS credits(id INTEGER PRIMARY KEY,merchant INTEGER NOT NULL,account TEXT NOT NULL,utr TEXT NOT NULL,amount INTEGER NOT NULL,day TEXT NOT NULL,payment TEXT UNIQUE,UNIQUE(merchant,account,utr));
    CREATE TABLE IF NOT EXISTS refunds(id TEXT PRIMARY KEY,merchant INTEGER,payment TEXT,amount INTEGER,reference TEXT,created INTEGER,UNIQUE(merchant,reference));
    CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY,merchant INTEGER,payment TEXT,subject TEXT,notes TEXT DEFAULT '',state TEXT DEFAULT 'open',created INTEGER);
    CREATE TABLE IF NOT EXISTS account_tokens(hash TEXT PRIMARY KEY,merchant INTEGER,kind TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS recovery_codes(hash TEXT PRIMARY KEY,merchant INTEGER);
    CREATE TABLE IF NOT EXISTS mail_jobs(id TEXT PRIMARY KEY,merchant INTEGER,recipient TEXT,subject TEXT,body TEXT,due INTEGER,attempts INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS api_log(id INTEGER PRIMARY KEY,merchant INTEGER,site TEXT,request_id TEXT,path TEXT,status INTEGER,created INTEGER);
    CREATE TABLE IF NOT EXISTS saved_filters(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,name TEXT NOT NULL,query TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS imports(merchant INTEGER PRIMARY KEY,mapping TEXT);
    PRAGMA user_version=2;
  `);
});
export function audit(m,payment,kind,detail='') {
  run('INSERT INTO history(merchant,payment,kind,detail,created) VALUES(?,?,?,?,?)',m,payment,kind,detail,Date.now());
}
export function event(r,kind,detail) {
  audit(r.merchant,r.id,kind,detail);
  if(!r.site)return;
  const site=one('SELECT * FROM sites WHERE id=?',r.site);
  if(!site?.endpoint)return;
  const id=token(),now=Date.now();
  const payload=JSON.stringify({id,type:kind,created:now,site:r.site,sandbox:!!r.sandbox,order:{id:r.id,reference:r.client_ref||r.ref,amount:r.amount,currency:'INR',status:r.status,confirmation_source:r.source}});
  run('INSERT INTO deliveries(id,site,payload,due) VALUES(?,?,?,?)',id,site.id,payload,now);
}
export function review(merchant,id,status,source='merchant',note='') {
  const r=one('SELECT * FROM payments WHERE merchant=? AND id=?',merchant,id);
  if(!r)reject('Order not found.',404);
  if(r.status===status)return;
  if(status==='reversed'?r.status!=='paid':r.status!=='review')reject('Order is no longer eligible for this decision.',409);
  if(status==='paid' && !r.sandbox && one('SELECT 1 FROM allocations WHERE merchant=? AND reference=? AND payment<>?',merchant,r.utr,r.id))reject('Reference already allocated to another order.',409);
  try {run('UPDATE payments SET status=?,source=?,reviewed=? WHERE id=?',status,source,Date.now(),id);}
  catch(e){if(e.errcode===2067)reject('This credit was already confirmed for another order.',409);throw e;}
  event({...r,status,source},'payment.'+({paid:'confirmed',rejected:'rejected',reversed:'reversed'}[status]),note||source);
}
export function allowedEndpoint(value) {
  if(!value)return '';
  let url;try{url=new URL(value);}catch{reject('Invalid webhook URL.');}
  if(url.protocol!=='https:'||url.username||url.password||url.hash||!(process.env.WEBHOOK_ORIGINS||'').split(',').map(x=>x.trim()).includes(url.origin))reject('The operator must add the HTTPS destination to WEBHOOK_ORIGINS.');
  return url.href;
}
export function enqueueMail(m,to,subject,content) {
  if(!process.env.RESEND_API_KEY||!process.env.MAIL_FROM)return false;
  run('INSERT INTO mail_jobs(id,merchant,recipient,subject,body,due) VALUES(?,?,?,?,?,?)',token(),m,to,subject,seal(content),Date.now());
  return true;
}
let working=false;
export async function deliverJobs() {
  if(working)return;working=true;
  try{
    for(const row of all('SELECT d.*,s.endpoint,s.secret FROM deliveries d JOIN sites s ON s.id=d.site WHERE sent IS NULL AND tries<9 AND due<=? ORDER BY due LIMIT 10',Date.now())){
      let result,ok=false;
      try{
        const timestamp=Math.floor(Date.now()/1000).toString();
        const signature=createHmac('sha256',open(row.secret)).update(timestamp+'.'+row.payload).digest('hex');
        const response=await fetch(allowedEndpoint(row.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'content-type':'application/json','Tallyport-Timestamp':timestamp,'Tallyport-Signature':signature,'Tallyport-Event':row.id},body:row.payload});
        result='HTTP '+response.status;ok=response.ok;await response.body?.cancel();
      }catch{result='Delivery unavailable';}
      run('UPDATE deliveries SET tries=tries+1,result=?,sent=?,due=? WHERE id=?',result,ok?Date.now():null,Date.now()+Math.min(3600,2**row.tries*10)*1000,row.id);
    }
    if(process.env.RESEND_API_KEY && process.env.MAIL_FROM) for(const job of all('SELECT * FROM mail_jobs WHERE due<=? AND attempts<8 ORDER BY due LIMIT 5',Date.now())){
      try{
        const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':job.id},body:JSON.stringify({from:process.env.MAIL_FROM,to:[job.recipient],subject:job.subject,text:open(job.body)}),signal:AbortSignal.timeout(5000)});
        await response.body?.cancel();if(!response.ok)throw Error();
        run('DELETE FROM mail_jobs WHERE id=?',job.id);
      }catch{run('UPDATE mail_jobs SET attempts=attempts+1,due=? WHERE id=?',Date.now()+60000*2**job.attempts,job.id);}
    }
  }finally{working=false;}
}
export function siteIdentity(key) {
  const record=one('SELECT m.*,s.id site,s.sandbox,s.domain,k.scope FROM site_keys k JOIN sites s ON s.id=k.site JOIN merchants m ON m.id=s.merchant WHERE k.hash=? AND (k.expires IS NULL OR k.expires>?) AND m.suspended=0',digest(key),Date.now());
  if(record)run('UPDATE site_keys SET last_used=? WHERE hash=?',Date.now(),digest(key));
  return record;
}
export function receiver(profile){const p=open(profile);return digest(p.account?p.ifsc+'|'+p.account:p.upi.toLowerCase());}
export function parseCsv(input) {
  const rows=[];let row=[],cell='',quoted=false;
  for(let i=0;i<input.length;i++){
    const c=input[i];
    if(c==='"'){if(quoted && input[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}
    else if(!quoted && c===','){row.push(cell.trim());cell='';}
    else if(!quoted && c==='\n'){row.push(cell.trim());if(row.some(Boolean))rows.push(row);row=[];cell='';}
    else cell+=c;
  }
  if(quoted)reject('Incomplete quoted CSV field.');
  row.push(cell.trim());if(row.some(Boolean))rows.push(row);
  if(rows.length<2||rows.length>2001)reject('Import between 1 and 2,000 statement rows.');
  return rows;
}
export function paise(value) {
  if(!/^\d{1,8}(\.\d{1,2})?$/.test(value))reject('Enter a positive INR amount with at most two decimal places.');
  const n=Math.round(Number(value)*100);if(n<=0||n>1e9)reject('Amount outside the supported range.');return n;
}
export function csvCell(v){
  let s=String(v??'');if(/^[\s]*[=+@\-\t\r]/.test(s))s="'"+s;
  return '"'+s.replaceAll('"','""')+'"';
}
