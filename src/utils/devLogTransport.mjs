import {Writable} from 'node:stream';
import {appendFile, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {writeSync} from 'node:fs';

/** Runs in Pino's existing transport worker. File failures must not terminate the app. */
export default function devLogTransport({destination}) {
  let pending=0, pendingBytes=0, ready=false, tail=Promise.resolve(), lastWarning=0;
  const decoder=new StringDecoder('utf8');
  const warn=()=>{
    if(Date.now()-lastWarning>=60000){
      lastWarning=Date.now();
      try {writeSync(2,'[dev-log] 日志写入失败或队列已满；文件可能不完整，请检查磁盘。\n');} catch { /* Diagnostics only. */ }
    }
  };
  const persist=async text=>{
    if(!ready){await mkdir(dirname(destination),{recursive:true});ready=true;}
    // Different logger-format workers share this session file. Append only: rotating here would race.
    await appendFile(destination,text,{encoding:'utf8',mode:0o600});
  };
  return new Writable({
    write(chunk,encoding,callback){
      const text=decoder.write(chunk), bytes=Buffer.byteLength(text);
      if(pending>=256||pendingBytes+bytes>4*1024*1024){warn();callback();return;}
      pending++;pendingBytes+=bytes;
      tail=tail.then(()=>persist(text)).catch(()=>{ready=false;warn();}).finally(()=>{pending--;pendingBytes-=bytes;});
      callback();
    },
    final(callback){tail.then(()=>callback(),callback);},
  });
}
