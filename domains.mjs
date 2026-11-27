import {resolveTxt} from 'node:dns/promises';
import {domainToASCII} from 'node:url';
import {db,one,all,run,token} from './store.mjs';
import {reject,audit} from './operations.mjs';
import {workspace,esc} from './views.mjs';
import {menu,input,form} from './workbench.mjs';
db.exec('CREATE TABLE IF NOT EXISTS domains(name TEXT NOT NULL,merchant INTEGER NOT NULL,challenge TEXT NOT NULL,verified INTEGER,enabled INTEGER DEFAULT 0,PRIMARY KEY(name,merchant));CREATE UNIQUE INDEX IF NOT EXISTS active_domain ON domains(name) WHERE enabled=1');
export function checkoutOrigin(merchant,fallback){
  const row=one('SELECT name FROM domains WHERE merchant=? AND enabled=1 AND verified IS NOT NULL ORDER BY verified DESC LIMIT 1',merchant);
  return row?'https://'+row.name:fallback;
}
export function checkHost(host,path){
  const domain=one('SELECT merchant FROM domains WHERE name=? AND enabled=1 AND verified IS NOT NULL',host||'');
  if(!domain)return false;
  const parts=path.split('/');
  if(parts.length===3&&parts[1]==='case-status')return !!one('SELECT 1 FROM buyer_cases b JOIN cases c ON c.id=b.ticket WHERE b.status_token=? AND c.merchant=?',parts[2],domain.merchant);
  if(['/style.css','/ui.js'].includes(path))return true;
  if(parts.length!==3)return false;
  const table=parts[1]==='buy'?'links':['pay','receipt','qr','report-checkout'].includes(parts[1])?'payments':null;
  return !!(table&&one('SELECT 1 FROM '+table+' WHERE id=? AND merchant=?',parts[2],domain.merchant));
}
export async function domainAdmin({path,post,m,read,html,go}){
  if(path!=='/domains')return false;
  if(post){
    const b=await read(),name=domainToASCII(String(b.domain||'').trim().toLowerCase());
    if(name.length>253||!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name))reject('Enter a fully qualified domain.');
    if(b.action==='add')run('INSERT OR IGNORE INTO domains(name,merchant,challenge) VALUES(?,?,?)',name,m.id,'tallyport='+token());
    else{
      const row=one('SELECT * FROM domains WHERE merchant=? AND name=?',m.id,name);if(!row)reject('Unknown domain.',404);
      if(b.action==='verify'){
        const records=await resolveTxt('_tallyport.'+name).catch(()=>[]);
        if(!records.some(item=>item.join('')===row.challenge))reject('TXT record has not been found yet.',409);
        run('UPDATE domains SET verified=? WHERE name=? AND merchant=?',Date.now(),name,m.id);audit(m.id,null,'domain.verified',name);
      }else if(b.action==='enable'){
        if(!row.verified||!(process.env.CHECKOUT_DOMAINS||'').split(',').map(s=>s.trim()).includes(name))reject('Verify DNS and have the operator configure TLS and CHECKOUT_DOMAINS first.',409);
        run('UPDATE domains SET enabled=1 WHERE merchant=? AND name=?',m.id,name);
      }else if(b.action==='disable')run('UPDATE domains SET enabled=0 WHERE merchant=? AND name=?',m.id,name);
      else reject('Unknown action.');
    }go(path);return true;
  }
  html(workspace(m,path,'Checkout domains','<h1>Checkout domains</h1>'+menu()+form(path,'<input type="hidden" name="action" value="add">'+input('domain','Checkout hostname'),'Add domain')+all('SELECT * FROM domains WHERE merchant=?',m.id).map(r=>'<section class="panel"><h2>'+esc(r.name)+'</h2><p>Publish TXT at <code>_tallyport.'+esc(r.name)+'</code></p><pre>'+esc(r.challenge)+'</pre><p>'+(r.verified?'DNS verified':'Waiting for DNS')+' · '+(r.enabled?'Active':'Inactive')+'</p>'+['verify','enable','disable'].map(a=>form(path,'<input type="hidden" name="action" value="'+a+'"><input type="hidden" name="domain" value="'+esc(r.name)+'">',a)).join('')+'</section>').join('')));
  return true;
}
