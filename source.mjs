import { readFileSync } from 'node:fs';
import { crc32, gzipSync } from 'node:zlib';

export function wooPluginZip(){
  const name=Buffer.from('tallyport/tallyport.php'),data=readFileSync(new URL('./woocommerce.php',import.meta.url));
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);
  local.writeUInt32LE(crc32(data),14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);local.copy(central,6,4,30);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+data.length+name.length,16);
  return Buffer.concat([local,name,data,central,name,end]);
}

// Build a portable source download from an explicit allowlist. Runtime data lives separately.
export function sourceArchive() {
  const blocks=[];
  for(const name of JSON.parse(readFileSync(new URL('./release.json',import.meta.url),'utf8')).files){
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
