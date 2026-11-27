import {mkdir,readdir,rename} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
const dir=resolve(process.env.BACKUP_DIR||'backups');
const root=new URL('./',import.meta.url);
export const backupStatus={enabled:!!process.env.BACKUP_DIR,lastVerified:null,error:null};
let active=false;
export async function backupTick(){
  if(!backupStatus.enabled||active)return;
  active=true;
  try{
    await mkdir(dir,{recursive:true,mode:0o700});
    const day=new Date().toISOString().slice(0,10),final=join(dir,'daily-'+day);
    if((await readdir(dir)).includes('daily-'+day)){backupStatus.lastVerified=day;return;}
    const stage=join(dir,'.building-'+randomUUID());
    await new Promise((resolve,reject)=>{
      const processHandle=spawn(process.execPath,['maintenance.mjs','backup',stage],{cwd:root,stdio:'ignore',windowsHide:true});
      processHandle.on('error',reject);processHandle.on('exit',code=>code===0?resolve():reject(Error('Backup verification failed')));
    });
    await rename(stage,final);backupStatus.lastVerified=day;backupStatus.error=null;
  }catch(e){backupStatus.error=e.code||e.message;console.error('Scheduled backup failed');}
  finally{active=false;}
}
