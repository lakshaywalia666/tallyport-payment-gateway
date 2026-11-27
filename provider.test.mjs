import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {createHmac} from 'node:crypto';

test('authenticated provider notifications reconcile the original order once',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tp-provider-'));process.env.DATA_DIR=dir;
  const {db,run,one,seal}=await import('./store.mjs');
  await import('./commerce.mjs');
  const {providerHook}=await import('./processors.mjs'),{stripeHook}=await import('./stripe.mjs');
  const {deliverJobs}=await import('./operations.mjs');
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
  const now=Date.now(),secret='fixture-signing-secret',merchant=1;
  run('INSERT INTO merchants(id,email,hash,name) VALUES(?,?,?,?)',merchant,'local@invalid.test','fixture','Fixture');
  run('INSERT INTO sites VALUES(?,?,?,?,?,?,?,?)','site',merchant,'Shop','https://shop.example.test','https://shop.example.test/events',seal(secret),1,now);
  const makeOrder=id=>run("INSERT INTO payments(id,merchant,ref,title,amount,profile,created,site,client_ref,sandbox) VALUES(?,1,?,'Ticket',1200,?,?,'site',?,1)",id,id,seal({name:'Fixture'}),now,id);
  makeOrder('rzorder');makeOrder('storder');
  run('INSERT INTO connections VALUES(?,?,?,?,?)','rz',merchant,'Razorpay',seal({key:'fixture',secret:'fixture',hook:secret}),1);
  run('INSERT INTO provider_orders(payment,connection,reference,link_id) VALUES(?,?,?,?)','rzorder','rz','ref1','plink_abc');
  run('INSERT INTO stripe_accounts VALUES(?,?,?,?,?)','st',merchant,seal({key:'fixture',hook:secret}),1,'Stripe');
  run('INSERT INTO stripe_orders(payment,account,session) VALUES(?,?,?)','storder','st','cs_test_abc');
  const original=globalThis.fetch;const responses=[];
  let amount=1200;
  globalThis.fetch=async(url,options)=>{
    if(url==='https://api.razorpay.com/v1/payment_links/plink_abc')return Response.json({id:'plink_abc',reference_id:'ref1',amount,currency:'INR',amount_paid:1200,status:'paid',payments:[{status:'captured',amount:1200,payment_id:'pay_abc'}]});
    if(url==='https://api.stripe.com/v1/checkout/sessions/cs_test_abc')return Response.json({id:'cs_test_abc',client_reference_id:'storder',metadata:{tallyport_order:'storder'},amount_total:1200,currency:'inr',livemode:false,payment_status:'paid',payment_intent:'pi_abc'});
    assert.equal(url,'https://shop.example.test/events');
    const sig=createHmac('sha256',secret).update(options.headers['Tallyport-Timestamp']+'.'+options.body).digest('hex');
    assert.equal(options.headers['Tallyport-Signature'],sig);responses.push(JSON.parse(options.body));return new Response(null,{status:204});
  };
  t.after(()=>{globalThis.fetch=original;});
  function req(event,header,sign){const payload=JSON.stringify(event);const r=Readable.from([Buffer.from(payload)]);r.headers={[header]:sign(payload)};return r;}
  const res={writeHead(n){assert.equal(n,204);},end(){}};
  const rz=()=>req({event:'payment_link.paid',payload:{payment_link:{entity:{reference_id:'ref1',id:'plink_abc'}}}},'x-razorpay-signature',s=>createHmac('sha256',secret).update(s).digest('hex'));
  const bad=rz();bad.headers['x-razorpay-signature']='bad';
  await assert.rejects(providerHook(bad,res,'rz'),{status:403});
  amount=1199;await assert.rejects(providerHook(rz(),res,'rz'),{status:409});
  assert.equal(one('SELECT status FROM payments WHERE id=?','rzorder').status,'open');
  amount=1200;await providerHook(rz(),res,'rz');await providerHook(rz(),res,'rz');
  const stripe=()=>req({type:'checkout.session.completed',data:{object:{id:'cs_test_abc',client_reference_id:'storder'}}},'stripe-signature',s=>{const ts=Math.floor(Date.now()/1000);return 't='+ts+',v1='+createHmac('sha256',secret).update(ts+'.'+s).digest('hex');});
  await stripeHook(stripe(),res,'st');await stripeHook(stripe(),res,'st');
  assert.equal(one("SELECT count(*) n FROM payments WHERE status='paid'").n,2);
  assert.equal(one("SELECT count(*) n FROM history WHERE kind='payment.confirmed'").n,2);
  process.env.WEBHOOK_ORIGINS='https://shop.example.test';await deliverJobs();await deliverJobs();
  assert.equal(responses.length,2);assert.ok(responses.every(e=>e.sandbox&&e.order.amount===1200));
  const {partnerAction}=await import('./partner-products.mjs');
  const connection=one("SELECT * FROM connections WHERE id='rz'");
  for(const [action,remote,fields] of [
    ['payout','pout_abc',{source:'123456789',fund:'fa_abc',mode:'NEFT',amount:'1.00'}],
    ['split','trf_split',{account:'acc_abc',order:'rzorder',amount:'1.00'}],
    ['mandate','sub_abc',{plan:'plan_abc',cycles:'3'}],
    ['identifier','va_abc',{}]
  ]){
    let requests=0;
    const reference='test-'+action,body={action,reference,confirm:reference,...fields};
    const simulatedProvider=async(config,path,payload,headers)=>{
      requests++;
      if(action==='payout'){assert.ok(headers['X-Payout-Idempotency']);assert.equal(payload.amount,100);}
      if(action==='split'){assert.equal(path,'payments/pay_abc/transfers');return {items:[{id:remote,status:'processed',notes:payload.transfers[0].notes}]};}
      return {id:remote,status:'created',notes:payload.notes};
    };
    await partnerAction(connection,body,simulatedProvider);
    await partnerAction(connection,body,simulatedProvider);
    assert.equal(requests,1);
  }
});
