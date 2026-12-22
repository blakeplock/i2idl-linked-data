// SPDX-License-Identifier: Apache-2.0
// Bounded concept and multi-concept scholarly discovery. No results alter I2IDL assertions.
import {recordResearch,activityConfigured} from '../lib/activity-store.mjs';
import {cacheKey, readSnapshot, saveSnapshot, search} from '../lib/openalex.mjs';

async function respond(res,data) {
  if(activityConfigured()){
    try { await recordResearch(data.works.length); }
    catch { console.warn('Research activity counter unavailable'); }
  }
  return res.status(200).json(data);
}
const DOMAIN='https://api.openalex.org/works';
const PUBLIC='https://id.i2idl.org/glossary-web.json';
const ordering={relevant:'relevance_score:desc',foundational:'cited_by_count:desc',recent:'publication_date:desc',annual:'cited_by_count:desc'};
const safeId=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function cleanURL(input){try{const u=new URL(input);return u.protocol==='https:'?u.href:null}catch{return null}}
const norm=s=>String(s||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function abstract(w){const idx=w.abstract_inverted_index;if(!idx||typeof idx!=='object')return '';const tokens=[];for(const [word,positions] of Object.entries(idx))for(const p of positions)if(Number.isInteger(p)&&p>=0&&p<4000)tokens[p]=word;return tokens.join(' ')}
function cleanTitle(term){return String(term||'').replace(/\s*\([^)]{1,12}\)\s*$/,'').trim()}
export default async function handler(req,res){
 res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 if(req.method!=='GET'){res.setHeader('Allow','GET');return res.status(405).json({error:'Method not allowed'})}
 const raw=typeof req.query.concepts==='string'?req.query.concepts:typeof req.query.concept==='string'?req.query.concept:'';
 const ids=raw.split(',');const sort=typeof req.query.sort==='string'?req.query.sort:'relevant';
 const thisYear=new Date().getUTCFullYear();
 const fromRaw=typeof req.query.fromYear==='string'?req.query.fromYear:'';
 const toRaw=typeof req.query.toYear==='string'?req.query.toYear:'';
 const yearValid=x=>x===''||(/^\d{4}$/.test(x)&&Number(x)>=1900&&Number(x)<=thisYear+1);
 const fromYear=fromRaw?Number(fromRaw):null,toYear=toRaw?Number(toRaw):null;
 const oaRaw=typeof req.query.openAccess==='string'?req.query.openAccess:'any';
 if(!yearValid(fromRaw)||!yearValid(toRaw)||(fromYear&&toYear&&fromYear>toYear)||!['any','only'].includes(oaRaw))return res.status(400).json({error:'Invalid publication filters'});
 if(ids.length<1||ids.length>5||new Set(ids).size!==ids.length||ids.some(x=>!safeId.test(x)||x.length>150)||!Object.hasOwn(ordering,sort))return res.status(400).json({error:'Invalid search parameters'});
 try{
  const graphResponse=await fetch(PUBLIC,{signal:AbortSignal.timeout(6500)});if(!graphResponse.ok)throw Error('Glossary index unavailable');
  const index=await graphResponse.json();const entries=ids.map(id=>index.entries?.find(e=>e.id===id));if(entries.some(x=>!x))return res.status(404).json({error:'Unknown concept'});
  const terms=entries.map(e=>cleanTitle(e.term));if(terms.some(x=>!x||x.length>150))throw Error('Invalid concept label');
  const multi=terms.length>1;const searches=multi?terms.slice(1).map(term=>[terms[0],term].join(' ')):[terms[0]];
  const key=cacheKey([ids,terms,sort,fromYear,toYear,oaRaw,thisYear]);
  const snapshot=await readSnapshot(key);
  if(snapshot && !snapshot.stale) return respond(res,snapshot);
  const deadline=Date.now()+9500;
  const good=[];
  let failure, attempted=0;
  for(const query of searches){
    const url=new URL(DOMAIN);url.searchParams.set('search',query);url.searchParams.set('per_page',sort==='relevant'?(multi?'25':'15'):'100');url.searchParams.set('sort','relevance_score:desc');
    const filters=[];if(fromYear)filters.push('from_publication_date:'+fromYear+'-01-01');if(toYear)filters.push('to_publication_date:'+toYear+'-12-31');if(oaRaw==='only')filters.push('is_oa:true');if(filters.length)url.searchParams.set('filter',filters.join(','));
    attempted++;
    const result=await search(url,deadline);
    if(result.code){
      failure=result;
      if(['limited','access','timeout'].includes(result.code)) break;
    } else good.push(result);
  }
  if(failure && snapshot) return respond(res,snapshot);
  if(!good.length){
    const {code,seconds}=failure;
    if(Number.isFinite(seconds) && seconds>=0) res.setHeader('Retry-After',String(Math.ceil(seconds)));
    const errors={
      limited:[429,'OpenAlex rate limit reached'],
      access:[502,'OpenAlex denied access'],
      timeout:[504,'OpenAlex timed out'],
      invalid:[502,'Invalid response from OpenAlex'],
      rejected:[502,'OpenAlex rejected the query'],
      unavailable:[503,'OpenAlex temporarily unavailable']
    };
    const [status,error]=errors[code];
    return res.status(status).json({code,error});
  }
  const unique=new Map();for(const d of good)for(const w of d.value){const id=w.id||w.doi;if(id&&!unique.has(id))unique.set(id,w)}
  let works=[...unique.values()].map(w=>{const searchable=norm([w.title,abstract(w)].join(' '));const matchedTerms=terms.filter(t=>searchable.includes(norm(t)));return {title:String(w.title||'').slice(0,400),year:Number.isInteger(w.publication_year)?w.publication_year:null,citations:Number.isFinite(w.cited_by_count)?w.cited_by_count:0,authors:(w.authorships||[]).slice(0,5).map(a=>String(a.author?.display_name||'').slice(0,100)).filter(Boolean),venue:String(w.primary_location?.source?.display_name||'').slice(0,160),doi:cleanURL(w.doi),url:cleanURL(w.primary_location?.landing_page_url)||cleanURL(w.doi)||cleanURL(w.id),openAccess:Boolean(w.open_access?.is_oa),matchedTerms,matchCount:matchedTerms.length}});
  // Defense in depth: do not depend solely on upstream filtering.
  works=works.filter(w=>(!fromYear||(w.year!==null&&w.year>=fromYear))&&(!toYear||(w.year!==null&&w.year<=toYear))&&(oaRaw!=='only'||w.openAccess));
  if(multi)works=works.filter(w=>w.matchCount>=2);
  else if(sort!=="relevant")works=works.filter(w=>w.matchCount>=1);
  if(sort!=="relevant")works=works.filter(w=>w.year!==null&&w.year<=thisYear);
  for(const w of works){const age=w.year===null?null:Math.max(1,thisYear-w.year+1);w.citationsPerYear=age===null?null:Number((w.citations/age).toFixed(2));}
  works.sort((a,b)=>multi&&b.matchCount!==a.matchCount?b.matchCount-a.matchCount:sort==='foundational'?b.citations-a.citations:sort==='annual'?(b.citationsPerYear??-1)-(a.citationsPerYear??-1):sort==='recent'?(b.year||0)-(a.year||0):0);
  const data={retrievedAt:new Date().toISOString(),stale:false,partial:!!failure,concepts:ids,terms,sort,filters:{fromYear,toYear,openAccess:oaRaw},citationRateMethod:'total citations divided by inclusive years since publication, through '+thisYear,works:works.slice(0,15),provider:'OpenAlex',queriesSucceeded:good.length,queriesAttempted:attempted,queriesPlanned:searches.length,editorialStatus:'unreviewed_discovery',matchRule:multi?'At least two distinct concept preferred labels appear in indexed title or abstract':'OpenAlex keyword search'};
  if(!failure) await saveSnapshot(key,data);
  return respond(res,data);
 }catch(err){console.error('Research discovery failed');return res.status(502).json({error:'Scholarly search temporarily unavailable'})}
}
