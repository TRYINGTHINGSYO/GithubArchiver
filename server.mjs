import {createServer} from 'node:http';
import {pipeline} from 'node:stream/promises';
import {randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {page,css} from './view.mjs';
import {cloudWorker} from './cloud-worker.mjs';

const random=()=>randomBytes(32).toString('base64url');
const equal=(a,b)=>Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const cookie=(req,name)=>req.headers.cookie?.split(/;\s*/).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
const setCookie=(n,v,ttl)=>n+'='+v+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+ttl;
const redirect=(res,url,cookies)=>{res.writeHead(303,{Location:url,'Set-Cookie':cookies});res.end()};
const send=(res,status,data='',type='text/plain; charset=utf-8')=>{
  res.writeHead(status,{'Content-Type':type});res.end(data);
};
const error=(res,status=503)=>send(res,status,({404:'Not found',409:'Snapshot unavailable',429:'Limit reached. Please try later.'})[status]||'Archive unavailable. Please try later.');
const json=(res,data)=>send(res,200,JSON.stringify(data),'application/json');
const active=(map,key)=>{const item=map.get(key);return item?.expires>Date.now()?item:null};
function remember(map,key,value,seconds){
  if(map.size>=5000)for(const [k,v] of map)if(v.expires<=Date.now())map.delete(k);
  if(map.size>=5000)throw Error('Busy');
  map.set(key,{...value,expires:Date.now()+seconds*1000});
}

export function service(env,github=fetch){
  const {PUBLIC_ORIGIN:origin,BRIDGE_KEY:key,GH_CLIENT_ID:client,GH_CLIENT_SECRET:secret}=env;
  const configured=/^https:\/\/[a-z0-9.-]+$/i.test(origin??'')&&/^[a-f0-9]{64}$/.test(key??'')&&client&&secret;
  const callback=origin+'/auth/callback/github';
  const cloud=cloudWorker(env,github);
  const pending=new Map(),sessions=new Map(),states=new Map(),limits=new Map(),saved=new Map();
  let waiter,seen=0,windowEnd=0,hits=0,logins=0;
  function dispatch(){
    if(!waiter)return;
    for(const [ticket,item] of pending){
      if(item.claimed)continue;
      item.claimed=true;
      const r=waiter;waiter=null;
      json(r,{ticket,...item.job});
      break;
    }
  }
  function enqueue(res,job,user){
    if(Date.now()-seen>40000||pending.size>=12)return error(res);
    const ticket=randomBytes(16).toString('hex');
    const timer=setTimeout(()=>{pending.delete(ticket);error(res)},job.kind==='file'?35000:12000);
    const item={res,job,user,timer,claimed:false};
    pending.set(ticket,item);
    res.once('close',()=>{pending.delete(ticket);clearTimeout(timer)});
    dispatch();
  }
  async function bridge(req,res,path){
    if(req.method!=='POST'||!equal(req.headers.authorization||'','Bearer '+key))return error(res,404);
    if(path==='/bridge/work'){
      // Authenticated connector only, never exposed as a browser API.
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>32768){res.writeHead(413);return res.end()}chunks.push(chunk)}
      let job;try{job=JSON.parse(Buffer.concat(chunks).toString())}catch{return error(res,400)}
      const result=await cloud(job);return send(res,result.status,JSON.stringify(result.body),'application/json');
    }
    if(path==='/bridge/poll'){
      seen=Date.now();
      if(waiter)return error(res,409);
      waiter=res;
      const timer=setTimeout(()=>{if(waiter===res){waiter=null;send(res,204)}},20000);
      res.once('close',()=>{clearTimeout(timer);if(waiter===res)waiter=null});
      return dispatch();
    }
    const m=path.match(/^\/bridge\/reply\/([a-f0-9]{32})\/(200|400|404|409|429|503)$/);
    const item=m&&pending.get(m[1]);
    if(!item?.claimed)return send(res,410);
    clearTimeout(item.timer);
    pending.delete(m[1]);
    const out=item.res;
    const length=Number(req.headers['content-length']);
    const file=item.job.kind==='file';
    try{
      if(m[2]!=='200')error(out,Number(m[2]));
      else if(!Number.isSafeInteger(length)||length<1||length>(file?52428800:262144))error(out);
      else if(file){
        out.writeHead(200,{'Content-Type':'application/gzip','Content-Length':length,
          'Content-Disposition':'attachment; filename="githubarchive-'+item.job.id+'.tar.gz"'});
        await pipeline(req,out,{signal:AbortSignal.timeout(120000)});
      }else{
        const chunks=[];
        for await(const chunk of req)chunks.push(chunk);
        send(out,200,page(JSON.parse(Buffer.concat(chunks).toString()),item.job,item.user),'text/html; charset=utf-8');
      }
      send(res,204);
    }catch{if(!out.headersSent)error(out);else out.destroy();res.destroy()}
  }
  async function handle(req,res){
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    if(req.url==='/health')return send(res,200,'OK');
    if(!configured)return error(res);
    if(req.headers.host!==new URL(origin).host)return error(res,404);
    const url=new URL(req.url,origin);
    if(url.origin!==origin)return error(res,404);
    const path=url.pathname;
    if(path.startsWith('/bridge/'))return bridge(req,res,path);
    const sid=cookie(req,'__Host-session'),user=active(sessions,sid);
    if(req.method==='POST'&&path==='/logout'&&req.headers.origin===origin){
      sessions.delete(sid);
      return redirect(res,'/',[setCookie('__Host-session','',0)]);
    }
    const save=path.match(/^\/save\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})$/);
    if(save&&req.method==='POST'){
      if(!user||req.headers.origin!==origin)return send(res,403,'Sign in to save repositories.');
      if(!saved.has(user.id)&&saved.size>=5000)return error(res,429);
      const names=saved.get(user.id)||new Set();
      if(names.has(save[1]))names.delete(save[1]); else if(names.size<100)names.add(save[1]);
      saved.set(user.id,names);
      res.writeHead(303,{Location:'/repo/'+save[1]});return res.end();
    }
    if(req.method!=='GET')return error(res,404);
    if(path==='/site.css')return send(res,200,css,'text/css');
    if(Date.now()>windowEnd){hits=logins=0;windowEnd=Date.now()+60000}
    if(++hits>300)return error(res,429);
    if(path==='/login'){
      if(++logins>30)return error(res,429);
      const state=random(),verifier=random();
      const back=url.searchParams.get('back')||'';
      remember(states,state,{verifier,back:/^\/(?:\?|search(?:\?|$)|discover(?:\?|$)|intelligence(?:\?|$)|websites(?:\/random)?(?:\?|$)|favorites(?:\?|$)|repo\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\?|$)|$)/.test(back)&&back.length<=500?back:'/'},600);
      const args=new URLSearchParams({client_id:client,redirect_uri:callback,state,
        code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
      return redirect(res,'https://github.com/login/oauth/authorize?'+args,[setCookie('__Host-flow',state,600)]);
    }
    if(path==='/auth/callback/github'){
      const state=url.searchParams.get('state'),code=url.searchParams.get('code');
      const flow=active(states,state);
      if(!flow||!code||state!==cookie(req,'__Host-flow'))return send(res,403,'Sign-in expired. Please start again.');
      states.delete(state);
      const call=async (url,options)=>{
        const reply=await github(url,{...options,redirect:'error',signal:AbortSignal.timeout(10000)});
        if(!reply.ok)throw Error('Sign-in failed');
        return reply.json();
      };
      const token=await call('https://github.com/login/oauth/access_token',{method:'POST',
        headers:{Accept:'application/json'},body:new URLSearchParams({client_id:client,client_secret:secret,
          code,redirect_uri:callback,code_verifier:flow.verifier})});
      if(!token.access_token)return send(res,403,'GitHub sign-in failed.');
      const account=await call('https://api.github.com/user',{headers:{Authorization:'Bearer '+token.access_token,
        Accept:'application/vnd.github+json','User-Agent':'GitHubArchiver'}});
      if(!Number.isSafeInteger(account.id)||!account.login)return send(res,403,'GitHub sign-in failed.');
      const fresh=random();
      sessions.delete(sid);
      remember(sessions,fresh,{id:account.id,login:account.login},28800);
      return redirect(res,flow.back,[setCookie('__Host-session',fresh,28800),setCookie('__Host-flow','',0)]);
    }
    const repo=path.match(/^\/repo\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})$/);
    const surface=({'/':'home','/search':'search','/discover':'discover','/intelligence':'analytics','/websites':'websites','/websites/random':'random','/favorites':'saved'})[path]||(repo?'repo':null);
    if(surface){
      const q=(url.searchParams.get('q')||'').trim().slice(0,80);
      const index=Number(url.searchParams.get('p')||0);
      if(!Number.isInteger(index)||index<0||index>500)return error(res,404);
      const savedNames=user?[...(saved.get(user.id)||[])]:[];
      const job={kind:'list',surface,q,page:index,only:url.searchParams.get('only')==='1',sort:(url.searchParams.get('sort')||'').slice(0,30),
        language:(url.searchParams.get('language')||'').slice(0,40),category:(url.searchParams.get('category')||'').slice(0,60),
        minStars:(url.searchParams.get('min_stars')||'').slice(0,10),maxStars:(url.searchParams.get('max_stars')||'').slice(0,10),
        license:(url.searchParams.get('license')||'').slice(0,80),createdFrom:(url.searchParams.get('created_from')||'').slice(0,10),createdTo:(url.searchParams.get('created_to')||'').slice(0,10),
        name:repo?.[1],savedNames};
      if(surface==='saved')job.names=savedNames;
      return enqueue(res,job,user);
    }
    const file=path.match(/^\/download\/([1-9]\d{0,14})$/);
    if(!file)return error(res,404);
    if(!user)return send(res,401,'Sign in with GitHub to download.');
    if(req.headers['sec-fetch-site']==='cross-site')return send(res,403,'Open the archive first.');
    if(!active(limits,user.id))remember(limits,user.id,{count:0},3600);
    if(++limits.get(user.id).count>10)return error(res,429);
    return enqueue(res,{kind:'file',id:file[1]},user);
  }
  const server=createServer((req,res)=>handle(req,res).catch(()=>res.headersSent?res.destroy():error(res)));
  server.requestTimeout=120000;
  server.headersTimeout=10000;
  server.setTimeout(130000,s=>s.destroy());
  return server;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  service(process.env).listen(Number(process.env.PORT||3000),'0.0.0.0');
}
