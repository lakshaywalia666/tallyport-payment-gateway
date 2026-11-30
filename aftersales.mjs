import { db, one, all, run, token } from './store.mjs';
import { event, reject, transaction } from './operations.mjs';

db.exec(`
  CREATE TABLE IF NOT EXISTS provider_adjustments(
    provider TEXT NOT NULL, connection TEXT NOT NULL, remote TEXT NOT NULL,
    payment TEXT NOT NULL REFERENCES payments(id), kind TEXT NOT NULL, status TEXT NOT NULL,
    amount INTEGER NOT NULL, deadline INTEGER, updated INTEGER NOT NULL,
    PRIMARY KEY(provider, connection, remote)
  );
  CREATE INDEX IF NOT EXISTS adjustments_by_payment ON provider_adjustments(payment);
`);

export function adjustmentSummary(order) {
  const refunded = one('SELECT coalesce(sum(amount),0) total FROM refunds WHERE payment=?', order.id).total;
  const disputes = all("SELECT remote,status,amount,deadline FROM provider_adjustments WHERE payment=? AND kind='dispute' ORDER BY updated DESC", order.id);
  return { refunded_amount: refunded, disputes };
}

export function recordAdjustment(order, {provider, connection, remote, kind, status, amount, deadline=null}) {
  if (!Number.isSafeInteger(amount) || amount<=0 || (kind==='refund' && amount>order.amount) || !status) reject('Provider adjustment mismatch.',409);
  transaction(()=>{
    const previous=one('SELECT * FROM provider_adjustments WHERE provider=? AND connection=? AND remote=?',provider,connection,remote);
    if(previous && (previous.payment!==order.id || previous.kind!==kind || previous.amount!==amount)) reject('Conflicting provider adjustment.',409);
    if(previous && previous.status===status && previous.deadline===deadline)return;
    run(`INSERT INTO provider_adjustments VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(provider,connection,remote) DO UPDATE SET status=excluded.status,deadline=excluded.deadline,updated=excluded.updated`,
      provider,connection,remote,order.id,kind,status,amount,deadline,Date.now());
    if(kind==='refund'){
      if(['succeeded','processed'].includes(status)){
        run('INSERT OR IGNORE INTO refunds VALUES(?,?,?,?,?,?)',token(),order.merchant,order.id,amount,remote,Date.now());
      }else if(['failed','canceled'].includes(status)){
        run('DELETE FROM refunds WHERE merchant=? AND payment=? AND reference=?',order.merchant,order.id,remote);
      }
    }
    event(order,kind+'.updated',remote+' · '+status+' · INR '+(amount/100).toFixed(2));
  });
}

export function closeCheckout(order,status,provider) {
  transaction(()=>{
    const result=run("UPDATE payments SET status=?,reviewed=?,source=? WHERE id=? AND status IN ('open','review')",status,Date.now(),provider,order.id);
    if(result.changes)event({...order,status,source:provider},'payment.'+status,provider+' checkout '+status);
  });
}

// Serialise provider reads for one object so a slow earlier response cannot overwrite a newer read.
const inflight=new Map();
export async function sequence(key,readAndApply){
  const pending=(inflight.get(key)||Promise.resolve()).catch(()=>{}).then(readAndApply);
  inflight.set(key,pending);
  try{return await pending;}finally{if(inflight.get(key)===pending)inflight.delete(key);}
}
