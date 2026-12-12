import { createHmac, createHash } from 'node:crypto';
import { Fault, PART, check, equal, isHandle, object, parse, read, sha, token, verify } from './contract.mjs';
import { github } from './github.mjs';
import { validateImage } from './media.mjs';

const minute = 60000;
const day = 1440 * minute;
const frozen = ['validating','pending','approved','returned','published'];
const transitions = {
  validating: ['pending','returned'],
  pending: ['approved','returned'],
  approved: ['published']
};
const partCount = f => Math.ceil(f.size / PART);
const lengthOf = (f,n) => Math.min(PART, f.size - PART * (n - 1));
const partKey = (id,role,n) => 'v1/' + id + '/' + role + '/' + n;
const headers = {'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff'};
export const json = (value, status = 200) => Response.json(value, {status, headers});
export const failure = error => error instanceof Fault ?
  json({code:error.code, message:error.message}, error.status) :
  json({code:'unavailable', message:'服务暂时不可用，请稍后重试。'}, 503);

async function body(req, keys, limit = 4096) {
  const value = parse(await read(req, limit));
  if (keys) object(value, keys);
  return value;
}

function authorize(req, secret) {
  const auth = req.headers.get('authorization') || '';
  check(secret && /^Bearer [^\s,]+$/i.test(auth) && equal(auth.slice(7), secret),
    401, 'unauthorized', '凭据无效。');
}

export class Service {
  constructor(db, env, now = Date.now, request = fetch) {
    this.sql = (q,...args) => [...db.sql.exec(q, ...args)];
    this.atomic = fn => db.transactionSync(fn);
    this.env = env;
    this.r2 = env.BUCKET;
    this.now = now;
    this.request = (...args) => request(...args);
    this.writing = 0;
    this.checking = new Set();
    this.sql('CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, seed TEXT NOT NULL)');
    this.sql('INSERT OR IGNORE INTO config VALUES (1,?)', token());
    const seed = this.sql('SELECT seed FROM config WHERE id=1')[0].seed;
    this.mac = text => createHmac('sha256', seed).update(text).digest('base64url');
    this.sql('CREATE TABLE IF NOT EXISTS temp (key TEXT PRIMARY KEY, until INTEGER, data TEXT)');
    this.sql('CREATE INDEX IF NOT EXISTS by_expiry ON temp(until)');
    this.sql('CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, request TEXT UNIQUE, ' +
      'ip TEXT, owner TEXT, bytes INTEGER, until INTEGER, status TEXT, doc TEXT)');
    this.sql('CREATE INDEX IF NOT EXISTS by_deadline ON submissions(until)');
  }

  take(key) {
    const row = this.sql('SELECT data FROM temp WHERE key=? AND until>?', key, this.now())[0];
    return row && JSON.parse(row.data);
  }

  remember(key, value, until) {
    this.sql('INSERT OR REPLACE INTO temp VALUES (?,?,?)', key, until, JSON.stringify(value));
  }

  forget(key) { this.sql('DELETE FROM temp WHERE key=?', key); }

  rate(key, max, span = minute) {
    const bucket = 'rate/' + key;
    const current = this.take(bucket) || {count:0, until:this.now() + span};
    check(++current.count <= max, 429, 'rate_limit', '请求过于频繁，请稍后再试。');
    this.remember(bucket, current, current.until);
  }

  load(id) {
    const row = this.sql('SELECT doc FROM submissions WHERE id=?', id)[0];
    if (!row) return;
    const s = JSON.parse(row.doc);
    if (s.until <= this.now() && ['uploading','validating','pending'].includes(s.status)) {
      s.status = 'expired';
      this.save(s);
    }
    return s;
  }

  save(s) {
    this.sql('UPDATE submissions SET until=?,status=?,doc=? WHERE id=?',
      s.until, s.status, JSON.stringify(s), s.id);
  }

  receipt(id) { return this.mac('receipt/' + id); }

  async handle(req, address) {
    try { return await this.route(req, this.mac('ip/' + address)); }
    catch (e) { return failure(e); }
  }

