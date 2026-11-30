import {backupStatus} from './backup-worker.mjs';
import {db,one,all,run,token} from './store.mjs';
import {reject,transaction,paise,enqueueMail,audit} from './operations.mjs';
import {esc,workspace,publicPage} from './views.mjs';
import {form,input,menu} from './workbench.mjs';
db.exec(`
 CREATE TABLE IF NOT EXISTS invoice_templates(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,name TEXT NOT NULL,items TEXT NOT NULL,discount INTEGER,shipping INTEGER,email TEXT,consent INTEGER,days INTEGER,next INTEGER,active INTEGER DEFAULT 1);
 CREATE TABLE IF NOT EXISTS invoices(payment TEXT PRIMARY KEY REFERENCES payments,template TEXT NOT NULL REFERENCES invoice_templates,due INTEGER,reminded INTEGER,issued INTEGER,UNIQUE(template,issued));
 CREATE TABLE IF NOT EXISTS allocations(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,payment TEXT NOT NULL,reference TEXT NOT NULL,amount INTEGER NOT NULL,created INTEGER NOT NULL,UNIQUE(merchant,reference));
 CREATE TABLE IF NOT EXISTS abuse(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,reason TEXT NOT NULL,created INTEGER NOT NULL,resolved INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS memberships(owner INTEGER NOT NULL,member INTEGER NOT NULL,role TEXT NOT NULL,PRIMARY KEY(owner,member));
 CREATE TABLE IF NOT EXISTS seat_invites(id TEXT PRIMARY KEY,owner INTEGER NOT NULL,email TEXT NOT NULL,role TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,payment TEXT UNIQUE NOT NULL,actor INTEGER NOT NULL,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS policies(merchant INTEGER PRIMARY KEY,threshold INTEGER NOT NULL);
`);
const roles=['reviewer','accountant','developer','reader'];
const hidden=(name,v)=>'<input type="hidden" name="'+name+'" value="'+esc(v)+'">';
const panel=(heading,body)=>'<section class="panel"><h2>'+esc(heading)+'</h2>'+body+'</section>';
const price=n=>'₹'+(n/100).toFixed(2);
const dt=n=>new Date(n).toISOString().slice(0,10);
function issueInvoice(template,now,makeOrder,origin){
  const m=one('SELECT * FROM merchants WHERE id=?',template.merchant);
  if(!m.profile||m.suspended)return;
  const items=JSON.parse(template.items);
  const amount=items.reduce((n,i)=>n+i.qty*i.unit,0)+template.shipping-template.discount;
  const order=makeOrder(m,'INV-'+token().slice(0,18),template.name,amount);
  run('INSERT INTO invoices VALUES(?,?,?,?,?)',order.id,template.id,now+7*86400000,null,now);
  if(template.days)run('UPDATE invoice_templates SET next=? WHERE id=?',now+template.days*86400000,template.id);
  if(template.email&&template.consent)enqueueMail(m.id,template.email,'Invoice from '+m.name,template.name+' · '+price(amount)+'\n'+origin+'/pay/'+order.id);
  return order;
}
export function billingJobs(makeOrder,origin){
  const now=Date.now();
  for(const t of all('SELECT * FROM invoice_templates WHERE active=1 AND days>0 AND next<=? LIMIT 10',now)){
    transaction(()=>issueInvoice(t,now,makeOrder,origin));
  }
  for(const i of all("SELECT i.*,t.email,t.merchant,t.name FROM invoices i JOIN invoice_templates t ON t.id=i.template JOIN payments p ON p.id=i.payment WHERE t.consent=1 AND p.status='open' AND i.reminded IS NULL AND i.due<? LIMIT 20",now)){
    transaction(()=>{if(enqueueMail(i.merchant,i.email,'Invoice reminder',i.name+'\n'+origin+'/pay/'+i.payment))run('UPDATE invoices SET reminded=? WHERE payment=?',now,i.payment);});
  }
}
export function invoiceLines(r){
  const t=one('SELECT t.*,i.due FROM invoices i JOIN invoice_templates t ON i.template=t.id WHERE i.payment=?',r.id);
  if(!t)return '';
  return panel('Invoice details','<ul>'+JSON.parse(t.items).map(i=>'<li>'+esc(i.name)+' × '+i.qty+' · '+price(i.qty*i.unit)+'</li>').join('')+'</ul><p>Shipping '+price(t.shipping)+' · Discount '+price(t.discount)+' · Due '+dt(t.due)+'</p>');
}
export function teamContext(m,sid){
  const selected=one('SELECT owner FROM workspace_sessions WHERE session=?',sid);
  if(!selected)return m;
  const owner=one('SELECT o.*,ms.role FROM merchants o JOIN memberships ms ON o.id=ms.owner WHERE o.id=? AND ms.member=?',selected.owner,m.id);
  return owner?{...owner,actor:m.id,actor_email:m.email}:m;
}
db.exec('CREATE TABLE IF NOT EXISTS workspace_sessions(session TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,owner INTEGER NOT NULL)');
export function authorize(m,path,post){
  if(!m.role)return;
  const read=['/','/payments','/reports','/support'];
  if(m.role==='accountant')read.push('/adjustments','/close','/reports.csv','/reconcile','/invoices');
  if(m.role==='reviewer')read.push('/reconcile','/invoices');
  if(m.role==='developer')read.push('/integrate');
  if(!post&&(read.includes(path)||path.startsWith('/payment/')))return;
  if(post&&m.role==='reviewer'&&(path.startsWith('/payment/')||path==='/reconcile'||path==='/support'))return;
  reject('Your workspace role does not permit this action.',403);
}
export function approveReview(m,r){
  const policy=one('SELECT threshold FROM policies WHERE merchant=?',m.id);
  if(!policy||r.amount<policy.threshold||r.sandbox)return true;
  const actor=m.actor||m.id,old=one('SELECT * FROM approvals WHERE payment=?',r.id);
  if(!old){run('INSERT INTO approvals VALUES(?,?,?,?,?)',token(),m.id,r.id,actor,Date.now());audit(m.id,r.id,'approval.requested','Reviewer '+actor);return false;}
  if(old.actor===actor)reject('A different reviewer must verify this payment.',409);
  run('DELETE FROM approvals WHERE id=?',old.id);return true;
}
export async function commerce({path,post,m,identity,sid,read,html,go,origin,makeOrder,url}){
  if(!['/invoices','/team','/operator','/workspace','/abuse','/portability','/operations','/allocate','/setup'].includes(path))return false;
  const b=post?await read():{};
  const page=(title,content)=>html(workspace(m,path,title,'<h1>'+esc(title)+'</h1>'+menu()+content));
  if(path==='/setup'){
    const sites=one('SELECT count(*) n FROM sites WHERE merchant=?',m.id).n;
    const created=one('SELECT count(*) n FROM payments WHERE merchant=? AND sandbox=1',m.id).n;
    const confirmed=one("SELECT count(*) n FROM payments WHERE merchant=? AND sandbox=1 AND status='paid'",m.id).n;
    const delivered=one("SELECT count(*) n FROM deliveries d JOIN sites s ON s.id=d.site WHERE s.merchant=? AND s.sandbox=1 AND d.sent IS NOT NULL",m.id).n;
    const steps=[[m.profile,'/settings','Save receiving details'],[sites,'/stores','Connect your website and issue a sandbox key'],[created,'/integrate','Create your first sandbox order'],[confirmed,'/reports?mode=test','Simulate payment and inspect the report'],[delivered,'/stores','Verify a signed webhook delivery']];
    page('Integration setup',panel('Hosted or self-hosted','<p>This installation: '+esc(origin)+'</p><p><a href="/self-host.tar.gz">Download the self-host package</a> or use this server for your websites.</p>')+panel('Merchant setup',steps.map(([done,href,label])=>'<p>'+(done?'✓ Complete':'Pending')+' · <a href="'+href+'">'+esc(label)+'</a></p>').join('')));
    return true;
  }
  if(path==='/workspace'){
    if(post){
      if(b.owner && !one('SELECT 1 FROM memberships WHERE owner=? AND member=?',b.owner,identity.id))reject('Workspace unavailable.',403);
      if(b.owner)run('INSERT OR REPLACE INTO workspace_sessions VALUES(?,?)',sid,b.owner);else run('DELETE FROM workspace_sessions WHERE session=?',sid);
      go('/');return true;
    }
    const invites=identity.verified?all('SELECT i.*,m.name FROM seat_invites i JOIN merchants m ON m.id=i.owner WHERE email=? AND expires>?',identity.email,Date.now()):[];
    page('Workspaces',form(path,hidden('owner',''),'Open my workspace')+all('SELECT m.name,ms.* FROM memberships ms JOIN merchants m ON ms.owner=m.id WHERE ms.member=?',identity.id).map(r=>form(path,hidden('owner',r.owner),r.name+' · '+r.role)).join('')+invites.map(i=>form('/team',hidden('invite',i.id),'Accept '+i.name+' invitation')).join(''));return true;
  }
  if(path==='/team'){
    if(post && b.invite){
      const i=one('SELECT * FROM seat_invites WHERE id=? AND email=? AND expires>?',b.invite,identity.email,Date.now());
      if(!i||!identity.verified)reject('Verify your email to accept this invitation.',403);
      transaction(()=>{run('INSERT OR REPLACE INTO memberships VALUES(?,?,?)',i.owner,identity.id,i.role);run('DELETE FROM seat_invites WHERE id=?',i.id);});go('/workspace');return true;
    }
    if(m.role)reject('Owner permission required.',403);
    if(post){
      if(b.remove)run('DELETE FROM memberships WHERE owner=? AND member=?',m.id,b.remove);
      else if(b.threshold!==undefined){
        const amount=b.threshold?paise(b.threshold):0;
        if(amount&&!one("SELECT 1 FROM memberships WHERE owner=? AND role='reviewer'",m.id))reject('Add a second reviewer before enabling approvals.');
        if(amount)run('INSERT OR REPLACE INTO policies VALUES(?,?)',m.id,amount);else run('DELETE FROM policies WHERE merchant=?',m.id);
      }else{
        if(!roles.includes(b.role)||!b.email?.includes('@')||b.email.length>254||b.email.toLowerCase()===m.email)reject('Invalid invitation.');
        run('INSERT INTO seat_invites VALUES(?,?,?,?,?)',token(),m.id,b.email.trim().toLowerCase(),b.role,Date.now()+7*86400000);
        enqueueMail(m.id,b.email,'Tallyport workspace invitation','Sign in with this address and open '+origin+'/workspace');
      }audit(m.id,null,'team.updated');go(path);return true;
    }
    page('Team and approvals',panel('Invite a teammate',form(path,input('email','Verified email','email')+'<label>Role<select name="role">'+roles.map(r=>'<option>'+r+'</option>').join('')+'</select></label>','Invite'))+panel('Access',all('SELECT m.email,ms.* FROM memberships ms JOIN merchants m ON ms.member=m.id WHERE owner=?',m.id).map(r=>form(path,hidden('remove',r.member),'Remove '+r.email+' · '+r.role)).join(''))+panel('Two-person payment approval',form(path,input('threshold','INR threshold (blank disables)','text',one('SELECT threshold FROM policies WHERE merchant=?',m.id)?.threshold/100||'',false),'Save policy')));
  }else if(path==='/invoices'){
    if(post){
      if(b.stop){run('UPDATE invoice_templates SET active=0 WHERE id=? AND merchant=?',b.stop,m.id);go(path);return true;}
      if(!m.profile)reject('Configure receiving details first.');
      const lines=String(b.items||'').trim().split(/\r?\n/);if(lines.length>100)reject('Use at most 100 line items.');
      const items=lines.map(line=>{const [name,quantity,unit,...rest]=line.split('|').map(v=>v.trim());const qty=Number(quantity);if(rest.length||!name||name.length>120||!Number.isInteger(qty)||qty<1||qty>10000)reject('Use item | quantity | unit price.');return {name,qty,unit:paise(unit)};});
      const name=String(b.name||'').trim(),days=Number(b.days||0),discount=b.discount?paise(b.discount):0,shipping=b.shipping?paise(b.shipping):0;
      const total=items.reduce((n,i)=>n+i.qty*i.unit,0)+shipping-discount;
      if(!name||name.length>100||total<1||total>1e9||!Number.isInteger(days)||days<0||days>365||b.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email))reject('Check invoice details.');
      const id=token(),now=Date.now();
      transaction(()=>{
        run('INSERT INTO invoice_templates(id,merchant,name,items,discount,shipping,email,consent,days,next) VALUES(?,?,?,?,?,?,?,?,?,?)',id,m.id,name,JSON.stringify(items),discount,shipping,b.email||'',b.consent?1:0,days,null);
        issueInvoice(one('SELECT * FROM invoice_templates WHERE id=?',id),now,makeOrder,origin);
      });go(path);return true;
    }
    page('Invoices',panel('Issue invoice',form(path,input('name','Invoice title')+'<label>One item per line: name | quantity | unit price in INR<textarea name="items" rows="4" required></textarea></label>'+input('shipping','Shipping in INR','text','',false)+input('discount','Discount in INR','text','',false)+input('days','Repeat every N days (0 for once)','number','0')+input('email','Customer email (optional)','email','',false)+'<label class="check"><input type="checkbox" name="consent">Customer opted in to invoices and reminders</label>','Issue invoice'))+all('SELECT i.*,t.name,t.days,t.active FROM invoices i JOIN invoice_templates t ON i.template=t.id WHERE t.merchant=? ORDER BY issued DESC LIMIT 100',m.id).map(i=>panel(i.name,`<p>Due ${dt(i.due)} · <a href="/pay/${i.payment}">Customer invoice</a></p>`+(i.days&&i.active?form(path,hidden('stop',i.template),'Stop recurring invoices'):''))).join(''));
  }else if(path==='/operator'){
    if(m.role||!m.verified||!(process.env.OPERATOR_EMAILS||'').split(',').includes(m.email))reject('Operator access required.',403);
    if(post){
      if(!one('SELECT id FROM merchants WHERE id=?',b.merchant)||Number(b.merchant)===m.id)reject('Invalid merchant.');
      transaction(()=>{run('UPDATE merchants SET suspended=? WHERE id=?',b.state==='suspend'?1:0,b.merchant);audit(m.id,null,'operator.'+b.state,'Merchant '+b.merchant);});go(path);return true;
    }
    page('Platform operations',panel('Daily backup',esc(backupStatus.enabled?(backupStatus.error||backupStatus.lastVerified||'Waiting'):'Set BACKUP_DIR to enable'))+all('SELECT id,name,suspended FROM merchants LIMIT 200').map(r=>panel(r.name,form(path,hidden('merchant',r.id)+hidden('state',r.suspended?'activate':'suspend'),r.suspended?'Activate merchant':'Suspend merchant'))).join('')+panel('Buyer reports',all('SELECT * FROM abuse ORDER BY created DESC LIMIT 100').map(r=>'<p>Merchant '+r.merchant+' · '+esc(r.reason)+'</p>').join('')));
  }else if(path==='/allocate'&&post){
    const amount=paise(b.amount),ref=String(b.reference||'').trim().toUpperCase();
    if(!/^[A-Z0-9-]{6,35}$/.test(ref))reject('Invalid reference.');
    transaction(()=>{
      const r=one('SELECT * FROM payments WHERE id=? AND merchant=? AND sandbox=0',b.order,m.id);
      if(!r||one('SELECT 1 FROM provider_orders WHERE payment=?',r.id)||!['open','review'].includes(r.status))reject('Order cannot receive a deposit.',409);
      if(one("SELECT 1 FROM payments WHERE merchant=? AND utr=? AND status='paid'",m.id,ref)||one('SELECT 1 FROM allocations WHERE merchant=? AND reference=?',m.id,ref))reject('Reference already allocated.',409);
      run('INSERT INTO allocations VALUES(?,?,?,?,?,?)',token(),m.id,r.id,ref,amount,Date.now());audit(m.id,r.id,'deposit.recorded',price(amount)+' · '+ref);
    });go('/payment/'+b.order);
  }else if(path==='/operations'){
    const queue=all("SELECT d.result,count(*) n,min(d.due) oldest FROM deliveries d JOIN sites s ON s.id=d.site WHERE s.merchant=? AND d.sent IS NULL GROUP BY d.result",m.id);
    const logs=all('SELECT * FROM api_log WHERE merchant=? ORDER BY id DESC LIMIT 40',m.id);
    page('Service health',panel('Webhook queue',queue.map(r=>'<p>'+esc(r.result)+' · '+r.n+' events · next '+new Date(r.oldest).toISOString()+'</p>').join('')||'<p>No deliveries waiting.</p>')+panel('Recent API requests',logs.map(r=>'<p>'+r.status+' '+esc(r.path)+' <code>'+esc(r.request_id)+'</code></p>').join('')||'<p>No API requests yet.</p>')+panel('Platform administration','<a href="/operator">Open operator console</a>'));
  }else if(path==='/portability'){
    if(post)reject('Use GET.',405);
    const payload={version:2,merchant:m.name,links:all('SELECT title,amount,state,capacity,expires FROM links WHERE merchant=?',m.id),orders:all('SELECT id,coalesce(client_ref,ref) reference,title,amount,status,sandbox,created,reviewed FROM payments WHERE merchant=?',m.id)};
    page('Merchant export',panel('Orders and links','<p><a href="/export.json">Download portable JSON</a></p><pre>'+esc(JSON.stringify(payload,null,2))+'</pre>'));
  }else return false;
  return true;
}
export function balancePanel(r){
  const rows=all('SELECT * FROM allocations WHERE payment=? ORDER BY created',r.id);
  const total=rows.reduce((v,a)=>v+a.amount,0);
  if(!rows.length && !['open','review'].includes(r.status))return '';
  return panel('Transfer allocations',`<p>Allocated ${price(total)} · Remaining ${price(Math.max(0,r.amount-total))} · Excess ${price(Math.max(0,total-r.amount))}</p>`+(['open','review'].includes(r.status)&&!r.sandbox?form('/allocate',hidden('order',r.id)+input('amount','Verified deposit in INR')+input('reference','Bank reference'),'Record verified deposit'):''));
}
