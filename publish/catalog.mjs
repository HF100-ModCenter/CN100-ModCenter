import {createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, createReadStream,
  copyFileSync, constants} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {requireThat,uuid} from '../review/validate.mjs';
import {sha} from '../worker/contract.mjs';

export function save(path, text) {
  writeFileSync(path+'.pending',text,{mode:0o600});
  renameSync(path+'.pending',path);
}
export const load = path=>existsSync(path)?JSON.parse(readFileSync(path)):null;
const input = (kind, bytes)=>Buffer.concat([Buffer.from('CN100/'+kind+'/v1\0'),bytes]);
const encode = bytes=>bytes.toString('base64');
const decode = text=>Buffer.from(text,'base64');
const now = ()=>new Date().toISOString();

export function signer(keyId,key) {
  requireThat(key.asymmetricKeyType==='ec' && key.asymmetricKeyDetails.namedCurve==='prime256v1',
    '平台密钥必须是 ECDSA P-256');
  const pub=createPublicKey(key);
  function seal(kind,data) {
    const bytes=Buffer.from(JSON.stringify({schema:1,keyId,...data}));
    return {keyId,payloadBase64:encode(bytes),signatureBase64:encode(sign('sha256',input(kind,bytes),
      {key,dsaEncoding:'ieee-p1363'}))};
  }
  function open(kind,envelope) {
    const bytes=decode(envelope.payloadBase64);
    requireThat(envelope.keyId===keyId && verify('sha256',input(kind,bytes),
      {key:pub,dsaEncoding:'ieee-p1363'},decode(envelope.signatureBase64)), '平台签名校验失败');
    const data=JSON.parse(bytes);
    requireThat(data.schema===1 && data.keyId===keyId,'签名载荷版本或密钥不匹配');
    return data;
  }
  return {seal,open,spki:pub.export({type:'spki',format:'der'})};
}

