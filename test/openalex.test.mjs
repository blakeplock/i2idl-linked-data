// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/research.mjs';

function fixture(t){
  const db=new Map(), calls=[], queue=[];
  const env={UPSTASH_REDIS_REST_URL:'https://cache.invalid',UPSTASH_REDIS_REST_TOKEN:'test',OPENALEX_API_KEY:'dummy-key'};
  const old={...process.env};
  Object.assign(process.env,env);
  t.after(()=>{for(const k in env) if(k in old) process.env[k]=old[k];else delete process.env[k]});
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(String(url).includes('glossary-web')) return Response.json({entries:['one','two','three'].map(id=>({id,term:id}))});
    if(String(url).endsWith('/pipeline')) return Response.json([]);
    if(url===env.UPSTASH_REDIS_REST_URL){
      const [op,key,value,_,ttl]=JSON.parse(options.body);
      if(op==='SET'){db.set(key,value);return Response.json({result:ttl===604800?'OK':null})}
      return Response.json({result:db.get(key)||null});
    }
    calls.push(String(url));
    const response=queue.shift();
    if(response instanceof Error) throw response;
    return response||Response.json({results:[{title:'one two',id:'W1'}]});
  });
  async function run(query={}){
    const headers={};
    return handler({method:'GET',query:{concepts:'one',...query}},{
      setHeader(k,v){headers[k]=v},
      status(status){return {json:data=>({status,data,headers})}}
    });
  }
  return {db,calls,queue,run};
}

test('fresh hit, filter isolation, stale fallback and expiry',async t=>{
  const {db,calls,queue,run}=fixture(t);
  const first=await run();
  assert.equal(first.data.works.length,1);
  assert.equal((await run()).data.retrievedAt,first.data.retrievedAt);
  assert.equal(calls.length,1);
  assert.ok(calls[0].includes('api_key=dummy-key'));
  assert.ok(!JSON.stringify([...db]).includes('dummy-key'));
  await run({openAccess:'only'});
  assert.equal(db.size,2);
  const key=[...db.keys()][0];
  for(const days of [2,8]){
    const retrievedAt=new Date(Date.now()-days*86400000).toISOString();
    db.set(key,JSON.stringify({...first.data,retrievedAt}));
    queue.push(new Response(null,{status:429,headers:{'Retry-After':'120'}}));
    const r=await run();
    if(days===2){assert.equal(r.data.stale,true);assert.equal(r.data.retrievedAt,retrievedAt)}
    else {assert.equal(r.status,429);assert.equal(r.headers['Retry-After'],'120')}
  }
});

for(const [status,code] of [[401,'access'],[403,'access'],[400,'rejected'],[429,'limited']]){
  test('no retry or cache for '+status,async t=>{
    const {queue,run,calls,db}=fixture(t);
    queue.push(new Response(null,{status}));
    const r=await run();
    assert.equal(r.data.code,code);
    assert.equal(calls.length,1);
    assert.equal(db.size,0);
    assert.equal(r.headers['Cache-Control'],'no-store');
  });
}

test('retry server failure once, anonymous without Redis',async t=>{
  const {queue,run,calls}=fixture(t);
  delete process.env.OPENALEX_API_KEY;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  queue.push(new Response(null,{status:503}));
  assert.equal((await run()).status,200);
  assert.equal(calls.length,2);
  assert.ok(!calls[0].includes('api_key'));
});

test('partial cluster stays uncached and stops on throttling',async t=>{
  const {queue,run,calls,db}=fixture(t);
  queue.push(Response.json({results:[]}),new Response(null,{status:429}));
  assert.equal((await run({concepts:'one,two,three'})).data.partial,true);
  assert.equal(db.size,0);
  queue.push(new Response(null,{status:429}));
  assert.equal((await run({concepts:'one,two,three'})).status,429);
  assert.equal(calls.length,3);
});

test('timeout and invalid payload are distinct',async t=>{
  const {queue,run}=fixture(t);
  queue.push(new DOMException('timeout','TimeoutError'),Response.json({}));
  assert.equal((await run()).status,504);
  assert.equal((await run()).data.code,'invalid');
});
