import { createHmac,randomBytes,timingSafeEqual } from 'node:crypto';
import { db,one,all,run,open,seal,digest,token,matches,passwordHash } from './store.mjs';
import { transaction,reject,audit,enqueueMail } from './operations.mjs';
import { workspace,publicPage,esc } from './views.mjs';
import { input,form,menu } from './workbench.mjs';
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function encode(bytes){
  let bits='';for(const b of bytes)bits+=b.toString(2).padStart(8,'0');
  return bits.match(/.{1,5}/g).map(b=>alphabet[parseInt(b.padEnd(5,'0'),2)]).join('');
}
db.exec('CREATE TABLE IF NOT EXISTS totp_uses(merchant INTEGER PRIMARY KEY,last_step INTEGER NOT NULL)');
export function secondFactor(m,value){
  const code=String(value||'').replace(/\s/g,'');
  if(!/^\d{6}$/.test(code))return !!run('DELETE FROM recovery_codes WHERE merchant=? AND hash=?',m.id,digest(code)).changes;
  const key=Buffer.from(open(m.totp),'base64'),step=Math.floor(Date.now()/30000);
  const last=one('SELECT last_step FROM totp_uses WHERE merchant=?',m.id)?.last_step||0;
  for(const n of [step,step-1,step+1]){
    if(n<=last)continue;
    const msg=Buffer.alloc(8);msg.writeBigUInt64BE(BigInt(n));
    const mac=createHmac('sha1',key).update(msg).digest(),offset=mac.at(-1)&15;
    const pin=String((mac.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,'0');
    if(timingSafeEqual(Buffer.from(pin),Buffer.from(code))){run('INSERT OR REPLACE INTO totp_uses VALUES(?,?)',m.id,n);return true;}
  }return false;
}
const available=()=>!!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const confirmation=()=>input('password','Current password','password');
function issue(m,kind,origin){
  const value=token();
  transaction(()=>{
    run('DELETE FROM account_tokens WHERE merchant=? AND kind=?',m.id,kind);
    run('INSERT INTO account_tokens VALUES(?,?,?,?)',digest(value),m.id,kind,Date.now()+1800000);
    enqueueMail(m.id,m.email,'Tallyport account '+kind,'Open this private link within 30 minutes:\n'+origin+'/account-token/'+value);
  });
}
export async function accountRoutes({path,url,post,m,ip,limit,read,html,go,origin}){
  if(!m && path==='/recover'){
    if(!post){html(publicPage('Recover account',form(path,input('email','Verified account email','email'),'Send recovery link')));return true;}
    limit('recover'+ip,6);const b=await read();
    if(!available())reject('Email recovery is unavailable on this installation.',503);
    const user=one('SELECT * FROM merchants WHERE email=? AND verified IS NOT NULL',String(b.email).toLowerCase().trim());
    if(user)issue(user,'reset',origin);
    html(publicPage('Check your email','<p>If an eligible account exists, a recovery link will arrive shortly.</p>'));return true;
  }
  if(!m && path.startsWith('/account-token/')){
    const hash=digest(path.slice('/account-token/'.length));
    const row=one('SELECT * FROM account_tokens WHERE hash=? AND kind IN (\'verify\',\'reset\') AND expires>?',hash,Date.now());
    if(!row)reject('Link expired or already used.',410);
    if(!post){html(publicPage('Confirm account action',form(path,row.kind==='reset'?input('password','New password (at least 12 characters)','password'):'',row.kind==='reset'?'Change password':'Verify email')));return true;}
    const b=await read();let newHash;
    if(row.kind==='reset'){
      if(!b.password||b.password.length<12||b.password.length>256)reject('Choose a password of 12–256 characters.');
      newHash=await passwordHash(b.password);
    }
    transaction(()=>{
      if(!run('DELETE FROM account_tokens WHERE hash=? AND expires>?',hash,Date.now()).changes)reject('Link already used.',410);
      if(newHash){run('UPDATE merchants SET hash=? WHERE id=?',newHash,row.merchant);run('DELETE FROM sessions WHERE merchant=?',row.merchant);}
      else run('UPDATE merchants SET verified=? WHERE id=?',Date.now(),row.merchant);
      audit(row.merchant,null,'account.'+row.kind);
    });go('/login');return true;
  }
  if(!m||path!=='/account')return false;
  let message='';
  if(post){
    limit('account'+m.id,12);
    const b=await read();
    if(!b.password||b.password.length>256||!await matches(b.password,m.hash))reject('Incorrect password.',403);
    if(m.totp&&!secondFactor(m,b.code))reject('Enter a valid authentication code.',403);
    if(b.action==='verify'){
      if(!available())reject('Configure MAIL_FROM and RESEND_API_KEY on this server.',503);
      issue(m,'verify',origin);message='Verification email queued.';
    }else if(b.action==='sessions'){
      run('DELETE FROM sessions WHERE merchant=?',m.id);go('/login');return true;
    }else if(b.action==='setup'&&!m.totp){
      const seed=randomBytes(20),id=token();
      run("DELETE FROM account_tokens WHERE merchant=? AND kind LIKE 'enrol:%'",m.id);
      run('INSERT INTO account_tokens VALUES(?,?,?,?)',digest(id),m.id,'enrol:'+seal(seed.toString('base64')),Date.now()+600000);
      message='<p>Add this setup key to your authenticator: <code>'+encode(seed)+'</code></p>'+form(path,'<input type="hidden" name="action" value="enable"><input type="hidden" name="enrol" value="'+id+'">'+input('code','First authenticator code')+confirmation(),'Enable two-factor authentication');
    }else if(b.action==='enable'&&!m.totp){
      const item=one("SELECT * FROM account_tokens WHERE merchant=? AND hash=? AND kind LIKE 'enrol:%' AND expires>?",m.id,digest(b.enrol||''),Date.now());
      if(!item)reject('Setup session expired.');
      const encrypted=item.kind.slice(6);
      const codes=transaction(()=>{
        if(!secondFactor({...m,totp:encrypted},b.code))reject('Invalid authenticator code.');
        run('UPDATE merchants SET totp=? WHERE id=?',encrypted,m.id);run('DELETE FROM account_tokens WHERE hash=?',item.hash);
        const values=Array.from({length:8},()=>randomBytes(9).toString('hex'));
        for(const c of values)run('INSERT INTO recovery_codes VALUES(?,?)',digest(c),m.id);
        audit(m.id,null,'security.2fa_enabled');return values;
      });m.totp=encrypted;message='<p>Store these single-use recovery codes offline.</p><pre>'+codes.join('\n')+'</pre>';
    }else if(b.action==='disable'&&m.totp){
      transaction(()=>{run('UPDATE merchants SET totp=NULL WHERE id=?',m.id);run('DELETE FROM recovery_codes WHERE merchant=?',m.id);run('DELETE FROM totp_uses WHERE merchant=?',m.id);audit(m.id,null,'security.2fa_disabled');});m.totp=null;
    }else reject('Unknown security action.');
  }
  const action=(name,label)=>form(path,'<input type="hidden" name="action" value="'+name+'">'+confirmation()+(m.totp?input('code','Authenticator or recovery code'):''),label);
  html(workspace(m,path,'Account protection','<h1>Account protection</h1>'+menu()+message+'<section class="panel"><h2>Passkeys</h2><p>Register a passkey on this device for passwordless sign-in.</p><form class="passkey" data-mode="register">'+confirmation()+(m.totp?input('code','Authenticator code'):'')+input('label','Device label')+'<button>Register passkey</button><output aria-live="polite"></output></form></section><section class="panel"><h2>Email verification</h2><p>'+esc(m.email)+' · '+(m.verified?'Verified':'Unverified')+'</p>'+(m.verified?'':action('verify','Send verification email'))+'</section><section class="panel"><h2>Two-factor authentication</h2>'+action(m.totp?'disable':'setup',m.totp?'Disable authenticator':'Set up authenticator')+'</section><section class="panel"><h2>Sessions</h2>'+action('sessions','Sign out all devices')+'</section><a href="/brand">Checkout branding and support contact</a>'));
  return true;
}