export function loadSigner(root,live) {
  if (live) {
    const {CN100_PUBLISH_KEY:path,CN100_PUBLISH_KEY_ID:id,CN100_PUBLISH_PASSPHRASE:passphrase}=process.env;
    requireThat(path && isAbsolute(path) && passphrase && /^prod-[a-zA-Z0-9_-]{1,48}$/.test(id),
      '未启用正式签发，检查发布环境');
    const pem=readFileSync(path,'utf8');
    requireThat(pem.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----'), '仅接受加密 PKCS#8');
    return signer(id,createPrivateKey({key:pem,passphrase}));
  }
  const path=join(root,'test-only.key');
  if (!existsSync(path)) writeFileSync(path,generateKeyPairSync('ec',{namedCurve:'P-256'})
    .privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
  const test=signer('test-v1',createPrivateKey(readFileSync(path)));
  writeFileSync(join(root,'public.der'),test.spki);
  return test;
}

export function localTarget(root) {
  mkdirSync(join(root,'dist'),{recursive:true});
  const path=join(root,'dist/catalog.json');
  const readCatalog=async()=>{
    if (!existsSync(path)) return null;
    const text=readFileSync(path,'utf8');
    return {text,sha:sha(text)};
  };
  return {
    readCatalog,
    async publishCatalog(text,prior) {
      requireThat((await readCatalog())?.sha===prior?.sha,'目录已变更');
      save(path,text);
    },
    async claim(){},
    async release({item,summary,directory},approval) {
      const dir=join(root,'assets',item.tag);
      mkdirSync(dir,{recursive:true});
      for (const f of summary.files) {
        const dest=join(dir,f.name);
        if (!existsSync(dest)) copyFileSync(join(directory,f.name),dest,constants.COPYFILE_EXCL);
        const hash=createHash('sha256');
        for await (const block of createReadStream(dest)) hash.update(block);
        requireThat(hash.digest('hex')===f.sha256,'模拟发布回读发现附件被更改');
      }
      const out=join(dir,'approval.json'), bytes=JSON.stringify(approval);
      if (existsSync(out)) requireThat(readFileSync(out,'utf8')===bytes,'模拟版本已绑定其他审批');
      else save(out,bytes);
    }
  };
}

async function catalog(root,target,key) {
  const remote=await target.readCatalog();
  const index=remote ? key.open('catalog',JSON.parse(remote.text)) : {sequence:0,items:[],revoked:[]};
  index.history??=[];
  const marker=join(root,'head.json'), head=load(marker);
  requireThat(Number.isSafeInteger(index.sequence) && index.sequence >= 0 &&
    (!head || index.sequence>head.sequence || (index.sequence===head.sequence && head.sha===sha(remote.text))),
    '当前目录早于本地签发记录，停止写入');
  if (remote) save(marker,JSON.stringify({sequence:index.sequence,sha:sha(remote.text)}));
  async function update(beforeWrite) {
    const sequence=index.sequence+1;
    const signed=key.seal('catalog',{sequence,generatedAt:now(),items:index.items,history:index.history,revoked:index.revoked});
    const text=JSON.stringify(signed)+'\n';
    requireThat(Buffer.byteLength(text)<=8*1024*1024,'签名目录超过 8 MiB，已暂停发布');
    if (beforeWrite) await beforeWrite();
    await target.publishCatalog(text,remote);
    requireThat((await target.readCatalog())?.text===text,'发布目录未完成回读，请重试');
    save(marker,JSON.stringify({sequence,sha:sha(text)}));
    return sequence;
  }
  return {index,update};
}

export function checkOwner(root,checked) {
  const {item,owner,summary}=checked;
  const file=join(root,sha(item.modId.toLowerCase())+'.owner.json');
  const binding=load(file);
  requireThat(!binding || (binding.modId===item.modId && binding.owner===owner),
    '投稿密钥不属于该 MOD，需要维护者核实归属');
  const record=join(root,sha(item.tag.toLowerCase())+'.approval.json');
  const existing=load(record);
  requireThat(!existing || existing.reviewHash===summary.reviewHash,
    '同一版本已绑定其他投稿，不能覆盖');
  return {file,binding,record,existing};
}

export async function publish(root,target,key,checked,source) {
  const {summary,item,authorFingerprint,owner}=checked;
  const {index,update}=await catalog(root,target,key);
  const {file,binding,record,existing}=checkOwner(root,checked);
  const {modId,version}=item;
  const approvalId=summary.id;
  requireThat(!index.revoked.includes(approvalId),'已撤销的审批不能再次发布');
  const active=index.items.find(i=>i.modId.toLowerCase()===modId.toLowerCase());
  if (active?.tag===item.tag) {
    requireThat(existing && JSON.stringify(existing.approval)===JSON.stringify(active.approval),
      '当前版本与审批记录不一致');
    key.open('approval',active.approval);
    await source.decide(approvalId,'published');
    return index.sequence;
  }
  requireThat(!existing?.completed && !index.history.some(i=>key.open('approval',i.approval).approvalId===approvalId),
    '旧审批已经发布过，不能重复切换版本');
  await target.claim(checked);
  if (!binding) save(file,JSON.stringify({modId,owner,authorFingerprint}));
  if (checked.status==='pending') await source.decide(approvalId,'approved');
  // Persist the exact ECDSA bytes before release upload. Retries cannot re-sign the
  // same assets with a different timestamp or signature.
  const approval=existing?.approval ?? key.seal('approval',{approvalId,issuedAt:now(),
    modId,version,authorFingerprint,files:summary.files});
  const details=key.open('approval',approval);
  requireThat(details.approvalId===approvalId && details.modId===modId && details.version===version &&
    details.authorFingerprint===authorFingerprint && JSON.stringify(details.files)===JSON.stringify(summary.files),
    '签发记录与冻结原件不符');
  const transaction={reviewHash:summary.reviewHash,approval};
  save(record,JSON.stringify(transaction));
  if (active) archive(index,key,active);
  index.items=index.items.filter(i=>i!==active);
  index.items.push({...item,approval});
  const sequence=await update(()=>target.release(checked,approval));
  save(record,JSON.stringify({...transaction,completed:true}));
  save(file,JSON.stringify({modId,owner,authorFingerprint}));
  await source.decide(approvalId,'published');
  return sequence;
}

function archive(index,key,item) {
  const id=key.open('approval',item.approval).approvalId;
  if (!index.history.some(old=>key.open('approval',old.approval).approvalId===id))
    index.history.push(item);
}

export async function revoke(root,target,key,id) {
  requireThat(uuid.test(id),'撤销需要有效的审批编号');
  const {index,update}=await catalog(root,target,key);
  if (index.revoked.includes(id)) return index.sequence;
  const active=index.items.find(i=>key.open('approval',i.approval).approvalId===id);
  if (active) archive(index,key,active);
  else requireThat(index.history.some(i=>key.open('approval',i.approval).approvalId===id),'没有可撤销的签发记录');
  index.items=index.items.filter(i=>i!==active);
  index.revoked.push(id);
  return update();
}
