import {createHmac,timingSafeEqual} from 'node:crypto';
import {closeCheckout,recordAdjustment,sequence} from './aftersales.mjs';
import {db,all,one,run,seal,open,token,matches} from './store.mjs';
import {review,reject,transaction,audit} from './operations.mjs';
import {secondFactor} from './security.mjs';
import {workspace,publicPage,esc} from './views.mjs';
import {menu,form,input} from './workbench.mjs';
db.exec(`
 CREATE TABLE IF NOT EXISTS stripe_accounts(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,config TEXT NOT NULL,test INTEGER NOT NULL,name TEXT);
 CREATE TABLE IF NOT EXISTS stripe_sites(site TEXT PRIMARY KEY,account TEXT NOT NULL REFERENCES stripe_accounts);
 CREATE TABLE IF NOT EXISTS stripe_orders(payment TEXT PRIMARY KEY,account TEXT NOT NULL REFERENCES stripe_accounts,session TEXT UNIQUE,url TEXT,attempt INTEGER);
`);
export function attachStripe(r){
  const cfg=r.site&&one('SELECT account FROM stripe_sites WHERE site=?',r.site);
  if(cfg)run('INSERT INTO stripe_orders(payment,account) VALUES(?,?)',r.id,cfg.account);
}
async function request(key,path,body=null,id=null){
  const headers={Authorization:'Bearer '+key};
  if(id)headers['Idempotency-Key']=id;
  let res;try{res=await fetch('https://api.stripe.com/v1/'+path,{method:body?'POST':'GET',body,headers,redirect:'error',signal:AbortSignal.timeout(10000)});}catch{reject('Stripe unavailable. Retry the same order.',503);}
  if(!res.ok){await res.body?.cancel();reject('Stripe returned HTTP '+res.status,502);}
  return res.json();
}
export async function stripeCheckout(r,post,b,html,go,origin){
  const row=one('SELECT o.*,a.config,a.test FROM stripe_orders o JOIN stripe_accounts a ON a.id=o.account WHERE payment=?',r.id);
  if(!row)return false;
  if(!post){
    html(publicPage(r.title,`<p>${row.test?'Test checkout':'Stripe checkout'} · INR ${(r.amount/100).toFixed(2)}</p><p>Status: ${esc(r.status)}</p>`+(r.status==='open'?form('/pay/'+r.id,'<input type="hidden" name="action" value="start">','Open secure checkout')+(row.session?form('/pay/'+r.id,'<input type="hidden" name="action" value="check">','Check payment status'):''):'')+(r.status==='paid'?'<a href="/receipt/'+r.id+'">Open receipt</a>':'')));return true;
  }
  if(b.action==='check'&&row.session){await verifySession(r,row,row.session);go('/pay/'+r.id);return true;}
  if(b.action!=='start'||r.status!=='open')reject('Checkout unavailable.',409);
  if(row.url){go(row.url);return true;}
  if(row.attempt&&Date.now()-row.attempt>23*3600000)reject('Contact the merchant to reconcile the earlier attempt.',409);
  run('UPDATE stripe_orders SET attempt=coalesce(attempt,?) WHERE payment=?',Date.now(),r.id);
  const fields=new URLSearchParams({mode:'payment',client_reference_id:r.id,'metadata[tallyport_order]':r.id,'line_items[0][price_data][currency]':'inr','line_items[0][price_data][unit_amount]':String(r.amount),'line_items[0][price_data][product_data][name]':r.title,'line_items[0][quantity]':'1',success_url:origin+'/pay/'+r.id,cancel_url:origin+'/pay/'+r.id});
  const session=await request(open(row.config).key,'checkout/sessions',fields,'tallyport-'+r.id);
  if(session.client_reference_id!==r.id||!/^cs_[A-Za-z0-9_]+$/.test(session.id)||!/^https:\/\//.test(session.url))reject('Invalid Stripe checkout.',502);
  run('UPDATE stripe_orders SET session=?,url=? WHERE payment=?',session.id,session.url,r.id);go(session.url);return true;
}
async function verifySession(r,row,id,notification=''){
  if(!/^cs_[A-Za-z0-9_]+$/.test(id)||row.session&&row.session!==id)reject('Unknown provider session.',409);
  const s=await request(open(row.config).key,'checkout/sessions/'+id);
  if(s.id!==id||s.client_reference_id!==r.id||s.metadata?.tallyport_order!==r.id||s.amount_total!==r.amount||s.currency!=='inr'||s.livemode===!!row.test)reject('Provider session mismatch.',409);
  if(s.payment_status==='paid'&&/^pi_[A-Za-z0-9]+$/.test(s.payment_intent)){
    transaction(()=>{
      const current=one('SELECT status FROM payments WHERE id=?',r.id);
      if(['paid','reversed'].includes(current.status))return;
      run('UPDATE stripe_orders SET session=? WHERE payment=?',id,r.id);
      run("UPDATE payments SET status='review',utr=? WHERE id=?",s.payment_intent,r.id);review(r.merchant,r.id,'paid','stripe','Verified Stripe checkout');
    });
  }else if(s.status==='expired'){
    closeCheckout(r,'expired','stripe');
  }else if(notification==='checkout.session.async_payment_failed' && s.status==='complete' && s.payment_status==='unpaid'){
    closeCheckout(r,'failed','stripe');
  }
}
async function stripeAdjustment(account,object,kind){
  const pattern=kind==='refund'?/^re_[A-Za-z0-9]+$/:/^dp_[A-Za-z0-9]+$/;
  if(!pattern.test(object?.id||''))reject('Invalid adjustment ID.');
  const key=open(account.config).key;
  await sequence('stripe:'+account.id+':'+object.id,async()=>{
    const item=await request(key,(kind==='refund'?'refunds/':'disputes/')+object.id);
    if(item.id!==object.id || (typeof item.livemode==='boolean' && item.livemode===!!account.test))reject('Stripe adjustment mismatch.',409);
    let intent=item.payment_intent;
    if(!intent && /^ch_[A-Za-z0-9]+$/.test(item.charge||''))intent=(await request(key,'charges/'+item.charge)).payment_intent;
    if(!/^pi_[A-Za-z0-9]+$/.test(intent||''))return;
    let order=one('SELECT p.* FROM payments p JOIN stripe_orders o ON o.payment=p.id WHERE o.account=? AND p.utr=?',account.id,intent);
    if(!order){
      const sessions=await request(key,'checkout/sessions?limit=1&payment_intent='+intent);
      const session=sessions.data?.[0];
      const row=session && one('SELECT * FROM stripe_orders WHERE account=? AND payment=?',account.id,session.client_reference_id||'');
      if(!row)return;
      await verifySession(one('SELECT * FROM payments WHERE id=?',row.payment),{...row,config:account.config,test:account.test},session.id);
      order=one('SELECT * FROM payments WHERE id=? AND utr=?',row.payment,intent);
      if(!order)reject('Awaiting verified capture.',503);
    }
    if(item.currency!=='inr')reject('Adjustment currency mismatch.',409);
    recordAdjustment(order,{provider:'stripe',connection:account.id,remote:item.id,kind,status:item.status,
      amount:item.amount,deadline:item.evidence_details?.due_by?item.evidence_details.due_by*1000:null});
  });
}
export async function stripeHook(req,res,id){
  const account=one('SELECT * FROM stripe_accounts WHERE id=?',id);if(!account)reject('Unknown endpoint.',404);
  let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>262144)reject('Notification too large.',413);chunks.push(chunk);}
  const raw=Buffer.concat(chunks),parts=String(req.headers['stripe-signature']||'').split(','),timestamp=parts.find(p=>p.startsWith('t='))?.slice(2);
  if(!/^\d+$/.test(timestamp||'')||Math.abs(Date.now()/1000-Number(timestamp))>300)reject('Invalid notification time.',403);
  const expected=createHmac('sha256',open(account.config).hook).update(timestamp+'.').update(raw).digest('hex');
  if(!parts.some(p=>/^v1=[0-9a-f]{64}$/.test(p)&&timingSafeEqual(Buffer.from(p.slice(3)),Buffer.from(expected))))reject('Invalid signature.',403);
  const e=JSON.parse(raw),s=e.data?.object;
  if(['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed','checkout.session.expired'].includes(e.type)){
    const row=one('SELECT * FROM stripe_orders WHERE account=? AND payment=?',id,s?.client_reference_id||'');
    if(row)await verifySession(one('SELECT * FROM payments WHERE id=?',row.payment),{...row,config:account.config,test:account.test},s.id,e.type);
  }else if(['refund.created','refund.updated','refund.failed','charge.refund.updated'].includes(e.type)){
    await stripeAdjustment(account,s,'refund');
  }else if(e.type?.startsWith('charge.dispute.')){
    await stripeAdjustment(account,s,'dispute');
  }
  res.writeHead(204);res.end();
}
export async function stripeAdmin({path,m,post,read,html,go,origin}){
  if(path!=='/stripe')return false;
  if(post){
    const b=await read();
    if(typeof b.password!=='string'||b.password.length>256||!await matches(b.password,m.hash)||m.totp&&!secondFactor(m,b.code))reject('Authentication failed.',403);
    if(b.action==='connect'){
      if(!/^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(b.key)||!/^whsec_[A-Za-z0-9]+$/.test(b.hook)||!b.name)reject('Check the provider credentials.');
      run('INSERT INTO stripe_accounts VALUES(?,?,?,?,?)',token(),m.id,seal({key:b.key,hook:b.hook}),b.key.includes('_test_')?1:0,b.name.slice(0,80));
    }else{
      const site=one('SELECT id FROM sites WHERE merchant=? AND id=?',m.id,b.site);
      const account=one('SELECT a.id FROM stripe_accounts a JOIN sites s ON s.sandbox=a.test WHERE a.id=? AND a.merchant=? AND s.id=?',b.account,m.id,b.site);
      if(!site||!account)reject('Select a website in the same environment.');
      transaction(()=>{run('DELETE FROM site_processors WHERE site=?',site.id);run('INSERT OR REPLACE INTO stripe_sites VALUES(?,?)',site.id,account.id);});
    }
    audit(m.id,null,'stripe.configuration');go(path);return true;
  }
  const pass=input('password','Current password','password')+(m.totp?input('code','Authenticator code'):'');
  html(workspace(m,path,'Stripe','<h1>Stripe checkout</h1>'+menu()+'<section class="panel">'+form(path,'<input type="hidden" name="action" value="connect">'+input('name','Account label')+input('key','Secret or restricted key','password')+input('hook','Webhook signing secret','password')+pass,'Connect account')+'</section>'+all('SELECT * FROM stripe_accounts WHERE merchant=?',m.id).map(a=>'<section class="panel"><h2>'+esc(a.name)+'</h2><p>Subscribe to Checkout completion, asynchronous success or failure, session expiry, refund updates and charge dispute events at <code>'+esc(origin)+'/hooks/stripe/'+a.id+'</code>.</p>'+form(path,'<input type="hidden" name="account" value="'+a.id+'"><label>Route new orders for<select name="site">'+all('SELECT * FROM sites WHERE merchant=? AND sandbox=?',m.id,a.test).map(s=>'<option value="'+s.id+'">'+esc(s.name)+'</option>').join('')+'</select></label>'+pass,'Assign website')+'</section>').join('')));return true;
}
