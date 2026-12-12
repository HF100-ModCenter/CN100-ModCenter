import {readdirSync, readFileSync, createReadStream} from 'node:fs';
import {join} from 'node:path';
import {randomUUID, generateKeyPairSync, sign} from 'node:crypto';
import {sha,token} from '../worker/contract.mjs';
import {inspect,requireThat} from './validate.mjs';

export function sample(dir,exe,pair=generateKeyPairSync('ec',{namedCurve:'P-256'})) {
  const {authorFingerprint,hasExtensions,clientRequired,...fields}=inspect(exe,join(dir,'main.xmod'));
  const names=readdirSync(dir).filter(n=>/^preview[0-3]\.(jpg|png)$/.test(n)).sort();
  if (clientRequired) names.unshift('main.client.xmod');
  names.unshift('main.xmod');
  const files=names.map(name=>{
    const role=name==='main.client.xmod'?'client':name.split('.')[0];
    const bytes=readFileSync(join(dir,name));
    return {name,role,size:bytes.length,sha256:sha(bytes)};
  });
  const id=randomUUID();
  const data=Buffer.from(JSON.stringify({schema:1,challenge:token(),requestId:randomUUID(),
    ...fields,category:'其他',notes:'仅供本地审核联调',files}));
  const doc={id,status:'validating',github:null,
    publicKeyBase64:pair.publicKey.export({type:'spki',format:'der'}).toString('base64'),
    payloadBase64:data.toString('base64'),
    signatureBase64:sign('sha256',Buffer.concat([Buffer.from('CN100/submit/v1\0'),data]),
      {key:pair.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64')};
  return {
    id,doc,
    get:async()=>doc,
    file:async(_,role)=>createReadStream(join(dir,files.find(f=>f.role===role).name)),
    async decide(_,status){
      requireThat(doc.status===status || ({validating:'pending',pending:'approved',approved:'published'})[doc.status]===status,
        '模拟回执状态不符');
      doc.status=status;
    }
  };
}
