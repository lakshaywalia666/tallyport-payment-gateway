import {partnerAction,partnerPanel,partnerEvent} from './partner-products.mjs';
import {createHmac,createHash,timingSafeEqual} from 'node:crypto';
import {db,one,all,run,open,seal,token,matches} from './store.mjs';
import {transaction,review,reject,paise,audit} from './operations.mjs';
import {workspace,publicPage,esc} from './views.mjs';
import {secondFactor} from './security.mjs';
import {menu,input,form} from './workbench.mjs';

db.exec(`
 CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,name TEXT NOT NULL,config TEXT NOT NULL,test INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS site_processors(site TEXT PRIMARY KEY,connection TEXT NOT NULL REFERENCES connections);
 CREATE TABLE IF NOT EXISTS provider_orders(payment TEXT PRIMARY KEY,connection TEXT NOT NULL REFERENCES connections,reference TEXT UNIQUE,link_id TEXT,url TEXT,provider_payment TEXT);
 CREATE TABLE IF NOT EXISTS provider_refunds(id TEXT PRIMARY KEY,payment TEXT NOT NULL UNIQUE,amount INTEGER NOT NULL,remote TEXT,status TEXT NOT NULL);
`);
export function attachProcessor(r){
  const c=r.site&&one('SELECT connection FROM site_processors WHERE site=?',r.site);
  if(c)run('INSERT INTO provider_orders(payment,connection,reference) VALUES(?,?,?)',r.id,c.connection,token().slice(0,38));
}
function settings(row){return open(one('SELECT config FROM connections WHERE id=?',row.connection).config);}
async function call(cfg,path,body,headers={}){
  let response;
  try{response=await fetch('https://api.razorpay.com/v1/'+path,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Basic '+Buffer.from(cfg.key+':'+cfg.secret).toString('base64'),'Content-Type':'application/json',...headers},body:body?JSON.stringify(body):undefined});}
  catch{reject('Provider connection unavailable. Retry this same operation.',503);}
  if(!response.ok){await response.body?.cancel();reject('Provider returned HTTP '+response.status+'. Check account access and retry the same request.',502);}
  return response.json();
}
const locks=new Map();
async function serialized(id,fn){if(locks.has(id))return locks.get(id);const task=fn();locks.set(id,task);try{return await task;}finally{locks.delete(id);}}
async function linkFor(r,o){
  return serialized('link'+r.id,async()=>{
    const cfg=settings(o),found=await call(cfg,'payment_links?reference_id='+o.reference);
    const link=found.payment_links?.find(x=>x.reference_id===o.reference)||await call(cfg,'payment_links',{amount:r.amount,currency:'INR',accept_partial:false,reference_id:o.reference,description:r.title,notify:{sms:false,email:false}});
    if(link.reference_id!==o.reference||link.amount!==r.amount||link.currency!=='INR'||!/^plink_[A-Za-z0-9]+$/.test(link.id)||!/^https:\/\//.test(link.short_url))reject('Unexpected payment link details.',502);
    run('UPDATE provider_orders SET link_id=?,url=? WHERE payment=?',link.id,link.short_url,r.id);return link.short_url;
  });
}
async function sync(r,o,remoteId=o.link_id){
  if(!/^plink_[A-Za-z0-9]+$/.test(remoteId||''))reject('Start checkout first.',409);
  const data=await call(settings(o),'payment_links/'+remoteId);
  if(data.id!==remoteId||data.reference_id!==o.reference||data.amount!==r.amount||data.currency!=='INR')reject('Provider order mismatch.',409);
  if(data.status==='paid'){
    const payment=data.payments?.find(p=>p.status==='captured'&&p.amount===r.amount);
    if(data.amount_paid!==r.amount||!/^pay_[A-Za-z0-9]+$/.test(payment?.payment_id||''))reject('Full captured payment has not been verified.',409);
    transaction(()=>{
      const current=one('SELECT * FROM payments WHERE id=?',r.id);
      if(current.status==='paid'||current.status==='reversed')return;
      run('UPDATE provider_orders SET provider_payment=?,link_id=? WHERE payment=?',payment.payment_id,remoteId,r.id);
      run("UPDATE payments SET status='review',utr=? WHERE id=?",payment.payment_id,r.id);
      review(r.merchant,r.id,'paid','razorpay','Verified captured payment '+payment.payment_id);
    });
  }
}
export async function providerHook(req,res,id){
  const c=one('SELECT * FROM connections WHERE id=?',id);if(!c)reject('Unknown endpoint.',404);
  const chunks=[];let len=0;for await(const part of req){len+=part.length;if(len>262144)reject('Body too large.',413);chunks.push(part);}
  const raw=Buffer.concat(chunks),sig=req.headers['x-razorpay-signature']||'';
  const expected=createHmac('sha256',open(c.config).hook).update(raw).digest('hex');
  if(!/^[a-f0-9]{64}$/.test(sig)||!timingSafeEqual(Buffer.from(expected),Buffer.from(sig)))reject('Invalid notification signature.',403);
  let data;try{data=JSON.parse(raw);}catch{reject('Malformed notification.');}
  if(data.event==='payment_link.paid'){
    const entity=data.payload?.payment_link?.entity;
    const row=one('SELECT * FROM provider_orders WHERE connection=? AND reference=?',id,entity?.reference_id||'');
    if(row)await sync(one('SELECT * FROM payments WHERE id=?',row.payment),row,entity.id);
  }
  partnerEvent(c,data,createHash('sha256').update(raw).digest('hex'));
  res.writeHead(204);res.end();
}
export async function providerCheckout(r,post,b,html,go){
  const o=one('SELECT * FROM provider_orders WHERE payment=?',r.id);if(!o)return false;
  if(post){
    if(b.action==='check'){await sync(r,o);go('/pay/'+r.id);}
    else if(b.action==='start'&&r.status==='open')go(o.url||await linkFor(r,o));
    else reject('Action unavailable.');
  }else html(publicPage(r.title,`<p>${r.sandbox?'Provider test mode':'Provider checkout'} · INR ${(r.amount/100).toFixed(2)}</p><p>Status: ${esc(r.status)}</p>`+(r.status==='open'?form('/pay/'+r.id,'<input type="hidden" name="action" value="start">','Open secure checkout')+(o.link_id?form('/pay/'+r.id,'<input type="hidden" name="action" value="check">','Check payment status'):''):'')+(r.status==='paid'?'<a href="/receipt/'+r.id+'">Payment receipt</a>':'')));
  return true;
}
export async function processorAdmin({m,path,post,read,html,origin,go}){
  if(path!=='/processors')return false;
  let report='';
  if(post){
    const b=await read();
    if(!b.password||b.password.length>256||!await matches(b.password,m.hash)||m.totp&&!secondFactor(m,b.code))reject('Incorrect password.',403);
    if(b.action==='connect'){
      if(!/^rzp_(test|live)_[A-Za-z0-9]+$/.test(b.key)||!b.secret||!b.hook||b.hook.length<16||!b.name?.trim())reject('Check the key, secret, connection name and webhook secret.');
      run('INSERT INTO connections VALUES(?,?,?,?,?)',token(),m.id,b.name.trim().slice(0,80),seal({key:b.key,secret:b.secret,hook:b.hook}),b.key.startsWith('rzp_test_')?1:0);
      audit(m.id,null,'processor.connected',b.name);go(path);return true;
    }
    const c=one('SELECT * FROM connections WHERE merchant=? AND id=?',m.id,b.connection);
    if(!c)reject('Unknown connection.',404);
    if(b.action==='route'){
      const site=one('SELECT * FROM sites WHERE merchant=? AND id=? AND sandbox=?',m.id,b.site,c.test);if(!site)reject('Choose a website in the same environment.');
      transaction(()=>{run('DELETE FROM stripe_sites WHERE site=?',site.id);run('INSERT OR REPLACE INTO site_processors VALUES(?,?)',site.id,c.id);});audit(m.id,null,'processor.assigned',site.name);go(path);return true;
    }
    if(await partnerAction(c,b,call)){go(path);return true;}
    if(b.action==='settlements'){
      if(!/^\d{4}-\d{2}$/.test(b.month))reject('Choose a month.');
      const [year,month]=b.month.split('-');const data=await call(open(c.config),'settlements/recon/combined?year='+year+'&month='+Number(month)+'&count=100');
      report='<h2>Settlement reconciliation · first 100 entries</h2><pre>'+esc(JSON.stringify((data.items||[]).map(i=>({type:i.type,amount:i.amount,fee:i.fee,credit:i.credit,debit:i.debit,settlement:i.settlement_id,utr:i.settlement_utr})),null,2))+'</pre>';
    }else if(b.action==='refund'){
      const o=one("SELECT o.*,p.amount,p.status FROM provider_orders o JOIN payments p ON o.payment=p.id WHERE o.connection=? AND p.id=? AND p.status='paid'",c.id,b.order);
      if(!o?.provider_payment)reject('Choose a confirmed order from this connection.',404);
      const amount=paise(b.amount);if(amount>o.amount)reject('Amount exceeds payment.');
      const row=transaction(()=>{
        const old=one('SELECT * FROM provider_refunds WHERE payment=?',o.payment);
        if(old){if(old.amount!==amount)reject('A different refund already exists for this order.',409);return old;}
        const id=token();run('INSERT INTO provider_refunds VALUES(?,?,?,NULL,?)',id,o.payment,amount,'requested');return one('SELECT * FROM provider_refunds WHERE id=?',id);
      });
      const cfg=open(c.config),refund=row.remote?await call(cfg,'refunds/'+row.remote):await call(cfg,'payments/'+o.provider_payment+'/refund',{amount,speed:'normal'},{'X-Refund-Idempotency':row.id});
      if(refund.payment_id!==o.provider_payment||refund.amount!==amount||!/^rfnd_[A-Za-z0-9]+$/.test(refund.id))reject('Provider refund mismatch.',409);
      transaction(()=>{run('UPDATE provider_refunds SET remote=?,status=? WHERE id=?',refund.id,refund.status,row.id);if(refund.status==='processed')run('INSERT OR IGNORE INTO refunds VALUES(?,?,?,?,?,?)',row.id,m.id,o.payment,amount,refund.id,Date.now());});
      report='<p>Provider refund '+esc(refund.id)+' · '+esc(refund.status)+'</p>';
    }else reject('Unknown provider action.');
  }
  const pass=input('password','Current password','password')+(m.totp?input('code','Authenticator code'):'');
  const action=(c,a,body,label)=>form(path,'<input type="hidden" name="connection" value="'+c.id+'"><input type="hidden" name="action" value="'+a+'">'+body+pass,label);
  const connections=all('SELECT * FROM connections WHERE merchant=?',m.id);
  html(workspace(m,path,'Payment providers','<h1>Payment providers</h1>'+menu()+'<p><a href="/stripe">Connect Stripe Checkout</a></p>'+report+'<section class="panel"><h2>Connect Razorpay</h2><p>Use your own activated merchant account. Provider pricing applies. Add a test connection first.</p>'+form(path,'<input type="hidden" name="action" value="connect">'+input('name','Connection name')+input('key','Key ID')+input('secret','API secret','password')+input('hook','New webhook signing secret (16+ characters)','password')+pass,'Save connection')+'</section>'+connections.map(c=>'<section class="panel"><h2>'+esc(c.name)+(c.test?' · Test':' · Live')+'</h2><p>Subscribe to payment_link.paid at <code>'+esc(origin)+'/hooks/razorpay/'+c.id+'</code>.</p>'+action(c,'route','<label>Use provider for new website orders<select name="site">'+all('SELECT * FROM sites WHERE merchant=? AND sandbox=?',m.id,c.test).map(s=>'<option value="'+s.id+'">'+esc(s.name)+'</option>').join('')+'</select></label>','Assign connection')+action(c,'settlements',input('month','Settlement month','month'),'Fetch report')+action(c,'refund',input('order','Tallyport order ID')+input('amount','Refund amount INR'),'Request or check refund')+partnerPanel(c,pass)+'</section>').join('')));
  return true;
}
