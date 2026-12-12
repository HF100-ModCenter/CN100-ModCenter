import { Fault, check, isHandle, sha, token } from './contract.mjs';

const minute = 60000;
const reply = (data,status = 200) => Response.json(data, {
  status, headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}
});
const pending = interval => reply({status:'pending',interval}, 202);

async function call(service, url, form, bearer) {
  const headers = {'User-Agent':'modcenter-device-v1', Accept:'application/json'};
  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  const res = await service.request(url, {
    method:form ? 'POST' : 'GET', headers, redirect:'error', signal:AbortSignal.timeout(10000),
    body:form ? new URLSearchParams(form) : undefined
  });
  check(res.ok, 502, 'github_unavailable', 'GitHub 暂时不可用，可免登录投稿。');
  return res.json();
}

export async function github(service, ip, poll, device) {
  const client_id = service.env.GITHUB_CLIENT_ID;
  check(client_id, 503, 'github_disabled', 'GitHub 登录未启用，可免登录投稿。');
  if (!poll) {
    service.rate('device/' + ip, 5, 10 * minute);
    service.rate('device', 30);
    const result = await call(service, 'https://github.com/login/device/code', {client_id});
    const {device_code:code, user_code:userCode, expires_in:ttl, interval:delay} = result;
    check(typeof code === 'string' && code && typeof userCode === 'string' && /^[A-Z0-9-]{4,32}$/.test(userCode) &&
      Number.isSafeInteger(ttl) && ttl > 0 && Number.isSafeInteger(delay) && delay > 0,
      502, 'github_response', '设备登录不可用。');
    const expiresIn = Math.min(ttl, 900);
    const interval = Math.max(delay, 5);
    const until = service.now() + expiresIn * 1000;
    const handle = token();
    service.remember('device/' + sha(handle), {code,until,interval,next:service.now()+interval*1000}, until);
    return reply({device:handle,userCode,verificationUri:'https://github.com/login/device',interval,expiresIn});
  }
  check(isHandle(device));
  const key = 'device/' + sha(device);
  const state = service.take(key);
  check(state, 410, 'device_expired', '设备登录已过期。');
  if (service.now() < state.next) return pending(state.interval);
  // Reserve the poll across awaits. No duplicate exchange while GitHub responds.
  state.next = service.now() + Math.max(30000, state.interval * 1000);
  service.remember(key, state, state.until);
  const result = await call(service, 'https://github.com/login/oauth/access_token', {
    client_id,device_code:state.code,grant_type:'urn:ietf:params:oauth:grant-type:device_code'
  });
  check(service.now() < state.until, 410, 'device_expired', '设备登录已过期。');
  if (result.error === 'authorization_pending' || result.error === 'slow_down') {
    if (result.error === 'slow_down') state.interval = Math.max(state.interval + 5,
      Number.isSafeInteger(result.interval) ? result.interval : 0);
    state.next = service.now() + state.interval * 1000;
    service.remember(key, state, state.until);
    return pending(state.interval);
  }
  service.forget(key);
  if (result.error || result.scope || typeof result.access_token !== 'string' || !result.access_token)
    throw new Fault(403, 'github_denied', '未完成登录，可免登录投稿。');
  const {id,login} = await call(service, 'https://api.github.com/user', null, result.access_token);
  check(Number.isSafeInteger(id) && id > 0 && typeof login === 'string' &&
    /^[A-Za-z0-9-]{1,39}$/.test(login), 502, 'github_identity', 'GitHub 身份无效。');
  const ticket = token();
  service.remember('ticket/' + sha(ticket), {id,login}, service.now() + 15 * minute);
  return reply({status:'verified', ticket, login, githubId:id});
}
