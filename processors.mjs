import {partnerAction,partnerPanel,partnerEvent} from './partner-products.mjs';
import {closeCheckout,recordAdjustment,sequence} from './aftersales.mjs';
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
 CREATE TABLE IF NOT EXISTS refund_requests(id TEXT PRIMARY KEY,payment TEXT NOT NULL,request_ref TEXT NOT NULL,amount INTEGER NOT NULL,remote TEXT,status TEXT NOT NULL,UNIQUE(payment,request_ref));
 INSERT OR IGNORE INTO refund_requests SELECT id,payment,'original',amount,remote,status FROM provider_refunds;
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
  }else if(['expired','cancelled'].includes(data.status)){
    closeCheckout(r,data.status==='expired'?'expired':'cancelled','razorpay');
  }
}
async function razorAdjustment(c,entity,kind){
  const pattern=kind==='refund'?/^rfnd_[A-Za-z0-9]+$/:/^disp_[A-Za-z0-9]+$/;
  if(!pattern.test(entity?.id||''))reject('Invalid provider adjustment ID.');
  const cfg=open(c.config);
  await sequence('rz:'+c.id+':'+entity.id,async()=>{
    const item=await call(cfg,(kind==='refund'?'refunds/':'disputes/')+entity.id);
    if(item.id!==entity.id||!/^pay_[A-Za-z0-9]+$/.test(item.payment_id||''))reject('Provider adjustment mismatch.',409);
    let o=one('SELECT * FROM provider_orders WHERE connection=? AND provider_payment=?',c.id,item.payment_id);
    if(!o){
      const links=await call(cfg,'payment_links?payment_id='+item.payment_id);
      for(const link of links.payment_links||[]){
        const candidate=one('SELECT * FROM provider_orders WHERE connection=? AND reference=?',c.id,link.reference_id);
        if(!candidate)continue;
        await sync(one('SELECT * FROM payments WHERE id=?',candidate.payment),candidate,link.id);
        o=one('SELECT * FROM provider_orders WHERE payment=? AND provider_payment=?',candidate.payment,item.payment_id);
        if(!o)reject('Awaiting verified capture.',503);
        break;
      }
    }
    if(!o)return;
    let currency=item.currency;
    if(!currency && kind==='refund'){
      const payment=await call(cfg,'payments/'+item.payment_id);
      if(payment.id!==item.payment_id)reject('Refund payment mismatch.',409);
      currency=payment.currency;
    }
    if(currency!=='INR')reject('Adjustment currency mismatch.',409);
    const order=one('SELECT * FROM payments WHERE id=?',o.payment);
    transaction(()=>{
      recordAdjustment(order,{provider:'razorpay',connection:c.id,remote:item.id,kind,status:item.status,amount:item.amount,deadline:item.respond_by?item.respond_by*1000:null});
      if(kind==='refund')run('UPDATE refund_requests SET remote=?,status=? WHERE payment=? AND amount=? AND (remote=? OR id=?)',item.id,item.status,o.payment,item.amount,item.id,item.receipt||'');
    });
  });
}
export async function providerHook(req,res,id){
  const c=one('SELECT * FROM connections WHERE id=?',id);if(!c)reject('Unknown endpoint.',404);
  const chunks=[];let len=0;for await(const part of req){len+=part.length;if(len>262144)reject('Body too large.',413);chunks.push(part);}
  const raw=Buffer.concat(chunks),sig=req.headers['x-razorpay-signature']||'';
  const expected=createHmac('sha256',open(c.config).hook).update(raw).digest('hex');
  if(!/^[a-f0-9]{64}$/.test(sig)||!timingSafeEqual(Buffer.from(expected),Buffer.from(sig)))reject('Invalid notification signature.',403);
  let data;try{data=JSON.parse(raw);}catch{reject('Malformed notification.');}
  if(['payment_link.paid','payment_link.expired','payment_link.cancelled'].includes(data.event)){
    const entity=data.payload?.payment_link?.entity;
    const row=one('SELECT * FROM provider_orders WHERE connection=? AND reference=?',id,entity?.reference_id||'');
    if(row)await sync(one('SELECT * FROM payments WHERE id=?',row.payment),row,entity.id);
  }else if(['refund.created','refund.processed','refund.failed'].includes(data.event)){
    await razorAdjustment(c,data.payload?.refund?.entity,'refund');
  }else if(data.event?.startsWith('payment.dispute.')){
    await razorAdjustment(c,data.payload?.dispute?.entity,'dispute');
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
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(b.month))reject('Choose a month.');
      const page=Number(b.page||1);
      if(!Number.isSafeInteger(page)||page<1||page>100000)reject('Invalid settlement page.');
      const [year,month]=b.month.split('-');const data=await call(open(c.config),'settlements/recon/combined?year='+year+'&month='+Number(month)+'&count=100&skip='+(page-1)*100);
      if(!Array.isArray(data.items))reject('Unexpected settlement report.',502);
      report='<h2>Settlement reconciliation · page '+page+'</h2><p>'+data.items.length+' entries for '+esc(b.month)+'</p><pre>'+esc(JSON.stringify(data.items.map(i=>({type:i.type,amount:i.amount,fee:i.fee,credit:i.credit,debit:i.debit,settlement:i.settlement_id,utr:i.settlement_utr})),null,2))+'</pre>';
    }else if(b.action==='refund'){
      const o=one("SELECT o.*,p.amount,p.status FROM provider_orders o JOIN payments p ON o.payment=p.id WHERE o.connection=? AND p.id=? AND p.status='paid'",c.id,b.order);
      if(!o?.provider_payment)reject('Choose a confirmed order from this connection.',404);
      const amount=paise(b.amount);if(amount>o.amount)reject('Amount exceeds payment.');
      const reference=String(b.reference||'').trim();
      if(!/^[A-Za-z0-9._-]{1,80}$/.test(reference))reject('Enter a stable refund request reference.');
      const row=transaction(()=>{
        const old=one('SELECT * FROM refund_requests WHERE payment=? AND request_ref=?',o.payment,reference);
        if(old){if(old.amount!==amount)reject('A different refund already exists for this order.',409);return old;}
        const confirmed=one('SELECT coalesce(sum(amount),0) total FROM refunds WHERE payment=?',o.payment).total;
        const requests=one("SELECT coalesce(sum(q.amount),0) total FROM refund_requests q WHERE q.payment=? AND status NOT IN ('failed','canceled') AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.payment=q.payment AND f.reference=q.remote)",o.payment).total;
        const external=one(`SELECT coalesce(sum(a.amount),0) total FROM provider_adjustments a
          WHERE a.payment=? AND a.kind='refund' AND a.status='pending'
          AND NOT EXISTS (SELECT 1 FROM refund_requests q WHERE q.payment=a.payment AND q.remote=a.remote)`,o.payment).total;
        if(amount+confirmed+requests+external>o.amount)reject('Refund exceeds the remaining unreserved balance.',409);
        const id=token().slice(0,32);run('INSERT INTO refund_requests VALUES(?,?,?,?,NULL,?)',id,o.payment,reference,amount,'requested');return one('SELECT * FROM refund_requests WHERE id=?',id);
      });
      const cfg=open(c.config),refund=row.remote?await call(cfg,'refunds/'+row.remote):await call(cfg,'payments/'+o.provider_payment+'/refund',{amount,speed:'normal',...(row.id.length===32?{receipt:row.id}:{})},{'X-Refund-Idempotency':row.id});
      if(refund.payment_id!==o.provider_payment||refund.amount!==amount||!/^rfnd_[A-Za-z0-9]+$/.test(refund.id))reject('Provider refund mismatch.',409);
      run('UPDATE refund_requests SET remote=? WHERE id=?',refund.id,row.id);
      await razorAdjustment(c,refund,'refund');
      report='<p>Provider refund '+esc(refund.id)+' · '+esc(refund.status)+'</p>';
    }else reject('Unknown provider action.');
  }
  const pass=input('password','Current password','password')+(m.totp?input('code','Authenticator code'):'');
  const action=(c,a,body,label)=>form(path,'<input type="hidden" name="connection" value="'+c.id+'"><input type="hidden" name="action" value="'+a+'">'+body+pass,label);
  const connections=all('SELECT * FROM connections WHERE merchant=?',m.id);
  html(workspace(m,path,'Payment providers','<h1>Payment providers</h1>'+menu()+'<p><a href="/stripe">Connect Stripe Checkout</a></p>'+report+'<section class="panel"><h2>Connect Razorpay</h2><p>Use your own activated merchant account. Provider pricing applies. Add a test connection first.</p>'+form(path,'<input type="hidden" name="action" value="connect">'+input('name','Connection name')+input('key','Key ID')+input('secret','API secret','password')+input('hook','New webhook signing secret (16+ characters)','password')+pass,'Save connection')+'</section>'+connections.map(c=>'<section class="panel"><h2>'+esc(c.name)+(c.test?' · Test':' · Live')+'</h2><p>Subscribe to payment link paid, expired and cancelled events, refund lifecycle events and payment dispute events at <code>'+esc(origin)+'/hooks/razorpay/'+c.id+'</code>.</p>'+action(c,'route','<label>Use provider for new website orders<select name="site">'+all('SELECT * FROM sites WHERE merchant=? AND sandbox=?',m.id,c.test).map(s=>'<option value="'+s.id+'">'+esc(s.name)+'</option>').join('')+'</select></label>','Assign connection')+action(c,'settlements',input('month','Settlement month','month')+input('page','Page (100 entries per page)','number','1'),'Fetch report')+action(c,'refund',input('order','Tallyport order ID')+input('amount','Refund amount INR')+input('reference','Refund request reference (use original for pre-upgrade requests)'),'Request or check refund')+partnerPanel(c,pass)+'</section>').join('')));
  return true;
}