  async route(req, ip) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    check(!url.search && !req.headers.has('content-encoding'));
    if (path.startsWith('/internal/')) {
      authorize(req, this.env.REVIEW_KEY);
      return this.review(req, path);
    }
    this.rate(ip, 360);
    if (method === 'POST' && ['/v1/challenges','/v1/submissions','/v1/github/device','/v1/github/poll'].includes(path)) {
      if (path === '/v1/submissions') {
        this.rate('submit/' + ip, 30);
        const envelope = await body(req, null, 128 * 1024);
        const proof = await verify(envelope);
        return this.atomic(() => this.submit(ip, envelope, proof, req.headers.get('x-github-ticket')));
      }
      check(this.env.PAUSED !== 'true', 503, 'paused', '新投稿已暂停。');
      if (path === '/v1/challenges') {
        await body(req, []);
        this.rate('challenge/' + ip, 24);
        this.rate('challenges', 300);
        const challenge = token();
        const until = this.now() + 10 * minute;
        this.remember('challenge/' + sha(challenge), true, until);
        return json({challenge, expiresAt:new Date(until).toISOString(), partSize:PART,
          githubEnabled:Boolean(this.env.GITHUB_CLIENT_ID)});
      }
      const poll = path.endsWith('/poll');
      const data = await body(req, poll ? ['device'] : []);
      return github(this, ip, poll, data.device);
    }

