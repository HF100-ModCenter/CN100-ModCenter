import {existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync, realpathSync, renameSync,
  unlinkSync, writeFileSync} from 'node:fs';
import {isAbsolute,resolve,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {checkSubmission, requireThat, uuid, worker} from './validate.mjs';
import {load,save,loadSigner,localTarget,checkOwner,publish,revoke} from '../publish/catalog.mjs';
import {github} from '../publish/github.mjs';
import {sample} from './dry-run.mjs';

const repo=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const {values:args,positionals}=parseArgs({allowPositionals:true,options:Object.fromEntries(
  ['state','assets','url','inspector','id','decision','reason'].map(k=>[k,{type:'string'}]))});
const [action]=positionals;
const live=['prepare','sync','return','revoke'].includes(action);
const env=process.env;
const log=object=>console.log(JSON.stringify(object));

async function review(root,source,id,decision) {
  const work=mkdtempSync(join(root,'check-'));
  try {
    const checked=await checkSubmission(source,id,work,resolve(args.inspector));
    const {summary,status}=checked;
    if (action==='inspect') {
      const dir=join(root,'private-reviews');
      mkdirSync(dir,{recursive:true,mode:0o700});
      const dest=mkdtempSync(join(dir,id+'-'));
      for (const file of summary.files)
        renameSync(join(work,file.name),join(dest,file.name));
      save(join(dest,'details.json'),JSON.stringify({
        summary,item:checked.item,authorFingerprint:checked.authorFingerprint,
        submissionFingerprint:checked.owner
      },null,2));
      log({id,reviewHash:summary.reviewHash,privateDirectory:dest});
      return;
    }
    const binding=action!=='sync' && checkOwner(root,checked).binding;
    const ref=join(root,id+'.pr.json');
    let prior=load(ref);
    if (live) {
      if (!prior) {
        requireThat(action==='prepare' && status!=='approved','请先执行 prepare 生成指定投稿的审核 PR');
        const changed=Boolean(binding && binding.authorFingerprint!==checked.authorFingerprint);
        const pr=await github(env.CN100_PR_TOKEN).createPR(summary,changed);
        prior={pr,reviewHash:summary.reviewHash};
        save(ref,JSON.stringify(prior));
      }
      requireThat(prior.reviewHash===summary.reviewHash,'已复核内容发生变化');
    }
    if (status==='validating') {
      await source.decide(id,'pending');
      checked.status='pending';
    }
    if (live && action==='prepare') {
      log({summary,pr:prior.pr});
      return;
    }
    const target=live?github(env.CN100_RELEASE_TOKEN):localTarget(root);
    if (live) decision=await target.assess(prior.pr,summary);
    if (decision==='returned') {
      await source.decide(id,'returned',args.reason||'未通过本次版本审核');
      log({id,status:'returned'});
    } else if (decision==='approved') {
      const sequence=await publish(root,target,loadSigner(root,live),checked,source);
      log({id,status:'published',tag:checked.item.tag,sequence});
    } else log({id,status:'pending',summary});
  } finally {
    if (resolve(work).startsWith(root+sep+'check-')) rmSync(work,{recursive:true,force:true});
  }
}

async function run() {
  requireThat(positionals.length===1 && (live||['dry-run','local','local-revoke','queue','inspect'].includes(action)),
    '用法见 review/README.md');
  if (live) requireThat(env.CN100_LIVE==='Menpen/CN100-ModCenter','正式发布未启用');
  const local=!live && (!['queue','inspect'].includes(action)||args.url?.startsWith('http://127.0.0.1:'));
  if (action==='queue') return log(await worker(args.url,env.CN100_REVIEW_TOKEN,local).queue());
  requireThat(args.state && isAbsolute(args.state),'--state 需要绝对路径');
  const outside=path=>{const rel=relative(repo,path);return isAbsolute(rel)||rel.startsWith('..'+sep);};
  requireThat(outside(resolve(args.state)),'审核状态不得放入仓库');
  mkdirSync(args.state,{recursive:true,mode:0o700});
  const root=realpathSync(args.state);
  requireThat(outside(root),'审核目录实际路径不得位于仓库');
  const lock=join(root,'publishing.lock');
  writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  try {
    const mode=join(root,'station.json');
    const config={live:!local,endpoint:args.url??'offline'};
    if (existsSync(mode)) requireThat(JSON.stringify(load(mode))===JSON.stringify(config),'请为不同服务使用不同审核目录');
    else save(mode,JSON.stringify(config));
    if (action==='dry-run') {
      requireThat(args.assets && args.inspector && !existsSync(join(root,'dist/catalog.json')),
        'dry-run 需指定 --assets、--inspector 并使用新的演练目录');
      for (const folder of readdirSync(args.assets,{withFileTypes:true}).filter(e=>e.isDirectory())) {
        const source=sample(join(resolve(args.assets),folder.name),resolve(args.inspector));
        await review(root,source,source.id,'approved');
      }
      requireThat(existsSync(join(root,'dist/catalog.json')),'未找到用于演练的样包');
      return;
    }
    requireThat(uuid.test(args.id),'缺少有效的 --id');
    if (action==='revoke'||action==='local-revoke') {
      const target=live?github(env.CN100_RELEASE_TOKEN):localTarget(root);
      const sequence=await revoke(root,target,loadSigner(root,live),args.id);
      return log({status:'revoked',id:args.id,sequence});
    }
    const source=worker(args.url,env.CN100_REVIEW_TOKEN,local);
    if (action==='return'||(action==='local' && args.decision==='return')) {
      requireThat((await source.get(args.id)).status==='validating'||local,'已建 PR 的投稿请关闭 PR 后执行 sync');
      await source.decide(args.id,'returned',args.reason||'请修正投稿内容后重新提交');
      return log({id:args.id,status:'returned'});
    }
    requireThat(args.inspector && isAbsolute(args.inspector),'需要 --inspector 绝对路径');
    await review(root,source,args.id,action==='local' && args.decision==='approve'?'approved':'pending');
  } finally {unlinkSync(lock);}
}
run().catch(error=>{
  console.error(error.message);
  process.exitCode=1;
});
