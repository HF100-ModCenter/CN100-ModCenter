import {createHash} from 'node:crypto';
import {createWriteStream, readFileSync} from 'node:fs';
import {join, isAbsolute} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {sha, verify} from '../worker/contract.mjs';
import {validateImage} from '../worker/media.mjs';

export function requireThat(condition, error) {
  if (!condition) throw new Error(error);
}

const fieldNames = ['modId', 'version', 'author', 'name', 'description', 'dependencies', 'conflicts'];
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const hash = /^[0-9a-f]{64}$/;

export function inspect(exe, file) {
  requireThat(exe && isAbsolute(exe), '需要受信任的 Inspector 绝对路径');
  try {
    // Nothing in the submission can supply executable names, extra flags or credentials.
    const bytes = execFileSync(exe, [file], {
      env: {SystemRoot:process.env.SystemRoot, DOTNET_ROOT:process.env.DOTNET_ROOT, TEMP:process.env.TEMP},
      windowsHide:true, stdio:['ignore','pipe','ignore'], timeout:120000, maxBuffer:256 * 1024
    });
    return JSON.parse(bytes);
  } catch {
    throw new Error('主包、配套包或审核解析器校验失败');
  }
}

// After byte-level type, frame and size checks, force pixel decoding. The script is
// constant; paths are passed as data. No inherited signing or service credentials.
const decoder = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Drawing",
  "$s=[IO.File]::OpenRead($env:IMAGE)",
  "$img=[Drawing.Image]::FromStream($s,$false,$true)",
  "if ($img.Width -gt 1920 -or $img.Height -gt 1920) {exit 1}",
  "$b=[Drawing.Bitmap]::new($img)",
  "$b.Dispose(); $img.Dispose(); $s.Dispose()"
].join('\n');

function validatePreview(file, name) {
  validateImage(name, readFileSync(file));
  try {
    const root = process.env.SystemRoot;
    execFileSync(join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NonInteractive','-NoProfile','-EncodedCommand',Buffer.from(decoder,'utf16le').toString('base64')],
      {env:{SystemRoot:root,windir:root,IMAGE:file,TEMP:process.env.TEMP}, windowsHide:true,
        timeout:20000, stdio:'ignore'});
  } catch { throw new Error('预览图无法在 Windows 上完整解码'); }
}

export const releaseName = f => f.role === 'main' ? 'main.xmod' : f.role === 'client'
  ? 'main.client.xmod' : f.role + (/\.png$/i.test(f.name) ? '.png' : '.jpg');

export async function checkSubmission(source, id, directory, exe) {
  requireThat(uuid.test(id), '投稿编号格式无效');
  const doc = await source.get(id);
  requireThat(doc.id === id && ['validating','pending','approved'].includes(doc.status), '投稿未冻结或已结束');
  const {publicKeyBase64, payloadBase64, signatureBase64} = doc;
  const {p, owner, payloadHash} = await verify({publicKeyBase64, payloadBase64, signatureBase64});
  const gh = doc.github;
  requireThat(p.githubId === undefined ? gh === null :
    gh?.id === p.githubId && typeof gh.login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(gh.login),
    '关联账号与投稿签名不一致');
  requireThat(p.author.length<=64 && p.modId.toLowerCase()!=='flying-ship',
    '作者署名超过 64 个 UTF-16 单元，或 MOD ID 属于保留的官方包');
  const github = gh ? {id:gh.id, login:gh.login} : null;
  const tag = p.modId + '-v' + p.version;
  requireThat(!tag.includes('..') && !tag.endsWith('.') && !tag.toLowerCase().endsWith('.lock'),
    '该版本无法生成有效的 Release 标签');
  const files = [];
  for (const f of p.files) {
    const name = releaseName(f), file = join(directory,name);
    let size = 0;
    const digest = createHash('sha256');
    await pipeline(await source.file(id,f.role), async function* (stream) {
      for await (const chunk of stream) {
        size += chunk.length;
        requireThat(size <= f.size, '冻结文件超出声明大小');
        digest.update(chunk);
        yield chunk;
      }
    },createWriteStream(file,{flags:'wx',mode:0o600}));
    requireThat(size === f.size && digest.digest('hex') === f.sha256, '冻结文件的长度或 SHA-256 不匹配');
    if (f.role.startsWith('preview')) validatePreview(file,name);
    files.push({role:f.role,name,size,sha256:f.sha256});
  }
  const header = inspect(exe, join(directory,'main.xmod'));
  for (const key of fieldNames) {
    requireThat(isDeepStrictEqual(header[key],p[key]), '投稿字段与 XMOD 不一致：' + key);
  }
  const {authorFingerprint, clientRequired, hasExtensions} = header;
  requireThat(clientRequired === files.some(f=>f.role === 'client') &&
    typeof hasExtensions === 'boolean' && (authorFingerprint === null || hash.test(authorFingerprint)),
    '包身份无效或缺少配套包');
  const {modId,version,author,name,description,category,notes,dependencies,conflicts} = p;
  const item = {modId,version,author,name,description,category,notes,dependencies,conflicts,github,tag};
  const summary = {
    schema:1, id, modId, version, hasExtensions, files,
    reviewHash:sha(JSON.stringify({id,owner,payloadHash,item,files,authorFingerprint,hasExtensions}))
  };
  return {summary,item,owner,authorFingerprint,directory,status:doc.status};
}

export function worker(url, token, local) {
  const u = new URL(url);
  requireThat((local ? u.protocol === 'http:' && u.hostname === '127.0.0.1' : u.protocol === 'https:') &&
    u.origin === url.replace(/\/$/,'') && token, '请检查审核地址和 CN100_REVIEW_TOKEN');
  async function request(suffix, data) {
    const res = await fetch(u.origin + '/internal/submissions' + suffix,{
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},redirect:'error',
      method:data ? 'POST':'GET',body:data && JSON.stringify(data)
    });
    requireThat(res.ok, '投稿服务返回 HTTP '+res.status);
    return res;
  }
  return {
    queue:async()=> (await request('')).json(),
    get:async id=>(await request('/'+id)).json(),
    file:async (id,role)=>(await request('/'+id+'/files/'+role)).body,
    decide:async (id,status,reason=null)=>(await request('/'+id+'/decision',{status,reason})).json()
  };
}
