import { Service, failure } from './service.mjs';
import { Fault } from './contract.mjs';

function coordinator(env) {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName('v1'));
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'https:' || !/^\/(v1|internal)\//.test(url.pathname))
        return failure(new Fault(404,'not_found','接口不存在。'));
      const forward = new Request(req);
      forward.headers.set('X-Source-Address', req.headers.get('CF-Connecting-IP') || 'unknown');
      forward.headers.delete('X-Sweep');
      return await coordinator(env).fetch(forward);
    } catch { return failure(); }
  },

  async scheduled(_event, env) {
    const res = await coordinator(env).fetch('https://coordinator.invalid/sweep', {
      method:'POST', headers:{'X-Sweep':'1'}
    });
    if (!res.ok) throw new Error('Scheduled cleanup failed');
  }
};

export class Coordinator {
  constructor(ctx, env) {
    this.service = new Service(ctx.storage, env);
  }

  async fetch(req) {
    if (req.headers.get('X-Sweep') === '1' && new URL(req.url).pathname === '/sweep') {
      await this.service.cleanup();
      return new Response(null,{status:204});
    }
    return this.service.handle(req, req.headers.get('X-Source-Address') || 'unknown');
  }
}
