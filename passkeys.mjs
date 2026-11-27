import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { db,one,all,run,token,digest,matches } from './store.mjs';
import { transaction,reject,audit } from './operations.mjs';
import { secondFactor } from './security.mjs';
db.exec(`
 CREATE TABLE IF NOT EXISTS passkeys(id TEXT PRIMARY KEY,merchant INTEGER NOT NULL,key TEXT NOT NULL,counter INTEGER NOT NULL,label TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS challenges(id TEXT PRIMARY KEY,merchant INTEGER,action TEXT NOT NULL,value TEXT NOT NULL,expires INTEGER NOT NULL);
`);
export async function passkeyRoute({path,req,res,post,origin,read,json,limit,ip,identity,m}){
  if(!path.startsWith('/passkeys/'))return false;
  if(!post)reject('Use POST.',405);
  const register=path.includes('/register/'),start=path.endsWith('/start');
  if(!['/passkeys/register/start','/passkeys/register/finish','/passkeys/login/start','/passkeys/login/finish'].includes(path))reject('Unknown passkey action.',404);
  if(register&&(!identity||m?.role))reject('Sign in to your own workspace.',403);
  limit('pk'+ip,40);
  const rpID=new URL(origin).hostname;
  const cookie=(name,value,age)=>name+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(origin.startsWith('https:')?'; Secure':'');
  const b=await read();
  if(start){
    if(register && (!b.password||b.password.length>256||!await matches(b.password,identity.hash)||identity.totp&&!secondFactor(identity,b.code)))reject('Check password and authentication code.',403);
    const options=register?await generateRegistrationOptions({rpName:'Tallyport',rpID,userID:Buffer.from(digest('merchant:'+identity.id),'hex'),userName:identity.email,attestationType:'none',authenticatorSelection:{residentKey:'required',userVerification:'required'},excludeCredentials:all('SELECT id FROM passkeys WHERE merchant=?',identity.id)}):await generateAuthenticationOptions({rpID,userVerification:'required'});
    const id=token();run('DELETE FROM challenges WHERE expires<?',Date.now());
    run('INSERT INTO challenges VALUES(?,?,?,?,?)',digest(id),register?identity.id:null,register?'register':'login',options.challenge,Date.now()+300000);
    res.setHeader('Set-Cookie',cookie('tp_challenge',id,300));json(200,options);return true;
  }
  const id=req.headers.cookie?.match(/(?:^|;\s*)tp_challenge=([a-f0-9]{48})(?:;|$)/)?.[1]||'';
  const challenge=one('DELETE FROM challenges WHERE id=? AND expires>? RETURNING *',digest(id),Date.now());
  if(!challenge||challenge.action!==(register?'register':'login')||register&&challenge.merchant!==identity.id)reject('Passkey challenge expired.',403);
  let response;try{response=JSON.parse(b.credential);}catch{reject('Invalid credential.');}
  const expected={response,expectedChallenge:challenge.value,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true};
  if(register){
    const verification=await verifyRegistrationResponse(expected).catch(()=>null);
    if(!verification?.verified)reject('Authenticator registration failed.',403);
    const c=verification.registrationInfo.credential;
    run('INSERT INTO passkeys VALUES(?,?,?,?,?)',c.id,identity.id,Buffer.from(c.publicKey).toString('base64'),c.counter,String(b.label||'Passkey').slice(0,80));audit(identity.id,null,'passkey.enrolled');
  }else{
    const c=one('SELECT k.* FROM passkeys k JOIN merchants m ON m.id=k.merchant WHERE k.id=? AND m.suspended=0',response.id||'');
    if(!c)reject('Passkey unavailable.',403);
    const verification=await verifyAuthenticationResponse({...expected,credential:{id:c.id,publicKey:Buffer.from(c.key,'base64'),counter:c.counter}}).catch(()=>null);
    if(!verification?.verified)reject('Passkey verification failed.',403);
    const sid=token();transaction(()=>{
      if(!run('UPDATE passkeys SET counter=? WHERE id=? AND counter=?',verification.authenticationInfo.newCounter,c.id,c.counter).changes)reject('Please retry.',409);
      run('INSERT INTO sessions VALUES(?,?,?)',digest(sid),c.merchant,Date.now()+43200000);audit(c.merchant,null,'passkey.login');
    });res.setHeader('Set-Cookie',cookie('tp_session',sid,43200));
  }
  json(200,{ok:true});return true;
}
