import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// Build a portable source download from an explicit allowlist. Runtime data lives separately.
export function sourceArchive() {
  const blocks=[];
  for(const name of ['Dockerfile','.dockerignore','.gitignore','README.md','server.mjs','store.mjs','views.mjs','source.mjs','style.css','ui.js','gateway.test.mjs']){
    const data=readFileSync(new URL(name,import.meta.url));
    const header=Buffer.alloc(512);
    header.write('tallyport/'+name);
    const octal=(value,width,offset)=>header.write(value.toString(8).padStart(width-1,'0')+'\0',offset,width,'ascii');
    octal(0o644,8,100);octal(0,8,108);octal(0,8,116);
    octal(data.length,12,124);octal(0,12,136);
    header.fill(32,148,156);header.write('0',156);
    header.write('ustar\0',257);header.write('00',263);
    const sum=header.reduce((total,n)=>total+n,0);
    header.write(sum.toString(8).padStart(6,'0')+'\0 ',148);
    blocks.push(header,data,Buffer.alloc((512-data.length%512)%512));
  }
  return gzipSync(Buffer.concat([...blocks,Buffer.alloc(1024)]));
}