    const route = /^\/v1\/submissions\/([a-f0-9-]{36})(?:\/(complete)|\/files\/(main|client|preview[0-3])\/parts\/([1-9]\d?))?$/.exec(path);
    check(route, 404, 'not_found', '接口不存在。');
    const [,id,complete,role,number] = route;
    authorize(req, this.receipt(id));
    if (complete && method === 'POST') await body(req, []);
    const s = this.load(id);
    check(s, 404, 'not_found', '回执已失效。');
    if (method === 'GET' && !role && !complete) {
      const parts = {};
      for (const [name,map] of Object.entries(s.parts))
        parts[name] = Object.keys(map).map(Number).sort((a,b) => a - b);
      return json({id, status:s.status, parts, reason:s.reason});
    }
    if (method === 'PUT' && role) return this.upload(req, s, role, +number);
    if (method === 'POST' && complete) return this.complete(s);
    throw new Fault(405, 'method', '请求方法无效。');
  }

  submit(ip, envelope, {p,owner,payloadHash}, ticket) {
    const request = owner + '/' + p.requestId.toLowerCase();
    const ticketHash = ticket === null ? null : sha(ticket);
    const prev = this.sql('SELECT id FROM submissions WHERE request=?', request)[0];
    if (prev) {
      const s = this.load(prev.id);
      check(s.payloadHash === payloadHash,
        409, 'request_conflict', '请求编号已用于其他内容。');
      // A client that lost the first response may obtain a new ticket. Only
      // the same signed account can recover the receipt this way.
      if (s.ticketHash !== ticketHash) {
        const account = isHandle(ticket) && this.take('ticket/' + ticketHash);
        check(this.env.GITHUB_CLIENT_ID && account && account.id === p.githubId, 403,
          'ticket_invalid', '请重新登录原 GitHub 账号。');
        this.forget('ticket/' + ticketHash);
        s.ticketHash = ticketHash;
        this.save(s);
      }
      return json({id:s.id, receipt:this.receipt(s.id), partSize:PART, status:s.status});
    }
    check(this.env.PAUSED !== 'true', 503, 'paused', '新投稿已暂停。');
    const challenge = 'challenge/' + sha(p.challenge);
    check(this.take(challenge), 409, 'challenge_invalid', '挑战已过期或已使用。');
    let account = null;
    if (ticket !== null || p.githubId !== undefined) {
      account = isHandle(ticket) && this.take('ticket/' + ticketHash);
      check(this.env.GITHUB_CLIENT_ID && account && account.id === p.githubId, 403,
        'ticket_invalid', '请重新登录 GitHub 或免登录投稿。');
    }
    const bytes = p.files.reduce((sum,f) => sum + f.size, 0);
    const q = this.sql('SELECT COUNT(*) AS total, SUM(bytes) AS used, SUM(ip=?) AS ips, ' +
      'SUM(owner=?) AS owners, SUM(CASE WHEN ip=? THEN bytes ELSE 0 END) AS ipBytes, ' +
      'SUM(CASE WHEN owner=? THEN bytes ELSE 0 END) AS keyBytes FROM submissions WHERE bytes>0',
      ip, owner, ip, owner)[0];
    check(q.ips < 16 && q.owners < 8 && q.ipBytes + bytes <= 8 * 2 ** 30 &&
      q.keyBytes + bytes <= 4 * 2 ** 30, 429, 'quota', '待处理投稿已达上限。');
    check(q.total < 512 && q.used + bytes <= Number(this.env.CAPACITY_BYTES ?? 10 * 2 ** 30),
      503, 'capacity', '暂存区已满。');
    const id = crypto.randomUUID();
    const s = {id, status:'uploading', until:this.now() + day, reason:null, payloadHash, ticketHash,
      envelope, github:account, files:p.files, parts:Object.fromEntries(p.files.map(f => [f.role,{}]))};
    this.forget(challenge);
    if (account) this.forget('ticket/' + ticketHash);
    this.sql('INSERT INTO submissions VALUES (?,?,?,?,?,?,?,?)',
      id, request, ip, owner, bytes, s.until, s.status, JSON.stringify(s));
    return json({id, receipt:this.receipt(id), partSize:PART, status:s.status}, 201);
  }

  async upload(req, s, role, n) {
    check(s.status === 'uploading', 409, 'frozen', '上传已关闭。');
    const f = s.files.find(f => f.role === role);
    check(f && n <= partCount(f), 400, 'invalid_part', '分片不在清单中。');
    check(this.writing < 2, 429, 'busy', '请稍后重试上传。');
    this.writing++;
    try {
      const bytes = await read(req, lengthOf(f,n), true);
      const digest = sha(bytes);
      const key = partKey(s.id,role,n);
      const current = this.load(s.id);
      check(current?.status === 'uploading', 409, 'frozen', '上传已关闭。');
      let part = current.parts[role][n];
      if (!part) {
        // Never overwrite a completed write, even if the previous invocation
        // crashed between R2 success and recording the part in SQLite.
        const put = await this.r2.put(key, bytes, {onlyIf:new Headers({'If-None-Match':'*'}),
          sha256:digest, customMetadata:{digest}});
        const obj = put || await this.r2.head(key);
        check(obj && obj.size === bytes.length && obj.customMetadata.digest === digest,
          409, 'part_conflict', '分片已存在且内容不同。');
        part = {digest, etag:obj.etag};
        const latest = this.load(s.id);
        if (!latest || latest.status === 'expired') {
          await this.r2.delete(key);
          throw new Fault(409, 'expired', '投稿已过期。');
        }
        check(latest.status === 'uploading', 409, 'frozen', '上传已关闭。');
        latest.parts[role][n] = part;
        this.save(latest);
      }
      check(part.digest === digest, 409, 'part_conflict', '分片已存在且内容不同。');
      return new Response(null, {status:204, headers});
    } finally { this.writing--; }
  }

  async *chunks(s,f) {
    for (let n = 1; n <= partCount(f); n++) {
      const part = s.parts[f.role][n];
      const obj = await this.r2.get(partKey(s.id,f.role,n), {onlyIf:{etagMatches:part.etag}});
      check(obj?.body && obj.size === lengthOf(f,n) && obj.customMetadata.digest === part.digest,
        503, 'storage_changed', '暂存文件不可用。');
      for await (const chunk of obj.body) yield chunk;
    }
  }

  async complete(s) {
    if (frozen.includes(s.status)) return json({id:s.id, status:s.status});
    check(s.status === 'uploading', 409, 'closed', '投稿已结束。');
    for (const file of s.files)
      check(Object.keys(s.parts[file.role]).length === partCount(file), 409, 'incomplete', '仍有分片未上传。');
    check(!this.checking.has(s.id) && this.checking.size < 2, 409, 'busy', '正在校验，请稍后重试。');
    this.checking.add(s.id);
    try {
      for (const f of s.files) {
        const hash = createHash('sha256');
        const image = f.role.startsWith('preview') ? new Uint8Array(f.size) : null;
        let size = 0;
        for await (const bytes of this.chunks(s,f)) {
          hash.update(bytes);
          image?.set(bytes, size);
          size += bytes.length;
        }
        check(size === f.size && hash.digest('hex') === f.sha256, 422, 'hash_mismatch', '文件摘要不符。');
        if (image) validateImage(f.name, image);
      }
      const latest = this.load(s.id);
      check(latest?.status === 'uploading', 409, 'closed', '投稿已结束。');
      latest.status = 'validating';
      latest.until = this.now() + 7 * day;
      this.save(latest);
      return json({id:s.id, status:latest.status});
    } catch (error) {
      const latest = this.load(s.id);
      if (error instanceof Fault && error.status === 422 && latest?.status === 'uploading') {
        latest.status = 'failed';
        latest.reason = error.message;
        latest.until = this.now();
        this.save(latest);
      }
      throw error;
    } finally { this.checking.delete(s.id); }
  }

  async review(req, path) {
    if (req.method === 'GET' && path === '/internal/submissions') {
      const items = this.sql("SELECT id,status FROM submissions WHERE status IN ('validating','pending','approved') AND until>? ORDER BY rowid", this.now());
      return json({items});
    }
    const match = /^\/internal\/submissions\/([a-f0-9-]{36})(?:\/(decision)|\/files\/(main|client|preview[0-3]))?$/.exec(path);
    check(match, 404, 'not_found', '接口不存在。');
    const [,id,decision,role] = match;
    if (decision && req.method === 'POST') {
      const {status,reason} = await body(req, ['status','reason'], 8192);
      check(typeof status === 'string' && (reason === null ||
        (status === 'returned' && typeof reason === 'string' && reason.length <= 1024)));
      const s = this.load(id);
      check(s && frozen.includes(s.status), 404, 'not_found', '无可审核投稿。');
      if (s.status === status) {
        check(status !== 'validating' && s.reason === reason, 409, 'conflict', '与原决定不符。');
        return json({id,status});
      }
      check(transitions[s.status]?.includes(status), 409, 'transition', '不允许的状态变更。');
      s.status = status;
      s.reason = reason;
      s.until = status === 'approved' ? Number.MAX_SAFE_INTEGER :
        status === 'pending' ? this.now() + 7 * day : this.now();
      this.save(s);
      return json({id,status});
    }
    check(req.method === 'GET' && !decision, 405, 'method', '请求方法无效。');
    const s = this.load(id);
    check(s?.envelope && frozen.includes(s.status), 404, 'not_found', '无可审核投稿。');
    if (!role) return json({...s.envelope,id,status:s.status,github:s.github});
    const file = s.files.find(f => f.role === role);
    check(file, 404, 'not_found', '文件不存在。');
    const iter = this.chunks(s,file);
    const first = await iter.next();
    let next = first;
    const stream = new ReadableStream({
      async pull(controller) {
        const item = next || await iter.next();
        next = null;
        if (item.done) controller.close();
        else controller.enqueue(item.value);
      },
      cancel() { return iter.return(); }
    });
    return new Response(stream, {headers:{...headers, 'Content-Type':'application/octet-stream',
      'Content-Disposition':'attachment', 'Content-Length':String(file.size)}});
  }

  async cleanup() {
    const now = this.now();
    this.sql('DELETE FROM temp WHERE until<=?', now);
    this.sql('DELETE FROM submissions WHERE bytes=0 AND until<=?', now);
    const due = this.sql('SELECT id FROM submissions WHERE bytes>0 AND until<=? ORDER BY until LIMIT 40', now);
    let failures = 0;
    for (const {id} of due) {
      const s = this.load(id);
      if (!s?.files || s.until > now) continue;
      // Delete every possible key, including writes interrupted before the SQL commit.
      const keys = s.files.flatMap(f => Array.from({length:partCount(f)}, (_,i) => partKey(id,f.role,i+1)));
      try { await this.r2.delete(keys); } catch { failures++; continue; }
      const {status,reason,payloadHash,ticketHash} = s;
      const until = now + 30 * day;
      const compact = {id,status,reason,payloadHash,ticketHash,until,parts:{}};
      this.sql("UPDATE submissions SET ip='',owner='',bytes=0,until=?,doc=? WHERE id=? AND bytes>0",
        until, JSON.stringify(compact), id);
    }
    check(!failures, 503, 'cleanup_failed', '暂存清理待重试。');
  }
}
