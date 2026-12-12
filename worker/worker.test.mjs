import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { duplexPair } from 'node:stream';
import { createLocalServer, local } from './local.mjs';
import { PART, parse, sha, token, verify } from './contract.mjs';
import worker, {Coordinator} from './index.mjs';

const main = Buffer.from('synthetic main');
const pair = Buffer.from('synthetic client');
const desc = (role,name,bytes) => ({role,name,size:bytes.length,sha256:sha(bytes)});
const mainFile = desc('main','样例.xmod',main);
const clientFile = desc('client','样例.client.xmod',pair);
const review = token();
const signer = () => generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const defaults = {schema:1,modId:'demo.sky',version:'1.0',author:'小明',name:'示例',category:'其他',
  notes:'',description:'',dependencies:[],conflicts:[],files:[mainFile]};
const day = 86400000;

function signed(payload, key, domain = 'CN100/submit/v1\0') {
  const bytes = Buffer.from(JSON.stringify(payload,null,2));
  return {
    payloadBase64:bytes.toString('base64'),
    publicKeyBase64:key.publicKey.export({type:'spki',format:'der'}).toString('base64'),
    signatureBase64:sign('sha256',Buffer.concat([Buffer.from(domain),bytes]),
      {key:key.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64')
  };
}

function fixture(t, extra = {}, upstream) {
  let time = Date.now();
  const {db,service} = local({REVIEW_KEY:review,...extra}, () => time, upstream);
  t.after(() => db.close());
  const key = signer();
  async function call(method,path,data,auth,want = 200,ticket) {
    const headers = {};
    if (auth) headers.authorization = 'Bearer ' + auth;
    if (ticket) headers['X-GitHub-Ticket'] = ticket;
    const req = new Request('https://unit.invalid'+path, {method,headers,
      body:method === 'PUT' ? data : JSON.stringify(data)});
    const res = await service.handle(req,'local');
    assert.equal(res.headers.get('Cache-Control'),'private, no-store');
    if (res.status !== want) {
      const detail = res.ok ? '' : await res.text();
      assert.fail(method+' '+path+' expected '+want+' got '+res.status+' '+detail);
    }
    if (want === 204) return;
    if (res.headers.get('content-type') === 'application/octet-stream')
      return Buffer.from(await res.arrayBuffer());
    const result = await res.json();
    if (!res.ok) assert.deepEqual(Object.keys(result).sort(), ['code','message']);
    return result;
  }
  const post = (path,body = {},auth,want,ticket) => call('POST',path,body,auth,want,ticket);
  const get = (path,auth,want) => call('GET',path,undefined,auth,want);
  async function payload(changes = {}) {
    const {challenge,partSize} = await post('/v1/challenges');
    assert.equal(partSize,PART);
    return {...defaults,challenge,requestId:crypto.randomUUID(),...changes};
  }
  const submit = (p,want = 201,ticket) => post('/v1/submissions',signed(p,key),null,want,ticket);
  const session = ({id,receipt}) => {
    const user = '/v1/submissions/'+id;
    const admin = '/internal/submissions/'+id;
    return {id,receipt,user,admin,
      put:(role,bytes,n=1,want=204) => call('PUT',user+'/files/'+role+'/parts/'+n,bytes,receipt,want),
      status:want => get(user,receipt,want),
      complete:want => post(user+'/complete',{},receipt,want),
      decision:(status,reason=null,want) => post(admin+'/decision',{status,reason},review,want),
      file:(role,want) => get(admin+'/files/'+role,review,want)
    };
  };
  const start = async changes => session(await submit(await payload(changes)));
  return {post,get,payload,key,submit,session,start,service,db,advance:ms => time+=ms};
}

test('published contract vectors and unambiguous parsing', async () => {
  const vectors = JSON.parse(readFileSync(new URL('../contracts/submission-test.json',import.meta.url)));
  await verify(vectors.valid);
  await assert.rejects(verify(vectors.invalid),{code:'invalid_signature'});
  for (const bad of ['{"x":1,"\\u0078":2}','[1.00000000000000001]','[9007199254740992]','["\\ud800"]'])
    assert.throws(() => parse(Buffer.from(bad)));
  assert.throws(() => parse(Uint8Array.of(34,255,34)));
});

test('signed request, one-shot challenge, duplicate request replay, receipt isolation', async t => {
  const {get,post,payload,key,submit,session,start} = fixture(t);
  const p = await payload();
  const e = signed(p,key);
  await post('/v1/submissions',signed(p,key,'CN100/catalog/v1\0'),null,401);
  await post('/v1/submissions',{...e,payloadBase64:e.payloadBase64+' '},null,400);
  const a = await submit(p);
  const b = await submit({...p},200);
  assert.deepEqual(a,b);
  await submit({...p,requestId:crypto.randomUUID()},409);
  await submit({...p,version:'2'},409);
  const s = session(a);
  const other = await start();
  await get(s.user,null,401);
  await get(s.user,review,401);
  await get(s.user,other.receipt,401);
  await get('/internal/submissions',s.receipt,401);
  await get(s.admin,review,404);
  await s.file('main',404);
  assert.deepEqual((await s.status()).parts,{main:[]});
});

test('manifest validation before reservation', async t => {
  const {submit,payload} = fixture(t);
  const p = await payload();
  const preview = desc('preview1','x.jpg',main);
  for (const changes of [
    {schema:2},{requestId:'bad'},{author:'   '},{author:'a'.repeat(65)},
    {modId:'flying-ship'},{version:'2..1'},{version:'1.lock'},{author:'🌱'.repeat(33)},
    {modId:'x/y'},{version:'_x'},{authorVerified:true},{github:{id:10}},
    {files:[]},{files:[{...mainFile,size:2**30+1}]},{files:[{...mainFile,name:'../a.xmod'}]},
    {files:[{...mainFile,sha256:'A'.repeat(64)}]},{files:[mainFile,mainFile]},
    {files:[mainFile,{...clientFile,name:'z.client.xmod'}]},
    {files:[mainFile,preview]},{files:[mainFile,{...preview,role:'preview0',size:4194305}]},
    {files:[mainFile,...Array.from({length:5},(_,i) => ({...preview,role:'preview'+i}))]}
  ]) await submit({...p,...changes},400);
  await submit(p);
});

test('no login, no image, main and client, frozen original bytes and exact state graph', async t => {
  const {start,get,post,service,db} = fixture(t);
  const s = await start({files:[mainFile,clientFile]});
  await s.put('main',main,2,400);
  await s.put('main',main,0,404);
  await s.put('main',Buffer.of(1),1,400);
  await s.put('main',Buffer.alloc(main.length+1),1,413);
  await s.put('main',main);
  await s.put('main',main);
  await s.put('main',Buffer.alloc(main.length),1,409);
  await s.complete(409);
  await s.put('client',pair);
  assert.equal((await s.complete()).status,'validating');
  await s.complete();
  await s.put('main',main,1,409);
  assert.deepEqual(await s.file('main'),main);
  assert.deepEqual(await s.file('client'),pair);
  assert.equal((await get(s.admin,review)).github,null);
  assert.deepEqual((await get('/internal/submissions',review)).items,[{id:s.id,status:'validating'}]);
  await post(s.admin+'/decision',{status:'pending',reason:null},s.receipt,401);
  await s.decision('published',null,409);
  await s.decision('approved',null,409);
  await s.decision('pending');
  await s.decision('pending');
  await s.decision('approved');
  await s.decision('returned','late',409);
  await s.decision('failed',null,409);
  assert.equal((await s.status()).status,'approved');
  await s.decision('published');
  await service.cleanup();
  await s.decision('published');
  await s.file('main',404);
  assert.equal(db.prepare('SELECT count(*) AS n FROM objects').get().n,0);
  assert.equal((await s.status()).status,'published');
});

test('cross-part resume, out-of-order retries, streamed audit download', async t => {
  const {start} = fixture(t);
  const big = Buffer.alloc(PART+5,5);
  const s = await start({files:[desc('main','a.xmod',big)]});
  await s.put('main',big.subarray(PART),2);
  assert.deepEqual((await s.status()).parts.main,[2]);
  await s.put('main',big.subarray(0,PART));
  await s.complete();
  assert.equal(sha(await s.file('main')),sha(big));
});

test('full file mismatch fails closed and disabled review rejects all', async t => {
  const {start,get} = fixture(t,{REVIEW_KEY:''});
  const s = await start();
  await s.put('main',Buffer.alloc(main.length));
  await s.complete(422);
  assert.equal((await s.status()).status,'failed');
  await s.put('main',main,1,409);
  await get('/internal/submissions',review,401);
  await s.file('main',401);
});

test('optional static PNG previews, invalid media, private return reason and retention', async t => {
  const {start,advance,service} = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const images = Array.from({length:4},(_,i) => desc('preview'+i,i+'.png',png));
  const s = await start({files:[mainFile,...images]});
  await s.put('main',main);
  for (const image of images) await s.put(image.role,png);
  await s.complete();
  await s.decision('returned','请调整');
  await s.decision('returned','请调整');
  await s.decision('returned','其他',409);
  await service.cleanup();
  assert.equal((await s.status()).reason,'请调整');
  await s.file('main',404);
  const bad = await start({files:[mainFile,desc('preview0','f.jpg',png)]});
  await bad.put('main',main);
  await bad.put('preview0',png);
  await bad.complete(422);
  advance(31*day);
  await service.cleanup();
  await s.status(404);
});

test('address and key limits, capacity reservation, pause and challenge expiry', async t => {
  const {start,payload,submit,service,advance,post} = fixture(t,{CAPACITY_BYTES:String(main.length)});
  const old = await payload();
  advance(11*60000);
  await submit(old,409);
  const s = await start();
  const p = await payload();
  await submit(p,503);
  service.env.PAUSED = 'true';
  await post('/v1/challenges',{},null,503);
  await s.put('main',main);
  service.env.PAUSED = 'false';
  advance(day+1);
  assert.equal((await s.status()).status,'expired');
  await s.complete(409);
  await service.cleanup();
  await start();
  service.env.CAPACITY_BYTES = String(1024);
  for (let i=0; i<7; i++) await start();
  await submit(await payload(),429);
  for (let i=0; i<15; i++) await payload();
  await post('/v1/challenges',{},null,429);
});

test('cleanup retries deletion before quota release and never expires approved work', async t => {
  const {start,service,advance,db} = fixture(t);
  const s = await start();
  const held = await start();
  for (const current of [s,held]) {
    await current.put('main',main);
    await current.complete();
    await current.decision('pending');
  }
  await held.decision('approved');
  advance(8*day);
  const del = service.r2.delete;
  service.r2.delete = async () => { throw new Error(); };
  await assert.rejects(service.cleanup(), {code:'cleanup_failed'});
  assert.equal(db.prepare('SELECT sum(bytes) AS n FROM submissions').get().n,main.length*2);
  service.r2.delete = del;
  await service.cleanup();
  assert.equal((await s.status()).status,'expired');
  assert.equal((await held.status()).status,'approved');
  assert.deepEqual(await held.file('main'),main);
  assert.equal(db.prepare('SELECT sum(bytes) AS n FROM submissions').get().n,main.length);
});

test('concurrent submissions, conditional writes, interrupted write recovery and storage tampering', async t => {
  const {payload,service,session,start} = fixture(t);
  const p = await payload();
  const send = e => service.handle(new Request('https://unit.invalid/v1/submissions',{
    method:'POST',body:JSON.stringify(e)
  }),'local');
  const e = signed(p,signer());
  const result = await Promise.all([send(e),send(e)]);
  assert.deepEqual(result.map(r => r.status).sort(), [200,201]);
  const s = session(await result[0].json());
  const original = service.r2.put.bind(service.r2);
  service.r2.put = async (...args) => { await original(...args); throw new Error(); };
  await s.put('main',main,1,503);
  service.r2.put = original;
  await s.put('main',Buffer.alloc(main.length),1,409);
  await Promise.all([s.put('main',main),s.put('main',main)]);
  await s.complete();
  await service.r2.delete('v1/'+s.id+'/main/1');
  await s.file('main',503);
  const different = await start();
  await Promise.all([different.put('main',main),different.put('main',Buffer.alloc(main.length),1,409)]);
  await different.complete();
});

test('optional GitHub flow enforces interval, slow_down, one-shot ticket and signed identity', async t => {
  let calls = 0;
  const secret = token();
  const upstream = async (url,opts) => {
    calls++;
    assert.equal(opts.redirect,'error');
    if (calls === 1) {
      assert.equal(url,'https://github.com/login/device/code');
      assert.deepEqual([...opts.body.keys()],['client_id']);
      return Response.json({device_code:'synthetic',user_code:'DEMO-CODE',interval:5,expires_in:900});
    }
    if (calls < 5) {
      assert.equal(url,'https://github.com/login/oauth/access_token');
      return Response.json([{},{},{error:'authorization_pending'},{error:'slow_down'},
        {access_token:secret,scope:''}][calls]);
    }
    assert.equal(url,'https://api.github.com/user');
    assert.equal(opts.headers.Authorization,'Bearer '+secret);
    return Response.json({id:7,login:'sample'});
  };
  const {post,advance,submit,payload,session,get,db,service} = fixture(t,{GITHUB_CLIENT_ID:'test'},upstream);
  const {device} = await post('/v1/github/device');
  const poll = want => post('/v1/github/poll',{device},null,want);
  await poll(202);
  assert.equal(calls,1);
  advance(5000);
  await poll(202);
  advance(5000);
  assert.equal((await poll(202)).interval,10);
  advance(10000);
  const {ticket,githubId} = await poll(200);
  await poll(410);
  const p = await payload({githubId});
  await submit(p,403);
  await submit({...p,githubId:8},403,ticket);
  await submit({...p,githubId:undefined},403,ticket);
  const s = session(await submit(p,201,ticket));
  await submit(p,200,ticket);
  await submit(p,403);
  const replacement = token();
  service.remember('ticket/'+sha(replacement),{id:9,login:'other'},service.now()+60000);
  await submit(p,403,replacement);
  service.remember('ticket/'+sha(replacement),{id:7,login:'sample'},service.now()+60000);
  assert.equal((await submit(p,200,replacement)).receipt,s.receipt);
  await submit(p,200,replacement);
  await submit(await payload({githubId}),403,replacement);
  await submit(await payload({githubId}),403,ticket);
  await s.put('main',main);
  await s.complete();
  assert.deepEqual((await get(s.admin,review)).github,{id:7,login:'sample'});
  for (const row of db.prepare('SELECT data FROM temp UNION SELECT doc FROM submissions').all()) {
    for (const value of [secret,ticket,device]) assert.ok(!row.data.includes(value));
  }
});

test('GitHub unavailable or denied still permits signed, attributed submissions', async t => {
  const {post,start,advance,service} = fixture(t,{},async url => Response.json(
    url.endsWith('/code') ? {device_code:'fake',user_code:'CODE',expires_in:900,interval:5} :
      {error:'access_denied'}));
  await post('/v1/github/device',{},null,503);
  service.env.GITHUB_CLIENT_ID = 'test';
  const {device} = await post('/v1/github/device');
  advance(5000);
  await post('/v1/github/poll',{device},null,403);
  await start();
});

test('edge adapter restricts cleanup, rewrites address and forwards the body', async t => {
  const {service} = fixture(t);
  const adapter = Object.create(Coordinator.prototype);
  adapter.service = service;
  const stub = {fetch(req,options) {
    if (typeof req === 'string') return adapter.fetch(new Request(req,options));
    assert.equal(req.headers.get('X-Source-Address'),'local');
    assert.equal(req.headers.get('X-Sweep'),null);
    return adapter.fetch(req);
  }};
  const env = {COORDINATOR:{get:() => stub,idFromName:x => x}};
  const call = path => worker.fetch(new Request('https://unit.invalid'+path, {
    method:'POST',body:'{}',headers:{'CF-Connecting-IP':'local','X-Source-Address':'forged','X-Sweep':'1'}
  }),env);
  assert.equal((await call('/sweep')).status,404);
  assert.equal((await call('/v1/challenges')).status,200);
  await worker.scheduled(null,env);
});

test('local HTTP/1.1 adapter, binary round trip over in-process streams', async t => {
  const server = createLocalServer({REVIEW_KEY:review});
  t.after(() => server.close());
  async function request(method,path,body,auth,want=200) {
    const [client,socket] = duplexPair();
    server.emit('connection',socket);
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body) || '');
    const lines = [method+' '+path+' HTTP/1.1','Host: localhost','Connection: close',
      'Content-Length: '+bytes.length];
    if (auth) lines.push('Authorization: Bearer '+auth);
    client.write(Buffer.concat([Buffer.from(lines.join('\r\n')+'\r\n\r\n'),bytes]));
    const blocks = [];
    for await (const block of client) blocks.push(block);
    const reply = Buffer.concat(blocks);
    const end = reply.indexOf('\r\n\r\n');
    const head = reply.subarray(0,end).toString();
    assert.equal(head.split(' ')[1],String(want));
    const payload = reply.subarray(end+4);
    if (want === 204) return;
    if (head.includes('application/octet-stream')) return payload;
    const text = payload.toString();
    return JSON.parse(text.slice(text.indexOf('{'),text.lastIndexOf('}')+1));
  }
  const {challenge} = await request('POST','/v1/challenges',{});
  const bytes = Buffer.of(0,255,32,13,10,0,128,1);
  const envelope = signed({...defaults,challenge,requestId:crypto.randomUUID(),
    files:[desc('main','sample.xmod',bytes)]},signer());
  const {id,receipt} = await request('POST','/v1/submissions',envelope,null,201);
  const path = '/v1/submissions/'+id;
  await request('PUT',path+'/files/main/parts/1',bytes,receipt,204);
  assert.equal((await request('POST',path+'/complete',{},receipt)).status,'validating');
  assert.deepEqual(await request('GET','/internal/submissions/'+id+'/files/main',undefined,review),bytes);
});
