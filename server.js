// Chime server. Node 18 or newer, no packages. Accounts and data live in Supabase.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
const SB_URL=(process.env.SUPABASE_URL||'').replace(/\/$/,''),SB_KEY=process.env.SUPABASE_KEY||'',SB_ANON=process.env.SUPABASE_ANON_KEY||'';
const SITE=(process.env.SITE_URL||'').replace(/\/$/,'');
if(!SB_URL||!SB_KEY||!SB_ANON){console.error('Set SUPABASE_URL, SUPABASE_KEY (the secret key) and SUPABASE_ANON_KEY (the publishable key).');process.exit(1)}
if(SB_KEY.startsWith('sb_publishable_')||SB_KEY===SB_ANON){console.error('SUPABASE_KEY must be the SECRET key (starts with sb_secret_), not the publishable key.');process.exit(1)}
const hdr=k=>{const h={apikey:k,'Content-Type':'application/json'};if(k.startsWith('eyJ'))h.Authorization='Bearer '+k;return h};
const E=encodeURIComponent, okId=x=>/^[A-Za-z0-9]{1,40}$/.test(String(x));
async function call(url,method,headers,body){
  try{
    const r=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    const t=await r.text();let data=null;try{data=t?JSON.parse(t):null}catch{}
    return{ok:r.ok,status:r.status,data};
  }catch(e){return{ok:false,status:0,data:null}}
}
const db=(method,q,body,prefer)=>call(SB_URL+'/rest/v1/'+q,method,{...hdr(SB_KEY),...(prefer?{Prefer:prefer}:{})},body);
const gotrue=(method,p,body,token)=>call(SB_URL+'/auth/v1/'+p,method,{...hdr(SB_ANON),...(token?{Authorization:'Bearer '+token}:{})},body);

const rid=n=>crypto.randomBytes(n).toString('hex');
// Stream overlays use a public id that cannot be turned back into the private dashboard link without the server's secret key.
const PUBK=crypto.createHash('sha256').update('chime-pub'+SB_KEY).digest().subarray(0,16);
const toPub=view=>{const c=crypto.createCipheriv('aes-128-ecb',PUBK,null);c.setAutoPadding(false);return Buffer.concat([c.update(Buffer.from(view.padEnd(16,'0'),'utf8')),c.final()]).toString('hex')};
const fromPub=pub=>{if(!/^[0-9a-f]{32}$/.test(String(pub)))return null;const d=crypto.createDecipheriv('aes-128-ecb',PUBK,null);d.setAutoPadding(false);
  const v=Buffer.concat([d.update(Buffer.from(pub,'hex')),d.final()]).toString('utf8');return /^[0-9a-f]{12}0000$/.test(v)?v.slice(0,12):null};
const CONTACT=process.env.CONTACT_EMAIL||'the site owner';
const clients={}; // view or fund id -> Set of live connections

