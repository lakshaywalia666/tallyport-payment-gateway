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
  const routes=new Map();
  let amount=1200;
  globalThis.fetch=async(url,options)=>{
    if(routes.has(url)){
      const fixture=routes.get(url);
      return Response.json(typeof fixture==='function'?fixture(options):fixture);
    }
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
  const stripeEvent=(type,object)=>stripeHook(req({type,data:{object}},'stripe-signature',s=>{
    const ts=Math.floor(Date.now()/1000);
    return 't='+ts+',v1='+createHmac('sha256',secret).update(ts+'.'+s).digest('hex');
  }),res,'st');
  const razorEvent=(event,kind,entity)=>providerHook(req({event,payload:{[kind]:{entity}}},'x-razorpay-signature',
    s=>createHmac('sha256',secret).update(s).digest('hex')),res,'rz');
  const stripeApi='https://api.stripe.com/v1/',razorApi='https://api.razorpay.com/v1/';
  const {adjustmentSummary}=await import('./aftersales.mjs');

  await t.test('duplicate and stale Stripe notifications use the current refund and dispute state',async()=>{
    const refund={id:'re_partial',amount:300,currency:'inr',payment_intent:'pi_abc',status:'succeeded'};
    routes.set(stripeApi+'refunds/'+refund.id,refund);
    await stripeEvent('refund.created',refund);
    await stripeEvent('refund.updated',refund);
    assert.equal(adjustmentSummary({id:'storder'}).refunded_amount,300);
    assert.equal(one("SELECT count(*) n FROM history WHERE kind='refund.updated'").n,1);
    refund.status='failed';
    await stripeEvent('refund.created',{id:refund.id,status:'succeeded'});
    assert.equal(adjustmentSummary({id:'storder'}).refunded_amount,0);
    const dispute={id:'dp_one',charge:'ch_fixture',amount:800,currency:'inr',status:'needs_response',evidence_details:{due_by:1900000000}};
    routes.set(stripeApi+'disputes/'+dispute.id,dispute);
    routes.set(stripeApi+'charges/ch_fixture',{id:'ch_fixture',payment_intent:'pi_abc'});
    await stripeEvent('charge.dispute.created',dispute);
    assert.equal(adjustmentSummary({id:'storder'}).disputes[0].deadline,1900000000000);
    dispute.status='won';
    await stripeEvent('charge.dispute.closed',dispute);
    assert.equal(adjustmentSummary({id:'storder'}).disputes[0].status,'won');
    assert.equal(adjustmentSummary({id:'rzorder'}).disputes.length,0);
  });

  await t.test('a dispute arriving before capture is linked to the verified Razorpay order',async()=>{
    makeOrder('late');
    run('INSERT INTO provider_orders(payment,connection,reference,link_id) VALUES(?,?,?,?)','late','rz','refLate','plink_late');
    const dispute={id:'disp_late',amount:600,currency:'INR',status:'open',payment_id:'pay_late',respond_by:1900000000};
    const link={id:'plink_late',reference_id:'refLate',amount:1200,currency:'INR',status:'paid',amount_paid:1200,payments:[{status:'captured',amount:1200,payment_id:'pay_late'}]};
    routes.set(razorApi+'disputes/'+dispute.id,dispute);
    routes.set(razorApi+'payment_links?payment_id=pay_late',{payment_links:[link]});
    routes.set(razorApi+'payment_links/plink_late',link);
    await razorEvent('payment.dispute.created','dispute',dispute);
    assert.equal(one("SELECT status FROM payments WHERE id='late'").status,'paid');
    assert.equal(adjustmentSummary({id:'late'}).disputes[0].remote,'disp_late');
    link.status='cancelled';
    await razorEvent('payment_link.cancelled','payment_link',link);
    assert.equal(one("SELECT status FROM payments WHERE id='late'").status,'paid');
  });

  await t.test('failed, expired and cancelled checkouts are recorded once',async()=>{
    for(const [type,id,status,remoteStatus] of [
      ['checkout.session.async_payment_failed','failedorder','failed','complete'],
      ['checkout.session.expired','expiredorder','expired','expired']
    ]){
      makeOrder(id);
      const session='cs_test_'+id;
      run('INSERT INTO stripe_orders(payment,account,session) VALUES(?,?,?)',id,'st',session);
      const info={id:session,client_reference_id:id,metadata:{tallyport_order:id},amount_total:1200,currency:'inr',livemode:false,payment_status:'unpaid',status:remoteStatus};
      routes.set(stripeApi+'checkout/sessions/'+session,info);
      await stripeEvent(type,info);await stripeEvent(type,info);
      assert.equal(one('SELECT status FROM payments WHERE id=?',id).status,status);
      assert.equal(one('SELECT count(*) n FROM history WHERE payment=? AND kind=?',id,'payment.'+status).n,1);
    }
    makeOrder('cancelledorder');
    run('INSERT INTO provider_orders(payment,connection,reference,link_id) VALUES(?,?,?,?)','cancelledorder','rz','refCancel','plink_cancel');
    const cancelled={id:'plink_cancel',reference_id:'refCancel',currency:'INR',amount:1200,status:'cancelled'};
    routes.set(razorApi+'payment_links/plink_cancel',cancelled);
    await razorEvent('payment_link.cancelled','payment_link',cancelled);
    assert.equal(one("SELECT status FROM payments WHERE id='cancelledorder'").status,'cancelled');
  });

  await t.test('partial refund requests reserve remaining funds and settlement pages request the correct offset',async()=>{
    const {processorAdmin}=await import('./processors.mjs'),{passwordHash}=await import('./store.mjs');
    const password='refund fixture password',m={...one('SELECT * FROM merchants WHERE id=1'),hash:await passwordHash(password)};
    const admin=async fields=>{
      let rendered='';
      await processorAdmin({m,path:'/processors',post:true,origin:'https://gateway.test',html:x=>{rendered=x;},
        read:async()=>({connection:'rz',password,...fields})});
      return rendered;
    };
    const keys=[];
    routes.set(razorApi+'payments/pay_abc/refund',options=>{
      const body=JSON.parse(options.body);
      assert.equal(body.receipt,options.headers['X-Refund-Idempotency']);
      keys.push(body.receipt);
      const refund={id:'rfnd_'+keys.length,status:'pending',currency:'INR',receipt:body.receipt,payment_id:'pay_abc',amount:body.amount};
      routes.set(razorApi+'refunds/'+refund.id,refund);
      return refund;
    });
    const issue=(amount,reference)=>admin({action:'refund',order:'rzorder',amount,reference});
    await issue('4','first');await issue('4','first');
    await assert.rejects(issue('5','first'),{status:409});
    await assert.rejects(issue('9','excess'),{status:409});
    await issue('8','second');
    assert.equal(new Set(keys).size,2);assert.equal(keys.length,2);
    const first=routes.get(razorApi+'refunds/rfnd_1');
    first.status='processed';
    await razorEvent('refund.processed','refund',first);await razorEvent('refund.processed','refund',first);
    assert.equal(adjustmentSummary({id:'rzorder'}).refunded_amount,400);
    await assert.rejects(issue('1','excess'),{status:409});
    routes.set(razorApi+'settlements/recon/combined?year=2026&month=11&count=100&skip=100',{items:[{settlement_id:'setl_page_two',amount:200}]});
    assert.match(await admin({action:'settlements',month:'2026-11',page:'2'}),/setl_page_two/);
    await assert.rejects(admin({action:'settlements',month:'2026-11',page:'0'}),{status:400});
  });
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
