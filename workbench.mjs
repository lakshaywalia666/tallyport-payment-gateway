import { all,one,run,seal,open,token,digest,matches } from './store.mjs';
import { transaction,review,receiver,parseCsv,paise,csvCell,reject,allowedEndpoint,audit,event } from './operations.mjs';
import { secondFactor } from './security.mjs';
import { esc,workspace } from './views.mjs';
const when=n=>n?new Date(n).toISOString().slice(0,16).replace('T',' ')+' UTC':'—';
const money=n=>'₹'+(n/100).toFixed(2);
export const input=(name,label,type='text',value='',required=true)=>`<label>${esc(label)}<input name="${name}" type="${type}" value="${esc(value)}" ${required?'required':''}></label>`;
export const form=(path,fields,action)=>`<form method="post" action="${esc(path)}">${fields}<button>${esc(action)}</button></form>`;
const hidden=(name,value)=>`<input type="hidden" name="${name}" value="${esc(value)}">`;
const panel=(title,body)=>`<section class="panel"><h2>${esc(title)}</h2>${body}</section>`;
const grid=(columns,rows)=>rows.length?`<div class="scroll"><table><thead><tr>${columns.map(c=>`<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`:'<p>No records yet.</p>';
const orderLink=r=>`<a href="/payment/${r.id}">${esc(r.client_ref||r.ref)}</a>`;
const options=(name,label,items,selected='')=>`<label>${label}<select name="${name}">${items.map(([v,l])=>`<option value="${esc(v)}" ${String(v)===String(selected)?'selected':''}>${esc(l)}</option>`).join('')}</select></label>`;
const clean=(v,max=120)=>{if(!v?.trim()||v.length>max)reject('Check the text length.');return v.trim();};
const password=async(m,b)=>{if(typeof b.password!=='string'||b.password.length>256||!await matches(b.password,m.hash)||m.totp&&!secondFactor(m,b.code))reject('Incorrect password.',403);};
const passwordInput=()=>input('password','Confirm password','password')+input('code','Authenticator code (if enabled)','text','',false);
const merchantSites=m=>all('SELECT * FROM sites WHERE merchant=? ORDER BY created DESC',m.id);
const sections=[['/stores','Websites'],['/reconcile','Bank reconciliation'],['/reports','Reports'],['/support','Support cases'],['/audit','Audit log'],['/account','Account protection'],['/invoices','Invoices'],['/team','Team'],['/workspace','Switch workspace'],['/brand','Branding'],['/portability','Export workspace'],['/processors','Payment providers'],['/operations','Service health'],['/domains','Domains'],['/close','Daily close'],['/privacy','Privacy'],['/adjustments','Refunds and disputes']];
export const menu=()=>`<div class="tabs">${sections.map(([href,label])=>`<a href="${href}">${label}</a>`).join('')}</div>`;
function refundProvider(id){
  return one("SELECT 'Razorpay' name FROM provider_orders WHERE payment=? UNION ALL SELECT 'Stripe' FROM stripe_orders WHERE payment=?",id,id)?.name;
}
export function extraDetail(m,r){
  const provider=refundProvider(r.id);
  const history=all('SELECT * FROM history WHERE merchant=? AND payment=? ORDER BY id DESC',m.id,r.id);
  const records=all('SELECT kind,remote,status,amount,deadline FROM provider_adjustments WHERE payment=? ORDER BY updated DESC',r.id);
  const adjustments=records.length?panel('Provider refunds and disputes',grid(['Type','Provider ID','Status','Amount','Respond by'],records.map(a=>[a.kind,esc(a.remote),esc(a.status),money(a.amount),when(a.deadline)]))):'';
  return adjustments+panel('Order timeline',grid(['Time','Event','Details'],history.map(h=>[when(h.created),esc(h.kind),esc(h.detail)])))+
    (r.status==='paid'?panel('After payment',`<p><a href="/receipt/${r.id}">Printable receipt</a></p>`+form('/actions',hidden('id',r.id)+hidden('action','fulfil'),'Mark fulfilled')+(provider?(provider==='Razorpay'?'<p><a href="/processors">Manage Razorpay refunds</a></p>':'<p>Issue refunds in Stripe. Updates appear here.</p>'):form('/actions',hidden('id',r.id)+hidden('action','refund')+input('amount','Refund already sent (INR)')+input('reference','Outbound bank reference'),'Record refund'))+form('/actions',hidden('id',r.id)+hidden('action','reverse')+input('reason','Reason for reversing the confirmation')+passwordInput(),'Reverse confirmation')):'')+
    panel('Customer support',form('/actions',hidden('id',r.id)+hidden('action','case')+input('subject','Issue'),'Open case'));
}
export async function workbench({path,url,post,m,read,html,go,origin,send,approveReview}){
  if(!['/stores','/reconcile','/reports','/reports.csv','/support','/audit','/actions','/brand','/link-controls','/close','/adjustments'].includes(path))return false;
  const page=(title,content)=>html(workspace(m,path,title,`<h1>${esc(title)}</h1>${menu()}${content}`));
  const b=post?await read():{};
  if(path==='/stores'){
    let secret='';
    if(post){
      await password(m,b);
      transaction(()=>{
        if(b.action==='create'){
          let domain;try{domain=new URL(b.domain);}catch{reject('Enter an HTTPS store origin.');}
          if(domain.protocol!=='https:'||domain.username||domain.password)reject('Enter an HTTPS store origin.');
          const id=token(),key=token(),name=clean(b.name);
          run('INSERT INTO sites VALUES(?,?,?,?,?,?,?,?)',id,m.id,name,domain.origin,allowedEndpoint(b.endpoint),seal(key),b.mode==='test'?1:0,Date.now());
          secret='Webhook signing secret: '+key;
          audit(m.id,null,'site.created',name);
        } else {
          const site=one('SELECT * FROM sites WHERE merchant=? AND id=?',m.id,b.site);if(!site)reject('Website not found.',404);
          if(b.action==='issue'){
            const key='ts_'+token(),scope=b.scope==='read'?'read':'write';
            const days=Number(b.days||0);if(!Number.isInteger(days)||days<0||days>365)reject('Key lifetime must be 0–365 days.');
            run('INSERT INTO site_keys VALUES(?,?,?,?,?,NULL)',digest(key),site.id,clean(b.label),scope,days?Date.now()+days*86400000:null);
            secret='API key: '+key;
          }else if(b.action==='revoke')run('DELETE FROM site_keys WHERE site=? AND hash=?',site.id,b.hash);
          else if(b.action==='returns'){
            const urls={};for(const k of ['paid','review','cancel']){if(!b[k])continue;let u;try{u=new URL(b[k],site.domain);}catch{reject('Invalid return address.');}if(u.origin!==site.domain||u.username||u.password)reject('Return URLs must belong to the store origin.');urls[k]=u.href;}
            run('INSERT OR REPLACE INTO site_returns VALUES(?,?)',site.id,JSON.stringify(urls));
          }else if(b.action==='endpoint')run('UPDATE sites SET endpoint=? WHERE id=?',allowedEndpoint(b.endpoint),site.id);
          else if(b.action==='test'){
            if(!site.endpoint)reject('Configure a webhook endpoint first.');
            event({id:'test_'+token(),merchant:m.id,site:site.id,sandbox:site.sandbox,ref:'connection-test',amount:0,status:'test'},'integration.test','Test notification');
          }else if(b.action==='replay'){
            run("UPDATE deliveries SET tries=0,due=?,sent=NULL,result='Replay queued' WHERE id=? AND site=?",Date.now(),b.delivery,site.id);
          }else reject('Unknown website action.');
          audit(m.id,null,'site.'+b.action,site.name);
        }
      });
    }
    const sites=merchantSites(m);
    const admin=(s,action,fields,label)=>form('/stores',hidden('site',s.id)+hidden('action',action)+fields+passwordInput(),label);
    page('Connected websites',(secret?panel('Save this secret now','<pre>'+esc(secret)+'</pre>'):'')+panel('Add a website',form('/stores',hidden('action','create')+input('name','Store name')+input('domain','Store origin','url')+input('endpoint','Webhook URL (optional)','url','',false)+options('mode','Environment',[['test','Sandbox'],['live','Live']])+passwordInput(),'Add website'))+
      sites.map(s=>panel(s.name+(s.sandbox?' · Sandbox':' · Live'),`<p>${esc(s.domain)}</p>`+grid(['Key','Permission','Last used','Expires',''],all('SELECT * FROM site_keys WHERE site=?',s.id).map(k=>[esc(k.label),esc(k.scope),when(k.last_used),when(k.expires),admin(s,'revoke',hidden('hash',k.hash),'Revoke')]))+
      admin(s,'issue',input('label','New key name')+options('scope','Permission',[['write','Create and read orders'],['read','Read only']])+input('days','Key lifetime in days (0 = no expiry)','number','90'),'Issue key')+
      admin(s,'endpoint',input('endpoint','Webhook URL','url',s.endpoint,false),'Save endpoint')+
      admin(s,'returns',['paid','review','cancel'].map(k=>input(k,k+' return path','text',JSON.parse(one('SELECT urls FROM site_returns WHERE site=?',s.id)?.urls||'{}')[k],false)).join(''),'Save return URLs')+admin(s,'test','','Send test event')+grid(['Delivery','Attempts','Result','Retry',''],all('SELECT * FROM deliveries WHERE site=? ORDER BY rowid DESC LIMIT 20',s.id).map(d=>[esc(JSON.parse(d.payload).type),d.tries,esc(d.result),d.sent?'Delivered':when(d.due),admin(s,'replay',hidden('delivery',d.id),'Replay')])))).join(''));
  }else if(path==='/reconcile'){
    if(!m.profile)reject('Configure receiving details first.',409);
    const account=receiver(m.profile);
    const defaultMap={date:'date',ref:'reference',credit:'credit',debit:'debit'};
    const mapping=JSON.parse(one('SELECT mapping FROM imports WHERE merchant=?',m.id)?.mapping||JSON.stringify(defaultMap));
    let preview='';
    if(post && b.action==='match'){
      transaction(()=>{
        const c=one('SELECT * FROM credits WHERE merchant=? AND id=? AND payment IS NULL',m.id,b.credit);
        if(!c)reject('Credit unavailable.',409);
        const candidates=all("SELECT * FROM payments WHERE merchant=? AND sandbox=0 AND status='review' AND utr=? AND amount=?",m.id,c.utr,c.amount).filter(r=>receiver(r.profile)===c.account);
        if(candidates.length!==1||candidates[0].id!==b.order)reject('An exact, unambiguous match is required.',409);
        if(!approveReview(m,candidates[0]))return;
        review(m.id,b.order,'paid','statement','Matched bank credit '+c.id);run('UPDATE credits SET payment=? WHERE id=?',b.order,c.id);
      });go(path);return true;
    }
    if(post){
      const rows=parseCsv(String(b.csv||'').replace(/^\uFEFF/,'')),header=rows.shift();
      const map=Object.fromEntries(Object.keys(defaultMap).map(k=>[k,String(b[k]||'').trim()]));
      for(const k of ['date','ref','credit'])if(!map[k]||!header.includes(map[k]))reject('CSV column missing: '+k);
      const records=[];
      for(const row of rows){
        const cell=k=>row[header.indexOf(map[k])]||'';
        const amount=cell('credit').replaceAll(',','');if(!amount||Number(amount)===0)continue;
        if(Number(cell('debit').replaceAll(',',''))>0)reject('A row contains both debit and credit.');
        const day=cell('date'),utr=cell('ref').trim().toUpperCase();
        if(!/^\d{4}-\d\d-\d\d$/.test(day)||!/^[A-Z0-9-]{6,35}$/.test(utr))reject('Use ISO dates and bank reference numbers.');
        records.push({day,utr,amount:paise(amount)});
      }
      if(!records.length)reject('No credit rows found.');
      if(b.action==='import'){
        transaction(()=>{
          for(const r of records){
            const prev=one('SELECT * FROM credits WHERE merchant=? AND account=? AND utr=?',m.id,account,r.utr);
            if(prev&&(prev.amount!==r.amount||prev.day!==r.day))reject('Conflicting duplicate bank reference.',409);
            run('INSERT OR IGNORE INTO credits(merchant,account,utr,amount,day) VALUES(?,?,?,?,?)',m.id,account,r.utr,r.amount,r.day);
          }
          run('INSERT OR REPLACE INTO imports VALUES(?,?)',m.id,JSON.stringify(map));audit(m.id,null,'statement.imported',records.length+' credit rows');
        });go(path);return true;
      }
      preview=panel('Preview '+records.length+' credits',grid(['Date','Reference','Amount'],records.slice(0,15).map(r=>[r.day,esc(r.utr),money(r.amount)]))+form(path,hidden('action','import')+hidden('csv',b.csv)+Object.entries(map).map(([k,v])=>hidden(k,v)).join(''),'Import statement'));
    }
    const credits=all('SELECT * FROM credits WHERE merchant=? AND payment IS NULL ORDER BY id DESC LIMIT 250',m.id);
    page('Bank reconciliation',preview+panel('Import bank statement',`<p>Use credits from the current receiving account. Dates use YYYY-MM-DD and amounts are in INR.</p>`+form(path,hidden('action','preview')+Object.entries(mapping).map(([k,v])=>input(k,k+' column name','text',v,k!=='debit')).join('')+'<label>Statement CSV<textarea name="csv" required rows="5"></textarea></label>','Preview rows'))+
      panel('Unmatched credits',grid(['Date','Reference','Amount','Match'],credits.map(c=>{
        const claims=all("SELECT * FROM payments WHERE merchant=? AND utr=? AND sandbox=0 AND status='review'",m.id,c.utr).filter(r=>receiver(r.profile)===c.account);
        const exact=claims.filter(r=>r.amount===c.amount);
        const action=exact.length===1?form(path,hidden('action','match')+hidden('credit',c.id)+hidden('order',exact[0].id),'Match '+(exact[0].client_ref||exact[0].ref)):exact.length?'Duplicate claims':claims.length?'Amount mismatch':'No claim';
        return [c.day,esc(c.utr),money(c.amount),action];
      }))));
  }else if(path.startsWith('/reports')){
    const q=url.searchParams;
    if(post){
      if(path!=='/reports')reject('Use GET.',405);
      if(b.remove)run('DELETE FROM saved_filters WHERE merchant=? AND id=?',m.id,b.remove);
      else run('INSERT INTO saved_filters VALUES(?,?,?,?)',token(),m.id,clean(b.name,60),q.toString().slice(0,2000));
      go('/reports?'+q.toString());return true;
    }
    const saved=all('SELECT * FROM saved_filters WHERE merchant=? ORDER BY name',m.id);
    const conditions=['p.merchant=?','p.sandbox=?'],args=[m.id,q.get('mode')==='test'?1:0];
    const search=q.get('q')||'';
    if(search){conditions.push("(instr(lower(coalesce(client_ref,ref)||' '||title||' '||coalesce(utr,'')),lower(?))>0)");args.push(search);}
    for(const column of ['site','status','source','link'])if(q.get(column)){conditions.push('p.'+column+'=?');args.push(q.get(column));}
    for(const [key,op] of [['from','>='],['to','<']])if(q.get(key)){const ms=Date.parse(q.get(key)+'T00:00:00Z');if(!Number.isFinite(ms))reject('Invalid date.');conditions.push('p.created'+op+'?');args.push(ms+(key==='to'?86400000:0));}
    for(const [key,op] of [['min','>='],['max','<=']])if(q.get(key)){conditions.push('p.amount'+op+'?');args.push(paise(q.get(key)));}
    const where=conditions.join(' AND '),rows=all('SELECT p.*,s.name store FROM payments p LEFT JOIN sites s ON s.id=p.site WHERE '+where+' ORDER BY p.created DESC'+(path.endsWith('.csv')?'':' LIMIT 150'),...args);
    if(path.endsWith('.csv')){send(200,'text/csv','Order,Website,Created UTC,Amount INR,Status,Bank reference,Confirmation source,Fulfilled UTC\r\n'+rows.map(r=>[r.client_ref||r.ref,r.store,when(r.created),(r.amount/100).toFixed(2),r.status,r.utr,r.source,when(r.fulfilled)].map(csvCell).join(',')).join('\r\n'));return true;}
    const totals=all("SELECT coalesce(s.name,'Direct') store,p.status,count(*) n,sum(p.amount) total FROM payments p LEFT JOIN sites s ON s.id=p.site WHERE "+where+' GROUP BY p.site,p.status',...args);
    page('Collections report',`<form method="get">${input('q','Search order, title or reference','search',search,false)}${options('mode','Environment',q.get('mode')==='test'?[['test','Sandbox'],['live','Live']]:[['live','Live'],['test','Sandbox']])}${input('from','From (UTC)','date',q.get('from'),false)}${input('to','Through (UTC)','date',q.get('to'),false)}${input('min','Minimum INR','text',q.get('min'),false)}${input('max','Maximum INR','text',q.get('max'),false)}${options('site','Website',[['','All'],...merchantSites(m).map(s=>[s.id,s.name])],q.get('site'))}${options('status','Status',[['','All'],...['open','review','paid','rejected','reversed','failed','expired','cancelled'].map(s=>[s,s])],q.get('status'))}<button>Apply filters</button></form><p><a href="/reports.csv?${esc(q.toString())}" download="payments.csv">Download filtered CSV</a></p>`+form('/reports?'+q.toString(),input('name','Save this filter as'),'Save filter')+saved.map(f=>'<p><a href="/reports?'+esc(f.query)+'">'+esc(f.name)+'</a></p>').join('')+panel('Collections by website',grid(['Store','Status','Orders','Amount'],totals.map(r=>[esc(r.store),r.status,r.n,money(r.total)])))+panel('Most recent 150 matches',grid(['Order','Store','Created','Amount','Status'],rows.map(r=>[orderLink(r),esc(r.store||'Direct'),when(r.created),money(r.amount),r.status]))));
  }else if(path==='/close'){
    const day=url.searchParams.get('day')||new Date().toISOString().slice(0,10);
    const start=Date.parse(day+'T00:00:00Z'),end=start+86400000;
    if(!Number.isFinite(start))reject('Invalid report date.');
    const sums=all("SELECT status,count(*) n,sum(amount) total FROM payments WHERE merchant=? AND sandbox=0 AND reviewed>=? AND reviewed<? GROUP BY status",m.id,start,end);
    const refunds=one('SELECT coalesce(sum(f.amount),0) n FROM refunds f JOIN payments p ON p.id=f.payment WHERE f.merchant=? AND p.sandbox=0 AND f.created>=? AND f.created<?',m.id,start,end).n;
    const unmatched=one('SELECT count(*) n,coalesce(sum(amount),0) total FROM credits WHERE merchant=? AND day=? AND payment IS NULL',m.id,day);
    const outstanding=one("SELECT count(*) n,min(created) oldest,sum(amount) total FROM payments WHERE merchant=? AND sandbox=0 AND status='review'",m.id);
    const links=all("SELECT l.title,(SELECT count(*) FROM history WHERE merchant=l.merchant AND kind='link.opened' AND detail=l.id) opens,count(p.id) starts,sum(CASE WHEN p.status='paid' THEN 1 ELSE 0 END) paid FROM links l LEFT JOIN payments p ON p.link=l.id WHERE l.merchant=? GROUP BY l.id",m.id);
    page('Daily close','<form method="get">'+input('day','Report date (UTC)','date',day)+'<button>Run report</button></form>'+panel('Reviewed on '+day,grid(['Status','Orders','Amount'],sums.map(r=>[r.status,r.n,money(r.total)])))+panel('Reconciliation','<p>Recorded refunds: '+money(refunds)+'</p><p>Unmatched credits dated '+day+': '+unmatched.n+' · '+money(unmatched.total)+'</p><p>Currently awaiting review: '+outstanding.n+' · '+money(outstanding.total||0)+' · oldest '+when(outstanding.oldest)+'</p>')+panel('Lifetime payment-link performance',grid(['Link','Opens','Checkout starts','Confirmed'],links.map(r=>[esc(r.title),r.opens,r.starts,r.paid]))));
  }else if(path==='/adjustments'&&!post){
    const pageNumber=Number(url.searchParams.get('page')||1);
    if(!Number.isInteger(pageNumber)||pageNumber<1||pageNumber>100000)reject('Invalid page.');
    const rows=all('SELECT a.*,p.client_ref,p.ref,p.sandbox FROM provider_adjustments a JOIN payments p ON p.id=a.payment WHERE p.merchant=? ORDER BY a.updated DESC,a.remote LIMIT 51 OFFSET ?',m.id,(pageNumber-1)*50);
    page('Refunds and disputes',grid(['Order','Environment','Provider','Type','Status','INR','Evidence deadline'],rows.slice(0,50).map(a=>['<a href="/payment/'+a.payment+'">'+esc(a.client_ref||a.ref)+'</a>',a.sandbox?'Test':'Live',esc(a.provider),esc(a.kind),esc(a.status),money(a.amount),when(a.deadline)]))+'<p>'+(pageNumber>1?'<a href="?page='+(pageNumber-1)+'">Previous</a> ':'')+(rows.length>50?'<a href="?page='+(pageNumber+1)+'">Next</a>':'')+'</p>');
  }else if(path==='/audit'){
    page('Audit log',grid(['UTC','Event','Details'],all('SELECT * FROM history WHERE merchant=? ORDER BY id DESC LIMIT 200',m.id).map(r=>[when(r.created),esc(r.kind),esc(r.detail)])));
  }else if(path==='/support'){
    if(post){const c=one('SELECT * FROM cases WHERE merchant=? AND id=?',m.id,b.id);if(!c)reject('Unknown case.',404);
      if(b.assignee)run('INSERT OR REPLACE INTO case_assignments VALUES(?,?)',c.id,clean(b.assignee,80));
      run("UPDATE cases SET notes=notes||?,state=? WHERE id=?",'\n'+when(Date.now())+' '+clean(b.note,1000),b.state==='closed'?'closed':'open',c.id);go(path);return true;}
    page('Support cases',all('SELECT * FROM cases WHERE merchant=? ORDER BY created DESC LIMIT 100',m.id).map(c=>panel(c.subject,`<p>${esc(c.state)} · <a href="/payment/${c.payment}">Order details</a></p><pre>${esc(c.notes)}</pre>`+form(path,hidden('id',c.id)+input('note','Add a note')+input('assignee','Assigned to','text',one('SELECT assignee FROM case_assignments WHERE ticket=?',c.id)?.assignee,false)+options('state','Status',[['open','Open'],['closed','Closed']]),'Update case'))).join('')||'<p>No cases yet. Open a case from an order.</p>');
  }else if(path==='/actions' && post){
    const r=one('SELECT * FROM payments WHERE merchant=? AND id=?',m.id,b.id);if(!r)reject('Order not found.',404);
    if(b.action==='reverse')await password(m,b);
    transaction(()=>{
      if(b.action==='case'){run('INSERT INTO cases(id,merchant,payment,subject,created) VALUES(?,?,?,?,?)',token(),m.id,r.id,clean(b.subject),Date.now());}
      else if(b.action==='reverse'){review(m.id,r.id,'reversed','merchant',clean(b.reason));}
      else if(b.action==='fulfil'&&r.status==='paid'){if(r.fulfilled)return;run('UPDATE payments SET fulfilled=? WHERE id=?',Date.now(),r.id);}
      else if(b.action==='refund'&&r.status==='paid'){
        if(refundProvider(r.id))reject('Manage this refund through the connected payment provider.',409);
        const amount=paise(b.amount),reference=clean(b.reference,80).toUpperCase();
        const old=one('SELECT * FROM refunds WHERE merchant=? AND reference=?',m.id,reference);
        if(old){if(old.payment!==r.id||old.amount!==amount)reject('Refund reference conflict.',409);return;}
        const used=one('SELECT coalesce(sum(amount),0) n FROM refunds WHERE payment=?',r.id).n;
        if(amount+used>r.amount)reject('Refunds exceed the received amount.',409);
        run('INSERT INTO refunds VALUES(?,?,?,?,?,?)',token(),m.id,r.id,amount,reference,Date.now());
        event(r,'refund.updated',reference+' · recorded');
      }else reject('Action unavailable.');
      audit(m.id,r.id,'order.'+b.action,b.reference||b.subject||b.reason||'Merchant');
    });go('/payment/'+r.id);
  }else if(path==='/brand'){
    if(post){const logo=(b.logo||'').trim();if(logo&&(!/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(logo)||logo.length>90000))reject('Supply a PNG data URL under 65 KB.');const brand={logo,name:clean(b.name,80),contact:clean(b.contact,180),policy:clean(b.policy,1000)};run('UPDATE merchants SET brand=? WHERE id=?',JSON.stringify(brand),m.id);go(path);return true;}
    const brand=JSON.parse(m.brand);
    page('Checkout branding',panel('Buyer information',form(path,input('name','Trading name','text',brand.name||m.name)+input('logo','Logo PNG data URL (optional)','text',brand.logo,false)+input('contact','Customer support contact','text',brand.contact)+input('policy','Refund policy','text',brand.policy),'Save branding')));
  }else if(path==='/link-controls'&&post){
    const link=one('SELECT * FROM links WHERE merchant=? AND id=?',m.id,b.id);if(!link)reject('Link not found.',404);
    if(b.action==='duplicate')run("INSERT INTO links(id,merchant,title,amount,capacity,min_amount,max_amount,site) SELECT ?,merchant,title,amount,capacity,min_amount,max_amount,site FROM links WHERE id=?",token(),link.id);
    else if(['active','paused','archived'].includes(b.action))run('UPDATE links SET state=? WHERE id=?',b.action,link.id);
    else reject('Unknown link action.');
    go('/links');
  }else reject('Method unavailable.',405);
  return true;
}
