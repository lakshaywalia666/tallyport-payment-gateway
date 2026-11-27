import http from 'node:http';
import { readFileSync } from 'node:fs';
import { token,digest,passwordHash,matches,seal,open,one,all,run } from './store.mjs';
import * as view from './views.mjs';
import { sourceArchive } from './source.mjs';

const port=Number(process.env.PORT || 3000);
const host=process.env.HOST || '127.0.0.1';
const base=new URL(process.env.PUBLIC_URL || `http://127.0.0.1:${port}`);
const local=['127.0.0.1','localhost','[::1]'];
if(base.protocol!=='https:' && !(base.protocol==='http:' && local.includes(base.hostname) && local.includes(host))) throw Error('Set PUBLIC_URL to the public HTTPS origin when hosting.');
const origin=base.origin;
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
  for await(const chunk of req){size+=chunk.length;if(size>16000) fail(413,'Request too large.');chunks.push(chunk);}
  const raw=Buffer.concat(chunks).toString();
  if(!isApi) return Object.fromEntries(new URLSearchParams(raw));
  try {const data=JSON.parse(raw);if(data && typeof data==='object' && !Array.isArray(data)) return data;} catch {}
  fail(400,'Expected a JSON object.');
}
function makeOrder(m,ref,title,amount) {
  const previous=one('SELECT * FROM payments WHERE merchant=? AND ref=?',m.id,ref);
  if(previous){
    if(previous.title!==title || previous.amount!==amount) fail(409,'Order reference already used with different details.');
    return previous;
  }
  if(!m.profile) fail(409,'Save receiving details before creating a checkout.');
  const id=token();
  run('INSERT INTO payments(id,merchant,ref,title,amount,profile,created) VALUES(?,?,?,?,?,?,?)',id,m.id,ref,title,amount,m.profile,Date.now());
  return one('SELECT * FROM payments WHERE id=?',id);
}
function serialize(r){return {id:r.id,reference:r.ref,title:r.title,amount:r.amount,currency:'INR',status:r.status,checkout_url:origin+'/pay/'+r.id};}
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
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  try {
    if(req.headers.host!==base.host) fail(400,'Use the configured server address.');
    const url=new URL(req.url,origin), path=url.pathname, parts=path.split('/');
    const post=req.method==='POST', ip=req.socket.remoteAddress;
    if(!post && req.method!=='GET') fail(405,'Unsupported method.');
    if(post && !isApi && req.headers.origin!==origin) fail(403,'Submit the form from this server.');
    if(path==='/style.css')return send(200,'text/css',css);
    if(path==='/ui.js')return send(200,'text/javascript',js);
    if(path==='/health')return json(200,{status:'ok'});
    if(isApi){
      const auth=req.headers.authorization||'';
      const m=auth.startsWith('Bearer ')?one('SELECT * FROM merchants WHERE api_hash=?',digest(auth.slice(7))):null;
      if(!m) fail(401,'Invalid merchant key.');
      if(post && path==='/v1/orders'){
        limit('api'+m.id,240);
        const b=await body(req,true),ref=str(b.reference,1,100,'reference'),title=str(b.title,1,100,'title');
        if(!Number.isSafeInteger(b.amount)||b.amount<1||b.amount>1_000_000_000||b.currency!=='INR') fail(400,'Use INR and a positive integer amount in paise up to 1000000000.');
        return json(200,serialize(makeOrder(m,ref,title,b.amount)));
      }
      if(!post && parts.length===4 && parts[2]==='orders'){
        const r=one('SELECT * FROM payments WHERE merchant=? AND id=?',m.id,parts[3]);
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
      const sid=token();run('INSERT INTO sessions VALUES(?,?,?)',digest(sid),m.id,Date.now()+43200000);cookie(sid,43200);
      return go(path==='/signup'?'/settings':'/');
    }
    if(['buy','pay'].includes(parts[1]) && parts.length===3){
      if(parts[1]==='buy'){
        const link=one('SELECT * FROM links WHERE id=?',parts[2]);if(!link)fail(404,'Link not found.');
        const m=one('SELECT * FROM merchants WHERE id=?',link.merchant);
        if(!post)return html(view.product(link,m));
        limit('checkout'+ip,60);
        return go('/pay/'+makeOrder(m,'web-'+token().slice(0,24),link.title,link.amount).id);
      }
      const r=one('SELECT * FROM payments WHERE id=?',parts[2]);if(!r)fail(404,'Checkout not found.');
      if(!post)return html(view.checkout(r,open(r.profile)));
      limit('claim'+ip,60);
      const b=await body(req,false),utr=str(b.utr,6,35,'bank reference').toUpperCase();
      if(!/^[A-Z0-9-]+$/.test(utr))fail(400,'Use letters, digits or hyphens in the bank reference.');
      const updated=run("UPDATE payments SET status='review',utr=? WHERE id=? AND status='open'",utr,r.id);
      if(!updated.changes && r.utr!==utr)fail(409,'This checkout already has a submitted reference.');
      return go(path);
    }
    const sid=(req.headers.cookie||'').match(/(?:^|;\s*)tp_session=([a-f0-9]{48})(?:;|$)/)?.[1]||'';
    const m=one('SELECT m.* FROM merchants m JOIN sessions s ON m.id=s.merchant WHERE s.hash=? AND s.expires>?',digest(sid),Date.now());
    if(!m)return go('/login');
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
      run('UPDATE merchants SET profile=? WHERE id=?',seal(p),m.id);return go('/');
    }
    if(path==='/links'){
      if(!post)return html(view.links(m,all('SELECT * FROM links WHERE merchant=? ORDER BY rowid DESC',m.id),origin));
      if(!m.profile)fail(409,'Add receiving details first.');
      const b=await body(req,false),title=str(b.title,1,100,'product name');
      if(!/^\d{1,8}(?:\.\d{1,2})?$/.test(b.amount))fail(400,'Enter a valid INR price.');
      const amount=Math.round(Number(b.amount)*100);if(amount<1||amount>1_000_000_000)fail(400,'Price outside supported range.');
      run('INSERT INTO links VALUES(?,?,?,?)',token(),m.id,title,amount);return go('/links');
    }
    if(!post && path==='/integrate')return html(view.integrate(m,origin));
    if(post && path==='/key'){
      limit('sensitive'+m.id,12);
      const b=await body(req,false);if(!await matches(password(b.password),m.hash))fail(403,'Incorrect password.');
      const key='tp_'+token();run('UPDATE merchants SET api_hash=? WHERE id=?',digest(key),m.id);m.api_hash=true;return html(view.integrate(m,origin,key));
    }
    if(parts[1]==='payment' && parts.length===3){
      const r=one('SELECT * FROM payments WHERE merchant=? AND id=?',m.id,parts[2]);if(!r)fail(404,'Order not found.');
      if(!post)return html(view.detail(m,r,open(r.profile)));
      const {decision}=await body(req,false);if(!['paid','rejected'].includes(decision))fail(400,'Invalid review decision.');
      try {
        const result=run("UPDATE payments SET status=?,reviewed=? WHERE id=? AND status='review'",decision,Date.now(),r.id);
        if(!result.changes && r.status!==decision)fail(409,'Order is no longer awaiting review.');
      }catch(e){if(e.errcode===2067)fail(409,'This bank reference was already confirmed for another order.');throw e;}
      return go(path);
    }
    if(!post && path==='/payments'){
      const status=url.searchParams.get('status')||'',page=Number(url.searchParams.get('page')||1);
      if(!['','open','review','paid','rejected'].includes(status)||!Number.isSafeInteger(page)||page<1||page>1000000)fail(400,'Invalid filter.');
      const rows=all("SELECT * FROM payments WHERE merchant=? AND (?='' OR status=?) ORDER BY created DESC,rowid DESC LIMIT 26 OFFSET ?",m.id,status,status,(page-1)*25);
      return html(view.ledger(m,status,rows.slice(0,25),page,rows.length>25));
    }
    if(!post && path==='/'){
      const s=one("SELECT count(*) orders,sum(status='review') review,sum(status='paid') paid,sum(CASE WHEN status='paid' THEN amount ELSE 0 END) total FROM payments WHERE merchant=?",m.id);
      return html(view.overview(m,s,all('SELECT * FROM payments WHERE merchant=? ORDER BY created DESC,rowid DESC LIMIT 6',m.id)));
    }
    fail(404,'Page not found.');
  } catch(e){
    const status=e.status||500,msg=e.status?e.message:'The server could not complete this request.';
    if(!e.status)console.error('Request failed',e.code||e.name);
    if(isApi)return json(status,{error:msg});
    send(status,'text/html',view.publicPage('Request could not be completed',`<p>${view.esc(msg)}</p><p>Use your browser’s Back button to return.</p><a href="/">Merchant workspace</a>`));
  }
});
server.requestTimeout=20000;
server.listen(port,host,()=>console.log('Tallyport ready at '+origin));
