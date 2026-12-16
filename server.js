// Zero-dependency Node.js server. Run: node server.js
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, DB=process.env.DB||path.join(__dirname,'data.json');
let db={creators:[]};
// Storage: Supabase when SUPABASE_URL and SUPABASE_KEY are set (survives restarts), otherwise a local file (testing only).
const SB_URL=(process.env.SUPABASE_URL||'').replace(/\/$/,''),SB_KEY=process.env.SUPABASE_KEY||'',useSB=!!(SB_URL&&SB_KEY);
const sbH={apikey:SB_KEY,'Content-Type':'application/json'};
if(SB_KEY.startsWith('eyJ'))sbH.Authorization='Bearer '+SB_KEY; // legacy JWT keys only; sb_secret keys go on apikey alone
async function loadDB(){
  if(useSB){
    const r=await fetch(SB_URL+'/rest/v1/kv?k=eq.db&select=v',{headers:sbH});
    if(!r.ok)throw new Error('Supabase load failed ('+r.status+'): '+await r.text());
    const rows=await r.json();if(rows[0])db=rows[0].v;return;
  }
  try{db=JSON.parse(fs.readFileSync(DB,'utf8'))}catch{}
}
let timer=null,dirty=false,saving=false;
async function flush(){
  if(saving){timer=setTimeout(flush,300);return}
  saving=true;dirty=false;
  try{
    const r=await fetch(SB_URL+'/rest/v1/kv?on_conflict=k',{method:'POST',headers:{...sbH,Prefer:'resolution=merge-duplicates'},body:JSON.stringify({k:'db',v:db})});
    if(!r.ok)console.error('Supabase save failed',r.status,await r.text());
  }catch(e){console.error('Supabase save error',e.message)}
  saving=false;if(dirty)flush();
}
const save=()=>{
  if(!useSB){try{fs.writeFileSync(DB,JSON.stringify(db))}catch(e){console.error('save failed',e.message)}return}
  dirty=true;clearTimeout(timer);timer=setTimeout(flush,300);
};
process.on('SIGTERM',async()=>{clearTimeout(timer);if(useSB&&dirty)await flush();process.exit(0)});
const rid=n=>crypto.randomBytes(n).toString('hex');
const clients={}; // view id -> Set of SSE responses

