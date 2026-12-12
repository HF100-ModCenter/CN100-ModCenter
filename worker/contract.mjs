import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const PART = 16 * 1024 * 1024;
export const token = () => randomBytes(32).toString('base64url');
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const equal = (a, b) => timingSafeEqual(
  createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export class Fault extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function check(ok, status = 400, code = 'invalid_request', message = '请求内容无效。') {
  if (!ok) throw new Fault(status, code, message);
}

export function object(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}

export function parse(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(text);
    // JSON.parse already checked the grammar. Reject ambiguous duplicate keys
    // (including escaped equivalents) and non-integer numeric tokens before use.
    const scopes = [];
    for (const [s] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?[0-9][0-9.eE+-]*/g)) {
      if (s === '{' || s === '[') {
        check(scopes.length < 12);
        scopes.push(new Set());
      } else if (s === '}' || s === ']') scopes.pop();
      else if (s.startsWith('"')) {
        const key = s.endsWith(':');
        const str = JSON.parse(key ? s.slice(0, -1) : s);
        check(!/[\ud800-\udfff]/u.test(str));
        if (key) {
          check(!scopes.at(-1).has(str));
          scopes.at(-1).add(str);
        }
      } else check(/^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)));
    }
    return value;
  } catch {
    throw new Fault(400, 'invalid_json', '需要无重复字段的 UTF-8 JSON 和安全整数。');
  }
}

export async function read(request, limit, exact = false) {
  const length = request.headers.get('content-length');
  if (length !== null) {
    check(Number(length) <= limit, 413, 'invalid_length', '请求大小不符合限制。');
    check(!exact || Number(length) === limit, 400, 'invalid_length', '分片长度与声明不符。');
  }
  const bytes = new Uint8Array(limit);
  let offset = 0;
  if (request.body) {
    for await (const block of request.body) {
      check(offset + block.length <= limit, 413, 'invalid_length', '请求大小不符合限制。');
      bytes.set(block, offset);
      offset += block.length;
    }
  }
  check(!exact || offset === limit, 400, 'invalid_length', '分片长度与声明不符。');
  return bytes.subarray(0, offset);
}

const id = /^[a-z0-9][a-z0-9_.-]{0,95}$/i;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const nonblank = x => typeof x === 'string' && x.trim() && !/[\u0000-\u001f\u007f]/.test(x);
export const isHandle = x => typeof x === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(x);

function validate(p) {
  const fields = ['schema','requestId','challenge','modId','version','name','author',
    'description','category','notes','dependencies','conflicts','files'];
  if (p && Object.hasOwn(p, 'githubId')) {
    check(Number.isSafeInteger(p.githubId) && p.githubId > 0);
    fields.push('githubId');
  }
  object(p, fields);
  check(p.schema === 1 && typeof p.requestId === 'string' && uuid.test(p.requestId) && isHandle(p.challenge));
  check(typeof p.modId === 'string' && id.test(p.modId) && typeof p.version === 'string' &&
    id.test(p.version) && p.version.length <= 64);
  // Match the launcher's author field and the release tag before reserving storage.
  check(nonblank(p.author) && p.author.length <= 64 && nonblank(p.name) && nonblank(p.category));
  check(p.modId.toLowerCase() !== 'flying-ship' && !p.modId.includes('..') &&
    !p.version.includes('..') && !p.version.endsWith('.') && !p.version.toLowerCase().endsWith('.lock'));
  check(typeof p.description === 'string' && typeof p.notes === 'string');
  for (const list of [p.dependencies, p.conflicts])
    check(Array.isArray(list) && list.every(item => typeof item === 'string' && id.test(item)));

  check(Array.isArray(p.files) && p.files.length >= 1 && p.files.length <= 6);
  let preview = 0;
  for (const [index, file] of p.files.entries()) {
    object(file, ['role','name','size','sha256']);
    const {role, name, size, sha256} = file;
    check(nonblank(name) && !/[\\/:*?"<>|]/.test(name) && !/[. ]$/.test(name) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
    check(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256));
    check(Number.isSafeInteger(size) && size > 0 && size <= 2 ** 30);
    if (index === 0) check(role === 'main' && /^.+\.xmod$/i.test(name) && !/\.client\.xmod$/i.test(name));
    else if (index === 1 && role === 'client')
      check(name.toLowerCase() === p.files[0].name.toLowerCase().replace(/\.xmod$/, '.client.xmod'));
    else check(preview < 4 && role === 'preview' + preview++ &&
      /^.+\.(png|jpe?g)$/i.test(name) && size <= 4 * 1024 * 1024);
  }
}

function decode(value) {
  check(typeof value === 'string' && value.length > 0);
  let bytes;
  try { bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
  catch { throw new Fault(400, 'invalid_base64', 'Base64 编码无效。'); }
  let raw = '';
  for (let i = 0; i < bytes.length; i += 4096)
    raw += String.fromCharCode(...bytes.subarray(i, i + 4096));
  check(btoa(raw) === value);
  return bytes;
}

export async function verifySignature(envelope) {
  object(envelope, ['publicKeyBase64','payloadBase64','signatureBase64']);
  const spki = decode(envelope.publicKeyBase64);
  const signature = decode(envelope.signatureBase64);
  const payload = decode(envelope.payloadBase64);
  const prefix = new TextEncoder().encode('CN100/submit/v1\0');
  const signed = new Uint8Array(prefix.length + payload.length);
  signed.set(prefix);
  signed.set(payload, prefix.length);
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('spki', spki, {name:'ECDSA', namedCurve:'P-256'}, true, ['verify']);
    const canonical = new Uint8Array(await crypto.subtle.exportKey('spki', key));
    valid = signature.length === 64 && spki.length === 91 && equal(spki, canonical) &&
      await crypto.subtle.verify({name:'ECDSA', hash:'SHA-256'}, key, signature, signed);
  } catch { /* Invalid SPKI or signature. */ }
  check(valid, 401, 'invalid_signature', '投稿签名无效。');
  return {payload, owner:sha(spki)};
}

export async function verify(envelope) {
  const {payload,owner} = await verifySignature(envelope);
  const p = parse(payload);
  validate(p);
  return {p, owner, payloadHash:sha(payload)};
}
