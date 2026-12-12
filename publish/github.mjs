import {openAsBlob} from 'node:fs';
import {join} from 'node:path';
import {requireThat} from '../review/validate.mjs';
import {sha} from '../worker/contract.mjs';

const repo='Menpen/CN100-ModCenter';
const branch='main';
const owner = login => login === 'Menpen';
const b64 = text => Buffer.from(text).toString('base64');
const safeSha = oid => /^[a-f0-9]{40}$/.test(oid);
export const summaryPath = summary => 'reviews/' + summary.id + '.json';
export const summaryText = summary => JSON.stringify(summary,null,2)+'\n';

export function checkMerged(pr, files, mergedText, summary) {
  requireThat(pr.merged && pr.state === 'closed' && owner(pr.merged_by?.login) &&
    pr.merged_by.id === 10655501 && pr.base.ref === branch && pr.base.repo.full_name === repo &&
    pr.head.repo?.full_name === repo && pr.head.ref === 'review/' + summary.id &&
    safeSha(pr.merge_commit_sha) && pr.changed_files === 1 && files.length === 1 &&
    files[0].filename === summaryPath(summary) && files[0].status === 'added' &&
    mergedText === summaryText(summary), '审批人、合并快照、PR 文件范围或审核摘要不符');
}

// The caller never provides an API host, arbitrary URL, tag path or target repo.
export function github(token) {
  requireThat(token, '缺少 GitHub 维护凭据');
  async function api(path,method='GET',data,allow404=false) {
    const upload = data instanceof Blob;
    const response = await fetch('https://' + (upload?'uploads':'api') + '.github.com/repos/'+repo+path,{
      method,redirect:'error',
      headers:{
        authorization:'Bearer '+token,accept:method==='GET' && path.startsWith('/contents/')?
          'application/vnd.github.object+json':'application/vnd.github+json',
        'content-type':upload?'application/octet-stream':'application/json'
      },body:upload?data:JSON.stringify(data)
    });
    if (allow404 && response.status===404) return null;
    requireThat(response.ok,'GitHub 请求失败 HTTP '+response.status);
    return response.json();
  }

  async function read(path, ref=branch) {
    const file = await api('/contents/'+path+'?ref='+ref,'GET',undefined,true);
    if (!file) return null;
    requireThat(file.type==='file' && safeSha(file.sha) && file.size<=8*1024*1024,'仓库文件类型错误或超过 8 MiB');
    // The object media type omits inline content above 1 MB. Read by blob SHA,
    // not by a second moving branch reference.
    const blob=file.encoding==='none'?await api('/git/blobs/'+file.sha):file;
    requireThat(blob.sha===file.sha && blob.encoding==='base64','无法读取仓库快照');
    const bytes=Buffer.from(blob.content,'base64');
    requireThat(bytes.length===file.size,'仓库文件长度不符');
    return {sha:file.sha,text:bytes.toString('utf8')};
  }
  async function write(path, text, target, message, sha) {
    return api('/contents/'+path,'PUT',{message,content:b64(text),branch:target,sha});
  }

  async function createPR(summary,changed) {
    const head='review/'+summary.id, path=summaryPath(summary), text=summaryText(summary);
    const prior=await api('/pulls?base=main&state=all&head=Menpen:'+head);
    if (prior.length) {
      requireThat(prior.length===1,'同一审核分支存在多份审批');
      return prior[0].number;
    }
    if (!(await api('/git/ref/heads/'+head,'GET',undefined,true))) {
      const start=await api('/git/ref/heads/'+branch);
      await api('/git/refs','POST',{ref:'refs/heads/'+head,sha:start.object.sha});
    }
    const old=await read(path,head);
    if (!old) await write(path,text,head,'Review '+summary.id);
    else requireThat(old.text===text,'审核分支已有其他内容');
    const pr=await api('/pulls','POST',{
      title:'审核 '+summary.modId+' '+summary.version,head,base:branch,
      body:(summary.hasExtensions?'**包含扩展，请单独检查。**\n\n':'')+
        (changed?'**与上一次发布的包内作者签名身份不同，请核对变更。**\n\n':'')+
        '请在本地核对原件及审核摘要。Menpen 合并后才可签发本次版本，关闭将退回投稿。'
    });
    return pr.number;
  }

  async function assess(number, summary) {
    requireThat(Number.isSafeInteger(number) && number>0,'PR 编号无效');
    const path='/pulls/'+number, pr=await api(path);
    requireThat(pr.head.ref==='review/'+summary.id && pr.head.repo?.full_name===repo &&
      pr.base.ref===branch && pr.base.repo.full_name===repo,'PR 与投稿不匹配');
    if (!pr.merged) return pr.state==='closed'?'returned':'pending';
    requireThat(safeSha(pr.merge_commit_sha),'缺少合并快照');
    const merged=await read(summaryPath(summary),pr.merge_commit_sha);
    checkMerged(pr,await api(path+'/files'),merged?.text,summary);
    return 'approved';
  }

  // Create-only GitHub content writes reserve an ID across concurrent first approvals.
  async function claim(checked) {
    const {modId,tag}=checked.item;
    const directory='registry/'+sha(modId.toLowerCase());
    for (const [path,record] of [
      [directory+'/owner.json',{modId,owner:checked.owner}],
      [directory+'/'+sha(tag.toLowerCase())+'.json',{tag,reviewHash:checked.summary.reviewHash}]
    ]) {
      const text=JSON.stringify(record)+'\n', current=await read(path);
      if (current) requireThat(current.text===text,'该作品或版本已由另一投稿绑定');
      else await write(path,text,branch,'Reserve approved MOD '+tag);
    }
  }

  async function release(checked, approval) {
    const {directory,summary:{reviewHash,files},item:{tag}}=checked;
    const marker='CN100 approved '+reviewHash;
    let release=await api('/releases/tags/'+tag,'GET',undefined,true);
    if (!release) {
      // A draft is not returned by the public tag lookup.
      for (let page=1; ;page++) {
        const rows=await api('/releases?per_page=100&page='+page);
        release=rows.find(r=>r.tag_name===tag && r.draft);
        if (release || rows.length<100) break;
      }
    }
    if (!release) release=await api('/releases','POST',{
      draft:true,tag_name:tag,target_commitish:branch,name:tag,body:marker
    });
    requireThat(release.body===marker && release.tag_name===tag,'已存在不同内容的 Release');
    const endpoint='/releases/'+release.id;
    const bytes=Buffer.from(JSON.stringify(approval));
    const assets=[...files,{name:'approval.json',size:bytes.length,sha256:sha(bytes)}];
    const match=(actual,file)=>actual.name===file.name && actual.size===file.size &&
      actual.state==='uploaded' && actual.digest==='sha256:'+file.sha256;
    const list=()=>api(endpoint+'/assets?per_page=100');
    const existing=await list();
    requireThat(existing.every(a=>assets.some(f=>match(a,f))), '已上传的附件与审批不符，停止自动发布');
    for (const f of assets) {
      if (existing.some(a=>match(a,f))) continue;
      requireThat(release.draft,'已发布 Release 缺失附件，禁止补写');
      const body=f.name==='approval.json'?new Blob([bytes]):await openAsBlob(join(directory,f.name));
      await api(endpoint+'/assets?name='+f.name,'POST',body);
    }
    const verify=async()=>{
      const actual=await list();
      requireThat(actual.length===assets.length && assets.every(f=>actual.some(a=>match(a,f))),
        'Release 附件回读校验失败');
    };
    await verify();
    if (release.draft) {
      await api(endpoint,'PATCH',{draft:false,make_latest:'false'});
      await verify();
    }
  }

  const catalogPath='dist/catalog.json';
  return {createPR,assess,claim,release,readCatalog:()=>read(catalogPath),
    publishCatalog:(text,prior)=>write(catalogPath,text,branch,'Update signed MOD catalog',prior?.sha)};
}
