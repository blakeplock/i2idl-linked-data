// SPDX-License-Identifier: Apache-2.0
import {createHash} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';

const day = 86400;
export function cacheKey(params) {
  const hash = createHash('sha256').update(JSON.stringify(params)).digest('hex');
  return 'i2idl:research:v1:' + (process.env.VERCEL_ENV || 'local') + ':' + hash;
}

export async function cache(command) {
  const {UPSTASH_REDIS_REST_URL:url, UPSTASH_REDIS_REST_TOKEN:token} = process.env;
  if (!url?.startsWith('https://') || !token) return;
  try {
    const r = await fetch(url, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(800),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify(command)
    });
    if (!r.ok) throw Error();
    const data = await r.json();
    if (data.error) throw Error();
    return data.result;
  } catch { console.warn('research_cache_unavailable'); }
}

export async function readSnapshot(key) {
  try {
    const snapshot = JSON.parse(await cache(['GET',key]) || 'null');
    const age = (Date.now()-Date.parse(snapshot?.retrievedAt))/1000;
    if (age>=0 && age<7*day && Array.isArray(snapshot.works))
      return {...snapshot, stale:age>=day};
  } catch { console.warn('research_cache_invalid'); }
}

export async function saveSnapshot(key, data) {
  const value = JSON.stringify(data);
  if (Buffer.byteLength(value)<=128*1024)
    await cache(['SET',key,value,'EX',7*day]);
}

function number(headers, name) {
  const raw = headers.get(name);
  return raw && Number.isFinite(Number(raw)) ? Number(raw) : undefined;
}

export async function search(url, deadline) {
  const key = process.env.OPENALEX_API_KEY?.trim();
  if (key) url.searchParams.set('api_key',key);
  for (let attempt=0; attempt<2; attempt++) {
    const left = deadline-Date.now();
    if (left<=0) return {code:'timeout'};
    try {
      const r = await fetch(url,{redirect:'error',headers:{Accept:'application/json'},
        signal:AbortSignal.timeout(left)});
      const remaining = number(r.headers,'x-ratelimit-remaining');
      const limit = number(r.headers,'x-ratelimit-limit');
      const retry = r.headers.get('retry-after');
      const seconds = number(r.headers,'retry-after') ??
        (retry ? Math.ceil((Date.parse(retry)-Date.now())/1000) : undefined);
      const low = limit>0 && remaining<=0.1*limit;
      const log = {event:'openalex',status:r.status,keyConfigured:!!key,attempt,
        remaining,limit,low,resetSeconds:number(r.headers,'x-ratelimit-reset'),
        remainingUSD:number(r.headers,'x-ratelimit-remaining-usd')};
      if (low || !r.ok) console.warn(log);
      else console.info(log);
      if (r.ok) {
        const data = await r.json();
        return Array.isArray(data?.results) ? {value:data.results} : {code:'invalid'};
      }
      await r.body?.cancel();
      if (r.status===429) return {code:'limited',seconds};
      if ([401,403].includes(r.status)) return {code:'access'};
      if (r.status<500) return {code:'rejected'};
      const wait = retry ? seconds*1000 : 300;
      if (attempt || !(wait>=0 && wait<=1000) || Date.now()+wait>=deadline)
        return {code:'unavailable'};
      await pause(wait);
    } catch (e) {
      const code = e.name==='TimeoutError' ? 'timeout' :
        e.name==='SyntaxError' ? 'invalid' : 'unavailable';
      console.warn({event:'openalex',code});
      return {code};
    }
  }
}
