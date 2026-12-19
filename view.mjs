const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
export function page({rows,more},job,user){
 const link=p=>'/?'+new URLSearchParams({q:job.q,only:job.only?'1':'0',p:String(p)});
 const login='/login?back='+encodeURIComponent(link(job.page));
 const cards=rows.map(r=>{
   const github='https://github.com/'+r.name.split('/').map(encodeURIComponent).join('/');
   const download=r.id?'<a class="action" href="'+(user?'/download/'+r.id:login)+'">'+(user?'Download .tar.gz':'Sign in to download')+'</a>':'<small>No download available</small>';
   return `<article><div><h2><a href="${esc(github)}">${esc(r.name)}</a></h2>
   <p>${esc(r.description||'No description provided.')}</p>
   <small>${[r.language,r.license||'License unknown',Number(r.stars||0).toLocaleString()+' stars'].filter(Boolean).map(esc).join(' · ')}</small></div>
   <aside>${download}${r.id?'<small>'+esc(r.captured.slice(0,10))+' · '+(r.bytes/1048576).toFixed(2)+' MiB</small>':''}</aside></article>`
 }).join('');
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>GitHubArchiver · Source archive</title><link rel="stylesheet" href="/site.css"></head>
 <body><header><a href="/">GitHubArchiver</a>${user?'<form method="post" action="/logout">@'+esc(user.login)+' <button>Sign out</button></form>':'<a class="action" href="'+login+'">Sign in with GitHub</a>'}</header>
 <main><h1>Repository archive</h1><p>Browse public repositories. Sign in with GitHub to download available source snapshots.</p>
 <form class="search" action="/"><input type="search" name="q" aria-label="Search repository names" maxlength="80" placeholder="Search by owner or repository" value="${esc(job.q)}"><button>Search</button>
 <label><input type="checkbox" name="only" value="1" ${job.only?'checked':''}> Downloads only</label></form>
 ${cards||'<p>No matching repositories. Try another name or clear the filter.</p>'}
 <nav>${job.page?'<a href="'+esc(link(job.page-1))+'">← Previous</a>':''} Page ${job.page+1} ${more&&job.page<500?'<a href="'+esc(link(job.page+1))+'">Next →</a>':''}</nav>
 <footer>10 download requests per hour per account. Archived code is unverified. Review files before running them and retain license notices.</footer></main></body></html>`;
}
export const css=`
*{box-sizing:border-box}body{margin:auto;max-width:1040px;padding:0 5%;background:#101519;color:#ecf4f5;font:16px/1.5 system-ui}
header,article,nav,.search{display:flex;align-items:center;justify-content:space-between;gap:18px}header{padding:23px 0;border-bottom:1px solid #354247;font-weight:700}
a{color:#89e4ca;text-decoration:none}a:hover{text-decoration:underline}h1{font-size:clamp(32px,5vw,55px);letter-spacing:-.045em;margin:50px 0 0}h2{font-size:19px;overflow-wrap:anywhere;margin:0}p{color:#c0cbd1;margin:6px 0 14px;overflow-wrap:anywhere}
.search{margin:28px 0;gap:12px;flex-wrap:wrap}input,button,.action{border:1px solid #45575e;border-radius:8px;background:#1c262d;color:inherit;font:inherit;padding:11px 16px}
input[type=search]{flex:1;min-width:180px}button,.action{background:#94ebcc;color:#102420;cursor:pointer;font-size:14px;font-weight:650;display:inline-block}label{font-size:14px}
article{padding:24px 0;border-top:1px solid #354247}article>div{min-width:0}aside{display:grid;text-align:right;gap:6px;flex-shrink:0}small,footer{color:#a4b6bb;font-size:13px}nav,footer{padding:24px 0}nav{justify-content:center}
@media(max-width:640px){article,header{align-items:flex-start;flex-direction:column}aside{text-align:left}.search label{width:100%}}
`;
