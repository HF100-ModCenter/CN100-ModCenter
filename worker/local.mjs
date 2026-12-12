import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { sha } from './contract.mjs';
import { Service, failure } from './service.mjs';

export function local(env = {}, now, request) {
  const db = new DatabaseSync(env.LOCAL_DB || ':memory:');
  const storage = {
    sql:{exec:(query,...args) => db.prepare(query).all(...args)},
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
  db.exec('CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, digest TEXT, data BLOB)');
  const bucket = {
    async head(key) {
      const obj = db.prepare('SELECT digest,length(data) AS size FROM objects WHERE key=?').get(key);
      return obj && {size:obj.size, etag:obj.digest, customMetadata:{digest:obj.digest}};
    },
    async put(key, data, options) {
      if (sha(data) !== options.sha256 || options.onlyIf.get('If-None-Match') !== '*')
        throw new Error('Invalid conditional write');
      const result = db.prepare('INSERT OR IGNORE INTO objects VALUES (?,?,?)')
        .run(key,options.customMetadata.digest,data);
      return result.changes ? this.head(key) : null;
    },
    async get(key, options) {
      const obj = await this.head(key);
      if (!obj || obj.etag !== options.onlyIf.etagMatches) return null;
      const row = db.prepare('SELECT data FROM objects WHERE key=?').get(key);
      return row && {...obj, body:new Response(row.data).body};
    },
    async delete(keys) {
      const del = db.prepare('DELETE FROM objects WHERE key=?');
      for (const key of [keys].flat()) del.run(key);
    }
  };
  const service = new Service(storage, {...env, BUCKET:bucket}, now, request);
  return {service, db};
}

export function createLocalServer(env = {}) {
  const {service,db} = local(env);
  const server = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method;
      const req = new Request('http://127.0.0.1' + incoming.url, {
        method, headers:incoming.headers, duplex:'half',
        body:['GET','HEAD'].includes(method) ? undefined : Readable.toWeb(incoming)
      });
      const res = await service.handle(req, incoming.socket.remoteAddress);
      outgoing.writeHead(res.status, Object.fromEntries(res.headers));
      if (res.body) await pipeline(Readable.fromWeb(res.body), outgoing);
      else outgoing.end();
    } catch {
      if (outgoing.headersSent) return outgoing.destroy();
      const res = failure();
      outgoing.writeHead(res.status,Object.fromEntries(res.headers));
      outgoing.end(await res.text());
    }
  });
  const sweep = () => service.cleanup().catch(() => console.error('Cleanup will retry.'));
  const timer = setInterval(sweep, 60000);
  timer.unref();
  server.once('close', () => { clearInterval(timer); db.close(); });
  sweep();
  return server;
}

export function listen(env = {}) {
  return createLocalServer(env).listen(Number(env.PORT || 8787), '127.0.0.1');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {REVIEW_KEY, PORT, LOCAL_DB, PAUSED, CAPACITY_BYTES} = process.env;
  const server = listen({REVIEW_KEY, PORT, LOCAL_DB, PAUSED, CAPACITY_BYTES});
  server.once('listening', () => console.log('http://127.0.0.1:' + server.address().port +
    ' review=' + (REVIEW_KEY ? 'enabled' : 'disabled')));
}
