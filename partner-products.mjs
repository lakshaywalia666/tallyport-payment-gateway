import {db,one,all,run,token,open,seal} from './store.mjs';
import {reject,paise,audit,transaction} from './operations.mjs';
import {esc} from './views.mjs';
import {form,input} from './workbench.mjs';
db.exec(`CREATE TABLE IF NOT EXISTS partner_items(id TEXT PRIMARY KEY,connection TEXT NOT NULL,kind TEXT NOT NULL,reference TEXT NOT NULL,details TEXT NOT NULL,remote TEXT,state TEXT NOT NULL,snapshot TEXT,UNIQUE(connection,reference),UNIQUE(connection,remote));
CREATE TABLE IF NOT EXISTS partner_events(id TEXT NOT NULL,connection TEXT NOT NULL,remote TEXT,kind TEXT NOT NULL,amount INTEGER,created INTEGER,PRIMARY KEY(id,connection));`);
const resources={identifier:'virtual_accounts',mandate:'subscriptions',transfer:'transfers',split:'transfers',payout:'payouts'};
const prefixes={identifier:/^va_[A-Za-z0-9]+$/,mandate:/^sub_[A-Za-z0-9]+$/,transfer:/^trf_[A-Za-z0-9]+$/,split:/^trf_[A-Za-z0-9]+$/,payout:/^pout_[A-Za-z0-9]+$/};
const hidden=(k,v)=>'<input type="hidden" name="'+k+'" value="'+esc(v)+'">';
function snapshot(c,item,data){
  if(!prefixes[item.kind].test(data.id)||data.notes?.tallyport!==item.id)reject('Provider object does not match the saved request.',409);
  const receiver=data.receivers?.find(r=>r.entity==='bank_account');
  const info={status:data.status||'created',url:data.short_url?.startsWith('https://')?data.short_url:null,account:receiver?.account_number,ifsc:receiver?.ifsc,amount_received:data.amount_paid,paid_count:data.paid_count,remaining_count:data.remaining_count};
  transaction(()=>{
    run('UPDATE partner_items SET remote=?,state=?,snapshot=? WHERE id=? AND connection=?',data.id,info.status,seal(info),item.id,c.id);
    audit(c.merchant,null,'provider.'+item.kind,info.status+' · '+item.reference);
  });
}
export async function partnerAction(c,b,call){
  const cfg=open(c.config);
  if(b.action==='refresh'||b.action==='cancel_mandate'){
    const item=one('SELECT * FROM partner_items WHERE id=? AND connection=?',b.item,c.id);if(!item)reject('Unknown request.',404);
    const remote=item.remote||b.remote;
    if(!prefixes[item.kind].test(remote||''))reject('Enter the object ID from the provider dashboard.');
    const path=resources[item.kind]+'/'+remote;
    const current=await call(cfg,path);snapshot(c,item,current);
    if(b.action==='cancel_mandate'){
      if(item.kind!=='mandate')reject('Select a mandate.');
      if(current.status!=='cancelled')snapshot(c,item,await call(cfg,path+'/cancel',{cancel_at_cycle_end:1}));
    }return true;
  }
  if(!Object.hasOwn(resources,b.action))return false;
  const kind=b.action,ref=String(b.reference||'').trim();
  if(!/^[a-zA-Z0-9._-]{1,80}$/.test(ref))reject('Use a unique merchant request reference.');
  let args;
  if(kind==='identifier')args={receivers:{types:['bank_account']},description:ref};
  if(kind==='mandate'){
    const count=Number(b.cycles);
    if(!/^plan_[A-Za-z0-9]+$/.test(b.plan)||!Number.isInteger(count)||count<1||count>120)reject('Enter a provider plan ID and 1–120 cycles.');
    args={plan_id:b.plan,total_count:count,quantity:1,customer_notify:0};
  }
  if(kind==='transfer'){
    if(!/^acc_[A-Za-z0-9]+$/.test(b.account)||b.confirm!==ref)reject('Enter an approved linked account and retype the request reference.');
    args={account:b.account,amount:paise(b.amount),currency:'INR'};
  }
  if(kind==='payout'){
    if(!/^fa_[A-Za-z0-9]+$/.test(b.fund)||!/^\d{6,24}$/.test(b.source)||!['IMPS','NEFT','RTGS'].includes(b.mode)||b.confirm!==ref||ref.length>40)reject('Check the registered fund account, source account, mode and confirmation.');
    args={account_number:b.source,fund_account_id:b.fund,amount:paise(b.amount),currency:'INR',mode:b.mode,purpose:'payout',queue_if_low_balance:false,reference_id:ref};
  }
  if(kind==='split'){
    const payment=one("SELECT o.provider_payment,p.amount FROM provider_orders o JOIN payments p ON p.id=o.payment WHERE o.connection=? AND p.id=? AND p.status='paid'",c.id,b.order);
    const amount=paise(b.amount);
    if(!payment?.provider_payment||amount>payment.amount||!/^acc_[A-Za-z0-9]+$/.test(b.account)||b.confirm!==ref)reject('Check the confirmed order, linked account, amount and confirmation.');
    args={payment:payment.provider_payment,account:b.account,amount,currency:'INR'};
  }
  const previous=one('SELECT * FROM partner_items WHERE connection=? AND reference=?',c.id,ref);
  if(previous){
    if(previous.kind!==kind||JSON.stringify(args)!==JSON.stringify(open(previous.details)))reject('Request reference conflict.',409);
    if(previous.remote)return true;
    if(!['transfer','payout'].includes(kind))reject('Creation was already attempted. Reconcile the saved request with the provider before retrying.',409);
  }
  const id=previous?.id||token().slice(0,32),item={id,kind,reference:ref};
  if(!previous)run('INSERT INTO partner_items(id,connection,kind,reference,details,state) VALUES(?,?,?,?,?,?)',id,c.id,kind,ref,seal(args),'awaiting verification');
  const headers=kind==='transfer'?{'X-Transfer-Idempotency':id}:kind==='payout'?{'X-Payout-Idempotency':id}:{};
  let result;
  if(kind==='split'){
    const {payment,...share}=args;
    const response=await call(cfg,'payments/'+payment+'/transfers',{transfers:[{...share,notes:{tallyport:id}}]});
    result=response.items?.[0];if(!result)reject('Reconcile the split request at the provider.',502);
  }else result=await call(cfg,resources[kind],{...args,notes:{tallyport:id}},headers);
  snapshot(c,item,result);return true;
}
export function partnerPanel(c,pass){
  const action=(kind,fields,label)=>form('/processors',hidden('connection',c.id)+hidden('action',kind)+fields+pass,label);
  const ref=input('reference','Unique request reference');
  const items=all('SELECT * FROM partner_items WHERE connection=? ORDER BY rowid DESC LIMIT 100',c.id);
  return '<details><summary>Virtual accounts, mandates and linked-account transfers</summary><p>Requires the corresponding product to be enabled by your provider. Live transfer requests move money.</p>'+
    action('identifier',ref,'Request customer bank identifier')+
    action('mandate',ref+input('plan','Provider plan ID')+input('cycles','Billing cycles','number','12'),'Create mandate authorisation link')+
    action('transfer',ref+input('account','Approved linked account ID')+input('amount','Amount INR')+input('confirm','Retype request reference to confirm transfer'),'Transfer to linked account')+
    action('split',ref+input('order','Confirmed Tallyport order ID')+input('account','Linked seller account ID')+input('amount','Seller share in INR')+input('confirm','Retype request reference'),'Transfer share from payment')+
    action('payout',ref+input('source','RazorpayX source account number')+input('fund','Approved beneficiary fund account ID')+input('amount','Payout INR')+'<label>Transfer mode<select name="mode"><option>NEFT</option><option>IMPS</option><option>RTGS</option></select></label>'+input('confirm','Retype request reference'),'Request bank payout')+
    items.map(item=>{
      const info=item.snapshot?open(item.snapshot):{};
      return '<section class="panel"><h3>'+esc(item.reference)+'</h3><p>'+esc(item.kind)+' · '+esc(item.state)+' · '+esc(item.remote||item.id)+'</p>'+(info.url?'<a href="'+esc(info.url)+'">Customer authorisation page</a>':'')+(info.account?'<p>Virtual account '+esc(info.account)+' · '+esc(info.ifsc)+'</p>':'')+action('refresh',hidden('item',item.id)+(item.remote?'':input('remote','Provider object ID for recovery')),'Verify provider status')+(item.kind==='mandate'&&item.remote?action('cancel_mandate',hidden('item',item.id),'Cancel at cycle end'):'')+'</section>';
    }).join('')+
    '<h3>Recent provider events</h3>'+all('SELECT kind,amount,remote FROM partner_events WHERE connection=? ORDER BY created DESC LIMIT 20',c.id).map(e=>'<p>'+esc(e.kind)+' · '+esc(e.remote)+' · '+(e.amount==null?'':(e.amount/100).toFixed(2)+' INR')+'</p>').join('')+'</details>';
}
export function partnerEvent(c,data,id){
  const entity=data.payload?.virtual_account?.entity||data.payload?.subscription?.entity||data.payload?.transfer?.entity;
  if(!entity?.id)return;
  const item=one('SELECT * FROM partner_items WHERE connection=? AND remote=?',c.id,entity.id);
  if(!item)return;
  run('INSERT OR IGNORE INTO partner_events VALUES(?,?,?,?,?,?)',id,c.id,entity.id,String(data.event),data.payload?.payment?.entity?.amount??entity.amount??null,Date.now());
}
