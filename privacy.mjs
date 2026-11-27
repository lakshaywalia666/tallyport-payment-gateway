import {db,run,one,all,matches,token} from './store.mjs';
import {transaction,reject,audit,enqueueMail} from './operations.mjs';
import {secondFactor} from './security.mjs';
import {form,input,menu} from './workbench.mjs';
import {workspace,esc} from './views.mjs';
db.exec('CREATE TABLE IF NOT EXISTS closures(merchant INTEGER PRIMARY KEY,requested INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS case_assignments(ticket TEXT PRIMARY KEY,assignee TEXT NOT NULL);CREATE TABLE IF NOT EXISTS buyer_cases(ticket TEXT PRIMARY KEY,status_token TEXT UNIQUE NOT NULL)');
db.exec("CREATE TABLE IF NOT EXISTS imported_history(merchant INTEGER NOT NULL,external_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(merchant,external_id));CREATE TABLE IF NOT EXISTS imported_links(merchant INTEGER,external_id TEXT,new_id TEXT,PRIMARY KEY(merchant,external_id))");
export function retentionTick(){
  const days=Number(process.env.LOG_RETENTION_DAYS||30);
  if(!Number.isInteger(days)||days<1)return;
  const cutoff=Date.now()-days*86400000;
  transaction(()=>{run('DELETE FROM api_log WHERE created<?',cutoff);run('DELETE FROM account_tokens WHERE expires<?',Date.now());run('DELETE FROM seat_invites WHERE expires<?',Date.now());});
}
export async function privacyRoute({m,path,post,read,go,html,send,res}){
  if(!['/privacy','/export.json','/privacy/close','/import-workspace'].includes(path))return false;
  if(path==='/import-workspace'&&post){
    const b=await read();let data;try{data=JSON.parse(b.archive);}catch{reject('Invalid archive JSON.');}
    if(data?.version!==2||!Array.isArray(data.links)||!Array.isArray(data.orders)||data.links.length>1000||data.orders.length>10000)reject('Invalid or oversized workspace export.');
    transaction(()=>{
      for(const l of data.links){
        if(!/^[a-f0-9]{48}$/.test(l.id)||!Number.isSafeInteger(l.amount)||l.amount<1||l.amount>1e9||typeof l.title!=='string'||l.title.length>100)reject('Invalid link in archive.');
        if(one('SELECT 1 FROM imported_links WHERE merchant=? AND external_id=?',m.id,l.id))continue;
        const id=token();run("INSERT INTO links(id,merchant,title,amount,state) VALUES(?,?,?,?,'paused')",id,m.id,l.title,l.amount);run('INSERT INTO imported_links VALUES(?,?,?)',m.id,l.id,id);
      }
      for(const r of data.orders){
        if(!/^[a-f0-9]{48}$/.test(r.id)||!Number.isSafeInteger(r.amount)||r.amount<1||typeof r.title!=='string'||typeof r.reference!=='string')reject('Invalid historical order.');
        run('INSERT OR IGNORE INTO imported_history VALUES(?,?,?)',m.id,r.id,JSON.stringify({reference:r.reference,title:r.title,amount:r.amount,currency:'INR',status:r.status,created:r.created}));
      }audit(m.id,null,'workspace.imported',data.orders.length+' historical orders');
    });go('/privacy');return true;
  }
  if(path==='/export.json'&&!post){
    const payload={version:2,merchant:m.name,links:all('SELECT id,title,amount,state,capacity,expires FROM links WHERE merchant=?',m.id),orders:all('SELECT id,coalesce(client_ref,ref) reference,title,amount,status,sandbox,site,created,reviewed,source,fulfilled FROM payments WHERE merchant=?',m.id),refunds:all('SELECT payment,amount,reference,created FROM refunds WHERE merchant=?',m.id),websites:all('SELECT id,name,domain,sandbox FROM sites WHERE merchant=?',m.id)};
    audit(m.id,null,'privacy.export');res.setHeader('Content-Disposition','attachment; filename="tallyport-export.json"');send(200,'application/json',JSON.stringify(payload,null,2));return true;
  }
  if(path==='/privacy/close'&&post){
    const b=await read();
    if(b.confirm!==m.email||!b.password||b.password.length>256||!await matches(b.password,m.hash)||m.totp&&!secondFactor(m,b.code))reject('Confirm the email, password and authentication code.',403);
    transaction(()=>{run('INSERT OR REPLACE INTO closures VALUES(?,?)',m.id,Date.now());run('UPDATE merchants SET suspended=1,api_hash=NULL WHERE id=?',m.id);run('DELETE FROM sessions WHERE merchant=?',m.id);run('DELETE FROM site_keys WHERE site IN (SELECT id FROM sites WHERE merchant=?)',m.id);run('UPDATE invoice_templates SET active=0 WHERE merchant=?',m.id);audit(m.id,null,'account.closed');if(m.verified)enqueueMail(m.id,m.email,'Account closure requested','Your checkout and merchant access have been disabled.');});go('/login');return true;
  }
  html(workspace(m,path,'Privacy','<h1>Privacy and account closure</h1>'+menu()+'<section class="panel"><h2>Export records</h2><a href="/export.json">Download orders, links, websites and refunds</a></section><section class="panel"><h2>Import workspace</h2><p>Imported links start paused with new URLs. Historical orders are read-only and do not trigger fulfilment.</p>'+form('/import-workspace','<label>Exported JSON<textarea required name="archive" rows="4"></textarea></label>','Import links and history')+'<details><summary>Imported history</summary><pre>'+esc(JSON.stringify(all('SELECT record FROM imported_history WHERE merchant=? ORDER BY rowid DESC LIMIT 100',m.id).map(r=>JSON.parse(r.record)),null,2))+'</pre></details></section><section class="panel"><h2>Close account</h2><p>Closing disables your checkouts, revokes keys and ends all sessions. The operator retains accounting records under its retention policy. Cancel active mandates with your provider before closing.</p>'+form('/privacy/close',input('confirm','Retype '+m.email)+input('password','Password','password')+(m.totp?input('code','Authenticator code'):''),'Close merchant account')+'</section>'));
  return true;
}
export function buyerHelp(r,b,origin){
  const subject=String(b.reason||'').trim();if(subject.length<5||subject.length>800)reject('Describe the issue in 5–800 characters.');
  const id=token(),status=token();
  transaction(()=>{run('INSERT INTO cases(id,merchant,payment,subject,created) VALUES(?,?,?,?,?)',id,r.merchant,r.id,subject,Date.now());run('INSERT INTO buyer_cases VALUES(?,?)',id,status);audit(r.merchant,r.id,'support.opened');});
  return '<p>Keep your <a href="'+esc(origin)+'/case-status/'+status+'">private case status link</a>.</p>';
}
export function caseStatus(key){
  return one('SELECT c.state,c.created FROM cases c JOIN buyer_cases b ON b.ticket=c.id WHERE b.status_token=?',key);
}