// Reads a bank SMS or payment notification. Returns null unless it is a credit. The text itself is never stored.
function parse(s){
  s=String(s||'');
  if(!/credit|received/i.test(s)||/debited|debit alert|withdrawn|sent to/i.test(s)&&!/credited/i.test(s))return null;
  const a=s.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:inr|rs\b|rupees?)/i);if(!a)return null;
  let n=null,m;
  if(m=s.match(/UPI\/([A-Za-z][A-Za-z .]+?)\//))n=m[1];
  else if(m=s.match(/from\s+([A-Za-z][A-Za-z .]*?)\s*(?:[(,.!]|\s+(?:via|on|to|using|in|at|ref|upi)\b|$)/i))n=m[1];
  else if(m=s.match(/from\s+([\w.\-]+)@\w+/))n=m[1].replace(/[._\-]+/g,' ');
  n=(n||'Someone').trim().replace(/\b\w/g,c=>c.toUpperCase()).slice(0,40);
  const ref=(s.match(/\b(\d{12})\b/)||[])[1]||null;
  return{name:n,amt:parseFloat((a[1]||a[2]).replace(/,/g,'')),ref};
}
// Finds the account digits a bank SMS mentions, e.g. "A/c XX1234" or "account ending 1234".
function acct4(s){
  const a=String(s).match(/(?:a\/c|acc(?:oun)?t)\.?\s*(?:no\.?)?\s*(?:ending(?: with)?)?\s*[:\-]?\s*[x*]*\s*(\d{3,4})(?!\d)/i);
  if(a)return a[1];
  const m=String(s).match(/[x*]{2,}\s*(\d{4})(?!\d)/i);return m?m[1]:null;
}
const push=(k,evt)=>(clients[k]||[]).forEach(r=>r.write('data: '+JSON.stringify(evt)+'\n\n'));
const body=req=>new Promise((ok,no)=>{let b='';req.on('data',c=>{b+=c;if(b.length>8192){no(new Error('too big'));req.destroy()}});req.on('end',()=>ok(b))});
const send=(res,code,obj)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))};
const hits={};const limited=(k,max=30)=>{const t=Date.now();hits[k]=(hits[k]||[]).filter(x=>t-x<60000);hits[k].push(t);return hits[k].length>max};
const clean=e=>String(e||'').trim().toLowerCase();
const ipOf=req=>String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim();
const first=async q=>{const r=await db('GET',q+'&limit=1');return r.ok&&r.data&&r.data[0]||null};
const byView=v=>okId(v)?first('creators?select=*&view=eq.'+E(v)):null;
const byKey=k=>okId(k)?first('creators?select=*&key=eq.'+E(k)):null;
const payOut=p=>({id:p.id,name:p.name,amt:Number(p.amt),ref:p.ref,src:p.src,fund:p.fund,fundName:p.fund_name,at:Date.parse(p.at)});
const fundOut=f=>({id:f.id,code:f.code,name:f.name,goal:Number(f.goal),raised:Number(f.raised),mode:f.mode,qr:f.qr});

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x'),p=u.pathname.split('/').filter(Boolean);
  res.setHeader('X-Content-Type-Options','nosniff');
  try{
    // A light check that does not touch the database. A free pinger can call it to keep a free server awake.
    if((req.method==='GET'||req.method==='HEAD')&&p.length===1&&p[0]==='health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end(req.method==='HEAD'?undefined:'ok')}
    if(req.method==='GET'&&(p.length===0||(p.length===1&&(p[0]==='reset'||p[0]==='privacy'))||(['c','o','f','t'].includes(p[0])&&p.length===2))){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'public','app.html'),'utf8').replace(/\{\{CONTACT\}\}/g,CONTACT));
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='signup'){
      if(limited('su'+ipOf(req),10))return send(res,429,{error:'Too many attempts. Try again in a minute.'});
      const j=JSON.parse(await body(req)||'{}'),name=String(j.name||'').trim().slice(0,40),email=clean(j.email),pw=String(j.password||'');
      if(!name)return send(res,400,{error:'Enter your name or channel'});
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)||email.length>120)return send(res,400,{error:'Enter a valid email address'});
      if(pw.length<8||pw.length>100)return send(res,400,{error:'Use a password of at least 8 characters'});
      const a=await gotrue('POST','signup',{email,password:pw,data:{name}});
      if(!a.ok){const m=String(a.data&&(a.data.msg||a.data.error_description||a.data.message)||'');
        if(/already|registered/i.test(m))return send(res,409,{error:'An account with this email already exists. Log in instead.'});
        return send(res,400,{error:/password/i.test(m)?m:'Could not create the account. Try again.'})}
      const uid=(a.data.user&&a.data.user.id)||a.data.id;
      const c={view:rid(6),key:rid(12),owner:uid,name};
      const ins=await db('POST','creators',c,'return=minimal');
      if(!ins.ok)return ins.status===401||ins.status===403?send(res,500,{error:'The server cannot write to the database. Its SUPABASE_KEY must be the secret key.'}):send(res,409,{error:'An account with this email already exists. Log in instead.'});
      if(a.data.access_token)return send(res,201,{view:c.view,key:c.key,name});
      return send(res,202,{confirm:true,message:'Almost done. Open the email we sent you, tap the confirmation link, then log in.'});
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='login'){
      const j=JSON.parse(await body(req)||'{}'),email=clean(j.email),pw=String(j.password||'');
      if(limited('li'+ipOf(req),20)||limited('le'+email,8))return send(res,429,{error:'Too many attempts. Try again in a minute.'});
      const a=await gotrue('POST','token?grant_type=password',{email,password:pw});
      if(!a.ok){if(a.data&&a.data.error_code==='email_not_confirmed')return send(res,403,{error:'Please confirm your email first. Check your inbox.'});
        return send(res,401,{error:'Wrong email or password'})}
      let c=await first('creators?select=*&owner=eq.'+E(a.data.user.id));
      if(!c){
        // The account exists but its dashboard was never saved, so make it now.
        const meta=a.data.user.user_metadata||{};
        c={view:rid(6),key:rid(12),owner:a.data.user.id,name:String(meta.name||email.split('@')[0]).slice(0,40)};
        const ins=await db('POST','creators',c,'return=minimal');
        if(!ins.ok)return send(res,500,{error:'The server cannot save your dashboard. Its SUPABASE_KEY must be the secret key, and supabase.sql must have been run.'});
      }
      return send(res,200,{view:c.view,key:c.key,name:c.name});
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='forgot'){
      if(limited('fg'+ipOf(req),5))return send(res,429,{error:'Too many attempts. Try again in a minute.'});
      const j=JSON.parse(await body(req)||'{}'),email=clean(j.email),site=SITE||('https://'+req.headers.host);
      if(email)await gotrue('POST','recover?redirect_to='+E(site+'/reset'),{email});
      return send(res,200,{message:'If an account exists for that email, a reset link is on its way.'});
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='reset'){
      const j=JSON.parse(await body(req)||'{}'),pw=String(j.password||''),token=String(j.token||'');
      if(pw.length<8||pw.length>100)return send(res,400,{error:'Use a password of at least 8 characters'});
      const a=await gotrue('PUT','user',{password:pw},token);
      if(!a.ok)return send(res,400,{error:'That reset link has expired. Ask for a new one.'});
      return send(res,200,{ok:true});
    }
    if(p[0]==='api'&&p[1]==='funds'&&p[2]){
      const c=await byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      if(req.method==='DELETE'&&okId(p[3])){await db('DELETE','funds?view=eq.'+c.view+'&id=eq.'+E(p[3]));return send(res,200,{deleted:true})}
      if(req.method==='POST'){
        const j=JSON.parse(await body(req)||'{}'),name=String(j.name||'').trim().slice(0,40),goal=Number(j.goal),qr=String(j.qr||'');
        if(!name)return send(res,400,{error:'Enter a fund name'});
        if(!(goal>=1&&goal<=1e8))return send(res,400,{error:'Enter a goal amount'});
        if(!/^upi:\/\/pay\?/i.test(qr)||qr.length>700)return send(res,400,{error:'That is not a UPI QR'});
        const n=await db('GET','funds?select=id&view=eq.'+c.view);if(n.data&&n.data.length>=10)return send(res,400,{error:'You can have up to 10 funds'});
        const f={id:rid(5),view:c.view,code:'CF'+rid(3).toUpperCase().slice(0,5),name,goal,mode:j.mode==='all'?'all':'note',qr};
        const r=await db('POST','funds',f,'return=representation');if(!r.ok)return send(res,400,{error:'Could not create the fund'});
        return send(res,201,fundOut(r.data[0]));
      }
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='accounts'&&p[2]){
      const c=await byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      const j=JSON.parse(await body(req)||'{}'),a=(Array.isArray(j.accounts)?j.accounts:[]).map(x=>String(x).trim()).filter(x=>/^\d{4}$/.test(x));
      const list=[...new Set(a)].slice(0,5);await db('PATCH','creators?view=eq.'+c.view,{accounts:list});
      return send(res,200,{accounts:list});
    }
    if(req.method==='GET'&&p[0]==='api'&&p[1]==='fund'&&okId(p[2])){
      const f=await first('funds?select=name,goal,raised&id=eq.'+E(p[2]));
      return f?send(res,200,{name:f.name,goal:Number(f.goal),raised:Number(f.raised)}):send(res,404,{error:'Not found'});
    }
    if(req.method==='GET'&&p[0]==='api'&&p[1]==='top'&&okId(p[2])){
      const tv=fromPub(p[2])||p[2];
      const r=await db('GET','payments?select=name,amt&view=eq.'+tv+'&order=at.desc&limit=2000');
      const by={};(r.data||[]).forEach(x=>{by[x.name]=(by[x.name]||0)+Number(x.amt)});
      return send(res,200,{top:Object.entries(by).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([name,total])=>({name,total}))});
    }
    if(req.method==='GET'&&p[0]==='api'&&p[1]==='export'&&p[2]&&/\.csv$/.test(p[2])){
      const view=p[2].replace(/\.csv$/,'');if(!okId(view))return send(res,404,{error:'Not found'});
      const r=await db('GET','payments?select=*&view=eq.'+view+'&order=at.asc&limit=5000');
      const q=x=>{x=String(x==null?'':x);if(/^[=+\-@]/.test(x))x="'"+x;return '"'+x.replace(/"/g,'""')+'"'};
      const rows=['Date,Name,Amount,Fund'].concat((r.data||[]).map(x=>[new Date(x.at).toISOString(),q(x.name),Number(x.amt),q(x.fund_name)].join(',')));
      res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="chime-payments.csv"'});return res.end(rows.join('\n'));
    }
    if(p[0]==='api'&&p[1]==='me'&&p[2]){
      const c=await byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      if(req.method==='GET'){
        const [pay,fun]=await Promise.all([db('GET','payments?select=*&view=eq.'+c.view+'&order=at.desc&limit=100'),db('GET','funds?select=*&view=eq.'+c.view+'&order=created.asc')]);
        return send(res,200,{name:c.name,key:c.key,pub:toPub(c.view),payments:(pay.data||[]).map(payOut),funds:(fun.data||[]).map(fundOut),accounts:c.accounts||[]});
      }
      if(req.method==='DELETE'){
        await db('DELETE','creators?view=eq.'+c.view);
        if(c.owner)await call(SB_URL+'/auth/v1/admin/users/'+c.owner,'DELETE',hdr(SB_KEY));
        (clients[c.view]||[]).forEach(r=>r.end());return send(res,200,{deleted:true});
      }
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='test'&&p[2]){
      const c=await byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      let j={};try{j=JSON.parse(await body(req)||'{}')}catch{}
      const amt=Math.min(100000,Math.max(1,Math.round(Number(j.amt)||100))),name=String(j.name||'Test Supporter').trim().slice(0,40)||'Test Supporter';
      push(c.view,{type:'payment',name,amt,test:true});return send(res,200,{ok:true});
    }
    if(req.method==='GET'&&p[0]==='events'&&p[1]){
      const c=await byView(fromPub(p[1])||p[1]);if(!c){res.writeHead(404);return res.end()}
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});
      res.write('retry: 2000\n\n');(clients[c.view]=clients[c.view]||new Set()).add(res);
      const ping=setInterval(()=>res.write(': ping\n\n'),25000);
      return req.on('close',()=>{clearInterval(ping);clients[c.view].delete(res)});
    }
    if(req.method==='GET'&&p[0]==='fevents'&&okId(p[1])){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});
      const k='f'+p[1];res.write('retry: 2000\n\n');(clients[k]=clients[k]||new Set()).add(res);
      const ping=setInterval(()=>res.write(': ping\n\n'),25000);
      return req.on('close',()=>{clearInterval(ping);clients[k].delete(res)});
    }
    if(req.method==='POST'&&p[0]==='hook'&&p[1]){
      const c=await byKey(p[1]);if(!c)return send(res,404,{error:'Unknown link'});
      if(limited(c.key))return send(res,429,{error:'Slow down'});
      const raw=await body(req);let msg=raw,src='s';
      const ct=req.headers['content-type']||'';
      if(ct.includes('json')){try{const j=JSON.parse(raw);msg=j.message||j.sms||j.text||j.body||'';if(j.source==='notification')src='n';else if(j.source==='selftest')src='t'}catch{}}
      else if(ct.includes('urlencoded')){const f=new URLSearchParams(raw);msg=f.get('message')||f.get('sms')||f.get('text')||raw}
      // A connection test from the app: proves the link works and shows an alert, but saves nothing.
      if(src==='t'){push(c.view,{type:'payment',name:'Chime Test',amt:1,test:true});return send(res,200,{ok:true,selftest:true})}
      const r=parse(msg);if(!r)return send(res,200,{ignored:true});
      // If the creator named their receiving account(s), ignore credits that mention a different account.
      const seen=acct4(msg),mine=c.accounts||[];
      if(mine.length&&seen&&!mine.some(a=>a.endsWith(seen)||seen.endsWith(a)))return send(res,200,{ignored:true,reason:'other account'});
      // The same payment reported twice: same reference, or (when a notification is involved) same amount within 90 seconds.
      if(r.ref){const d=await first('payments?select=id&view=eq.'+c.view+'&ref=eq.'+E(r.ref));if(d)return send(res,200,{duplicate:true})}
      const now=Date.now(),recent=await db('GET','payments?select=amt,ref,src&view=eq.'+c.view+'&at=gte.'+E(new Date(now-90000).toISOString()));
      if((recent.data||[]).some(x=>!(r.ref&&x.ref)&&Number(x.amt)===r.amt&&(src==='n'||x.src==='n')))return send(res,200,{duplicate:true});
      // A payment note like "Fund CF3A9B" sends it to that fund. Funds in "all" mode also take untagged payments.
      const funds=(await db('GET','funds?select=*&view=eq.'+c.view+'&order=created.asc')).data||[];
      const tag=String(msg).match(/CF[0-9A-F]{5}/i);
      let fund=tag?funds.find(f=>f.code===tag[0].toUpperCase()):null;
      if(!fund)fund=[...funds].reverse().find(f=>f.mode==='all');
      const pay={id:rid(4),view:c.view,name:r.name,amt:r.amt,ref:r.ref,src,fund:fund?fund.id:null,fund_name:fund?fund.name:null};
      const ins=await db('POST','payments',pay,'return=minimal');
      if(!ins.ok)return send(res,ins.status===409?200:500,ins.status===409?{duplicate:true}:{error:'Could not save the payment'});
      push(c.view,{type:'payment',id:pay.id,name:r.name,amt:r.amt,ref:r.ref,fundName:pay.fund_name,at:now});
      if(fund){const t=await db('POST','rpc/add_fund',{fid:fund.id,amt:r.amt});push('f'+fund.id,{type:'fund',name:fund.name,goal:Number(fund.goal),raised:t.ok&&t.data!=null?Number(t.data):Number(fund.raised)+r.amt})}
      return send(res,200,{ok:true,name:r.name,amt:r.amt});
    }
    res.writeHead(404);res.end('Not found');
  }catch(e){send(res,400,{error:'Bad request'})}
});
(async()=>{
  const t=await db('GET','creators?select=view&limit=1');
  if(!t.ok){console.error('Cannot reach the Supabase tables. Check SUPABASE_URL and SUPABASE_KEY, and that supabase.sql was run. Status: '+t.status);process.exit(1)}
  server.listen(PORT,()=>console.log('Running on http://localhost:'+PORT+' (Supabase tables and login)'));
})();
module.exports={parse,acct4};
