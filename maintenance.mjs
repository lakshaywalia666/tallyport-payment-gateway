import {DatabaseSync} from 'node:sqlite';
import {backup} from 'node:sqlite';
import {mkdir,copyFile,readFile,stat,rename,mkdtemp,rm,access,writeFile} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {createHash,createDecipheriv} from 'node:crypto';
const [command,...args]=process.argv.slice(2);
const data=resolve(process.env.DATA_DIR||'data');
const sum=async path=>createHash('sha256').update(await readFile(path)).digest('hex');
async function verify(dir){
  const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  for(const name of ['ledger.sqlite','profile.key'])if(manifest[name]!==await sum(join(dir,name)))throw Error('Backup digest mismatch: '+name);
  const db=new DatabaseSync(join(dir,'ledger.sqlite'),{readOnly:true});
  try{
    if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)throw Error('Database integrity check failed');
    const key=await readFile(join(dir,'profile.key'));if(key.length!==32)throw Error('Invalid key');
    for(const {profile} of db.prepare('SELECT profile FROM merchants WHERE profile IS NOT NULL UNION SELECT profile FROM payments').iterate()){
      const blob=Buffer.from(profile,'base64'),c=createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
      c.setAuthTag(blob.subarray(12,28));JSON.parse(Buffer.concat([c.update(blob.subarray(28)),c.final()]));
    }
  }finally{db.close();}
}
if(command==='backup'&&args[0]){
  const dir=resolve(args[0]);await mkdir(dir,{mode:0o700});
  const db=new DatabaseSync(join(data,'ledger.sqlite'),{readOnly:true});
  try{await backup(db,join(dir,'ledger.sqlite'));}finally{db.close();}
  await copyFile(join(data,'profile.key'),join(dir,'profile.key'));
  const manifest={created:new Date().toISOString()};
  for(const name of ['ledger.sqlite','profile.key'])manifest[name]=await sum(join(dir,name));
  await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,2));
  await verify(dir);console.log('Backup verified');
}else if(command==='verify'&&args[0]){await verify(resolve(args[0]));console.log('Backup verified');}
else if(command==='restore'&&args.length===2){
  const src=resolve(args[0]),dst=resolve(args[1]);await verify(src);
  try{await stat(dst);throw Error('Choose a new restore destination');}catch(e){if(e.code!=='ENOENT')throw e;}
  const stage=await mkdtemp(join(dirname(dst),'.restore-'));
  try{for(const name of ['ledger.sqlite','profile.key'])await copyFile(join(src,name),join(stage,name));await rename(stage,dst);}
  catch(e){await rm(stage,{recursive:true,force:true});throw e;}
  console.log('Restored into '+dst);
}else throw Error('Use backup <new-folder>, verify <backup>, or restore <backup> <new-data-folder>.');