// Reads a bank SMS. Returns null unless it is a credit alert. The SMS text itself is never stored.
function parse(s){
  s=String(s||'');
  if(!/credit|received/i.test(s)||/debit|withdrawn|sent to/i.test(s)&&!/credited/i.test(s))return null;
  const a=s.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)/i);if(!a)return null;
  let n=null,m;
  if(m=s.match(/UPI\/([A-Za-z][A-Za-z .]+?)\//))n=m[1];
  else if(m=s.match(/from\s+([A-Za-z][A-Za-z .]*?)\s*(?:[(,.!]|\s+(?:via|on|to|using|in|at|ref|upi)\b|$)/i))n=m[1];
  else if(m=s.match(/from\s+([\w.\-]+)@\w+/))n=m[1].replace(/[._\-]+/g,' ');
  n=(n||'Someone').trim().replace(/\b\w/g,c=>c.toUpperCase()).slice(0,40);
  const ref=(s.match(/\b(\d{12})\b/)||[])[1]||null;
  return{name:n,amt:parseFloat(a[1].replace(/,/g,'')),ref};
}
// Finds the account digits a bank SMS mentions, e.g. "A/c XX1234" or "account ending 1234".
function acct4(s){
  const a=String(s).match(/(?:a\/c|acc(?:oun)?t)\.?\s*(?:no\.?)?\s*(?:ending(?: with)?)?\s*[:\-]?\s*[x*]*\s*(\d{3,4})(?!\d)/i);
  if(a)return a[1];
  const m=String(s).match(/[x*]{2,}\s*(\d{4})(?!\d)/i);return m?m[1]:null;
}
function push(view,evt){(clients[view]||[]).forEach(r=>r.write('data: '+JSON.stringify(evt)+'\n\n'))}
function body(req){return new Promise((ok,no)=>{let b='';req.on('data',c=>{b+=c;if(b.length>8192){no(new Error('too big'));req.destroy()}});req.on('end',()=>ok(b))})}
function send(res,code,obj){res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))}
const byView=v=>db.creators.find(c=>c.view===v), byKey=k=>db.creators.find(c=>c.key===k);
const hits={};function limited(k){const t=Date.now();hits[k]=(hits[k]||[]).filter(x=>t-x<60000);hits[k].push(t);return hits[k].length>30}

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x'),p=u.pathname.split('/').filter(Boolean);
  res.setHeader('X-Content-Type-Options','nosniff');
  try{
    if(req.method==='GET'&&(p.length===0||(['c','o','f'].includes(p[0])&&p.length===2))){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'public','app.html')));
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='creators'){
      if(limited('signup'))return send(res,429,{error:'Too many requests'});
      const j=JSON.parse(await body(req)||'{}'),name=String(j.name||'').trim().slice(0,40);
      if(!name)return send(res,400,{error:'Enter a name'});
      const c={name,view:rid(6),key:rid(12),payments:[],funds:[],created:Date.now()};db.creators.push(c);save();
      return send(res,201,{view:c.view});
    }
    if(p[0]==='api'&&p[1]==='funds'&&p[2]){
      const c=byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      if(req.method==='DELETE'&&p[3]){c.funds=c.funds.filter(f=>f.id!==p[3]);save();return send(res,200,{deleted:true})}
      if(req.method==='POST'){
        const j=JSON.parse(await body(req)||'{}'),name=String(j.name||'').trim().slice(0,40),goal=Number(j.goal),qr=String(j.qr||'');
        if(!name)return send(res,400,{error:'Enter a fund name'});
        if(!(goal>=1&&goal<=1e8))return send(res,400,{error:'Enter a goal amount'});
        if(!/^upi:\/\/pay\?/i.test(qr)||qr.length>700)return send(res,400,{error:'That is not a UPI QR'});
        if(c.funds.length>=10)return send(res,400,{error:'You can have up to 10 funds'});
        const f={id:rid(5),code:'CF'+rid(3).toUpperCase().slice(0,5),name,goal,raised:0,mode:j.mode==='all'?'all':'note',qr,created:Date.now()};
        c.funds.push(f);save();return send(res,201,f);
      }
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='accounts'&&p[2]){
      const c=byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      const j=JSON.parse(await body(req)||'{}'),a=(Array.isArray(j.accounts)?j.accounts:[]).map(x=>String(x).trim()).filter(x=>/^\d{4}$/.test(x));
      c.accounts=[...new Set(a)].slice(0,5);save();return send(res,200,{accounts:c.accounts});
    }
    if(req.method==='GET'&&p[0]==='api'&&p[1]==='fund'&&p[2]){
      for(const c of db.creators){const f=c.funds.find(x=>x.id===p[2]);if(f)return send(res,200,{name:f.name,goal:f.goal,raised:f.raised})}
      return send(res,404,{error:'Not found'});
    }
    if(p[0]==='api'&&p[1]==='me'&&p[2]){
      const c=byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      if(req.method==='GET')return send(res,200,{name:c.name,key:c.key,payments:c.payments.slice(0,100),funds:c.funds,accounts:c.accounts||[]});
      if(req.method==='DELETE'){db.creators=db.creators.filter(x=>x!==c);save();(clients[c.view]||[]).forEach(r=>r.end());return send(res,200,{deleted:true})}
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='test'&&p[2]){
      const c=byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      push(c.view,{type:'payment',name:'Test Supporter',amt:100,test:true});return send(res,200,{ok:true});
    }
    if(req.method==='GET'&&p[0]==='events'&&p[1]){
      const c=byView(p[1]);if(!c){res.writeHead(404);return res.end()}
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});
      res.write('retry: 2000\n\n');(clients[c.view]=clients[c.view]||new Set()).add(res);
      const ping=setInterval(()=>res.write(': ping\n\n'),25000);
      return req.on('close',()=>{clearInterval(ping);clients[c.view].delete(res)});
    }
    if(req.method==='GET'&&p[0]==='fevents'&&p[1]){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});
      const k='f'+p[1];res.write('retry: 2000\n\n');(clients[k]=clients[k]||new Set()).add(res);
      const ping=setInterval(()=>res.write(': ping\n\n'),25000);
      return req.on('close',()=>{clearInterval(ping);clients[k].delete(res)});
    }
    if(req.method==='POST'&&p[0]==='hook'&&p[1]){
      const c=byKey(p[1]);if(!c)return send(res,404,{error:'Unknown link'});
      if(limited(c.key))return send(res,429,{error:'Slow down'});
      const raw=await body(req);let msg=raw,src='s';
      const ct=req.headers['content-type']||'';
      if(ct.includes('json')){try{const j=JSON.parse(raw);msg=j.message||j.sms||j.text||j.body||'';if(j.source==='notification')src='n'}catch{}}
      else if(ct.includes('urlencoded')){const f=new URLSearchParams(raw);msg=f.get('message')||f.get('sms')||f.get('text')||raw}
      const r=parse(msg);if(!r)return send(res,200,{ignored:true});
      // If the creator named their receiving account(s), ignore credits that mention a different account.
      const seen=acct4(msg),mine=c.accounts||[];
      if(mine.length&&seen&&!mine.some(a=>a.endsWith(seen)||seen.endsWith(a)))return send(res,200,{ignored:true,reason:'other account'});
      // Same payment reported twice: same reference, or (when a notification and an SMS/notification have no shared reference) same amount within 90 seconds.
      const now=Date.now();
      const dup=c.payments.find(x=>{
        if(r.ref&&x.ref===r.ref)return true;
        if(r.ref&&x.ref)return false;
        if(now-x.at>90000||x.amt!==r.amt)return false;
        return src==='n'||x.src==='n';
      });
      if(dup)return send(res,200,{duplicate:true});
      const pay={id:rid(4),name:r.name,amt:r.amt,ref:r.ref,src,at:now};
      // A payment note like "Fund CF3A9B" in the SMS sends it to that fund. Funds in "all" mode also take untagged payments.
      const tag=String(msg).match(/CF[0-9A-F]{5}/i);
      let fund=tag?c.funds.find(f=>f.code===tag[0].toUpperCase()):null;
      if(!fund)fund=[...c.funds].reverse().find(f=>f.mode==='all');
      if(fund){fund.raised+=r.amt;pay.fund=fund.id;pay.fundName=fund.name}
      c.payments.unshift(pay);c.payments=c.payments.slice(0,500);save();
      push(c.view,{type:'payment',...pay});
      if(fund)push('f'+fund.id,{type:'fund',name:fund.name,goal:fund.goal,raised:fund.raised});return send(res,200,{ok:true,name:pay.name,amt:pay.amt});
    }
    res.writeHead(404);res.end('Not found');
  }catch(e){send(res,400,{error:'Bad request'})}
});
loadDB().then(()=>{
  db.creators.forEach(c=>{c.funds=c.funds||[]});
  server.listen(PORT,()=>console.log('Running on http://localhost:'+PORT+' ('+(useSB?'Supabase storage':'file storage')+')'));
}).catch(e=>{console.error(e.message);process.exit(1)});
module.exports={parse,acct4};
