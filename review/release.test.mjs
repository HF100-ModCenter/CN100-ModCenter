import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {checkOwner,loadSigner,localTarget,publish,revoke} from '../publish/catalog.mjs';
import {checkMerged,summaryText,summaryPath,github} from '../publish/github.mjs';
const digest=b=>createHash('sha256').update(b).digest('hex');

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'mod-approval-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const key=loadSigner(root,false);
  const target=localTarget(root);
  const bytes=Buffer.from('local fixture');
  writeFileSync(join(root,'main.xmod'),bytes);
  const summary={
    schema:1,id:randomUUID(),modId:'demo.sky',version:'1.0.0',hasExtensions:false,
    files:[{role:'main',name:'main.xmod',size:bytes.length,sha256:digest(bytes)}],reviewHash:digest('review')
  };
  const item={modId:summary.modId,version:summary.version,author:'小明',name:'天空',
    description:'',category:'其他',github:null,notes:'',dependencies:[],conflicts:[],tag:'demo.sky-v1.0.0'};
  const checked={item,summary,owner:digest('owner'),authorFingerprint:null,directory:root,status:'pending'};
  const source={async decide(id,status){assert.equal(id,summary.id);checked.status=status;}};
  const issue=()=>publish(root,target,key,checked,source);
  return {root,key,target,checked,issue,summary};
}

test('Only the exact Menpen merge snapshot authorizes this version',t=>{
  const {summary}=fixture(t);
  const repo={full_name:'Menpen/CN100-ModCenter'};
  const pr={merged:true,state:'closed',merged_by:{login:'Menpen',id:10655501},merge_commit_sha:'a'.repeat(40),
    changed_files:1,base:{repo,ref:'main'},head:{repo,ref:'review/'+summary.id}};
  const files=[{filename:summaryPath(summary),status:'added'}];
  const text=summaryText(summary);
  assert.doesNotThrow(()=>checkMerged(pr,files,text,summary));
  assert.throws(()=>checkMerged({...pr,merged_by:{login:'other'}},files,text,summary));
  assert.throws(()=>checkMerged({...pr,changed_files:2},files,text,summary));
  assert.throws(()=>checkMerged(pr,files,text+' ',summary));
  assert.throws(()=>checkMerged({...pr,merged:false},files,text,summary));
});

test('Failure before catalog update preserves approval bytes, previous index, and ownership',async t=>{
  const {root,target,checked,key,issue,summary}=fixture(t);
  const update=target.publishCatalog;
  target.publishCatalog=async()=>{throw new Error('offline')};
  await assert.rejects(issue,/offline/);
  assert.equal(checked.status,'approved');
  assert.equal(await target.readCatalog(),null);
  const proof=readFileSync(join(root,'assets',checked.item.tag,'approval.json'));
  assert.throws(()=>checkOwner(root,{...checked,owner:digest('another author')}));
  assert.throws(()=>checkOwner(root,{...checked,summary:{...summary,reviewHash:digest('changed file')}}));
  target.publishCatalog=update;
  assert.equal(await issue(),1);
  assert.equal(await issue(),1);
  assert.equal(checked.status,'published');
  const signed=JSON.parse((await target.readCatalog()).text);
  assert.throws(()=>key.open('approval',signed));
  const data=key.open('catalog',signed);
  assert.equal(JSON.stringify(data.items[0].approval),proof.toString());
  assert.equal(key.open('approval',data.items[0].approval).approvalId,summary.id);
  await assert.rejects(revoke(root,target,key,randomUUID()));
  assert.equal(await revoke(root,target,key,summary.id),2);
  assert.equal(await revoke(root,target,key,summary.id),2);
  await assert.rejects(issue,/撤销/);
  const final=key.open('catalog',JSON.parse((await target.readCatalog()).text));
  assert.deepEqual(final.revoked,[summary.id]);
  assert.equal(final.items.length,0);
  assert.equal(final.history.length,1);
});

test('A superseded release keeps its proof and can be revoked without hiding the new version',async t=>{
  const {root,target,key,issue,checked,summary}=fixture(t);
  await issue();
  const oldId=summary.id;
  summary.id=randomUUID();
  summary.reviewHash=digest('v2 review');
  checked.item.version=summary.version='2.0';
  checked.item.tag='demo.sky-v2.0';
  checked.status='pending';
  assert.equal(await issue(),2);
  assert.equal(await revoke(root,target,key,oldId),3);
  const data=key.open('catalog',JSON.parse((await target.readCatalog()).text));
  assert.deepEqual(data.revoked,[oldId]);
  assert.deepEqual(data.history.map(i=>i.version),['1.0.0']);
  assert.deepEqual(data.items.map(i=>i.version),['2.0']);
});

test('Large GitHub files use the immutable blob with matching size and SHA',async t=>{
  const content=Buffer.alloc(1024*1024+1,65), sha='c'.repeat(40);
  t.mock.method(globalThis,'fetch',async(url,config)=>{
    if (url.includes('/contents/')) {
      assert.equal(config.headers.accept,'application/vnd.github.object+json');
      return Response.json({type:'file',encoding:'none',size:content.length,sha});
    }
    assert.ok(url.endsWith('/git/blobs/'+sha));
    return Response.json({encoding:'base64',sha,content:content.toString('base64')});
  });
  const result=await github('test-only').readCatalog();
  assert.equal(result.text.length,content.length);
});

test('GitHub adapter resumes only a matching draft and checks remote digests',async t=>{
  const {checked,key}=fixture(t);
  const remote=github('test-only');
  const assets=[];
  const draft={id:1,draft:true,tag_name:checked.item.tag,body:'CN100 approved '+checked.summary.reviewHash};
  t.mock.method(globalThis,'fetch',async (url,config)=>{
    const {pathname,searchParams}=new URL(url);
    assert.equal(config.redirect,'error');
    if (pathname.includes('/releases/tags/')) return Response.json(null,{status:404});
    if (pathname.endsWith('/releases')) return Response.json([draft]);
    if (pathname.endsWith('/assets') && config.method==='POST') {
      const data=Buffer.from(await config.body.arrayBuffer());
      assets.push({name:searchParams.get('name'),size:data.length,state:'uploaded',digest:'sha256:'+digest(data)});
      return Response.json({});
    }
    if (pathname.endsWith('/assets')) return Response.json(assets);
    if (config.method==='PATCH') {
      draft.draft=false;
      return Response.json(draft);
    }
    throw new Error('unexpected request');
  });
  const approval=key.seal('approval',{tag:checked.item.tag});
  await remote.release(checked,approval);
  assert.equal(draft.draft,false);
  assert.deepEqual(assets.map(a=>a.name),['main.xmod','approval.json']);
  draft.draft=true;
  assets[0].digest='sha256:'+digest('replaced');
  await assert.rejects(remote.release(checked,approval),/附件/);
  assert.equal(draft.draft,true);
});
