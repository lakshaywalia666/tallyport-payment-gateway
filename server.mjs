import http from 'node:http';
import { readFileSync } from 'node:fs';
import { token,digest,passwordHash,matches,seal,open,one,all,run } from './store.mjs';
import * as view from './views.mjs';
import { sourceArchive,wooPluginZip } from './source.mjs';

import { transaction,review,event,audit,siteIdentity,deliverJobs,paise,enqueueMail } from './operations.mjs';
import { workbench,extraDetail } from './workbench.mjs';
import { accountRoutes,secondFactor } from './security.mjs';
import { commerce,teamContext,authorize,approveReview,billingJobs,invoiceLines,balancePanel } from './commerce.mjs';
import { attachProcessor,providerCheckout,providerHook,processorAdmin } from './processors.mjs';
import { passkeyRoute } from './passkeys.mjs';
import { checkHost,domainAdmin,checkoutOrigin } from './domains.mjs';
import { backupTick } from './backup-worker.mjs';
import {attachStripe,stripeHook,stripeCheckout,stripeAdmin} from './stripe.mjs';
import { privacyRoute,retentionTick,buyerHelp,caseStatus } from './privacy.mjs';
import {adjustmentSummary} from './aftersales.mjs';
import qr from './vendor/qrcode.mjs';
setInterval(()=>deliverJobs().catch(e=>console.error('Background delivery failed',e.name)),5000).unref();
const port=Number(process.env.PORT || 3000);
const host=process.env.HOST || '127.0.0.1';
const base=new URL(process.env.PUBLIC_URL || `http://127.0.0.1:${port}`);
const local=['127.0.0.1','localhost','[::1]'];
if(base.protocol!=='https:' && !(base.protocol==='http:' && local.includes(base.hostname) && local.includes(host))) throw Error('Set PUBLIC_URL to the public HTTPS origin when hosting.');
const origin=base.origin;
setInterval(()=>{try{billingJobs(makeOrder,origin);}catch(e){console.error('Invoice scheduler:',e.name);}},60000).unref();
setInterval(()=>{transaction(()=>{for(const r of all("SELECT p.* FROM payments p JOIN links l ON p.link=l.id WHERE p.status='open' AND l.capacity IS NOT NULL AND p.created<? LIMIT 100",Date.now()-30*60000)){run("UPDATE payments SET status='expired' WHERE id=?",r.id);event({...r,status:'expired'},'order.expired','Checkout reservation elapsed');}});},60000).unref();
setInterval(retentionTick,3600000).unref();
setInterval(backupTick,3600000).unref();void backupTick();
const css=readFileSync(new URL('./style.css',import.meta.url));
const js=readFileSync(new URL('./ui.js',import.meta.url));
const dummyHash=await passwordHash(token());
function fail(status,message){throw Object.assign(Error(message),{status});}
function str(value,min,max,label) {
  if(typeof value!=='string' || value.trim().length<min || value.length>max) fail(400,'Check '+label+'.');
  return value.trim();
}
const limits=new Map();
function limit(key,max) {
  const now=Date.now();
  let item=limits.get(key);
  if(!item || item.end<now){item={n:0,end:now+60000};limits.set(key,item);}
  if(++item.n>max) fail(429,'Too many requests. Try again in a minute.');
}
setInterval(()=>{for(const [k,v] of limits) if(v.end<Date.now()) limits.delete(k);run('DELETE FROM sessions WHERE expires<?',Date.now());},60000).unref();
async function body(req,isApi) {
  const type=req.headers['content-type']?.split(';')[0];
  if(type!==(isApi?'application/json':'application/x-www-form-urlencoded')) fail(415,'Unsupported form or request format.');
  const chunks=[]; let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>(req.url==='/import-workspace'?4*1024*1024:req.url==='/reconcile'?1024*1024:req.url==='/brand'?128000:16000)) fail(413,'Request too large.');chunks.push(chunk);}
  const raw=Buffer.concat(chunks).toString();
  if(!isApi) return Object.fromEntries(new URLSearchParams(raw));
  try {const data=JSON.parse(raw);if(data && typeof data==='object' && !Array.isArray(data)) return data;} catch {}
  fail(400,'Expected a JSON object.');
}
function makeOrder(m,ref,title,amount,link=null) {
  const previous=m.site?one('SELECT * FROM payments WHERE site=? AND client_ref=?',m.site,ref):one('SELECT * FROM payments WHERE merchant=? AND site IS NULL AND ref=?',m.id,ref);
  if(previous){
    if(previous.title!==title || previous.amount!==amount) fail(409,'Order reference already used with different details.');
    return previous;
  }
  if(!m.profile && !m.sandbox) fail(409,'Save receiving details before creating a checkout.');
  const id=token();
  return transaction(()=>{
    run('INSERT INTO payments(id,merchant,ref,title,amount,profile,created,site,client_ref,sandbox,link,return_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id,m.id,m.site?'site-'+id:ref,title,amount,m.sandbox?seal({name:'Sandbox',upi:'',account:''}):m.profile,Date.now(),m.site||null,ref,m.sandbox||0,link,m.domain||null);
    if(m.site)run('UPDATE payments SET return_options=(SELECT urls FROM site_returns WHERE site=?) WHERE id=?',m.site,id);
    const r=one('SELECT * FROM payments WHERE id=?',id);
    attachProcessor(r);attachStripe(r);
    event(r,'order.created',m.sandbox?'Sandbox':'Checkout');
    return r;
  });
}
function serialize(r){return {...adjustmentSummary(r),id:r.id,reference:r.client_ref||r.ref,site:r.site,sandbox:!!r.sandbox,confirmation_source:r.source,fulfilled:!!r.fulfilled,title:r.title,amount:r.amount,currency:'INR',status:r.status,checkout_url:checkoutOrigin(r.merchant,origin)+'/pay/'+r.id};}
function password(value,min=1){if(typeof value!=='string'||value.length<min||value.length>256) fail(400,'Check the password length.');return value;}
const server=http.createServer(async(req,res)=>{
  const isApi=req.url.startsWith('/v1/');
  const send=(status,type,data)=>{res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});res.end(data);};
  const html=data=>send(200,'text/html',data);
  const json=(status,data)=>send(status,'application/json',JSON.stringify(data));
  const go=path=>{res.writeHead(303,{Location:path});res.end();};
  const cookie=(value,age)=>res.setHeader('Set-Cookie',`tp_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${base.protocol==='https:'?'; Secure':''}`);
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  try {
    const alias=req.headers.host!==base.host;
    if(alias&&!checkHost(req.headers.host,new URL(req.url,origin).pathname))fail(400,'Use the configured server address.');
    const url=new URL(req.url,origin), path=url.pathname, parts=path.split('/');
    const post=req.method==='POST', ip=req.socket.remoteAddress;
    if(post && parts.length===4 && parts[1]==='hooks' && parts[2]==='stripe')return await stripeHook(req,res,parts[3]);
    if(post && parts.length===4 && parts[1]==='hooks' && parts[2]==='razorpay')return await providerHook(req,res,parts[3]);
    if(!post && req.method!=='GET') fail(405,'Unsupported method.');
    if(post && !isApi && req.headers.origin!==(alias?'https://'+req.headers.host:origin)) fail(403,'Submit the form from this server.');
    if(path==='/style.css')return send(200,'text/css',css);
    if(path==='/ui.js')return send(200,'text/javascript',js);
    if(path==='/health'){one('SELECT count(*) n FROM merchants');return json(200,{status:'ok',version:2});}
    if(path==='/openapi.json')return send(200,'application/json',readFileSync(new URL('./openapi.json',import.meta.url)));
    if(!post&&path==='/woocommerce.zip'){res.writeHead(200,{'Content-Disposition':'attachment; filename="tallyport.zip"','Content-Type':'application/zip'});return res.end(wooPluginZip());}
    if(path==='/woocommerce.php') {res.setHeader('Content-Disposition','attachment; filename="tallyport.php"');return send(200,'application/octet-stream',readFileSync(new URL('./woocommerce.php',import.meta.url)));}
    if(await accountRoutes({path,post,url,ip,limit,read:()=>body(req,false),go,html,origin}))return;
    if(isApi){
      const auth=req.headers.authorization||'';
      const m=auth.startsWith('Bearer ')?siteIdentity(auth.slice(7))||one('SELECT * FROM merchants WHERE suspended=0 AND api_hash=?',digest(auth.slice(7))):null;
      if(!m) fail(401,'Invalid merchant key.');
      res.setHeader('X-RateLimit-Limit','240');if(post)res.setHeader('X-RateLimit-Window','60');
      const requestId=token();res.setHeader('X-Request-Id',requestId);
      res.once('finish',()=>run('INSERT INTO api_log(merchant,site,request_id,path,status,created) VALUES(?,?,?,?,?,?)',m.id,m.site||null,requestId,path.slice(0,140),res.statusCode,Date.now()));
      if(post && m.scope==='read')fail(403,'Read-only key.');
      if(post && path==='/v1/orders'){
        limit('api'+m.id,240);
        const b=await body(req,true),ref=str(b.reference,1,100,'reference'),title=str(b.title,1,100,'title');
        if(!Number.isSafeInteger(b.amount)||b.amount<1||b.amount>1_000_000_000||b.currency!=='INR') fail(400,'Use INR and a positive integer amount in paise up to 1000000000.');
        return json(200,serialize(makeOrder(m,ref,title,b.amount)));
      }
      if(!post && path==='/v1/orders'){
        const page=Number(url.searchParams.get('page')||1);if(!Number.isSafeInteger(page)||page<1||page>1000000)fail(400,'Invalid page.');
        const rows=all('SELECT * FROM payments WHERE merchant=? AND site IS ? ORDER BY created DESC,id DESC LIMIT 51 OFFSET ?',m.id,m.site||null,(page-1)*50);
        return json(200,{items:rows.slice(0,50).map(serialize),next_page:rows.length>50?page+1:null});
      }
      if(!post && parts.length===4 && parts[2]==='orders'){
        const r=one('SELECT * FROM payments WHERE merchant=? AND site IS ? AND id=?',m.id,m.site||null,parts[3]);
        if(r)return json(200,serialize(r));
      }
      fail(404,'Order or route not found.');
    }
    if(['/signup','/login'].includes(path)){
      if(!post)return html(view.auth(path==='/signup'));
      limit('auth'+ip,20);
      const b=await body(req,false), email=str(b.email,3,254,'email').toLowerCase();
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail(400,'Enter a valid email address.');
      let m=one('SELECT * FROM merchants WHERE email=?',email);
      if(path==='/signup'){
        const name=str(b.name,1,80,'business name'),hash=await passwordHash(password(b.password,12));
        const ins=run('INSERT OR IGNORE INTO merchants(email,name,hash) VALUES(?,?,?)',email,name,hash);
        if(!ins.changes)fail(409,'This email already has an account. Sign in to continue.');
        m={id:ins.lastInsertRowid};
      } else if(!(await matches(password(b.password),m?.hash||dummyHash)) || !m)fail(401,'Check your email and password.');
      if(m.suspended)fail(403,'Account suspended.');
      if(path==='/login' && m.totp && !secondFactor(m,b.code))fail(401,'Enter a valid authentication or recovery code.');
      audit(Number(m.id),null,path==='/signup'?'account.created':'account.login');
      const sid=token();run('INSERT INTO sessions VALUES(?,?,?)',digest(sid),m.id,Date.now()+43200000);cookie(sid,43200);
      return go(path==='/signup'?'/settings':'/');
    }
    if(['buy','pay'].includes(parts[1]) && parts.length===3){
      if(parts[1]==='buy'){
        const link=one('SELECT * FROM links WHERE id=?',parts[2]);if(!link)fail(404,'Link not found.');
        const m=one('SELECT * FROM merchants WHERE id=?',link.merchant);
        if(m.suspended||link.state!=='active'||(link.expires && link.expires<=Date.now()))fail(410,'This payment link is unavailable.');
        if(link.capacity && one("SELECT count(*) n FROM payments WHERE link=? AND status NOT IN ('expired','rejected','reversed')",link.id).n>=link.capacity)fail(409,'This payment link has reached its limit.');
        if(!post){audit(m.id,null,'link.opened',link.id);return html(view.product(link,m));}
        limit('checkout'+ip,60);
        const b=await body(req,false);
        const qty=Number(b.quantity||1);if(!Number.isInteger(qty)||qty<1||qty>1000||link.capacity&&qty!==1)fail(400,'Invalid quantity.');
        const amount=link.max_amount?paise(b.amount):link.amount*qty;if(amount>1e9)fail(400,'Order total exceeds the supported limit.');
        if(link.max_amount && (amount<link.amount||amount>link.max_amount))fail(400,'Amount outside permitted range.');
        if(link.capacity && one("SELECT count(*) n FROM payments WHERE link=? AND status NOT IN ('expired','rejected','reversed')",link.id).n>=link.capacity)fail(409,'Link at capacity.');
        return go('/pay/'+makeOrder(m,'web-'+token().slice(0,24),link.title,amount,link.id).id);
      }
      const r=one('SELECT * FROM payments WHERE id=?',parts[2]);if(!r)fail(404,'Checkout not found.');
      const merchant=one('SELECT brand,suspended FROM merchants WHERE id=?',r.merchant);
      if(merchant.suspended)fail(403,'Checkout unavailable.');
      if(one('SELECT 1 FROM stripe_orders WHERE payment=?',r.id)){if(post)limit('provider'+ip,60);return await stripeCheckout(r,post,post?await body(req,false):{},html,go,origin);}
      if(one('SELECT 1 FROM provider_orders WHERE payment=?',r.id)){if(post)limit('provider'+ip,60);return await providerCheckout(r,post,post?await body(req,false):{},html,go);}
      if(!post)return html(view.checkout({...r,ref:r.client_ref||r.ref},open(r.profile),JSON.parse(merchant.brand),url.searchParams.get('lang')).replace('</section>',invoiceLines(r)+'<p><a href="/report-checkout/'+r.id+'">Report a problem</a></p></section>'));
      if(r.sandbox){
        const b=await body(req,false);
        if(!['paid','rejected','reversed','review'].includes(b.simulate))fail(400,'Choose a sandbox scenario.');
        transaction(()=>{
          if(r.status==='open'){run("UPDATE payments SET status='review',utr=? WHERE id=?",'TEST-'+r.id,r.id);event({...r,status:'review'},'payment.claimed','Simulated');}
          if(b.simulate!=='review')review(r.merchant,r.id,b.simulate,'sandbox');
        });return go(path);
      }
      limit('claim'+ip,60);
      const b=await body(req,false),utr=str(b.utr,6,35,'bank reference').toUpperCase();
      if(!/^[A-Z0-9-]+$/.test(utr))fail(400,'Use letters, digits or hyphens in the bank reference.');
      const updated=transaction(()=>{
        const result=run("UPDATE payments SET status='review',utr=? WHERE id=? AND status IN ('open','expired','rejected')",utr,r.id);
        if(result.changes)event({...r,status:'review'},'payment.claimed',(r.status==='expired'?'Late transfer · ':r.status==='rejected'?'Corrected reference · ':'')+utr);
        return result;
      });
      if(!updated.changes && r.utr!==utr)fail(409,'This checkout already has a submitted reference.');

      return go(path);
    }
    if(!post && parts.length===3 && ['receipt','qr'].includes(parts[1])){
      const r=one('SELECT * FROM payments WHERE id=?',parts[2]);if(!r)fail(404,'Order not found.');
      const p=open(r.profile);
      if(parts[1]==='qr'){
        if(r.sandbox||!p.upi||r.status!=='open'||one('SELECT 1 FROM provider_orders WHERE payment=? UNION ALL SELECT 1 FROM stripe_orders WHERE payment=?',r.id,r.id))fail(404,'QR unavailable.');
        const code=qr(0,'M');code.addData(view.upiUrl(r,p));code.make();return send(200,'image/svg+xml',code.createSvgTag({cellSize:4,margin:16,scalable:true}));
      }
      if(!['paid','reversed'].includes(r.status))fail(409,'Receipt unavailable.');
      return html(view.receipt(r,p).replace('</section>',invoiceLines(r)+'</section>'));
    }
    if(parts[1]==='case-status'&&!post&&parts.length===3){const record=caseStatus(parts[2]);if(!record)fail(404,'Case unavailable.');return html(view.publicPage('Support case','<p>Status: '+view.esc(record.state)+'</p>'));}
    if(parts[1]==='report-checkout' && parts.length===3){
      const r=one('SELECT id,merchant FROM payments WHERE id=?',parts[2]);if(!r)fail(404,'Unknown checkout.');
      if(!post)return html(view.publicPage('Report a checkout','<form method="post"><label>Send to<select name="category"><option value="support">Merchant support</option><option value="abuse">Report merchant to operator</option></select></label><label>Describe the problem<textarea name="reason" required maxlength="800"></textarea></label><button>Send report</button></form>'));
      limit('abuse'+ip,5);const b=await body(req,false);if(b.category!=='abuse')return html(view.publicPage('Support request received',buyerHelp(r,b,origin)));run('INSERT INTO abuse(id,merchant,reason,created) VALUES(?,?,?,?)',token(),r.merchant,str(b.reason,5,800,'description'),Date.now());return html(view.publicPage('Report received','<p>Your report is available to the platform operator.</p>'));
    }
    const sid=(req.headers.cookie||'').match(/(?:^|;\s*)tp_session=([a-f0-9]{48})(?:;|$)/)?.[1]||'';
    const identity=one('SELECT m.* FROM merchants m JOIN sessions s ON m.id=s.merchant WHERE s.hash=? AND s.expires>?',digest(sid),Date.now());
    if(path.startsWith('/passkeys/'))return await passkeyRoute({path,req,res,post,origin,read:()=>body(req,false),json,limit,ip,identity,m:identity?teamContext(identity,digest(sid)):null});
    if(!identity)return go('/login');
    if(identity.suspended)fail(403,'Account suspended.');
    const m=teamContext(identity,digest(sid));
    if(m.suspended && path!=='/workspace')fail(403,'Account suspended.');
    const context={path,url,post,m,res,identity,sid:digest(sid),makeOrder,ip,limit,read:()=>body(req,false),html,go,origin,send};
    if(!['/workspace','/logout'].includes(path))authorize(m,path,post);
    if(await privacyRoute(context)||await stripeAdmin(context)||await domainAdmin(context)||await processorAdmin(context)||await commerce(context)||await accountRoutes(context)||await workbench({...context,approveReview}))return;
    if(!post && path==='/self-host.tar.gz'){
      res.writeHead(200,{'Content-Type':'application/gzip','Content-Disposition':'attachment; filename="tallyport.tar.gz"'});
      return res.end(sourceArchive());
    }
    if(post && path==='/logout'){run('DELETE FROM sessions WHERE hash=?',digest(sid));cookie('',0);return go('/login');}
    if(path==='/settings'){
      if(!post)return html(view.profile(m,m.profile?open(m.profile):{}));
      limit('sensitive'+m.id,12);
      const b=await body(req,false);if(!await matches(password(b.password),m.hash))fail(403,'Incorrect password.');
      const p={name:str(b.name,1,80,'payee name'),upi:(b.upi||'').trim(),mc:(b.mc||'').trim(),account:(b.account||'').trim(),ifsc:(b.ifsc||'').trim().toUpperCase()};
      if(!p.upi && !p.account)fail(400,'Add at least one receiving method.');
      if(p.upi && !/^[a-zA-Z0-9._-]{2,128}@[a-zA-Z0-9.-]{2,64}$/.test(p.upi))fail(400,'Check your UPI ID.');
      if(p.mc && !/^\d{4}$/.test(p.mc))fail(400,'Check your merchant category code.');
      if((p.account||p.ifsc) && (!/^\d{6,20}$/.test(p.account)||!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(p.ifsc)))fail(400,'Enter both a valid account number and IFSC.');
      if(m.totp&&!secondFactor(m,b.code))fail(403,'Authentication code required.');
      transaction(()=>{run('UPDATE merchants SET profile=? WHERE id=?',seal(p),m.id);audit(m.id,null,'receiving.changed','Payee '+p.name+' · account ending '+(p.account.slice(-4)||'UPI only'));if(m.verified)enqueueMail(m.id,m.email,'Receiving details changed','Your Tallyport receiving details were updated. Review your audit log immediately if unexpected.');});return go('/');
    }
    if(path==='/links'){
      if(!post)return html(view.links(m,all('SELECT * FROM links WHERE merchant=? ORDER BY rowid DESC',m.id),checkoutOrigin(m.id,origin)));
      if(!m.profile)fail(409,'Add receiving details first.');
      const b=await body(req,false),title=str(b.title,1,100,'product name');
      if(!/^\d{1,8}(?:\.\d{1,2})?$/.test(b.amount))fail(400,'Enter a valid INR price.');
      const amount=Math.round(Number(b.amount)*100);if(amount<1||amount>1_000_000_000)fail(400,'Price outside supported range.');
      const capacity=Number(b.capacity||0),expires=b.expires?Date.parse(b.expires+'T23:59:59Z'):null,max=b.maximum?paise(b.maximum):null;
      if(!Number.isInteger(capacity)||capacity<0||capacity>100000||expires!==null&&(!Number.isFinite(expires)||expires<Date.now())||max!==null&&max<amount)fail(400,'Invalid link limits.');
      run('INSERT INTO links(id,merchant,title,amount,capacity,expires,max_amount) VALUES(?,?,?,?,?,?,?)',token(),m.id,title,amount,capacity||null,expires,max);return go('/links');
    }
    if(!post && path==='/integrate')return html(view.integrate(m,origin));
    if(post && path==='/key'){
      limit('sensitive'+m.id,12);
      const b=await body(req,false);if(!await matches(password(b.password),m.hash))fail(403,'Incorrect password.');
      if(m.totp&&!secondFactor(m,b.code))fail(403,'Authenticator code required.');
      const key='tp_'+token();run('UPDATE merchants SET api_hash=? WHERE id=?',digest(key),m.id);m.api_hash=true;return html(view.integrate(m,origin,key));
    }
    if(parts[1]==='payment' && parts.length===3){
      const r=one('SELECT * FROM payments WHERE merchant=? AND id=?',m.id,parts[2]);if(!r)fail(404,'Order not found.');
      if(!post)return html(view.detail(m,{...r,ref:r.client_ref||r.ref},open(r.profile)).replace('</main>',extraDetail(m,r)+balancePanel(r)+'</main>'));
      if(one('SELECT 1 FROM provider_orders WHERE payment=? UNION ALL SELECT 1 FROM stripe_orders WHERE payment=?',r.id,r.id))fail(409,'Use provider verification for this order.');
      const {decision}=await body(req,false);if(!['paid','rejected'].includes(decision))fail(400,'Invalid review decision.');
      transaction(()=>{if(decision!=='paid'||approveReview(m,r))review(m.id,r.id,decision,'merchant','Reviewer '+(m.actor||m.id));});
      return go(path);
    }
    if(!post && path==='/payments'){
      const status=url.searchParams.get('status')||'',page=Number(url.searchParams.get('page')||1);
      if(!['','open','review','paid','rejected','reversed','expired','failed','cancelled'].includes(status)||!Number.isSafeInteger(page)||page<1||page>1000000)fail(400,'Invalid filter.');
      const rows=all("SELECT * FROM payments WHERE merchant=? AND sandbox=0 AND (?='' OR status=?) ORDER BY created DESC,rowid DESC LIMIT 26 OFFSET ?",m.id,status,status,(page-1)*25);
      return html(view.ledger(m,status,rows.slice(0,25),page,rows.length>25));
    }
    if(!post && path==='/'){
      const s=one("SELECT count(*) orders,sum(status='review') review,sum(status='paid') paid,sum(CASE WHEN status='paid' THEN amount ELSE 0 END) total FROM payments WHERE merchant=? AND sandbox=0",m.id);
      return html(view.overview(m,s,all('SELECT * FROM payments WHERE merchant=? AND sandbox=0 ORDER BY created DESC,rowid DESC LIMIT 6',m.id)));
    }
    fail(404,'Page not found.');
  } catch(e){
    const status=e.status||500,msg=e.status?e.message:'The server could not complete this request.';
    if(!e.status)console.error('Request failed',e.code||e.name);
    if(isApi)return json(status,{error:msg,code:({400:'invalid_request',401:'invalid_key',403:'forbidden',404:'not_found',409:'conflict',429:'rate_limited',503:'unavailable'})[status]||'server_error'});
    send(status,'text/html',view.publicPage('Request could not be completed',`<p>${view.esc(msg)}</p><p>Use your browser’s Back button to return.</p><a href="/">Merchant workspace</a>`));
  }
});
server.requestTimeout=20000;
server.listen(port,host,()=>console.log('Tallyport ready at '+origin));
