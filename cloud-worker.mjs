// Cloud-side GitHub requests and intelligence. No SQLite or archive storage here.
import {classifyRepo} from './classify-repo.mjs';
import {scoreRepoInteresting,detectSignalTier} from './score-repo.mjs';
const namePattern=/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const safeId=x=>Number.isSafeInteger(x)&&x>0;
const str=(x,n=500)=>typeof x==='string'?x.slice(0,n):null;
const count=x=>Number.isSafeInteger(x)&&x>=0?x:0;
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toISOString():null;
export function publicMetadata(x){
 if(!x||x.private!==false||x.visibility!=='public'||!safeId(x.id)||!namePattern.test(x.full_name??'')||!iso(x.created_at))return null;
 const [owner,name]=x.full_name.split('/');
 const m={github_id:x.id,full_name:x.full_name,owner,name,created_at:iso(x.created_at),default_branch:str(x.default_branch,200),description:str(x.description,1000),language:str(x.language,80),stars:count(x.stargazers_count),forks:count(x.forks_count),watchers:count(x.subscribers_count??x.watchers_count),open_issues:count(x.open_issues_count),size:count(x.size),license:str(x.license?.spdx_id,100),topics:Array.isArray(x.topics)?x.topics.filter(v=>typeof v==='string').slice(0,30).map(v=>v.slice(0,100)):[],homepage:str(x.homepage,500),owner_type:str(x.owner?.type,40),owner_avatar_url:str(x.owner?.avatar_url,500),pushed_at:iso(x.pushed_at),updated_at:iso(x.updated_at),github_archived:x.archived===true,visibility:'public'};
 const classification=classifyRepo(m),score=scoreRepoInteresting(m).score;
 return {...m,category:classification.category,category_confidence:classification.confidence,interesting_score:score,signal_tier:detectSignalTier(m,score)};
}
export function cloudWorker(env,fetcher=fetch,clock=Date.now){
 const token=env.GITHUB_TOKEN; const cap=Math.max(20,Math.min(4000,Number(env.CLOUD_CORE_REQUESTS_PER_HOUR)||2400));
 let running=false,blockedUntil=0,window=[],searchWindow=[];
 async function request(path,search=false){
  const now=clock(); window=window.filter(t=>t>now-3600000); searchWindow=searchWindow.filter(t=>t>now-60000);
  if(now<blockedUntil||(!search&&window.length>=cap)||(search&&searchWindow.length>=20))return {status:429};
  (search?searchWindow:window).push(now);
  let r; try{r=await fetcher('https://api.github.com'+path,{headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'GithubArchive-cloud-worker','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(15000)});}catch{return {status:503}}
  if(r.status===429||r.status===403){const reset=Number(r.headers.get('x-ratelimit-reset'))*1000;const retry=Number(r.headers.get('retry-after'))*1000;blockedUntil=Math.max(now+60000,Number.isFinite(reset)&&reset>now&&r.headers.get('x-ratelimit-remaining')==='0'?reset:0,Number.isFinite(retry)?now+retry:0);return {status:r.status};}
  if(!search&&r.headers.get('x-ratelimit-remaining')!==null&&Number(r.headers.get('x-ratelimit-remaining'))<100)blockedUntil=Math.max(now+60000,Number(r.headers.get('x-ratelimit-reset'))*1000||0);
  if(!r.ok)return {status:r.status};
  try {return {status:200,data:await r.json()}} catch{return {status:503}}
 }
 async function enrich(rows){
  const results=[]; let next=0;
  const pool=Array.from({length:Math.min(rows.length,4)},async()=>{while(next<rows.length){const q=rows[next++];const path=safeId(q.github_id)?'/repositories/'+q.github_id:'/repos/'+q.full_name.split('/').map(encodeURIComponent).join('/');const response=await request(path);const meta=response.status===200?publicMetadata(response.data):null;results.push({id:q.id,status:response.status,meta:meta&&(!q.github_id||q.github_id===meta.github_id)&&q.full_name.toLowerCase()===meta.full_name.toLowerCase()?meta:null});}});
  await Promise.all(pool);return {results};
 }
 async function searchSlice(start,end){
  const from=new Date(start).toISOString().slice(0,19)+'Z',to=new Date(end-1000).toISOString().slice(0,19)+'Z';
  const query=new URLSearchParams({q:`created:${from}..${to} is:public`,sort:'created',order:'asc',per_page:'100',page:'1'});
  let r=await request('/search/repositories?'+query,true);if(r.status!==200||r.data?.incomplete_results!==false||!Number.isSafeInteger(r.data?.total_count)||!Array.isArray(r.data?.items))return null;
  const total=r.data.total_count;if(total>1000){if(end-start<=1000)return null;const mid=start+Math.floor((end-start)/2000)*1000;const a=await searchSlice(start,mid);if(!a)return null;const b=await searchSlice(mid,end);return b?[...a,...b]:null;}
  const found=[...r.data.items];for(let page=2;page<=Math.ceil(total/100);page++){query.set('page',String(page));r=await request('/search/repositories?'+query,true);if(r.status!==200||r.data?.incomplete_results!==false||!Array.isArray(r.data?.items))return null;found.push(...r.data.items);}
  // Fail closed on pagination drift: retry rather than advance the durable cursor.
  if(found.length!==total||new Set(found.map(x=>x.id)).size!==total)return null;
  const identities=found.map(x=>x?.private===false&&(x.visibility===undefined||x.visibility==='public')&&safeId(x.id)&&namePattern.test(x.full_name??'')&&iso(x.created_at)?{github_id:x.id,full_name:x.full_name,created_at:iso(x.created_at)}:null);
  return identities.every(x=>x!==null)?identities:null;
 }
 return async function work(job){
  if(!token)return {status:503,body:{error:'cloud token not configured'}};
  if(running)return {status:429,body:{error:'worker busy'}};running=true;
  try{
   if(job?.kind==='enrich'&&Array.isArray(job.rows)&&job.rows.length<=20&&job.rows.every(q=>q&&safeId(q.id)&&namePattern.test(q.full_name??'')&&(q.github_id==null||safeId(q.github_id))))return {status:200,body:await enrich(job.rows)};
   if(job?.kind==='discover'&&typeof job.minute==='string'){const start=Date.parse(job.minute);if(!Number.isFinite(start)||start%60000||start>clock()-900000||start<clock()-7*86400000)return {status:400,body:{error:'invalid recent minute'}};const rows=await searchSlice(start,start+60000);return rows?{status:200,body:{minute:new Date(start).toISOString(),rows}}:{status:429,body:{error:'search incomplete; retry later'}};}
   return {status:400,body:{error:'invalid job'}};
  }finally{running=false}
 };
}
