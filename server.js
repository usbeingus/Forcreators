// Zero-dependency Node.js server. Run: node server.js
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, DB=process.env.DB||path.join(__dirname,'data.json');
let db={creators:[]};try{db=JSON.parse(fs.readFileSync(DB,'utf8'))}catch{}
const save=()=>{try{fs.writeFileSync(DB,JSON.stringify(db))}catch(e){console.error('save failed',e.message)}};
const rid=n=>crypto.randomBytes(n).toString('hex');
const clients={}; // view id -> Set of SSE responses

// Reads a bank SMS. Returns null unless it is a credit alert. The SMS text itself is never stored.
function parse(s){
  s=String(s||'');
  if(!/credit|received/i.test(s)||/debit|withdrawn|sent to/i.test(s)&&!/credited/i.test(s))return null;
  const a=s.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d+)?)/i);if(!a)return null;
  let n=null,m;
  if(m=s.match(/UPI\/([A-Za-z][A-Za-z .]+?)\//))n=m[1];
  else if(m=s.match(/from\s+([A-Za-z][A-Za-z .]+?)\s*[(,.]/))n=m[1];
  else if(m=s.match(/from\s+([\w.\-]+)@\w+/))n=m[1].replace(/[._\-]+/g,' ');
  n=(n||'Someone').trim().replace(/\b\w/g,c=>c.toUpperCase()).slice(0,40);
  const ref=(s.match(/\b(\d{12})\b/)||[])[1]||null;
  return{name:n,amt:parseFloat(a[1].replace(/,/g,'')),ref};
}
function push(view,evt){(clients[view]||[]).forEach(r=>r.write('data: '+JSON.stringify(evt)+'\n\n'))}
function body(req){return new Promise((ok,no)=>{let b='';req.on('data',c=>{b+=c;if(b.length>8192){no(new Error('too big'));req.destroy()}});req.on('end',()=>ok(b))})}
function send(res,code,obj){res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj))}
const byView=v=>db.creators.find(c=>c.view===v), byKey=k=>db.creators.find(c=>c.key===k);
const hits={};function limited(k){const t=Date.now();hits[k]=(hits[k]||[]).filter(x=>t-x<60000);hits[k].push(t);return hits[k].length>30}

http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x'),p=u.pathname.split('/').filter(Boolean);
  res.setHeader('X-Content-Type-Options','nosniff');
  try{
    if(req.method==='GET'&&(p.length===0||(['c','o'].includes(p[0])&&p.length===2))){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'public','app.html')));
    }
    if(req.method==='POST'&&p[0]==='api'&&p[1]==='creators'){
      if(limited('signup'))return send(res,429,{error:'Too many requests'});
      const j=JSON.parse(await body(req)||'{}'),name=String(j.name||'').trim().slice(0,40);
      if(!name)return send(res,400,{error:'Enter a name'});
      const c={name,view:rid(6),key:rid(12),payments:[],created:Date.now()};db.creators.push(c);save();
      return send(res,201,{view:c.view});
    }
    if(p[0]==='api'&&p[1]==='me'&&p[2]){
      const c=byView(p[2]);if(!c)return send(res,404,{error:'Not found'});
      if(req.method==='GET')return send(res,200,{name:c.name,key:c.key,payments:c.payments.slice(0,100)});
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
    if(req.method==='POST'&&p[0]==='hook'&&p[1]){
      const c=byKey(p[1]);if(!c)return send(res,404,{error:'Unknown link'});
      if(limited(c.key))return send(res,429,{error:'Slow down'});
      const raw=await body(req);let msg=raw;
      const ct=req.headers['content-type']||'';
      if(ct.includes('json')){try{const j=JSON.parse(raw);msg=j.message||j.sms||j.text||j.body||''}catch{}}
      else if(ct.includes('urlencoded')){const f=new URLSearchParams(raw);msg=f.get('message')||f.get('sms')||f.get('text')||raw}
      const r=parse(msg);if(!r)return send(res,200,{ignored:true});
      const dup=c.payments.find(x=>r.ref&&x.ref===r.ref);if(dup)return send(res,200,{duplicate:true});
      const pay={id:rid(4),name:r.name,amt:r.amt,ref:r.ref,at:Date.now()};
      c.payments.unshift(pay);c.payments=c.payments.slice(0,500);save();
      push(c.view,{type:'payment',...pay});return send(res,200,{ok:true});
    }
    res.writeHead(404);res.end('Not found');
  }catch(e){send(res,400,{error:'Bad request'})}
}).listen(PORT,()=>console.log('Running on http://localhost:'+PORT));
module.exports={parse};
