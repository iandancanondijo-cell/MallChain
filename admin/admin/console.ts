// @ts-nocheck
/**
 * The Mallchain Control Center engine, ported verbatim from the working console page.
 * Same pages, roles, approval tiers, 2FA sign-in, evidence viewer, task composer,
 * broadcast banner, system lock, monitoring and live wiring.
 *
 * mountConsole() expects the shell rendered by AdminApp.tsx, runs the console inside it,
 * and returns a cleanup function that removes its listeners and timers.
 * The file is marked ts-nocheck because it is the original untyped engine, kept unchanged on purpose.
 */
export function mountConsole(): () => void {
var offs = [], ints = [];
function on(t, ev, fn) { t.addEventListener(ev, fn); offs.push(function () { t.removeEventListener(ev, fn) }) }
var setInterval = function (f, ms) { var id = window.setInterval(f, ms); ints.push(id); return id };
var $=function(i){return document.getElementById(i)},K='mc_ctrl_v3';
var R={'Super Admin':'*','Blockchain Admin':['chain','contracts','bridge','upgrades','testnet'],'Validator Admin':['validators'],'Treasury Admin':['treasury','money','tokens','mlpts'],'Security Admin':['security','fraud','keys','emergency','lock','broadcast'],'Marketplace Admin':['market','creators','agents','disputes','jobs'],'Mining Admin':['mining','badges','referrals','broadcast'],'User Admin':['users','kyc','edu'],'Governance Admin':['gov','config'],'Developer Admin':['devs','contracts','testnet'],'DevOps Admin':['infra','backup','chain'],'Support Admin':['users','disputes','notify','broadcast'],'Supermarket Admin':['markets'],'Auditor':['reports']};
var SIGN=['Super Admin','Treasury Admin','Security Admin','Blockchain Admin','Governance Admin'];
var BC={available:'g',assigned:'g',online:'g',idle:'y','re-enrol':'y',healthy:'g',running:'g',valid:'g',verified:'g',approved:'g',active:'g',live:'g',on:'g',executed:'g',passed:'g',completed:'g',success:'g',refunded:'g',reconciled:'g',resolved:'g',featured:'g',normal:'g',open:'g',finalized:'g',sent:'g',fixed:'g',immutable:'g',cleared:'g',reviewed:'g',pending:'y',syncing:'y',degraded:'y',paused:'y',draft:'y',proposed:'y',held:'y',flagged:'y',investigating:'y',disputed:'y','info requested':'y','re-review':'y',unverified:'y',expiring:'y','rotation due':'y','rotation scheduled':'y',suspended:'y',locked:'y',applied:'y',new:'y',escalated:'y',reported:'y',suspicious:'y',failed:'r',rejected:'r',removed:'r',stopped:'r',down:'r',blocked:'r',revoked:'r',cancelled:'r',frozen:'r',duplicate:'r',jailed:'r',restricted:'r',expired:'r',fraud:'r',critical:'r',warning:'y',info:'',locked:'r',retired:''};
var STAGES=['proposed','code review','security review','testnet','validators coordinated','approved'];
var CAT=['Protocol upgrade','Parameter change','Economic change','Validator policy','Treasury allocation','Marketplace policy','Mining policy','Network upgrade'];
function A(l,t,f,to,x){var o={l:l,t:t,from:f,to:to};for(var k in x)o[k]=x[k];return o}
function num(v){return !isNaN(+v)&&+v>=0?'':'Enter a number that is zero or more'}
function ED(col,t,lab,txt){return {l:'Change',t:t,ed:1,from:txt,ask:[{k:'v',l:lab||'New value',num:!txt}],do:function(r,v){var e=txt?'':num(v.v);if(e)return e;r[col]=txt?v.v:+v.v}}}
function now(){return 'just now'}
var NUM=function(s){return +String(s).replace(/,/g,'')};

/* ===== sign-in, 2FA, live wiring, monitoring ===== */
function sha1(b){var h=[0x67452301,0xEFCDAB89,0x98BADCFE,0x10325476,0xC3D2E1F0],l=b.length,i,j;b=b.slice();b.push(128);while(b.length%64!=56)b.push(0);
[Math.floor(l*8/4294967296),(l*8)>>>0].forEach(function(x){b.push(x>>>24&255,x>>>16&255,x>>>8&255,x&255)});
for(i=0;i<b.length;i+=64){var w=[];for(j=0;j<16;j++)w[j]=(b[i+4*j]<<24|b[i+4*j+1]<<16|b[i+4*j+2]<<8|b[i+4*j+3])>>>0;
for(j=16;j<80;j++){var x=w[j-3]^w[j-8]^w[j-14]^w[j-16];w[j]=(x<<1|x>>>31)>>>0}
var a=h[0],bb=h[1],c=h[2],d=h[3],e=h[4];
for(j=0;j<80;j++){var f,k;if(j<20){f=bb&c|~bb&d;k=0x5A827999}else if(j<40){f=bb^c^d;k=0x6ED9EBA1}else if(j<60){f=bb&c|bb&d|c&d;k=0x8F1BBCDC}else{f=bb^c^d;k=0xCA62C1D6}
var t=((a<<5|a>>>27)+f+e+k+w[j])>>>0;e=d;d=c;c=(bb<<30|bb>>>2)>>>0;bb=a;a=t}
h[0]=(h[0]+a)>>>0;h[1]=(h[1]+bb)>>>0;h[2]=(h[2]+c)>>>0;h[3]=(h[3]+d)>>>0;h[4]=(h[4]+e)>>>0}
var o=[];h.forEach(function(x){o.push(x>>>24&255,x>>>16&255,x>>>8&255,x&255)});return o}
function hmac(key,msg){key=key.slice();if(key.length>64)key=sha1(key);while(key.length<64)key.push(0);var i=key.map(function(x){return x^0x36}),o=key.map(function(x){return x^0x5c});return sha1(o.concat(sha1(i.concat(msg))))}
function b32(s){var A='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',bits='',o=[];s.replace(/=+$/,'').toUpperCase().split('').forEach(function(c){bits+=('00000'+A.indexOf(c).toString(2)).slice(-5)});for(var i=0;i+8<=bits.length;i+=8)o.push(parseInt(bits.substr(i,8),2));return o}
function totp(sec,t){var c=Math.floor((t||Date.now())/30000),h=hmac(b32(sec),[0,0,0,0,c>>>24&255,c>>>16&255,c>>>8&255,c&255]),o=h[19]&15,n=((h[o]&127)<<24|h[o+1]<<16|h[o+2]<<8|h[o+3])%1000000;return ('000000'+n).slice(-6)}
var DEMO={pw:'Mallchain#2026',secret:'JBSWY3DPEHPK3PXP',users:{}};
Object.keys(R).forEach(function(r){DEMO.users[r.toLowerCase().replace(/ /g,'.')]=r});
function stepOK(c){return [-1,0,1].some(function(d){return totp(DEMO.secret,Date.now()+d*30000)==String(c).trim()})}
var CFG={rpc:'',rest:'',api:'',live:false};
try{var cs0=JSON.parse(localStorage.getItem('mc_cfg')||'{}');for(var ck in cs0)CFG[ck]=cs0[ck]}catch(e){}
if(window.MALLCHAIN_CONFIG)for(var ck2 in window.MALLCHAIN_CONFIG)CFG[ck2]=window.MALLCHAIN_CONFIG[ck2];
var sess=null,idleAt=Date.now(),H=1284301,tk=null,LG={step:1,u:'',chal:'',fails:0,until:0};
try{var ss0=sessionStorage.getItem('mc_sess');if(ss0)sess=JSON.parse(ss0)}catch(e){}
function live(){return !!(CFG.live&&CFG.api&&sess&&sess.token&&sess.token!='demo')}
function http(m,path,body,tok){var h={'Content-Type':'application/json'};if(tok)h.Authorization='Bearer '+tok;return fetch(CFG.api+path,{method:m,headers:h,body:body?JSON.stringify(body):undefined}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j})})}
function api(m,p,b){return http(m,p,b,sess&&sess.token)}
function getJ(u){return fetch(u).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()})}

function loginUI(msg){
  var demo=!(CFG.live&&CFG.api),h='<div class="lg"><div class="lgc"><div class="logo"><i></i>Mallchain Control</div><h1 style="font-size:24px;margin-bottom:6px">'+(LG.step==1?'Administrator sign-in':'Two-factor verification')+'</h1>';
  if(msg)h+='<p class="err" role="alert">'+esc(msg)+'</p>';
  h+=LG.step==1?'<form id="lf" novalidate><label>Username<input id="lu" autocomplete="username" value="'+esc(LG.u)+'"></label><label>Password<input id="lp" type="password" autocomplete="current-password"></label><button class="b gold" style="width:100%;margin:8px 0 0">Continue</button></form>'
   :'<p class="muted">Enter the 6-digit code from your authenticator app.</p><form id="lf" novalidate><label>Code<input id="lc" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"></label><button class="b gold" style="width:100%;margin:8px 0 0">Verify and sign in</button><button type="button" class="b" id="lb" style="width:100%;margin:8px 0 0">Back</button></form>';
  if(demo)h+='<details><summary>Demo mode: how to sign in</summary><p>Usernames: '+Object.keys(DEMO.users).join(', ')+'.<br>Password: '+DEMO.pw+'<br>Authenticator key (time-based): '+DEMO.secret+(LG.step==2?'<br>Demo only, current code: <b>'+totp(DEMO.secret)+'</b>':'')+'</p><p>This is a preview. In live mode your backend checks the password and the code, and nothing is stored in this page.</p></details>';
  $('login').innerHTML=h+'</div></div>';
  var i=$('lu')||$('lc');if(i)i.focus();if($('lb'))$('lb').onclick=function(){LG.step=1;loginUI()};
  $('lf').onsubmit=function(e){e.preventDefault();
    if(Date.now()<LG.until){loginUI('Too many attempts. Try again in '+Math.ceil((LG.until-Date.now())/1000)+' s.');return}
    if(LG.step==1){var u=$('lu').value.trim().toLowerCase(),p=$('lp').value;LG.u=u;if(!u||!p){loginUI('Enter your username and password.');return}
      if(!demo){http('POST','/api/admin/auth/login',{username:u,password:p}).then(function(r){LG.step=2;LG.chal=r.challengeId;loginUI()}).catch(function(x){bad(x.message)});return}
      if(!DEMO.users[u]){bad('Username or password is incorrect.');return}
      var ar=(DB.r.awho||[]).filter(function(x){return x[0]==u})[0];
      checkPw(u,p).then(function(r){if(r=='locked'){loginUI('This account is locked for 15 minutes after too many wrong passwords.');return}if(r!='ok'){bad('Username or password is incorrect.');return}if(ar&&ar[5]=='suspended'){bad('This administrator account is suspended. Ask a Super Admin to restore it.');return}LG.step=2;loginUI()})}
    else{var c=$('lc').value.trim();if(!/^\d{6}$/.test(c)){loginUI('Enter the 6-digit code.');LG.step=2;return}
      if(!demo)http('POST','/api/admin/auth/verify',{challengeId:LG.chal,code:c}).then(function(r){signIn({name:r.user.name,role:r.user.role,token:r.token})}).catch(function(x){bad(x.message)});
      else if(stepOK(c)){if(CR[LG.u]&&CR[LG.u].must){LG.step=3;pwForce()}else signIn({name:LG.u,role:DEMO.users[LG.u],token:'demo'})}else bad('That code is not valid. Codes change every 30 seconds.')}};
}
function bad(m){if(LG.step==3){pwForce(m);return}LG.fails++;if(LG.fails>=5){LG.until=Date.now()+60000;LG.fails=0;LG.step=1;m='Too many attempts. Sign-in is paused for 60 seconds.'}loginUI(m)}
function signIn(s){if(!R[s.role])s.role='Auditor';sess=s;role=s.role;LG={step:1,u:'',chal:'',fails:0,until:0};try{sessionStorage.setItem('mc_sess',JSON.stringify(s))}catch(e){}idleAt=Date.now();
  if(!live()){DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Signed in as '+s.name+' with 2FA',tier:0,au:'2FA verified'});touch('in');save()}enter()}
function signOut(msg){if(!live()&&sess)touch('out');if(live())api('POST','/api/admin/auth/logout').catch(function(){});sess=null;try{sessionStorage.removeItem('mc_sess')}catch(e){}document.body.classList.add('out');closeM();LG.step=1;loginUI(msg)}
function enter(){ui.tab='home';document.body.classList.remove('out');$('login').innerHTML='';$('me').textContent=sess.name+' ('+role+')';$('demo').style.display=live()?'none':'';$('role').value=role;render();syncPage(ui.tab);if(!tk)tk=setInterval(tick,3000)}
function boot(){document.body.classList.add('out');if($('pwbtn'))$('pwbtn').onclick=pwWindow;$('out').onclick=function(){signOut('You have signed out.')};
  ['click','keydown'].forEach(function(ev){on(document,ev,function(){idleAt=Date.now()})});
  setInterval(function(){if(sess&&Date.now()-idleAt>15*60000)signOut('Signed out after 15 minutes of inactivity.')},30000);
  if(sess){role=R[sess.role]?sess.role:'Auditor';enter()}else loginUI()}

/* live sync */
function refreshBlock(id){return api('GET','/api/admin/blocks/'+id).then(function(r){if(r.rows){DB.r[id]=r.rows;render()}}).catch(function(e){toast('Could not load '+blkOf[id].t+': '+e.message)})}
function syncPage(k){if(!live())return;var p=PG[k];
  (p&&p.b||[]).forEach(function(b){if(b.id=='vals'&&CFG.rest)return;refreshBlock(b.id)});
  if(k=='validators'&&CFG.rest)getJ(CFG.rest+'/cosmos/staking/v1beta1/validators?pagination.limit=100').then(function(r){DB.r.vals=r.validators.map(function(v){return [v.description.moniker,Math.round(v.tokens/1e6),'-','-',v.jailed?'jailed':v.status=='BOND_STATUS_BONDED'?'active':'pending']});render()}).catch(function(){});
  if(k=='approvals')api('GET','/api/admin/approvals').then(function(r){DB.q=r.items||[];render()}).catch(function(e){toast(e.message)});
  if(k=='audit'||k=='watch')api('GET','/api/admin/audit?limit=200').then(function(r){DB.log=r.items||[];render()}).catch(function(e){toast(e.message)})}
function liveRun(q,a,row){api('POST','/api/admin/blocks/'+q.bid+'/actions',{key:row?row[0]:null,action:a.l,top:q.top,tier:q.t,values:q.v}).then(function(r){toast(r.pending?'Sent for approval':(r.message||'Done'));refreshBlock(q.bid);if(r.pending)syncPage('approvals')}).catch(function(e){toast(e.message)})}

/* monitoring */
var MS=[['blockTime','Block time','s',7,0,10,5],['tps','Transactions per second','',200,0,250,38],['rpcLat','RPC latency','ms',300,0,400,85],['failed','Failed transactions','%',3,0,6,.6],['peers','Connected peers','',0,0,80,62],['cpu','Backend CPU','%',80,0,100,41],['mem','Backend memory','%',85,0,100,58],['disk','Disk used','%',85,0,100,61],['redis','Redis memory','%',80,0,100,78],['db','Database connections','',160,0,200,90],['err','API error rate','%',2,0,5,.4]],MON={},lastB=null;
function nextV(m,p){var sp=(m[5]-m[4])*.04,v=p+(Math.random()-.5)*sp;if(Math.random()<.01)v+=sp*5;return Math.min(m[5],Math.max(m[4],v))}
MS.forEach(function(m){var a=[],v=m[6];for(var i=0;i<60;i++){v=nextV(m,v);a.push(v)}MON[m[0]]=a});
function push(k,v){var a=MON[k];if(!a||isNaN(v))return;a.push(v);if(a.length>60)a.shift()}
function pollLive(){var t0=Date.now();
  getJ(CFG.rpc+'/status').then(function(s){var si=s.result.sync_info,h=+si.latest_block_height,t=Date.parse(si.latest_block_time);push('rpcLat',Date.now()-t0);H=h;if(lastB&&h>lastB.h)push('blockTime',(t-lastB.t)/1000/(h-lastB.h));lastB={h:h,t:t}}).catch(function(){});
  getJ(CFG.rpc+'/net_info').then(function(r){push('peers',+r.result.n_peers)}).catch(function(){});
  getJ(CFG.rest+'/cosmos/base/tendermint/v1beta1/blocks/latest').then(function(b){push('tps',(b.block.data.txs||[]).length/(MON.blockTime[MON.blockTime.length-1]||5))}).catch(function(){});
  api('GET','/api/admin/metrics').then(function(m){['failed','cpu','mem','disk','redis','db','err'].forEach(function(k){if(m[k]!=null)push(k,+m[k])})}).catch(function(){})}
function tick(){touch('tick');if(live())pollLive();else{MS.forEach(function(m){var a=MON[m[0]];push(m[0],nextV(m,a[a.length-1]))});H++}
  var el=$('bh');if(el)el.textContent=fmt(H);if(ui.tab=='monitor'&&$('mon'))$('mon').innerHTML=charts()}

/* PAGES: [group,[page...]]. A block is a table; rows are arrays; s is the status column; a = row actions, top = block actions. Tiers: 1 one admin, 2 two admins, 3 multisig, 4 protocol-controlled */
var AW=(function(){var seed={'Super Admin':['online','now',8],'Blockchain Admin':['online','3 min ago',12],'Validator Admin':['idle','18 min ago',4],'Treasury Admin':['offline','2 h ago',6],'Security Admin':['online','1 min ago',17],'Marketplace Admin':['online','7 min ago',22],'Mining Admin':['idle','25 min ago',9],'User Admin':['online','4 min ago',31],'Governance Admin':['offline','yesterday',0],'Developer Admin':['offline','5 h ago',3],'DevOps Admin':['online','9 min ago',11],'Support Admin':['online','1 min ago',28],'Supermarket Admin':['online','6 min ago',5],'Auditor':['offline','3 h ago',0]};
  return Object.keys(R).map(function(r){var x=seed[r]||['offline','-',0],u=Object.keys(DEMO.users).filter(function(k){return DEMO.users[k]==r})[0];return [u,r,r=='Support Admin'?'off':'on',x[1],x[2],x[0]]})})();
var MK=(function(){
  var ar=[['Eldoret',0.5143,35.2698,8],['Nairobi',-1.2864,36.8172,10],['Kisumu',-0.0917,34.7680,7],['Mombasa',-4.0435,39.6682,8],['Nakuru',-0.3031,36.0800,6]],
  st=[['Savanna Fresh CBD','Eldoret',0.5301,35.2844,'open','Wanjiru Mwangi'],['Highland Grocers','Eldoret',0.4996,35.2562,'open','Peter Kiplagat'],['Mkulima Market','Eldoret',0.5207,35.2431,'open',''],
  ['City Basket Westlands','Nairobi',-1.2701,36.8004,'open','Faith Achieng'],['Daily Mart Upper Hill','Nairobi',-1.3010,36.8350,'open','Samuel Kariuki'],['Karibu Foods','Nairobi',-1.2755,36.8301,'closed',''],
  ['Lakeview Grocers','Kisumu',-0.1010,34.7552,'open','Mercy Atieno'],['Dala Mart','Kisumu',-0.0802,34.7791,'open',''],
  ['Coast Basket','Mombasa',-4.0301,39.6590,'open','Hassan Juma'],['Bandari Fresh','Mombasa',-4.0568,39.6770,'open','Zawadi Mwanaisha'],
  ['Rift Mart','Nakuru',-0.2900,36.0690,'open','Joseph Kimani'],['Nakuru Fresh','Nakuru',-0.3170,36.0910,'open','']],
  pk=[['Wanjiru Mwangi','Morning'],['Peter Kiplagat','Afternoon'],['Faith Achieng','Morning'],['Samuel Kariuki','Night'],['Mercy Atieno','Morning'],['Hassan Juma','Afternoon'],['Zawadi Mwanaisha','Morning'],['Joseph Kimani','Afternoon'],['Naomi Chebet','Morning'],['Daniel Otieno','Afternoon'],['Ruth Wambui','Night'],['Kelvin Mutiso','Morning']];
  var P=pk.map(function(x,i){var h=st.filter(function(y){return y[5]==x[0]})[0];return [x[0],'+254 700 000 '+(100+i),h?h[0]:'-',x[1],h?'assigned':i==10?'off':'available']});
  return {ar:ar.map(function(a){return [a[0],a[1].toFixed(4)+', '+a[2].toFixed(4),a[3],st.filter(function(y){return y[1]==a[0]}).length,'active']}),
   st:st.map(function(x){return [x[0],x[1],x[2].toFixed(4)+', '+x[3].toFixed(4),x[5]||'Unassigned',x[4]]}),pk:P}})();
function ll(t){var a=String(t).split(',');return [parseFloat(a[0]),parseFloat(a[1])]}
function kmd(a,b,c,d){var x=(d-b)*111*Math.cos((a+c)/2*Math.PI/180),y=(c-a)*111;return Math.sqrt(x*x+y*y)}
function availPk(){return DB.r.mkpk.filter(function(x){return x[4]=='available'}).map(function(x){return x[0]})}
function recount(){DB.r.mkar.forEach(function(a){a[3]=DB.r.mkst.filter(function(x){return x[1]==a[0]&&x[4]!='removed'}).length})}
function freePk(n){var q=DB.r.mkpk.filter(function(x){return x[0]==n})[0];if(q){q[2]='-';q[4]='available'}}
function takePk(n,store){var q=DB.r.mkpk.filter(function(x){return x[0]==n})[0];if(!q||q[4]!='available')return false;q[2]=store;q[4]='assigned';return true}
var G=[
['Super Admin',[
{k:'watch',t:'Admin activity',m:'adminwatch',only:'Super Admin',custom:1,b:[
 {id:'awho',t:'Administrators',n:'Who is signed in, who is idle, and what each admin has done. Suspending an admin blocks their next sign-in.',c:['Admin','Role','2FA','Last seen','#Actions today','Status'],s:5,bd:[2],detail:1,r:AW,a:[
  A('Force sign-out',1,['online','idle'],'offline',{do:function(r){if(sess&&r[0]==sess.name)return 'Use Sign out for your own account';r[5]='offline';r[3]='just now'}}),
  A('Suspend admin',2,['online','idle','offline'],'suspended',{do:function(r){if(sess&&r[0]==sess.name)return 'You cannot suspend your own account';r[5]='suspended'}}),
  A('Restore admin',2,['suspended'],'offline'),
  A('Reset password',2,['online','idle','offline','suspended'],null,{do:function(r){if(sess&&r[0]==sess.name)return 'Use Change password for your own account';var t=tmpPw();TEMP={u:r[0],p:t};setPw(r[0],t,true)},m:function(r){return 'Password reset for '+r[0]+'. A temporary password was issued and must be changed at the next sign-in'}}),
  A('Require 2FA re-enrolment',2,['online','idle','offline'],'offline',{do:function(r){r[2]='re-enrol'}})]}]},
{k:'roles',t:'Roles and access',m:'adminwatch',only:'Super Admin',custom:1}]],
['Live platform',[
{k:'preview',t:'Live platform preview',m:'broadcast',custom:1},
{k:'broadcast',t:'Broadcast banner',m:'broadcast',custom:1,b:[
 {id:'bann',t:'Banners',n:'Publishing replaces the live banner. Retire a banner to remove it from the platform.',c:['Title','Message','Level','Audience','Channels','Status'],s:5,bd:[2],r:[['Welcome to Mallchain','Buy Mallcoin with M-Pesa or earn Mallpoints from verified tasks.','info','Everyone','Banner only','live'],['Scheduled node upgrade','Short maintenance on Sunday at 02:00. Trading may pause for 20 minutes.','warning','Everyone','Banner and push','retired']],
 a:[A('Retire',1,['live'],'retired',{nr:1}),A('Publish again',1,['retired'],'live',{nr:1,do:function(r){DB.r.bann.forEach(function(x){if(x[5]=='live')x[5]='retired'});r[5]='live'}})],
 top:[{l:'Broadcast update',t:1,nr:1,ask:[{k:'t',l:'Title'},{k:'m',l:'Message'},{k:'l',l:'Level',sel:['info','warning','critical']},{k:'a',l:'Audience',sel:['Everyone','Miners','Creators','Agents','Sellers','Validators','Developers']},{k:'c',l:'Channels',sel:['Banner only','Banner and push','Banner and email','Banner, push, email and SMS']}],
  do:function(r,v){DB.r.bann.forEach(function(x){if(x[5]=='live')x[5]='retired'});DB.r.bann.unshift([v.t,v.m,v.l,v.a,v.c,'live']);if(v.c!='Banner only'){var ch=v.c.indexOf('SMS')>-1?['Push','Email','SMS']:v.c.indexOf('email')>-1?['Email']:['Push'];ch.forEach(function(c){DB.r.ntf.unshift([now(),c,'Platform update',v.t,'sent'])})}},
  m:function(r,v){return 'Broadcast '+v.l+' banner to '+v.a+': '+v.t}}]}]},
{k:'lock',t:'System lock',m:'lock',custom:1,b:[
 {id:'lockst',t:'Lock control',c:['Control','Scope','Status','Since','By'],s:2,r:[['System lock','Whole platform','normal','-','-']],
 a:[A('Activate system lock',1,['normal'],'locked',{su:1,do:function(r){r[2]='locked';r[3]=when(Date.now());r[4]=role}}),A('Deactivate system lock',1,['locked'],'normal',{su:1,do:function(r){r[2]='normal';r[3]='-';r[4]='-'}})]}]}
]],
['Blockchain',[
{k:'monitor',t:'Monitoring',m:'chain',custom:1},
{k:'chain',t:'Network and monitoring',m:'chain',kp:[['Block height','1,284,301'],['Block time','5.0 s'],['Throughput','38 TPS'],['Failed txs (24h)','12'],['Peers','62'],['Disk used','61%']],b:[
 {id:'nodes',t:'Nodes and services',n:'The validator stays private behind the public RPC and REST gateways.',c:['Node','Role','#Block height','#Peers','Status'],s:4,r:[['validator-1','Private validator','1,284,301',4,'healthy'],['rpc-gw-1','Public RPC gateway','1,284,301',62,'healthy'],['rest-gw-1','Public REST gateway','1,284,301',48,'healthy'],['seed-1','Seed node','1,284,300',31,'healthy'],['archive-1','Archive node','1,284,298',18,'syncing']],a:[A('Restart',1,['healthy','syncing','degraded','stopped'],'healthy'),A('Stop',2,['healthy','syncing','degraded'],'stopped'),A('Start',1,['stopped'],'healthy')]},
 {id:'eps',t:'Public endpoints',c:['Endpoint','#Latency','#Success rate','Status'],s:3,r:[['rpc.mallchain.network','84 ms','99.98%','healthy'],['rest.mallchain.network','91 ms','99.95%','healthy'],['explorer.mallchain.network','120 ms','99.90%','healthy']]},
 {id:'blocks',t:'Latest blocks (explorer view)',c:['#Height','#Txs','Proposer','Time','Status'],s:4,r:[['1,284,301',41,'Eldoret Node','5 s ago','finalized'],['1,284,300',33,'Nairobi Prime','10 s ago','finalized'],['1,284,299',52,'Kisumu Stake','15 s ago','finalized'],['1,284,298',27,'Nyeri Guard','20 s ago','finalized']]}]},
{k:'validators',t:'Validators',m:'validators',b:[
 {id:'vals',t:'Validator set',n:'Jailing and slashing are applied by the protocol. Admins can only change operational privileges where protocol rules permit.',c:['Validator','#Stake (MLCNS)','#Uptime','#Missed blocks','Status'],s:4,r:[['Eldoret Node',184200,'99.98%',2,'active'],['Nairobi Prime',160500,'99.91%',9,'active'],['Kisumu Stake',98300,'99.40%',41,'active'],['Thika Labs',54100,'97.10%',380,'jailed'],['Nyeri Guard',71000,'99.85%',6,'active']],a:[A('Suspend privileges',2,['active'],'suspended'),A('Restore privileges',2,['suspended'],'active')]},
 {id:'vapps',t:'Validator applications',c:['Applicant','#Stake (MLCNS)','Node check','Status'],s:3,r:[['Kakamega Net',60000,'Passed','pending'],['Nakuru Core',45000,'Failed','pending']],a:[A('Approve',1,['pending'],'approved'),A('Reject',1,['pending'],'rejected')]}]},
{k:'contracts',t:'Smart contracts',m:'contracts',b:[
 {id:'ctr',t:'Contract registry',n:'Upgrades need multisig authorization.',c:['Contract','Version','Authority','Status'],s:3,r:[['mallpoints-core','1.4.2','Governance','active'],['marketplace-escrow','1.2.0','Multisig','active'],['badge-registry','1.0.3','Multisig','active'],['mgp20-bridge','0.9.1','Multisig','active']],a:[A('Pause',2,['active'],'paused'),A('Resume',2,['paused'],'active'),A('Upgrade',3,['active','paused'],null,{ask:[{k:'ver',l:'New version',ph:'e.g. 1.5.0'}],do:function(r,v){r[1]=v.ver}})]},
 {id:'clog',t:'Execution logs',c:['Time','Contract','Event','Status'],s:3,r:[['12 s ago','mallpoints-core','execute convert','success'],['3 min ago','marketplace-escrow','release escrow','success'],['9 min ago','mgp20-bridge','withdraw','failed']]}]},
{k:'bridge',t:'MGP-20 bridge',m:'bridge',b:[
 {id:'brg',t:'Bridge and relayers',n:'Emergency path: pause, investigate, resolve, resume.',c:['Component','Detail','Status'],s:2,r:[['MGP-20 bridge','Deposits and withdrawals','running'],['relayer-1','Last seen 20 s ago','healthy'],['relayer-2','Last seen 41 s ago','healthy']],a:[A('Pause bridge',2,['running'],'paused'),A('Resume bridge',2,['paused'],'running')]},
 {id:'bops',t:'Bridge operations',c:['Operation','Direction','#Amount','Status'],s:3,r:[['BR-3391','Mallchain to external',1200,'pending'],['BR-3390','External to Mallchain',450,'completed'],['BR-3388','Mallchain to external',9800,'failed']],a:[A('Retry',1,['failed'],'pending'),A('Hold',1,['pending'],'held'),A('Release',1,['held'],'pending')]}]},
{k:'upgrades',t:'Protocol upgrades and genesis',m:'upgrades',b:[
 {id:'upg',t:'Upgrade pipeline',n:'Proposed, code review, security review, testnet, validators coordinated, approved, then mainnet.',c:['Upgrade','Target','Status'],s:2,r:[['v2.1 WASM runtime','Mainnet','security review'],['Bridge module patch','Mainnet','testnet'],['v2.0 fee module','Mainnet','deployed']],a:[A('Advance stage',1,STAGES.slice(0,5),null,{do:function(r){r[2]=STAGES[STAGES.indexOf(r[2])+1]}}),A('Deploy to mainnet',3,['approved'],'deployed'),A('Roll back',3,['deployed'],'rolled back')]},
 {id:'gen',t:'Genesis and chain configuration',n:'After mainnet launch, genesis is treated as immutable history.',c:['Item','Value','Status'],s:2,r:[['Chain ID','mallchain-1','immutable'],['Genesis hash','9F2C...A71B','immutable'],['Initial allocations','Recorded at launch','immutable']],top:[{l:'Edit genesis',t:4}]}]},
{k:'testnet',t:'Testnet and faucet',m:'testnet',b:[
 {id:'fau',t:'Faucet',n:'The mainnet treasury is never connected to the testnet faucet.',c:['Setting','Value','Status'],s:2,r:[['Testnet faucet','Testnet only','on'],['Amount per request','100 tMLCNS','-'],['Cooldown','24 h','-']],a:[A('Disable',1,['on'],'off'),A('Enable',1,['off'],'on'),ED(1,1,'New value',['-'])],top:[{l:'Reset testnet',t:2,m:function(){return 'Testnet reset requested'}}]},
 {id:'abu',t:'Faucet abuse',c:['Address','#Requests (24h)','Status'],s:2,r:[['mc1q7...x9d',48,'active'],['mc1q2...k4m',3,'active'],['mc1qh...p0z',120,'blocked']],a:[A('Block',1,['active'],'blocked'),A('Unblock',1,['blocked'],'active')]}]}]],
['Economy',[
{k:'money',t:'Mallmoney',m:'money',kp:[['Deposits (24h)','KSh 2.41M'],['Withdrawals (24h)','KSh 1.18M'],['Payment provider','M-Pesa healthy']],b:[
 {id:'wd',t:'Withdrawal queue',n:'This is the application ledger. It is separate from on-chain state. Approvals of KSh 100,000 or more need two admins.',c:['Ref','User','#Amount (KSh)','Reason held','Status'],s:4,r:[['W-2201','Amina Otieno',12000,'Exceeds daily limit','pending'],['W-2202','Felix Kiprop',180000,'First large withdrawal','pending'],['W-2203','Hassan Omondi',45000,'Flagged account','pending'],['W-2200','Irene Mutua',8000,'-','approved']],a:[A('Approve',function(r){return NUM(r[2])>=1e5?2:1},['pending'],'approved'),A('Reject',1,['pending'],'rejected'),A('Freeze',1,['pending'],'frozen'),A('Unfreeze',1,['frozen'],'pending')]},
 {id:'rec',t:'Reconciliation and payments',c:['Check','Provider','Detail','Status'],s:3,r:[['Daily reconciliation','M-Pesa','2 unmatched payments','flagged'],['Payment failures','M-Pesa','5 in 24h','reconciled']],a:[A('Mark resolved',1,['flagged'],'reconciled')]}]},
{k:'tokens',t:'MLCNS supply',m:'tokens',kp:[['Total supply','1,000,000,000'],['Circulating','600,000,000'],['Large transfers (24h)','3']],b:[
 {id:'dist',t:'Distribution',n:'Sample figures. Treasury, founder and team wallets are read-only here.',c:['Allocation','Wallet','#Balance (MLCNS)','#Share'],r:[['Founder','mc1q...f0un',100000000,'10%'],['Team','mc1q...t3am',80000000,'8%'],['Marketing','mc1q...mkt1',70000000,'7%'],['Treasury','mc1q...trs0',150000000,'15%'],['Circulating','-',600000000,'60%']],top:[{l:'Mint or give MLCNS',t:4},{l:'Change a wallet balance',t:4}]},
 {id:'large',t:'Large transfers',c:['Tx','From','#Amount (MLCNS)','Status'],s:3,r:[['0xA91F...','mc1q8...k2a',2400000,'ok'],['0x77C2...','mc1qd...n7c',910000,'flagged'],['0x3B0E...','mc1qp...v1x',1250000,'ok']],a:[A('Flag',1,['ok'],'flagged'),A('Mark reviewed',1,['flagged'],'reviewed')]}]},
{k:'mlpts',t:'MLPTS emission and conversion',m:'mlpts',kp:[['Monthly cap','10,000,000,000'],['Rate','1 MLPTS = KSh 2']],b:[
 {id:'emit',t:'This month\'s emission',n:'Emission is exactly 10 billion MLPTS per month. Releasing a batch above the remaining amount is refused.',c:['Metric','#MLPTS','Status'],s:2,r:[['Monthly emission cap',10000000000,'fixed'],['Distributed this month',6420000000,'tracking'],['Remaining this month',3580000000,'tracking']],top:[{l:'Release MLPTS batch',t:2,ask:[{k:'amt',l:'Amount of MLPTS',num:1}],do:function(r,v){var d=DB.r.emit,a=+v.amt;if(a<=0)return 'Enter an amount above zero';if(a>d[2][1])return 'Refused: this exceeds the 10,000,000,000 monthly cap. Remaining: '+fmt(d[2][1]);d[1][1]+=a;d[2][1]-=a},m:function(r,v){return 'Released '+fmt(+v.amt)+' MLPTS'}},{l:'Change monthly cap',t:4}]},
 {id:'hist',t:'Emission history',c:['Month','#Emitted','#Distributed','#Expired'],r:[['Sep 2026','10,000,000,000','9,742,000,000','258,000,000'],['Aug 2026','10,000,000,000','9,911,000,000','89,000,000']]},
 {id:'win',t:'Conversion window and eligibility',c:['Setting','Value','Status'],s:2,r:[['Conversion window','Opens when eligibility is met','open'],['Badge required for conversion','Yes','-']],a:[A('Close window',2,['open'],'closed'),A('Open window',2,['closed'],'open')]},
 {id:'conv',t:'Conversion requests',c:['Request','User','#MLPTS','Status'],s:3,r:[['CV-880','Brian Kamau',5000,'pending'],['CV-881','Dennis Mwangi',250000,'pending'],['CV-879','Esther Njeri',1200,'approved']],a:[A('Approve',1,['pending'],'approved'),A('Reject',1,['pending'],'rejected'),A('Flag suspicious',1,['pending'],'suspicious')]}]},
{k:'treasury',t:'Treasury',m:'treasury',b:[
 {id:'twal',t:'Treasury wallets',c:['Wallet','Purpose','#Balance (MLCNS)'],r:[['trs-marketing','Marketing allocation',70000000],['trs-dev','Development allocation',52000000],['trs-ops','Operations allocation',28000000],['trs-reserve','Emergency reserve',50000000]]},
 {id:'ttx',t:'Treasury transfers',n:'Admin proposes, authorized signers approve, the transfer executes, and an audit record is written.',c:['Ref','Purpose','#Amount (MLCNS)','Proposed by','Status'],s:4,r:[['T-101','Q4 marketing campaign',1500000,'Treasury Admin','proposed'],['T-100','Server costs',300000,'DevOps Admin','executed']],a:[A('Approve and execute',3,['proposed'],'executed'),A('Reject',1,['proposed'],'rejected')],top:[{l:'Propose transfer',t:1,ask:[{k:'p',l:'Purpose'},{k:'amt',l:'Amount (MLCNS)',num:1}],do:function(r,v){var d=DB.r.ttx;d.push(['T-'+(101+d.length-1),v.p,+v.amt,role,'proposed'])},m:function(r,v){return 'Proposed treasury transfer: '+v.p}}]}]},
{k:'config',t:'Global configuration and feature flags',m:'config',b:[
 {id:'par',t:'Parameters',n:'Every change is versioned, reasoned and audited, and needs two admins.',c:['Parameter','Value','#Version'],ver:2,r:[['Transaction fee (%)',1.5,1],['Marketplace fee (%)',2,1],['Daily withdrawal limit (MLCNS)',50000,1],['Daily deposit limit (MLCNS)',200000,1],['Mallpoints value (KSh per MLPTS)',2,1],['Minimum reviewer stake (MLCNS)',100,1],['API rate limit (requests per minute)',120,1]],a:[ED(1,2)]},
 {id:'flg',t:'Feature flags',n:'Flags never bypass protocol-level security.',c:['Feature','Status'],s:1,r:[['Marketplace','on'],['Mining','on'],['MLPTS conversion','on'],['P2P transfer','on'],['New registrations','on'],['Withdrawals','on'],['Bridge','off'],['Testnet faucet','on']],a:[A('Turn off',function(r){return /Withdrawals|Bridge|registrations/.test(r[0])?2:1},['on'],'off'),A('Turn on',function(r){return /Withdrawals|Bridge|registrations/.test(r[0])?2:1},['off'],'on')]}]}]],
['Platform',[
{k:'users',t:'Users',m:'users',b:[
 {id:'users',t:'Accounts',n:'Admins manage the account layer. Blockchain ownership and balances are not editable from here.',c:['User','Wallet','Badge','Joined','Status'],s:4,r:[['Amina Otieno','mc1q8f...k2a','Miner','Oct 2026','active'],['Brian Kamau','mc1qd2...n7c','Creator','Oct 2026','active'],['Cynthia Wanjiku','mc1qp9...v1x','-','Sep 2026','active'],['Dennis Mwangi','mc1qa3...h5e','Agent','Sep 2026','flagged'],['Esther Njeri','mc1qk7...r8w','Miner','Sep 2026','active'],['Felix Kiprop','mc1qz1...b4t','-','Aug 2026','locked'],['Grace Chebet','mc1qm6...c2j','Creator','Aug 2026','active'],['Hassan Omondi','mc1qw0...f9u','Miner','Aug 2026','suspended'],['Irene Mutua','mc1qe5...l3y','-','Jul 2026','active'],['James Achieng','mc1qt8...s6o','Agent','Jul 2026','fraud']],a:[A('Suspend',1,['active','flagged','locked'],'suspended'),A('Unsuspend',1,['suspended'],'active'),A('Lock',1,['active'],'locked'),A('Unlock',1,['locked'],'active'),A('Flag',1,['active'],'flagged'),A('Mark fraudulent',2,['flagged','suspended','locked'],'fraud'),A('Restore',2,['fraud'],'active')],top:[{l:'Adjust on-chain balance',t:4}]}]},
{k:'kyc',t:'KYC and verification',m:'kyc',b:[
 {id:'kyc',t:'Verification submissions',n:'Identity data is encrypted and tightly permissioned.',c:['Applicant','Level','Documents','Status'],s:3,r:[['Cynthia Wanjiku','Level 2','ID front and back, selfie','pending'],['Grace Chebet','Level 1','ID front, selfie','pending'],['Irene Mutua','Level 2','Passport, selfie','pending'],['Amina Otieno','Level 2','ID front and back, selfie','approved']],a:[A('Approve',1,['pending','info requested'],'approved'),A('Reject',1,['pending','info requested'],'rejected'),A('Request info',1,['pending'],'info requested',{ask:[{k:'msg',l:'What do you need from them?'}]})]}]},
{k:'mining',t:'Mining campaigns',m:'mining',b:[
 {id:'camps',t:'Mining tasks',n:'Tasks published here go live on the whole platform immediately. Budgets cannot exceed what is left of this month\'s MLPTS emission.',c:['Campaign','Platform','Action','#Reward (MLPTS)','#Budget (MLPTS)','Duration','Status'],s:6,r:[['Eldoret Marathon promo','TikTok','Post video',500,250000,'12 days','active'],['Jikoni Spices clips','Instagram','Share reel',200,120000,'20 days','active'],['Techhub Kenya podcast','YouTube','Watch and comment',150,90000,'9 days','paused'],['Safari Gear unboxing','Telegram','Share link',100,60000,'30 days','draft'],['Matatu Culture doc','TikTok','Post video',400,300000,'15 days','frozen']],
 a:[A('Publish to platform',1,['draft'],'active'),A('Pause',1,['active'],'paused'),A('Resume',1,['paused'],'active'),A('Freeze',2,['active','paused'],'frozen'),A('Cancel',2,['draft','active','paused','frozen'],'cancelled'),A('Archive',1,['cancelled'],'archived')],
 top:[{l:'Create mining task',t:1,ask:[{k:'n',l:'Task name'},{k:'p',l:'Platform',sel:['TikTok','Instagram','YouTube','WhatsApp','Telegram','Facebook','Threads','X']},{k:'a',l:'Action',sel:['Like','Comment','Share','Follow','Post video','Watch','Subscribe','Join group']},{k:'l',l:'Content link (https://)'},{k:'rw',l:'Reward per action (MLPTS)',num:1},{k:'b',l:'Total budget (MLPTS)',num:1},{k:'mx',l:'Participant limit',num:1},{k:'d',l:'Duration (days)',num:1},{k:'el',l:'Who can take part',sel:['Everyone','Verified users only','Badge holders only']},{k:'pub',l:'When to post',sel:['Publish now','Save as draft']}],
  do:function(r,v){var rem=DB.r.emit[2][1],rw=+v.rw,b=+v.b,mx=+v.mx,d=+v.d;if(!/^https:\/\//.test(v.l))return 'The content link must start with https://';if(rw<=0||b<=0||mx<=0||d<=0)return 'Reward, budget, participant limit and duration must be above zero';if(rw*mx>b)return 'Reward times participant limit ('+fmt(rw*mx)+') is more than the budget';if(b>rem)return 'Budget is more than the MLPTS left in this month\'s emission ('+fmt(rem)+')';
   DB.r.camps.push([v.n,v.p,v.a,rw,b,d+' days',v.pub=='Publish now'?'active':'draft']);DB.meta[v.n]={link:v.l,max:mx,el:v.el,by:role}},
  m:function(r,v){return (v.pub=='Publish now'?'Published to the platform':'Saved as draft')+': mining task '+v.n+' ('+v.p+')'}}]},
 {id:'subs',t:'Disputed and suspicious submissions',n:'Verdicts come from staked reviewers. Admins can send a case back or mark abuse, but cannot overrule a verdict.',c:['Submission','Campaign','Flag','Status'],s:3,r:[['S-7741','Eldoret Marathon promo','Reviewers split','disputed'],['S-7742','Jikoni Spices clips','Possible bot','disputed'],['S-7730','Eldoret Marathon promo','Same proof reused','duplicate']],a:[A('Send back to reviewers',1,['disputed'],'re-review'),A('Mark duplicate',1,['disputed','re-review'],'duplicate')]}]},
{k:'market',t:'Marketplace',m:'market',b:[
 {id:'prod',t:'Products',c:['Product','Seller','Category','Status'],s:3,r:[['Solar lantern','Sunrise Goods','Home','pending'],['Kikoy wrap','Mombasa Textiles','Fashion','approved'],['Coffee beans 1kg','Highland Farms','Food','featured'],['Replica watch','QuickDeals','Fashion','pending']],a:[A('Approve',1,['pending'],'approved'),A('Reject',1,['pending'],'rejected'),A('Feature',1,['approved'],'featured'),A('Unfeature',1,['featured'],'approved'),A('Remove (prohibited)',1,['pending','approved','featured'],'removed')]},
 {id:'sell',t:'Sellers',c:['Seller','#Orders','Status'],s:2,r:[['Sunrise Goods',0,'pending'],['Mombasa Textiles',212,'verified'],['QuickDeals',14,'verified']],a:[A('Verify',1,['pending'],'verified'),A('Suspend',1,['verified'],'suspended'),A('Restore',1,['suspended'],'verified')]},
 {id:'ord',t:'Orders',c:['Order','Buyer','#Amount (MLCNS)','Status'],s:3,r:[['O-5521','Brian Kamau',420,'refund requested'],['O-5520','Grace Chebet',95,'failed'],['O-5519','Irene Mutua',1300,'paid']],a:[A('Approve refund',1,['refund requested'],'refunded'),A('Decline refund',1,['refund requested'],'paid')]}]},
{k:'creators',t:'Creators',m:'creators',b:[{id:'cre',t:'Creator accounts',c:['Creator','Content','#Earnings (MLCNS)','Status'],s:3,r:[['Brian Kamau','Video',3200,'verified'],['Grace Chebet','Music',810,'applied'],['Kevin Ouma','Photography',0,'applied']],a:[A('Verify',1,['applied'],'verified'),A('Suspend',1,['verified'],'suspended'),A('Restore',1,['suspended'],'verified')]}]},
{k:'agents',t:'Agents',m:'agents',b:[{id:'agt',t:'Agent accounts',c:['Agent','#Referrals','#Commission (MLCNS)','Status'],s:3,r:[['Dennis Mwangi',64,5400,'approved'],['James Achieng',210,19800,'suspended'],['Lilian Wafula',0,0,'pending']],a:[A('Approve',1,['pending'],'approved'),A('Suspend',1,['approved'],'suspended'),A('Restore',1,['suspended'],'approved')]}]},
{k:'jobs',t:'Job seekers and listings',m:'jobs',b:[
 {id:'jl',t:'Job listings',c:['Listing','Employer','Status'],s:2,r:[['Delivery rider','Quick Move','pending'],['Junior accountant','Savanna Ltd','live'],['Easy money, no work','Unknown','pending']],a:[A('Approve',1,['pending'],'live'),A('Remove',1,['pending','live'],'removed')]},
 {id:'ja',t:'Accounts',c:['Account','Type','Status'],s:2,r:[['Peter Njoroge','Job seeker','active'],['Savanna Ltd','Employer','verified'],['Quick Move','Employer','active']],a:[A('Verify',1,['active'],'verified'),A('Suspend',1,['active','verified'],'suspended')]}]},
{k:'badges',t:'Badges',m:'badges',b:[
 {id:'bdg',t:'Badge definitions',c:['Badge','Requirement','#Price (KSh)','Status'],s:3,r:[['Miner','Complete 10 verified campaigns',500,'active'],['Creator','Verified creator account',1000,'active'],['Agent','Approved agent',2000,'active'],['Premium job seeker','Verified account',750,'inactive']],a:[A('Deactivate',1,['active'],'inactive'),A('Activate',1,['inactive'],'active'),(function(){var e=ED(2,1,'New price (KSh)');e.from=['active','inactive'];return e})()]},
 {id:'bh',t:'Badge holders',c:['User','Badge','Expires','Status'],s:3,r:[['Amina Otieno','Miner','Jan 2027','valid'],['Hassan Omondi','Miner','Dec 2026','valid'],['Brian Kamau','Creator','Mar 2027','valid']],a:[A('Revoke',1,['valid'],'revoked')]}]},
{k:'referrals',t:'Referrals',m:'referrals',b:[
 {id:'refl',t:'Referral rewards',n:'Direct and second-level rewards are shown here so every calculation can be audited.',c:['Level','#Reward (%)','#Version'],ver:2,r:[['Direct referral',5,1],['Second level',2,1]],a:[ED(1,2)]},
 {id:'refc',t:'Referral fraud cases',c:['Referrer','Pattern','Status'],s:2,r:[['James Achieng','Self-referral ring','new'],['Dennis Mwangi','Bursts of new accounts','new']],a:[A('Clear',1,['new'],'cleared'),A('Block rewards',1,['new'],'blocked')]}]},
{k:'edu',t:'Education',m:'edu',b:[{id:'edoc',t:'Documents and courses',c:['Document','Uploader','Category','Status'],s:3,r:[['Intro to Mallcoin','Grace Chebet','Basics','live'],['Staking guide','Kevin Ouma','Advanced','pending'],['Copied exam paper','Unknown','Study','reported']],a:[A('Approve',1,['pending'],'live'),A('Remove',1,['live','reported','pending'],'removed'),A('Restore',1,['removed'],'live')]}]},
{k:'disputes',t:'Disputes',m:'disputes',b:[{id:'dsp',t:'Escalated disputes',n:'Admins resolve application-level disputes. They do not rewrite finalized blockchain history.',c:['Dispute','Type','Parties','Status'],s:3,r:[['D-310','Marketplace order','Brian Kamau vs Sunrise Goods','new'],['D-309','Mining campaign','Amina Otieno vs reviewers','investigating'],['D-308','Referral','Dennis Mwangi vs James Achieng','new']],a:[A('Take case',1,['new'],'investigating'),A('Escalate',1,['new','investigating'],'escalated'),A('Resolve',1,['new','investigating','escalated'],'resolved')]}]}]],
['Supermarkets',[
{k:'markets',t:'Supermarkets and areas',m:'markets',custom:1,b:[
 {id:'mkar',t:'Areas',n:'Each area has a centre on the map and a service radius. Supermarkets must sit inside their area.',c:['Area','Centre (lat, lng)','#Radius (km)','#Supermarkets','Status'],s:4,r:MK.ar,
  top:[{l:'Add area',t:1,ask:[{k:'n',l:'Area name'},{k:'rad',l:'Service radius (km)',num:1}],
   do:function(r,v){var n=v.n.trim(),rad=+v.rad;if(DB.r.mkar.some(function(a){return a[4]!='removed'&&a[0].toLowerCase()==n.toLowerCase()}))return 'An area called '+n+' already exists';if(!(rad>=0.5&&rad<=50))return 'The radius must be between 0.5 and 50 km';DB.r.mkar.push([n,(+v.lat).toFixed(4)+', '+(+v.lng).toFixed(4),rad,0,'active']);ui.mk.area=n;ui.mk.st=null},
   m:function(r,v){return 'Added area '+v.n+' ('+v.rad+' km) at '+v.lat+', '+v.lng}}],
  a:[A('Pause',1,['active'],'paused'),A('Resume',1,['paused'],'active'),
   (function(){var e=ED(2,1,'New radius (km)');e.from=['active','paused'];var d=e.do;e.do=function(r,v){if(!(+v.v>=0.5&&+v.v<=50))return 'The radius must be between 0.5 and 50 km';var c=ll(r[1]);var out=DB.r.mkst.filter(function(x){if(x[1]!=r[0]||x[4]=='removed')return false;var q=ll(x[2]);return kmd(c[0],c[1],q[0],q[1])>+v.v})[0];if(out)return out[0]+' would fall outside a '+v.v+' km radius';return d(r,v)};return e})(),
   A('Remove area',1,['active','paused'],'removed',{do:function(r){if(DB.r.mkst.some(function(x){return x[1]==r[0]&&x[4]!='removed'}))return 'Close and remove its supermarkets first';r[4]='removed';if(ui.mk.area==r[0])ui.mk.area=null}})]},
 {id:'mkst',t:'Supermarkets',n:'Add a supermarket by clicking inside an area on the map. Each one has one packing handler who is responsible for packing goods there.',c:['Supermarket','Area','Location (lat, lng)','Packing handler','Status'],s:4,r:MK.st,
  top:[{l:'Add supermarket',t:1,ask:[{k:'n',l:'Supermarket name'},{k:'pk',l:'Packing handler',sel:function(){return ['Assign later'].concat(availPk())}}],
   do:function(r,v){var n=v.n.trim(),a=DB.r.mkar.filter(function(x){return x[0]==v.area&&x[4]=='active'})[0];if(!a)return 'That area is not active';if(DB.r.mkst.some(function(x){return x[4]!='removed'&&x[0].toLowerCase()==n.toLowerCase()}))return 'A supermarket called '+n+' already exists';var c=ll(a[1]);if(kmd(+v.lat,+v.lng,c[0],c[1])>a[2])return 'That spot is outside the '+a[0]+' area';var pk=v.pk=='Assign later'?'':v.pk;if(pk&&!takePk(pk,n))return 'That packer is no longer available';DB.r.mkst.push([n,a[0],(+v.lat).toFixed(4)+', '+(+v.lng).toFixed(4),pk||'Unassigned','open']);recount();ui.mk.st=n},
   m:function(r,v){return 'Added supermarket '+v.n+' in '+v.area+(v.pk&&v.pk!='Assign later'?' with packing handler '+v.pk:' with no packing handler yet')}}],
  a:[A('Open',1,['closed'],'open'),A('Close',1,['open'],'closed'),
   A('Assign packer',1,['open','closed'],null,{ask:[{k:'pk',l:'Packing handler',sel:function(){var a=availPk();return a.length?a:['No packer is available']}}],do:function(r,v){var n=v.pk;if(r[3]!='Unassigned')freePk(r[3]);if(!takePk(n,r[0]))return 'Choose an available packer';r[3]=n}}),
   A('Unassign packer',1,['open','closed'],null,{do:function(r){if(r[3]=='Unassigned')return 'No packer is assigned';freePk(r[3]);r[3]='Unassigned'}}),
   A('Remove',1,['open','closed'],'removed',{do:function(r){if(r[3]!='Unassigned')freePk(r[3]);r[3]='Unassigned';r[4]='removed';recount();if(ui.mk.st==r[0])ui.mk.st=null}})]},
 {id:'mkpk',t:'Packing staff',n:'People who can be assigned to pack goods at a supermarket. A packer handles one supermarket at a time.',c:['Packer','Phone','Assigned to','Shift','Status'],s:4,r:MK.pk,
  top:[{l:'Add packer',t:1,ask:[{k:'n',l:'Full name'},{k:'ph',l:'Phone number'},{k:'sh',l:'Shift',sel:['Morning','Afternoon','Night']}],do:function(r,v){if(DB.r.mkpk.some(function(x){return x[0].toLowerCase()==v.n.trim().toLowerCase()}))return 'A packer with that name already exists';DB.r.mkpk.push([v.n.trim(),v.ph,'-',v.sh,'available'])},m:function(r,v){return 'Added packer '+v.n+' ('+v.sh+' shift)'}}],
  a:[A('Mark off duty',1,['available'],'off'),A('Mark available',1,['off'],'available'),
   A('Release',1,['assigned'],null,{do:function(r){var s=DB.r.mkst.filter(function(x){return x[0]==r[2]})[0];if(s)s[3]='Unassigned';r[2]='-';r[4]='available'}})]}]}]],
['Security',[
{k:'security',t:'Admin security',m:'security',b:[
 {id:'adm',t:'Administrators',n:'Dangerous operations always need approval from more than one admin.',c:['Admin','Role','2FA','Status'],s:3,bd:[2],r:[['admin.eldoret','Super Admin','on','active'],['treasury.one','Treasury Admin','on','active'],['sec.ops','Security Admin','on','active'],['support.1','Support Admin','off','active']],a:[A('Disable 2FA',2,['on'],'off',{c:2}),A('Enable 2FA',1,['off'],'on',{c:2}),A('Remove admin',2,['active'],'removed')],top:[{l:'Create administrator',t:2,ask:[{k:'n',l:'Username'},{k:'r',l:'Role',sel:Object.keys(R)}],do:function(r,v){DB.r.adm.push([v.n,v.r,'off','active'])},m:function(r,v){return 'Created administrator '+v.n+' as '+v.r}}]},
 {id:'ses',t:'Active sessions',c:['Session','IP','Started','Status'],s:3,r:[['Chrome on Linux','196.2.x.x','Today 05:20','active'],['Safari on iPhone','41.80.x.x','Today 04:02','active'],['Firefox on Windows','102.5.x.x','Yesterday','active']],a:[A('Revoke session',1,['active'],'revoked')]},
 {id:'log',t:'Login history',c:['Time','Admin','IP','Result'],s:3,r:[['05:20','admin.eldoret','196.2.x.x','success'],['03:11','support.1','45.9.x.x','failed'],['03:10','support.1','45.9.x.x','failed'],['02:40','sec.ops','41.80.x.x','suspicious']]},
 {id:'alr',t:'Security alerts',c:['Alert','Severity','Status'],s:2,r:[['Repeated failed logins on support.1','High','new'],['Login from new country for sec.ops','Medium','new']],a:[A('Acknowledge',1,['new'],'acknowledged'),A('Resolve',1,['new','acknowledged'],'resolved')]}]},
{k:'fraud',t:'Fraud and abuse center',m:'fraud',b:[{id:'frd',t:'Cases',n:'Flag, investigate, restrict, resolve, audit.',c:['Case','Pattern','Subject','Status'],s:3,r:[['F-90','Multiple accounts','5 linked wallets','flagged'],['F-89','Duplicate mining','Amina Otieno','investigating'],['F-88','Abnormal withdrawal','Felix Kiprop','investigating'],['F-87','Bot behavior','Campaign S-7742','flagged'],['F-86','Account takeover','Hassan Omondi','restricted']],a:[A('Investigate',1,['flagged'],'investigating'),A('Restrict',1,['investigating'],'restricted'),A('Resolve',1,['investigating','restricted'],'resolved')]}]},
{k:'emergency',t:'Emergency control center',m:'emergency',b:[{id:'sw',t:'Emergency switches',n:'Each switch needs dual authorization. Switch role to approve as a second admin.',c:['Control','Scope','Status'],s:2,r:[['Maintenance mode','Network','normal'],['Disable selected API operations','Network','normal'],['Restrict RPC access','Network','normal'],['Pause marketplace','Marketplace','normal'],['Pause purchases','Marketplace','normal'],['Pause withdrawals','Wallet','normal'],['Require additional verification','Wallet','normal'],['Pause mining','Mining','normal'],['Disable reward distribution','Mining','normal'],['Pause bridge','Bridge','normal'],['Pause contracts','Smart contracts','normal']],a:[A('Pause',2,['normal'],'paused'),A('Resume',2,['paused'],'normal')]}]},
{k:'keys',t:'Secrets and keys',m:'keys',b:[{id:'key',t:'Key inventory',n:'Private keys are never shown here. Signing happens in secure signing infrastructure.',c:['Key','Type','Last rotated','Status'],s:3,r:[['Validator signing key','Validator','90 d ago','active'],['Treasury key','Multisig','45 d ago','active'],['Deployment key','Deploy','210 d ago','rotation due'],['Contract admin key','Multisig','120 d ago','active'],['Bridge key','Multisig','60 d ago','active'],['Relayer key','Relayer','75 d ago','active'],['Database credentials','Secret','30 d ago','active'],['Vault policies','Policy','14 d ago','active']],a:[A('Schedule rotation',3,['active','rotation due'],'rotation scheduled')]}]}]],
['Governance and audit',[
{k:'gov',t:'Governance',m:'gov',b:[
 {id:'prop',t:'Proposals',n:'Admins run the process. Results are calculated from votes, and admins cannot pass or reject a proposal.',c:['Proposal','Category','#Yes (%)','#No (%)','Status'],s:4,r:[['Reduce marketplace fee to 1%','Parameter change',61,22,'voting'],['Open conversion window monthly','Economic change',48,35,'voting'],['Raise minimum validator stake','Validator policy',80,12,'passed'],['Fund education grants','Treasury allocation',0,0,'draft']],a:[A('Open voting',1,['draft'],'voting'),A('Close voting',1,['voting'],null,{do:function(r){r[4]=r[2]>=DB.r.govp[2][1]&&r[2]+r[3]>=DB.r.govp[1][1]?'passed':'rejected'}})],top:[{l:'New proposal',t:1,ask:[{k:'t',l:'Title'},{k:'c',l:'Category',sel:CAT}],do:function(r,v){DB.r.prop.push([v.t,v.c,0,0,'draft'])},m:function(r,v){return 'Created proposal: '+v.t}}]},
 {id:'govp',t:'Voting settings',c:['Setting','#Value'],r:[['Voting period (days)',7],['Quorum (%)',33],['Pass threshold (%)',50]],a:[ED(1,2)]}]},
{k:'approvals',t:'Approvals queue',open:1,custom:1},
{k:'audit',t:'Audit log',open:1,custom:1},
{k:'reports',t:'Reports',m:'reports',b:[{id:'rep',t:'Generate a report',c:['Report','Formats','Source'],r:[['User report','CSV, XLSX, PDF, JSON','users'],['Transaction report','CSV, XLSX, PDF, JSON','large'],['MLCNS report','CSV, XLSX, PDF, JSON','dist'],['MLPTS report','CSV, XLSX, PDF, JSON','emit'],['Mining report','CSV, XLSX, PDF, JSON','camps'],['Marketplace report','CSV, XLSX, PDF, JSON','ord'],['Referral report','CSV, XLSX, PDF, JSON','refc'],['Validator report','CSV, XLSX, PDF, JSON','vals'],['Security report','CSV, XLSX, PDF, JSON','alr'],['Treasury report','CSV, XLSX, PDF, JSON','ttx'],['Infrastructure report','CSV, XLSX, PDF, JSON','comps'],['Compliance report','CSV, XLSX, PDF, JSON','kyc'],['Audit report','CSV, XLSX, PDF, JSON','audit']],a:[{l:'Generate',t:1,nr:1,ask:[{k:'f',l:'Format',sel:['CSV','JSON','XLSX','PDF']}],out:function(r,v){var id=r[2],cols,rows;if(id=='audit'){cols=['Time','Role','Action'];rows=DB.log.map(function(l){return [when(l.t),l.who,l.m]})}else{cols=blkOf[id].c.map(function(c){return c.replace('#','')});rows=DB.r[id]}var f=v.f;return {t:r[0]+' ('+f+')',x:f=='JSON'?JSON.stringify(rows.map(function(x){var o={};cols.forEach(function(c,i){o[c]=x[i]});return o}),null,1):f=='CSV'?csv(cols,rows):'XLSX and PDF files are produced by your backend. The data is identical to the CSV preview.'}}}]}]}]],
['Infrastructure',[
{k:'connect',t:'Node and backend connection',m:'infra',custom:1},
{k:'infra',t:'Infrastructure and domains',m:'infra',kp:[['CPU','41%'],['Memory','58%'],['Error rate','0.4%'],['Disk','61%']],b:[
 {id:'comps',t:'Components',c:['Component','Where','#Load','Status'],s:3,r:[['Backend servers','AWS','41%','healthy'],['Frontend deployment','AWS CDN','-','healthy'],['RPC gateway','AWS','35%','healthy'],['REST gateway','AWS','30%','healthy'],['Private validator','DigitalOcean','22%','healthy'],['PostgreSQL','AWS','52%','healthy'],['Redis','AWS','78%','degraded'],['Vault','AWS','9%','healthy'],['Load balancer','AWS','27%','healthy']],a:[A('Restart',1,['healthy','degraded','down'],'healthy')]},
 {id:'dom',t:'Domains and certificates',c:['Domain','Service','TLS expires','Status'],s:3,r:[['mallchain.network','App','in 62 d','valid'],['rpc.mallchain.network','RPC','in 62 d','valid'],['rest.mallchain.network','REST','in 62 d','valid'],['explorer.mallchain.network','Explorer','in 41 d','valid'],['dev.mallchain.network','Developers','in 9 d','expiring']],a:[A('Renew certificate',1,['expiring'],'valid')]}]},
{k:'backup',t:'Backups and recovery',m:'backup',b:[{id:'bak',t:'Backups',n:'A backup that has never been restored successfully is not a verified backup.',c:['Backup','Last run','Last restore test','Status'],s:3,r:[['Database backups','02:00 today','Passed 12 d ago','verified'],['Blockchain snapshots','01:00 today','Passed 30 d ago','verified'],['Configuration backups','Yesterday','Never','unverified'],['Secret recovery procedure','-','Never','unverified']],a:[A('Run backup',1,['verified','unverified','failed'],'unverified',{do:function(r){r[1]=now();r[3]='unverified'}}),A('Test restore',1,['unverified','failed'],'verified',{do:function(r){r[2]='Passed '+now();r[3]='verified'}})]}]},
{k:'devs',t:'Developers',m:'devs',b:[{id:'dev',t:'Developer accounts and API keys',c:['Developer','API key','#Requests/day','Status'],s:3,r:[['Kamau Labs','mck_...9f3a',48000,'active'],['PayBridge','mck_...41bc',210000,'active'],['NewDev Studio','-',0,'pending'],['ScraperBot','mck_...77e0',900000,'suspended']],a:[A('Approve',1,['pending'],'active'),A('Suspend',1,['active'],'suspended'),A('Restore',1,['suspended'],'active'),A('Revoke key',1,['active','suspended'],'revoked')]}]},
{k:'notify',t:'Notifications',m:'notify',b:[{id:'ntf',t:'Announcements',c:['When','Channel','Type','Message','Status'],s:4,r:[['2 d ago','In-app','Mining campaign','Eldoret Marathon promo is live','sent'],['5 d ago','Email','Maintenance','Scheduled node upgrade Sunday 02:00','sent']],top:[{l:'Send announcement',t:1,nr:1,ask:[{k:'ch',l:'Channel',sel:['Push','Email','SMS','In-app']},{k:'ty',l:'Type',sel:['Maintenance','Security alert','Mining campaign','Network upgrade','Governance','Marketplace']},{k:'m',l:'Message'}],do:function(r,v){DB.r.ntf.unshift([now(),v.ch,v.ty,v.m,'sent'])},m:function(r,v){return 'Sent '+v.ty+' announcement by '+v.ch}}]}]}]]
];

var pageOf={},blkOf={},PG={},NAV=[['overview','Overview']];
G.forEach(function(g){g[1].forEach(function(p){PG[p.k]=p;(p.b||[]).forEach(function(b){pageOf[b.id]=p;blkOf[b.id]=b})})});
function seedDB(){var d={r:{},meta:{},q:[],log:seedLog(),n:1};Object.keys(blkOf).forEach(function(i){d.r[i]=JSON.parse(JSON.stringify(blkOf[i].r))});return d}
var DB,ui={tab:'home',aw:{who:'all',tier:'all',q:''},mk:{mode:'select',area:null,st:null}},role='Super Admin';
try{var sv=localStorage.getItem(K);if(sv)DB=JSON.parse(sv)}catch(e){}
if(!DB)DB=seedDB();
Object.keys(blkOf).forEach(function(i){if(!DB.r[i])DB.r[i]=JSON.parse(JSON.stringify(blkOf[i].r))});
function save(){try{localStorage.setItem(K,JSON.stringify(DB))}catch(e){}}
function can(m){var a=R[role];return a=='*'||a.indexOf(m)>-1}
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmt(n){return Number(n).toLocaleString('en-US',{maximumFractionDigits:2})}
function when(t){return new Date(t).toLocaleString([],{dateStyle:'medium',timeStyle:'short'})}
function ago(t){var m=Math.round((Date.now()-t)/6e4);return m<1?'just now':m<60?m+' min ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' d ago'}
function csv(c,r){return [c].concat(r).map(function(x){return x.map(function(v){return '"'+String(v).replace(/"/g,'""')+'"'}).join(',')}).join('\n')}
function badge(s){return '<span class="badge '+(BC[s]||'')+'">'+esc(s)+'</span>'}
function tierOf(a,r){return typeof a.t=='function'?a.t(r):a.t}
function cnt(id,st){var s=blkOf[id].s;return DB.r[id].filter(function(r){return r[s]==st}).length}
var toastT;function toast(m){var t=$('toast');t.textContent=m;t.className='on';clearTimeout(toastT);toastT=setTimeout(function(){t.className=''},3200)}
function modal(h){$('modal').innerHTML=h}
function closeM(){$('modal').innerHTML=''}
function showText(t,x){modal('<div class="ov"><div class="mod"><h3>'+esc(t)+'</h3><textarea readonly rows="12" style="width:100%;font-family:IBM Plex Mono,monospace;font-size:12px">'+esc(x)+'</textarea><div class="mb"><button class="b gold" id="mc">Close</button></div></div></div>');$('mc').onclick=closeM}
function ask(t,fields,ok,btn){
  modal('<div class="ov"><form class="mod" novalidate><h3>'+t+'</h3>'+fields.map(function(f){return '<label>'+f.l+(f.sel?'<select name="'+f.k+'">'+f.sel.map(function(o){return '<option>'+esc(o)+'</option>'}).join('')+'</select>':'<input name="'+f.k+'" type="'+(f.pw?'password':f.num?'number':'text')+'" step="any" placeholder="'+(f.ph||'')+'" autocomplete="off">')+'</label>'}).join('')+'<p class="err" id="merr"></p><div class="mb"><button type="button" class="b" id="mc">Cancel</button><button class="b gold">'+(btn||'Confirm')+'</button></div></form></div>');
  var f=$('modal').querySelector('form');$('mc').onclick=closeM;var i=f.querySelector('input,select');if(i)i.focus();
  f.onsubmit=function(e){e.preventDefault();var v={},bad=0;fields.forEach(function(q){v[q.k]=f.elements[q.k].value.trim();if(!v[q.k]||(q.num&&isNaN(+v[q.k])))bad=1});if(bad){$('merr').textContent='Fill in every field with a valid value.';return}closeM();ok(v)};
}
var REASON={k:'reason',l:'Reason (saved to the audit log)',ph:'Why are you doing this?'};

function exec(q){
  var b=blkOf[q.bid],a=(q.top?b.top:b.a)[q.ai],row=q.top?null:DB.r[q.bid][q.ri],bf=row?row.slice():null,err,o;
  if(a.out)o=a.out(row,q.v);else if(a.do)err=a.do(row,q.v);else row[a.c==null?b.s:a.c]=a.to;
  if(err)return {err:err};
  if(a.ed&&b.ver!=null)row[b.ver]=(+row[b.ver]||1)+1;
  var d='';if(bf)row.forEach(function(x,i){if(x!==bf[i])d+=' ('+b.c[i].replace('#','')+': '+bf[i]+' to '+x+')'});
  var m=a.m?a.m(row,q.v):b.t+': '+(row?row[0]+', ':'')+a.l+d;
  if(q.v&&q.v.reason)m+='. Reason: '+q.v.reason;
  DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:q.by,m:m,tier:q.t,au:q.ok.length>1?q.ok.join(' + '):'Single admin'});DB.log=DB.log.slice(0,300);touch('act');
  return {m:m,o:o};
}
function finish(r){save();render();toast(r.m.length>90?r.m.slice(0,88)+'...':r.m);if(r.o)showText(r.o.t,r.o.x);if(TEMP){showText('Temporary password for '+TEMP.u,'Give this to '+TEMP.u+' through a secure channel. It is shown only once.\n\n'+TEMP.p+'\n\nThey must set a new password at their next sign-in.');TEMP=null}}
function run(bid,ri,ai,top,pre){
  var b=blkOf[bid],p=pageOf[bid],a=(top?b.top:b.a)[ai],row=top?null:DB.r[bid][ri],t=tierOf(a,row);
  if(t==4){toast('Protocol-controlled. This cannot be done from the admin panel.');return}
  if(!can(p.m)){toast('Your role cannot do this');return}
  var f=(a.ask||[]).filter(function(x){return !(pre&&x.k in pre)}).map(function(x){return typeof x.sel=='function'?{k:x.k,l:x.l,sel:x.sel()}:x}).concat(a.nr?[]:[REASON]);if(a.su)f.push({k:'code',l:'2FA code from your authenticator',ph:'6 digits'});if(t>1)f.push({k:'ok',l:'Type CONFIRM to authorise',ph:'CONFIRM'});
  var go=function(v){if(pre)for(var pk in pre)v[pk]=pre[pk];
    if(t>1&&v.ok!='CONFIRM'){toast('Type CONFIRM to authorise');return}delete v.ok;if(a.su&&!live()){if(!stepOK(v.code)){toast('That 2FA code is not valid');return}delete v.code}
    var q={bid:bid,ri:ri,ai:ai,top:top,v:v,by:role,t:t,ok:[role],need:t==2?2:3};if(live()){liveRun(q,a,row);return}
    if(t==1){var r=exec(q);if(r.err){toast(r.err);return}finish(r);return}
    q.time=Date.now();q.id='Q'+(DB.n++);q.d=b.t+': '+(row?row[0]+', ':'')+a.l;q.st='pending';DB.q.unshift(q);
    DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Requested approval: '+q.d+'. Reason: '+(v.reason||'-'),tier:t,au:'Awaiting '+(q.need-1)+' more'});
    save();render();toast('Sent for approval. It needs '+q.need+' admins in total. Switch role to approve.');
  };
  if(!f.length)go({});else ask(a.l+(row?': '+esc(row[0]):''),f,go,t>1?'Request approval':'Confirm');
}
function eligible(q){return role!='Auditor'&&role!=q.by&&q.ok.indexOf(role)<0&&(q.t==3||pageOf[q.bid].m=='adminwatch'?SIGN.indexOf(role)>-1:(role=='Super Admin'||can(pageOf[q.bid].m)))}
function decide(id,yes){if(live()){api('POST','/api/admin/approvals/'+id+'/'+(yes?'approve':'reject'),{}).then(function(){toast(yes?'Approved':'Request closed');syncPage('approvals')}).catch(function(e){toast(e.message)});return}
  var q=DB.q.filter(function(x){return x.id==id})[0];if(!q||q.st!='pending')return;
  if(!yes){if(!eligible(q)&&role!=q.by){toast('Your role cannot decide this');return}q.st='rejected';DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:(role==q.by?'Cancelled':'Rejected')+': '+q.d,tier:q.t,au:'-'});save();render();toast('Request closed');return}
  if(!eligible(q)){toast(q.t==3?'Only designated signers can approve this':'You cannot approve this request');return}
  q.ok.push(role);
  if(q.ok.length>=q.need){var r=exec(q);if(r.err){q.st='failed';DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Could not execute '+q.d+': '+r.err,tier:q.t,au:'-'});save();render();toast(r.err);return}q.st='executed';finish(r)}
  else{save();render();toast('Approved. '+q.ok.length+' of '+q.need+' approvals')}
}

/* VIEWS */
function btn(a,b,ri,ai,top,m){var t=tierOf(a,top?null:DB.r[b.id][ri]);return '<button class="b'+(t==4?' prot':'')+'" data-a="act" data-b="'+b.id+'" data-r="'+ri+'" data-i="'+ai+'" data-top="'+(top?1:0)+'"'+(t!=4&&!can(m)?' disabled title="Your role cannot do this"':'')+'>'+esc(a.l)+(t>1?'<sup title="'+(t==4?'Protocol-controlled':t==3?'Multisig':'Two admins')+'">'+(t==4?'P':t)+'</sup>':'')+'</button>'}
function block(p,b){
  var rows=DB.r[b.id],h='<h2>'+esc(b.t)+'</h2>'+(b.n?'<p class="muted">'+esc(b.n)+'</p>':'');
  if(b.top)h+='<div class="tools">'+b.top.map(function(a,i){return btn(a,b,'',i,1,p.m)}).join('')+'</div>';
  var hd=b.c.map(function(c){return '<th'+(c.charAt(0)=='#'?' class="n"':'')+'>'+esc(c.replace('#',''))+'</th>'}).join('')+(b.a?'<th></th>':'');
  var tr=rows.map(function(r,ri){
    var cs=r.map(function(v,i){var bd=i==b.s||(b.bd||[]).indexOf(i)>-1;return '<td'+(b.c[i].charAt(0)=='#'?' class="n"':'')+'>'+(bd?badge(v):typeof v=='number'?fmt(v):i==0?'<b>'+esc(v)+'</b>':esc(v))+'</td>'}).join('');
    var ac='';if(b.a)ac='<td class="act">'+(b.detail?'<button class="b" data-a="awd" data-r="'+ri+'">Details</button>':'')+(VW[b.id]?'<button class="b" data-a="view" data-b="'+b.id+'" data-r="'+ri+'">View</button>':'')+b.a.map(function(a,i){var c=a.c==null?b.s:a.c;return !a.from||a.from.indexOf(r[c==null?-1:c])>-1?btn(a,b,ri,i,0,p.m):''}).join('')+'</td>';
    return '<tr>'+cs+ac+'</tr>'}).join('');
  return h+'<div class="tw"><table><thead><tr>'+hd+'</tr></thead><tbody>'+(tr||'<tr><td class="empty" colspan="9">Nothing here.</td></tr>')+'</tbody></table></div>';
}
var LEG='<p class="leg">Approval tiers on buttons: no mark means one admin. <sup>2</sup> two admins, <sup>3</sup> multisig, <sup>P</sup> protocol-controlled and not possible from this panel.</p>';
function generic(p){
  var kp=p.kp?'<div class="kpis">'+p.kp.map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b>'+x[1]+'</b></div>'}).join('')+'</div>':'';
  return LEG+kp+p.b.map(function(b){return block(p,b)}).join('');
}
function pend(){return DB.q.filter(function(q){return q.st=='pending'&&qvis(q)})}
function overview(){
  var u=DB.r.users,k=[['Users',u.length],['Active users',cnt('users','active')],['Block height','<span id="bh">1,284,301</span>'],['Active validators',cnt('vals','active')+' of '+DB.r.vals.length],['Approvals waiting',pend().length],['Open fraud cases',cnt('frd','flagged')+cnt('frd','investigating')],['MLPTS left this month',fmt(DB.r.emit[2][1])],['Components not healthy',DB.r.comps.length-cnt('comps','healthy')]];
  var at=[['Approvals waiting for another admin',pend().length,'approvals'],['KYC submissions',cnt('kyc','pending'),'kyc'],['Products to review',cnt('prod','pending'),'market'],['Withdrawals pending',cnt('wd','pending'),'money'],['Conversions pending',cnt('conv','pending'),'mlpts'],['Disputes needing action',cnt('dsp','new')+cnt('dsp','escalated'),'disputes'],['Security alerts',cnt('alr','new'),'security']];
  return '<div class="kpis">'+k.map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b>'+x[1]+'</b></div>'}).join('')+'</div>'
  +'<div class="two"><div class="card"><h3 style="margin-top:0">Needs attention</h3><div class="list">'+at.map(function(x){return '<div><span>'+x[0]+'</span><span><b class="mono">'+x[1]+'</b> <button class="b" data-a="nav" data-id="'+x[2]+'">Open</button></span></div>'}).join('')+'</div></div>'
  +'<div class="card"><h3 style="margin-top:0">How risky actions work</h3><div class="list"><div><span>Read-only</span><span class="muted">Anyone can view</span></div><div><span>Admin approval</span><span class="muted">One admin with a reason</span></div><div><span>Two admins</span><span class="muted">A second admin must approve</span></div><div><span>Multisig</span><span class="muted">Three designated signers</span></div><div><span>Protocol-controlled</span><span class="muted">Not possible from here</span></div></div></div></div>'
  +'<h2>Recent activity</h2><div class="card list">'+DB.log.slice(0,6).map(function(l){return '<div><span>'+esc(l.m)+'</span><span class="muted">'+esc(l.who)+', '+ago(l.t)+'</span></div>'}).join('')+'</div>';
}
function approvals(){
  var rows=DB.q.filter(qvis).slice(0,30).map(function(q){var el=q.st=='pending'&&(q.can!=null?q.can:eligible(q));return '<tr><td><b>'+esc(q.d)+'</b><br><span class="muted">'+esc(q.id)+', '+ago(q.time||Date.now())+'</span></td><td>'+(q.t==3?'Multisig':'Two admins')+'</td><td>'+esc(q.by)+'</td><td class="n">'+q.ok.length+' of '+q.need+'</td><td>'+esc(q.v&&q.v.reason||'')+'</td><td>'+badge(q.st)+'</td><td class="act">'+(q.st=='pending'?'<button class="b grn" data-a="qa" data-id="'+q.id+'"'+(el?'':' disabled title="Switch to another eligible role to approve"')+'>Approve</button><button class="b red" data-a="qr" data-id="'+q.id+'">'+(role==q.by?'Cancel':'Reject')+'</button>':'')+'</td></tr>'}).join('');
  return '<p class="muted">Two-admin actions need one more approver. Multisig actions need two more from the designated signers: '+SIGN.join(', ')+'. You cannot approve your own request, and Auditors cannot approve.</p><div class="tw"><table><thead><tr><th>Request</th><th>Tier</th><th>Requested by</th><th class="n">Approvals</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>'+(rows||'<tr><td class="empty" colspan="7">No requests yet. Try pausing the marketplace in the Emergency control center.</td></tr>')+'</tbody></table></div>';
}
function audit(){
  return '<p class="muted">Append-only. Every privileged action records who did it, what changed (previous and new values), the reason, and who authorized it.</p><div class="tools"><button class="b gold" data-a="csvlog">Export as CSV</button></div><div class="tw"><table><thead><tr><th>Time</th><th>Role</th><th>Action</th><th>Tier</th><th>Authorization</th></tr></thead><tbody>'+ALOG().map(function(l){return '<tr><td>'+when(l.t)+'</td><td>'+esc(l.who)+'</td><td>'+esc(l.m)+'</td><td>'+(l.tier||'-')+'</td><td>'+esc(l.au||'-')+'</td></tr>'}).join('')+'</tbody></table></div>';
}
function nav(){
  var pc=pend().length,h='<div class="logo"><i></i>Mallchain Control</div><button class="nv" data-a="nav" data-id="home"'+(ui.tab=='home'?' aria-current="page"':'')+'><span>My workspace</span></button>'+(role=='Super Admin'||role=='Auditor'?'<button class="nv" data-a="nav" data-id="overview"'+(ui.tab=='overview'?' aria-current="page"':'')+'><span>Platform overview</span></button>':'');
  var bd={approvals:pc,kyc:cnt('kyc','pending'),prod:0};
  G.forEach(function(g){var ps=g[1].filter(see);if(!ps.length)return;h+='<div class="gh">'+g[0]+'</div>'+ps.map(function(p){var n=p.k=='watch'?watchFlags().length:p.k=='approvals'?pc:p.k=='kyc'?bd.kyc:p.k=='lock'&&isLocked()?'ON':0;return '<button class="nv" data-a="nav" data-id="'+p.k+'"'+(ui.tab==p.k?' aria-current="page"':'')+'><span>'+p.t+'</span>'+(n?'<em>'+n+'</em>':'')+'</button>'}).join('')});
  $('side').innerHTML=h;
}
function render(){
  if(ui.tab=='overview'&&role!='Super Admin'&&role!='Auditor')ui.tab='home';nav();var p=PG[ui.tab];$('title').textContent=p?p.t:(TITLES[ui.tab]||'Overview');
  var ban=DB.r.sw.filter(function(r){return r[2]=='paused'}).map(function(r){return r[0]});
  $('view').innerHTML=(isLocked()?'<div class="banner lock">SYSTEM LOCKED: the platform is down for every user until an admin deactivates the lock.</div>':'')+(ban.length?'<div class="banner">Emergency controls active: '+esc(ban.join(', '))+'</div>':'')+(p&&!see(p)?'<p class="muted">You do not have access to this area. Your role is limited to its own tools.</p>':CUSTOM[ui.tab]?CUSTOM[ui.tab]():generic(p));
}

/* ===== views: monitoring, viewer, preview, broadcast, lock, connection ===== */
function charts(){return MS.map(function(m){var a=MON[m[0]],last=a[a.length-1],bad=m[3]>0&&last>m[3],col=bad?'var(--bad)':'var(--gold)',
  y=function(v){return (70-(v-m[4])/(m[5]-m[4])*70).toFixed(1)},pts=a.map(function(v,i){return (i/(a.length-1||1)*300).toFixed(1)+','+y(v)}).join(' ');
  return '<div class="kpi"><small>'+m[1]+'</small><b style="color:'+(bad?'var(--bad)':'var(--text)')+'">'+fmt(last)+(m[2]?' '+m[2]:'')+'</b><svg viewBox="0 0 300 70" width="100%" height="70" preserveAspectRatio="none" role="img" aria-label="'+m[1]+' over the last minute"><polyline points="0,70 '+pts+' 300,70" fill="'+col+'" fill-opacity=".12" stroke="none"/>'+(m[3]>0?'<line x1="0" x2="300" y1="'+y(m[3])+'" y2="'+y(m[3])+'" stroke="var(--muted)" stroke-dasharray="4 4"/>':'')+'<polyline points="'+pts+'" fill="none" stroke="'+col+'" stroke-width="2"/></svg>'+(m[3]>0?'<small>Alert above '+m[3]+(m[2]||'')+'</small>':'')+'</div>'}).join('')}
function monitorV(){return '<p class="muted">'+(live()?'Live data from your node and backend, refreshed every 3 seconds.':'Demo data. Connect your node and backend to see real values.')+' Dashed lines mark alert thresholds.</p><div class="kpis" id="mon" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">'+charts()+'</div>'}

function X(s){return 'data:image/svg+xml;utf8,'+encodeURIComponent(s)}
function art(k,t){var g='#F6B21B',h='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 260"><rect width="400" height="260" rx="14" fill="#1B2434"/>',tx=function(x,y,s,z,c){return '<text x="'+x+'" y="'+y+'" fill="'+(c||'#EAEDF3')+'" font-size="'+z+'" font-family="sans-serif">'+esc(s)+'</text>'},i;
  if(k=='idf')h+='<rect x="20" y="20" width="360" height="220" rx="10" fill="#26324A"/><rect x="36" y="64" width="90" height="110" rx="6" fill="#3a4a6b"/><circle cx="81" cy="104" r="22" fill="#8d97a9"/><rect x="51" y="134" width="60" height="30" rx="14" fill="#8d97a9"/>'+tx(140,80,'SAMPLE ID CARD',14,g)+tx(140,112,t,16)+'<rect x="140" y="130" width="200" height="8" rx="4" fill="#3a4a6b"/><rect x="140" y="150" width="150" height="8" rx="4" fill="#3a4a6b"/><rect x="140" y="170" width="170" height="8" rx="4" fill="#3a4a6b"/>';
  else if(k=='idb'){h+='<rect x="20" y="20" width="360" height="220" rx="10" fill="#26324A"/>'+tx(40,56,'SAMPLE ID CARD, BACK',14,g)+'<rect x="40" y="74" width="320" height="8" rx="4" fill="#3a4a6b"/><rect x="40" y="94" width="260" height="8" rx="4" fill="#3a4a6b"/>';for(i=0;i<40;i++)h+='<rect x="'+(40+i*8)+'" y="170" width="'+(i%3?3:5)+'" height="50" fill="#8d97a9"/>'}
  else if(k=='self')h+='<circle cx="200" cy="105" r="48" fill="#8d97a9"/><path d="M90 250c0-60 50-90 110-90s110 30 110 90z" fill="#8d97a9"/>'+tx(16,28,'SAMPLE SELFIE: '+t,13,g);
  else if(k=='prod')h+='<rect x="120" y="70" width="160" height="120" rx="8" fill="#3a4a6b" stroke="'+g+'"/><path d="M120 70l40-30h80l40 30" fill="none" stroke="'+g+'"/>'+tx(16,236,t,15);
  else if(k=='proof')h+='<rect x="130" y="14" width="140" height="232" rx="16" fill="#26324A" stroke="#3a4a6b"/><rect x="144" y="40" width="112" height="90" rx="6" fill="#3a4a6b"/>'+tx(146,156,'1,204 likes',12)+tx(146,176,'88 shares',12)+tx(146,226,t,11,g);
  else{h+='<rect x="110" y="20" width="180" height="220" rx="6" fill="#EAEDF3"/>';for(i=0;i<8;i++)h+='<rect x="128" y="'+(50+i*20)+'" width="144" height="6" rx="3" fill="#8d97a9"/>';h+=tx(16,252,t,12,g)}
  return X(h+'</svg>')}
var VW={
kyc:function(r){return {facts:[['Applicant',r[0]],['Level',r[1]],['Documents',r[2]],['Status',r[3]],['Face match','94% (sample)'],['Document check','Readable and not expired (sample)']],items:[{l:'ID front',s:art('idf',r[0])},{l:'ID back',s:art('idb',r[0])},{l:'Selfie',s:art('self',r[0])}]}},
prod:function(r){return {facts:[['Product',r[0]],['Seller',r[1]],['Category',r[2]],['Status',r[3]]],items:[{l:'Main photo',s:art('prod',r[0])},{l:'Close-up',s:art('prod',r[0]+' (detail)')}]}},
subs:function(r){return {facts:[['Submission',r[0]],['Campaign',r[1]],['Flag',r[2]],['Status',r[3]]],items:[{l:'Submitted proof',s:art('proof',r[0])},{l:'Reference post',s:art('proof',r[1])}]}},
cre:function(r){return {facts:[['Creator',r[0]],['Content',r[1]],['Status',r[3]]],items:[{l:'Portfolio sample',s:art('prod',r[0])}]}},
edoc:function(r){return {facts:[['Document',r[0]],['Uploader',r[1]],['Category',r[2]],['Status',r[3]]],items:[{l:'Page 1 preview',s:art('doc',r[0])}]}},
camps:function(r){var m=DB.meta[r[0]]||{};return {facts:[['Task',r[0]],['Platform',r[1]],['Action',r[2]],['Reward',fmt(r[3])+' MLPTS'],['Budget',fmt(r[4])+' MLPTS'],['Content link',m.link||'-'],['Participant limit',m.max||'-'],['Eligibility',m.el||'-']],items:[{l:'Task card',s:art('proof',r[0])}]}}};
var VS=null;
function openV(bid,ri){var b=blkOf[bid],r=DB.r[bid][ri],p=pageOf[bid];
  if(!(can(p.m)||role=='Auditor')){toast('Your role cannot open this');return}
  DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Opened '+b.t+' files for '+r[0],tier:0,au:'Read access'});save();
  var go=function(d){VS={bid:bid,ri:ri,facts:d.facts,items:d.items,i:0,z:1,rot:0,cmp:0};drawV()};
  if(live())api('GET','/api/admin/blocks/'+bid+'/'+encodeURIComponent(r[0])+'/attachments').then(function(d){go({facts:d.facts||[],items:(d.items||[]).map(function(x){return {l:x.label,s:x.url}})})}).catch(function(e){toast('Could not load files: '+e.message)});
  else go(VW[bid](r))}
function drawV(){var v=VS,b=blkOf[v.bid],p=pageOf[v.bid],r=DB.r[v.bid][v.ri],it=v.items,
  img=function(x){return '<div class="vimg"><img alt="'+esc(x.l)+'" src="'+esc(x.s)+'" style="transform:scale('+v.z+') rotate('+v.rot+'deg)"></div>'},
  main=v.cmp&&it.length>1?'<div class="vcmp">'+img(it[0])+img(it[it.length-1])+'</div>':img(it[v.i]),
  acts=(b.a||[]).map(function(a,i){var c=a.c==null?b.s:a.c;return !a.from||a.from.indexOf(r[c==null?-1:c])>-1?btn(a,b,v.ri,i,0,p.m):''}).join('');
  modal('<div class="ov"><div class="mod vw"><h3>'+esc(r[0])+'</h3><div class="tools"><button class="b" data-a="vz" data-d="0.25">Zoom in</button><button class="b" data-a="vz" data-d="-0.25">Zoom out</button><button class="b" data-a="vr">Rotate</button>'+(it.length>1?'<button class="b" data-a="vc">'+(v.cmp?'Single view':'Compare first and last')+'</button>':'')+'</div>'+main+'<div class="tools">'+it.map(function(x,i){return '<button class="b'+(i==v.i&&!v.cmp?' gold':'')+'" data-a="vsel" data-i="'+i+'">'+esc(x.l)+'</button>'}).join('')+'</div><dl class="kv">'+v.facts.map(function(f){return '<dt>'+esc(f[0])+'</dt><dd>'+esc(f[1])+'</dd>'}).join('')+'</dl><div class="mb" style="justify-content:space-between"><span>'+acts+'</span><button class="b" data-a="vx">Close</button></div></div></div>')}

function isLocked(){return !!DB.r.lockst&&DB.r.lockst[0][2]=='locked'}
function liveBanner(){return DB.r.bann.filter(function(r){return r[5]=='live'})[0]}
function bannerHTML(r){return '<div class="bn '+r[2]+'"><b>'+esc(r[0])+'.</b> '+esc(r[1])+'</div>'}
function previewV(){var bn=liveBanner(),tasks=DB.r.camps.filter(function(r){return r[6]=='active'}),inner;
  if(isLocked())inner='<div class="lockscr"><h2>Mallchain is temporarily offline</h2><p class="muted">We are carrying out urgent maintenance. Your funds and wallet are safe. Please check back soon.</p></div>';
  else inner=(bn?bannerHTML(bn):'')+'<h3 style="margin-top:0">Earn Mallpoints</h3>'+(tasks.map(function(r){return '<div class="task"><div><b>'+esc(r[0])+'</b><br><span class="muted">'+esc(r[1])+', '+esc(r[2])+'</span></div><div class="mono">'+fmt(r[3])+' MLPTS</div></div>'}).join('')||'<p class="muted">No tasks are live right now.</p>');
  return '<p class="muted">This is what users see right now. Tasks you publish, banners you broadcast and the system lock show up here the moment you save them.</p><div class="phone"><div class="pbar"><i></i>Mallchain</div><div class="pbody">'+inner+'</div></div>'}
function broadcastV(){var bn=liveBanner();return '<p class="muted">A banner appears at the top of the app for everyone in the audience as soon as you publish. Only one banner is live at a time.</p><h2 style="margin-top:0">Live now</h2>'+(bn?bannerHTML(bn):'<div class="card muted">No banner is live.</div>')+block(PG.broadcast,blkOf.bann)}
function lockV(){var r=DB.r.lockst[0],on=r[2]=='locked';return '<div class="card" style="border-color:'+(on?'var(--bad)':'var(--line)')+';margin-bottom:6px"><h3 style="margin-top:0">'+(on?'The system is locked':'The system is running')+'</h3><p class="muted" style="margin:0">'+(on?'Since '+esc(r[3])+' by '+esc(r[4])+'. Every user sees a maintenance screen and the API refuses requests until you deactivate the lock.':'Activating the lock takes the whole platform offline for every user. This console stays available so you can deactivate it.')+'</p></div>'+block(PG.lock,blkOf.lockst)+'<p class="muted">Activating and deactivating each need a reason and a fresh 2FA code, and both are written to the audit log.</p>'}
var CONTRACT='Auth\nPOST /api/admin/auth/login   {username,password}      -> {challengeId}\nPOST /api/admin/auth/verify  {challengeId,code}       -> {token,user:{name,role}}\nPOST /api/admin/auth/logout\n\nData (one "block" per table; rows are arrays in the same column order)\nGET  /api/admin/blocks/{id}                   -> {rows:[[...]]}\nPOST /api/admin/blocks/{id}/actions           {key,action,top,tier,values:{reason,...}} -> {message} or {pending:true}\nGET  /api/admin/blocks/{id}/{key}/attachments -> {facts:[[k,v]],items:[{label,url}]}\nGET  /api/admin/approvals                     -> {items:[{id,d,t,by,ok:[],need,st,can,v:{reason}}]}\nPOST /api/admin/approvals/{id}/approve | /reject\nGET  /api/admin/audit?limit=200               -> {items:[{t,who,m,tier,au}]}\nGET  /api/admin/metrics                       -> {failed,cpu,mem,disk,redis,db,err}\nGET  /api/admin/health\n\nPublic app (poll every 15 s)\nGET  /api/public/status -> {locked,reason,banner,tasks}\n\nChain (read directly from your node)\nRPC  /status  /net_info\nREST /cosmos/base/tendermint/v1beta1/blocks/latest  /cosmos/staking/v1beta1/validators\n\nAdmin activity (Super Admin only): block awho, rows [admin,role,2FA,last seen,actions today,status]. Audit items should include u (the admin username).\n\nPasswords: POST /api/admin/auth/password {current,next}. Hash passwords on the server (Argon2id or bcrypt) and enforce lockout there. Supermarkets: blocks mkar, mkst, mkpk use the same action endpoint.\n\nBlock ids are the id values in this page\'s script (kyc, users, camps, bann, lockst, wd, conv, ...).\nYour server must enforce roles, approval tiers, 2FA and the lock. This page only displays them.';
function connectV(){var f=function(id,l,v,ph){return '<label>'+l+'<input id="'+id+'" value="'+esc(v)+'" placeholder="'+ph+'" autocomplete="off"></label>'};
  return '<p class="muted">Point the console at your own node and backend. Host this page on your own server: a page hosted elsewhere cannot reach them. Your node and backend must allow this page\'s origin (CORS), or serve the console from the same domain.</p><div class="card"><div class="set">'+f('cf-rpc','CometBFT RPC URL',CFG.rpc,'https://rpc.mallchain.network')+f('cf-rest','Cosmos REST URL',CFG.rest,'https://rest.mallchain.network')+f('cf-api','Backend admin API URL',CFG.api,'https://api.mallchain.network')+'<label class="sw"><input type="checkbox" id="cf-live"'+(CFG.live?' checked':'')+'> Use live data and sign in through my backend</label></div><div class="tools" style="margin-top:14px"><button class="b gold" data-a="cfsave">Save</button><button class="b" data-a="cftest">Test connections</button><button class="b" data-a="cfdemo">Back to demo mode</button></div><div id="ctest" class="list"></div></div><h2>Backend contract</h2><div class="card"><pre class="ct">'+esc(CONTRACT)+'</pre></div>'}
function cfRead(){CFG.rpc=$('cf-rpc').value.trim().replace(/\/+$/,'');CFG.rest=$('cf-rest').value.trim().replace(/\/+$/,'');CFG.api=$('cf-api').value.trim().replace(/\/+$/,'');return $('cf-live').checked}
function cfSave(){try{localStorage.setItem('mc_cfg',JSON.stringify(CFG))}catch(e){}}
function testOne(n,u,hd){var t=Date.now();return fetch(u,{headers:hd||{}}).then(function(r){return {n:n,ok:r.ok,m:(r.ok?'Reachable':'HTTP '+r.status)+' in '+(Date.now()-t)+' ms'}}).catch(function(){return {n:n,ok:false,m:'Could not reach it. Check the URL and CORS.'}})}
var VA={
view:function(el){openV(el.dataset.b,+el.dataset.r)},vsel:function(el){VS.i=+el.dataset.i;VS.cmp=0;drawV()},
vz:function(el){VS.z=Math.max(.5,Math.min(3,VS.z+(+el.dataset.d)));drawV()},vr:function(){VS.rot=(VS.rot+90)%360;drawV()},vc:function(){VS.cmp=!VS.cmp;drawV()},vx:function(){closeM()},
cfsave:function(){var lv=cfRead(),ch=lv!=CFG.live;CFG.live=lv;cfSave();toast('Connection saved');if(ch)signOut('Connection mode changed. Sign in again.')},
cftest:function(){cfRead();$('ctest').innerHTML='<div>Testing...</div>';var t=[];if(CFG.rpc)t.push(testOne('RPC',CFG.rpc+'/status'));if(CFG.rest)t.push(testOne('REST',CFG.rest+'/cosmos/base/tendermint/v1beta1/node_info'));if(CFG.api)t.push(testOne('Backend',CFG.api+'/api/admin/health'));
  Promise.all(t).then(function(r){$('ctest').innerHTML=r.map(function(x){return '<div><span>'+x.n+'</span>'+badge(x.ok?'success':'failed')+'<span class="muted">'+esc(x.m)+'</span></div>'}).join('')||'<div>Enter at least one URL first.</div>'})},
cfdemo:function(){CFG.live=false;cfSave();signOut('Switched to demo mode. Sign in again.')}};

/* ===== workspace (landing) and admin activity ===== */
var TITLES={home:'My workspace',overview:'Platform overview'};
var BLURB={'Super Admin':'Full access to every area. Dangerous actions still need approval from other admins.','Blockchain Admin':'Network, nodes, smart contracts, the bridge, protocol upgrades and the testnet.','Validator Admin':'Validator applications, performance and operational privileges.','Treasury Admin':'Treasury transfers, Mallmoney, MLCNS supply and MLPTS emission.','Security Admin':'Admin security, fraud, keys, emergency controls and the system lock.','Marketplace Admin':'Products, sellers, orders, creators, agents, job listings and disputes.','Mining Admin':'Mining campaigns and submissions, badges, referrals and banners.','User Admin':'Accounts, KYC verification and education content.','Governance Admin':'Governance proposals and global configuration.','Developer Admin':'Developer accounts and API keys, contracts and the testnet.','DevOps Admin':'Infrastructure, backups, domains and network health.','Support Admin':'User support, disputes and notifications, plus banners.','Supermarket Admin':'Supermarket areas on the map, the supermarkets in each area, and who handles packing at each one.','Auditor':'Read-only. You can view everything and generate reports.'};
function wc(id,st){return blkOf[id]&&DB.r[id]?cnt(id,st):0}
var WORK=[['KYC submissions to review','kyc',function(){return wc('kyc','pending')}],['Accounts flagged','users',function(){return wc('users','flagged')}],['Products to review','market',function(){return wc('prod','pending')}],['Withdrawals pending','money',function(){return wc('wd','pending')}],['Conversions pending','mlpts',function(){return wc('conv','pending')}],['Validator applications','validators',function(){return wc('vapps','pending')}],['Treasury transfers to approve','treasury',function(){return wc('ttx','proposed')}],['Disputed mining submissions','mining',function(){return wc('subs','disputed')}],['Creator applications','creators',function(){return wc('cre','applied')}],['Agent applications','agents',function(){return wc('agt','pending')}],['Job listings to approve','jobs',function(){return wc('jl','pending')}],['Education documents','edu',function(){return wc('edoc','pending')}],['Disputes needing action','disputes',function(){return wc('dsp','new')+wc('dsp','escalated')}],['Security alerts','security',function(){return wc('alr','new')}],['Fraud cases to triage','fraud',function(){return wc('frd','flagged')}],['Supermarkets without a packer','markets',function(){return (DB.r.mkst||[]).filter(function(x){return x[4]=='open'&&x[3]=='Unassigned'}).length}],['Referral fraud cases','referrals',function(){return wc('refc','new')}],['Developer requests','devs',function(){return wc('dev','pending')}],['Components not healthy','infra',function(){return DB.r.comps?DB.r.comps.length-wc('comps','healthy'):0}],['Backups not verified','backup',function(){return wc('bak','unverified')+wc('bak','failed')}],['Keys due for rotation','keys',function(){return wc('key','rotation due')}]];
function greet(){var h=new Date().getHours();return h<12?'Good morning':h<18?'Good afternoon':'Good evening'}
var AK={
 chain:function(){return [['Nodes healthy',wc('nodes','healthy')+' of '+(DB.r.nodes||[]).length],['Pending bridge ops',wc('bops','pending')]]},
 validators:function(){return [['Active validators',wc('vals','active')],['Jailed',wc('vals','jailed')],['Applications waiting',wc('vapps','pending')]]},
 contracts:function(){return [['Contracts active',wc('ctr','active')],['Paused',wc('ctr','paused')]]},
 bridge:function(){return [['Bridge operations failed',wc('bops','failed')],['On hold',wc('bops','held')]]},
 upgrades:function(){return [['Upgrades in the pipeline',(DB.r.upg||[]).length-wc('upg','deployed')]]},
 treasury:function(){return [['Transfers to approve',wc('ttx','proposed')],['Executed',wc('ttx','executed')]]},
 money:function(){return [['Withdrawals pending',wc('wd','pending')],['Frozen',wc('wd','frozen')]]},
 tokens:function(){return [['Large transfers flagged',wc('large','flagged')]]},
 mlpts:function(){return [['MLPTS left this month',fmt(DB.r.emit?DB.r.emit[2][1]:0)],['Conversions pending',wc('conv','pending')]]},
 security:function(){return [['New security alerts',wc('alr','new')],['Active sessions',wc('ses','active')]]},
 fraud:function(){return [['Cases flagged',wc('frd','flagged')],['Investigating',wc('frd','investigating')]]},
 keys:function(){return [['Keys due for rotation',wc('key','rotation due')]]},
 emergency:function(){return [['Emergency switches on',wc('sw','paused')]]},
 market:function(){return [['Products to review',wc('prod','pending')],['Refund requests',wc('ord','refund requested')]]},
 creators:function(){return [['Creator applications',wc('cre','applied')]]},
 agents:function(){return [['Agent applications',wc('agt','pending')]]},
 disputes:function(){return [['New disputes',wc('dsp','new')],['Escalated',wc('dsp','escalated')]]},
 jobs:function(){return [['Listings to approve',wc('jl','pending')]]},
 mining:function(){return [['Active campaigns',wc('camps','active')],['Disputed submissions',wc('subs','disputed')]]},
 badges:function(){return [['Active badges',wc('bdg','active')]]},
 referrals:function(){return [['Referral fraud cases',wc('refc','new')]]},
 users:function(){return [['Accounts flagged',wc('users','flagged')],['Suspended',wc('users','suspended')]]},
 kyc:function(){return [['KYC submissions waiting',wc('kyc','pending')]]},
 edu:function(){return [['Documents to approve',wc('edoc','pending')]]},
 gov:function(){return [['Proposals open for voting',wc('prop','voting')],['Drafts',wc('prop','draft')]]},
 config:function(){return [['Feature flags off',wc('flg','off')]]},
 devs:function(){return [['Developer requests',wc('dev','pending')]]},
 infra:function(){return [['Components not healthy',DB.r.comps?DB.r.comps.length-wc('comps','healthy'):0]]},
 backup:function(){return [['Backups not verified',wc('bak','unverified')+wc('bak','failed')]]},
 notify:function(){return [['Announcements sent',(DB.r.ntf||[]).length]]},
 markets:function(){var s=(DB.r.mkst||[]).filter(function(x){return x[4]!='removed'});return [['Areas',(DB.r.mkar||[]).filter(function(a){return a[4]!='removed'}).length],['Supermarkets',s.length],['Without a packer',s.filter(function(x){return x[3]=='Unassigned'&&x[4]=='open'}).length],['Packers available',wc('mkpk','available')]]}
};
function homeV(){
  var nm=sess?sess.name:role,full=role=='Super Admin'||role=='Auditor',mine=pend().filter(function(q){return eligible(q)}),
  work=WORK.filter(function(w){return PG[w[1]]&&can(PG[w[1]].m)}).map(function(w){return [w[0],w[1],w[2]()]}).sort(function(a,b){return b[2]-a[2]}),
  sw=DB.r.sw?DB.r.sw.filter(function(r){return r[2]=='paused'}).length:0,bn=liveBanner(),tools=[];
  G.forEach(function(g){g[1].forEach(function(p){if(p.m&&can(p.m)&&!p.only&&see(p))tools.push(p)})});
  var mineLog=DB.log.filter(function(l){return sess?(l.u==nm):l.who==role}).slice(0,5),ak=[];
  if(!full)Object.keys(AK).forEach(function(m){if(can(m))AK[m]().forEach(function(x){ak.push(x)})});
  var k=full?[['Platform',isLocked()?'LOCKED':'Running'],['Live banner',bn?esc(bn[0]):'None'],['Emergency switches on',sw],['Waiting for your approval',mine.length]]:[['Platform',isLocked()?'LOCKED':'Running'],['Waiting for your approval',mine.length]];
  var h='<div class="card"><h3 style="margin:0 0 4px">'+greet()+', '+esc(nm)+'</h3><p class="muted" style="margin:0 0 8px">'+esc(BLURB[role]||'')+'</p><span class="badge g">'+esc(role)+'</span> <span class="badge">'+(live()?'Live mode':'Demo mode')+'</span> <span class="badge g">2FA verified</span> <span class="muted" style="font-size:13px">'+(full?'You can see the whole platform.':'You can see only your own area.')+' You are signed out after 15 minutes of inactivity.</span></div>'
  +'<div class="kpis" style="margin-top:14px">'+k.map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b'+(x[1]=='LOCKED'?' style="color:var(--bad)"':'')+'>'+x[1]+'</b></div>'}).join('')+'</div>';
  if(!full&&ak.length)h+='<h2>Your area at a glance</h2><div class="kpis">'+ak.slice(0,8).map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b>'+x[1]+'</b></div>'}).join('')+'</div>';
  if(role=='Super Admin'&&DB.r.awho){var F=watchFlags();h+='<div class="card" style="margin-top:14px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap"><div><b>Admin activity</b><div class="muted">'+cnt('awho','online')+' admins online, '+cnt('awho','idle')+' idle, '+F.length+' flag'+(F.length==1?'':'s')+' to review.</div></div><button class="b gold" data-a="nav" data-id="watch">Open admin activity monitor</button></div>'}
  h+='<div class="two"><div class="card"><h3 style="margin-top:0">Needs your attention</h3><div class="list">'+(work.length?work.map(function(w){return '<div><span>'+w[0]+'</span><span><b class="mono">'+w[2]+'</b> <button class="b" data-a="nav" data-id="'+w[1]+'">Open</button></span></div>'}).join(''):'<div><span class="muted">'+(full?'Use Platform overview for the whole platform.':'Your role is read-only, so there is nothing to action.')+'</span></div>')+'</div></div>'
  +'<div class="card"><h3 style="margin-top:0">Waiting for your approval</h3><div class="list">'+(mine.length?mine.slice(0,6).map(function(q){return '<div><span><b>'+esc(q.d)+'</b><br><span class="muted">'+esc(q.by)+', '+(q.t==3?'multisig':'two admins')+', '+q.ok.length+' of '+q.need+' approvals</span></span><span><button class="b grn" data-a="qa" data-id="'+q.id+'">Approve</button><button class="b red" data-a="qr" data-id="'+q.id+'">Reject</button></span></div>'}).join(''):'<div><span class="muted">Nothing is waiting for you.</span></div>')+'</div></div></div>'
  +'<h2>Your tools</h2><div class="tools">'+tools.slice(0,24).map(function(p){return '<button class="b" data-a="nav" data-id="'+p.k+'">'+esc(p.t)+'</button>'}).join('')+'</div>'
  +'<h2>Your recent activity</h2><div class="card list">'+(mineLog.length?mineLog.map(function(l){return '<div><span>'+esc(l.m)+'</span><span class="muted">'+ago(l.t)+'</span></div>'}).join(''):'<div><span class="muted">No activity yet today.</span></div>')+'</div>';
  return h;
}
function touch(kind){
  if(live()||!sess||!DB.r.awho)return;
  var r=DB.r.awho.filter(function(x){return x[0]==sess.name})[0];if(!r)return;
  var old=r[5]+'|'+r[3]+'|'+r[4];
  if(kind=='out'){r[5]='offline';r[3]='just now'}
  else if(kind=='in'){r[5]='online';r[3]='now'}
  else if(kind=='act'){r[4]=(+r[4]||0)+1;r[5]='online';r[3]='now'}
  else if(kind=='tick'&&r[5]!='suspended'){var idle=Date.now()-idleAt>5*60000;r[5]=idle?'idle':'online';r[3]=idle?'idle':'now'}
  if(r[5]+'|'+r[3]+'|'+r[4]!=old)save();
}
function seedLog(){
  var n=Date.now(),M=6e4,L=[],i,nm=['Hassan Omondi','Dennis Mwangi','Felix Kiprop','James Achieng','Amina Otieno','Esther Njeri','Irene Mutua','Grace Chebet','Brian Kamau','Cynthia Wanjiku','Kevin Ouma'];
  function add(ago,u,rl,m,t,au){L.push({t:n-ago,u:u,who:rl,m:m,tier:t,au:au||'Single admin'})}
  add(4*M,'security.admin','Security Admin','Security alerts: Login from new country for sec.ops, Acknowledge. Reason: checking with the owner',1);
  add(9*M,'user.admin','User Admin','KYC and verification: Cynthia Wanjiku, Approve. Reason: documents match',1);
  add(12*M,'marketplace.admin','Marketplace Admin','Products: Solar lantern, Approve. Reason: meets listing rules',1);
  add(16*M,'blockchain.admin','Blockchain Admin','Nodes and services: archive-1, Restart. Reason: sync lagging',1);
  add(22*M,'devops.admin','DevOps Admin','Components: Redis, Restart. Reason: memory above 75%',1);
  add(28*M,'mining.admin','Mining Admin','Disputed submissions: S-7741, Send back to reviewers. Reason: reviewers split',1);
  for(i=0;i<11;i++)add(41*M+i*37000,'support.admin','Support Admin','Accounts: '+nm[i]+', Suspend (Status: active to suspended). Reason: bulk cleanup',1);
  add(75*M,'treasury.admin','Treasury Admin','Requested approval: Treasury transfers: T-101, Approve and execute. Reason: Q4 marketing',3,'Awaiting 2 more');
  add(95*M,'governance.admin','Governance Admin','Voting settings: Quorum, Change (Value: 30 to 33). Reason: align with proposal P2',2,'Governance Admin + Super Admin');
  add(130*M,'security.admin','Security Admin','Fraud cases: F-89, Investigate. Reason: duplicate mining pattern',1);
  add(190*M,'super.admin','Super Admin','Signed in as super.admin with 2FA',0,'2FA verified');
  var d=new Date();d.setHours(2,14,0,0);if(+d>n)d.setDate(d.getDate()-1);
  L.push({t:+d,u:'treasury.admin',who:'Treasury Admin',m:'Requested approval: Emergency switches: Pause withdrawals, Pause. Reason: unusual outflows',tier:2,au:'Awaiting 1 more'});
  L.push({t:n-1,u:'',who:'System',m:'Demo data created',tier:0,au:'System'});
  return L.sort(function(a,b){return b.t-a.t});
}
function watchFlags(){
  var F=[],by={},sv={high:0,medium:1};
  DB.log.filter(function(l){return l.who!='System'}).forEach(function(l){var u=l.u||l.who;(by[u]=by[u]||[]).push(l)});
  Object.keys(by).forEach(function(u){
    var a=by[u].map(function(l){return l.t}).sort(function(x,y){return x-y}),best=0,i,j=0;
    for(i=0;i<a.length;i++){while(a[i]-a[j]>10*60000)j++;best=Math.max(best,i-j+1)}
    if(best>=10)F.push({sev:'high',who:u,msg:best+' actions within 10 minutes'});
    var off=by[u].filter(function(l){var h=new Date(l.t).getHours();return (h>=22||h<5)&&l.tier>=2}).length;
    if(off)F.push({sev:'medium',who:u,msg:off+' high-impact action'+(off>1?'s':'')+' between 22:00 and 05:00'});
    var hi=by[u].filter(function(l){return l.tier>=3}).length;if(hi>=2)F.push({sev:'medium',who:u,msg:hi+' multisig-level requests'});
  });
  (DB.r.awho||[]).forEach(function(r){if(r[2]=='off'&&r[5]!='suspended')F.push({sev:'high',who:r[0],msg:'Two-factor authentication is switched off'})});
  var fl={};(DB.r.log||[]).forEach(function(r){if(r[3]=='failed')fl[r[1]]=(fl[r[1]]||0)+1;if(r[3]=='suspicious')F.push({sev:'high',who:r[1],msg:'A sign-in was marked suspicious'})});
  Object.keys(fl).forEach(function(u){if(fl[u]>=2)F.push({sev:'medium',who:u,msg:fl[u]+' failed sign-ins'})});
  return F.sort(function(a,b){return sv[a.sev]-sv[b.sev]});
}
function awFeed(){
  var f=ui.aw,q=f.q.toLowerCase(),rows=DB.log.filter(function(l){var u=l.u||l.who;return (f.who=='all'||u==f.who)&&(f.tier=='all'||String(l.tier||0)==f.tier)&&(!q||(l.m+' '+u+' '+l.who).toLowerCase().indexOf(q)>-1)}).slice(0,100);
  return '<div class="tw"><table><thead><tr><th>Time</th><th>Admin</th><th>Role</th><th>Action</th><th>Tier</th><th>Authorization</th></tr></thead><tbody>'+(rows.map(function(l){return '<tr><td>'+when(l.t)+'</td><td><b>'+esc(l.u||'-')+'</b></td><td>'+esc(l.who)+'</td><td>'+esc(l.m)+'</td><td>'+(l.tier||'-')+'</td><td>'+esc(l.au||'-')+'</td></tr>'}).join('')||'<tr><td class="empty" colspan="6">No activity matches these filters.</td></tr>')+'</tbody></table></div><p class="muted">Showing '+rows.length+' of the latest entries. The full record is in the Audit log.</p>';
}
function watchV(){
  var aw=DB.r.awho,F=watchFlags(),day=Date.now()-864e5,L=DB.log.filter(function(l){return l.who!='System'&&l.t>=day}),
  k=[['Admins',aw.length],['Online now',cnt('awho','online')],['Idle',cnt('awho','idle')],['Actions in 24 h',L.length],['High-impact in 24 h',L.filter(function(l){return l.tier>=2}).length],['Flags to review',F.length]],
  names={};aw.forEach(function(r){names[r[0]]=1});DB.log.forEach(function(l){if(l.u)names[l.u]=1});
  var f=ui.aw,opts='<option value="all">All admins</option>'+Object.keys(names).sort().map(function(n){return '<option'+(f.who==n?' selected':'')+'>'+esc(n)+'</option>'}).join('');
  return '<p class="muted">Only Super Admins can see this page. Opening it is itself recorded. Flags are rule-based: bursts of actions, high-impact actions at night, repeated failed sign-ins and admins without 2FA.</p>'
  +'<div class="kpis">'+k.map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b>'+x[1]+'</b></div>'}).join('')+'</div>'
  +'<h2>Flags to review</h2>'+(F.length?'<div class="card list">'+F.map(function(x){return '<div><span><span class="badge '+(x.sev=='high'?'r':'y')+'">'+x.sev+'</span> <b>'+esc(x.who)+'</b> '+esc(x.msg)+'</span><button class="b" data-a="awf" data-id="'+esc(x.who)+'">Show activity</button></div>'}).join('')+'</div>':'<div class="card muted">Nothing to review right now.</div>')
  +block(PG.watch,blkOf.awho)
  +'<h2>Activity feed</h2><div class="tools"><select data-aw="who" aria-label="Admin">'+opts+'</select><select data-aw="tier" aria-label="Tier">'+['all','0','1','2','3'].map(function(t){return '<option value="'+t+'"'+(f.tier==t?' selected':'')+'>'+(t=='all'?'All tiers':t=='0'?'Sign-ins':'Tier '+t)+'</option>'}).join('')+'</select><input data-aw="q" placeholder="Search actions" value="'+esc(f.q)+'" aria-label="Search actions"></div><div id="awfeed">'+awFeed()+'</div>';
}
function rolesV(){
  var mods=[],seen={},roles=Object.keys(R);G.forEach(function(g){g[1].forEach(function(p){if(p.m&&!seen[p.m]){seen[p.m]=1;mods.push([p.m,p.t])}})});
  return '<p class="muted">What each role can act on. Everyone can view every page except the Super Admin section. Tiers 2, 3 and P in the console apply whatever the role.</p><div class="tw"><table class="mx"><thead><tr><th>Area</th>'+roles.map(function(r){return '<th>'+esc(r)+'</th>'}).join('')+'</tr></thead><tbody>'+mods.map(function(m){return '<tr><td>'+esc(m[1])+'</td>'+roles.map(function(r){return '<td>'+(R[r]=='*'||R[r].indexOf(m[0])>-1?'<span style="color:var(--gold)">&#9679;</span>':'')+'</td>'}).join('')+'</tr>'}).join('')+'</tbody></table></div><p class="muted">Designated multisig signers: '+SIGN.join(', ')+'.</p>';
}
VA.awf=function(el){ui.aw.who=el.dataset.id;ui.aw.tier='all';ui.aw.q='';render()};


/* ===== role scope, passwords, supermarket map ===== */
function see(p){if(p.only)return p.only==role;if(role=='Super Admin'||role=='Auditor')return true;if(p.open)return true;return !!p.m&&can(p.m)}
function qvis(q){return role=='Super Admin'||role=='Auditor'||q.by==role||q.ok.indexOf(role)>-1||!!(pageOf[q.bid]&&can(pageOf[q.bid].m))||(q.t==3&&SIGN.indexOf(role)>-1)}
function ALOG(){return role=='Super Admin'||role=='Auditor'?DB.log:DB.log.filter(function(l){return l.who==role||(sess&&l.u==sess.name)})}
var TEMP=null;
var CK='mc_cred_v1',CR={};try{CR=JSON.parse(localStorage.getItem(CK)||'{}')}catch(e){}
function saveCR(){try{localStorage.setItem(CK,JSON.stringify(CR))}catch(e){}}
function cry(){return (window.crypto&&window.crypto.subtle)?window.crypto:crypto}
function b64(a){var t='';new Uint8Array(a).forEach(function(x){t+=String.fromCharCode(x)});return btoa(t)}
function hashPw(p,salt){var c=cry();return c.subtle.importKey('raw',new TextEncoder().encode(p),'PBKDF2',false,['deriveBits']).then(function(k){return c.subtle.deriveBits({name:'PBKDF2',salt:Uint8Array.from(atob(salt),function(ch){return ch.charCodeAt(0)}),iterations:100000,hash:'SHA-256'},k,256)}).then(b64)}
function newSalt(){var a=new Uint8Array(16);cry().getRandomValues(a);return b64(a)}
function setPw(u,p,must){var sl=newSalt();return hashPw(p,sl).then(function(h){CR[u]={s:sl,h:h,must:!!must,f:0,lock:0};saveCR()})}
function checkPw(u,p){var go=function(){var c=CR[u];if(c.lock>Date.now())return Promise.resolve('locked');return hashPw(p,c.s).then(function(h){if(h===c.h){c.f=0;saveCR();return 'ok'}c.f=(c.f||0)+1;if(c.f>=5){c.lock=Date.now()+15*60000;c.f=0}saveCR();return c.lock>Date.now()?'locked':'bad'})};return CR[u]?go():setPw(u,DEMO.pw,false).then(go)}
function pwPolicy(p,u){if(p.length<12)return 'Use at least 12 characters.';if(!/[a-z]/.test(p)||!/[A-Z]/.test(p))return 'Mix upper and lower case letters.';if(!/\d/.test(p))return 'Add at least one number.';if(!/[^A-Za-z0-9]/.test(p))return 'Add at least one symbol.';var w=String(u||'').split('.')[0];if(w.length>2&&p.toLowerCase().indexOf(w)>-1)return 'Do not include your username in the password.';return ''}
function tmpPw(){var cs='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789',a=new Uint8Array(12),o='Tmp#';cry().getRandomValues(a);a.forEach(function(x){o+=cs.charAt(x%cs.length)});return o+'9a'}
var PWF='<label>New password<input id="pn" type="password" autocomplete="new-password"></label><label>Confirm new password<input id="pf" type="password" autocomplete="new-password"></label><p class="muted" style="font-size:13px;margin:0 0 8px">At least 12 characters with upper and lower case letters, a number and a symbol.</p>';
function pwWindow(){
  if(!sess)return;
  modal('<div class="ov"><form class="mod" id="pwf" novalidate><h3>Change your password</h3><label>Current password<input id="pc" type="password" autocomplete="current-password"></label>'+PWF+'<p class="err" id="pe"></p><div class="mb"><button type="button" class="b" id="mc">Cancel</button><button class="b gold">Change password</button></div></form></div>');
  $('mc').onclick=closeM;$('pc').focus();
  $('pwf').onsubmit=function(e){e.preventDefault();var cur=$('pc').value,nw=$('pn').value,cf=$('pf').value,er=!cur?'Enter your current password.':nw!=cf?'The new passwords do not match.':nw==cur?'Choose a password different from the current one.':pwPolicy(nw,sess.name);
    if(er){$('pe').textContent=er;return}
    if(live()){api('POST','/api/admin/auth/password',{current:cur,next:nw}).then(function(){closeM();toast('Password changed')}).catch(function(x){$('pe').textContent=x.message});return}
    checkPw(sess.name,cur).then(function(r){if(r!='ok'){$('pe').textContent=r=='locked'?'Too many wrong attempts. Try again later.':'Your current password is not correct.';return}
      return setPw(sess.name,nw,false).then(function(){DB.log.unshift({u:sess.name,t:Date.now(),who:role,m:'Changed their own password',tier:0,au:'Current password verified'});save();closeM();toast('Password changed. Use it next time you sign in.')})})}
}
function pwForce(msg){
  var u=LG.u;$('login').innerHTML='<div class="lg"><div class="lgc"><div class="logo"><i></i>Mallchain Control</div><h1 style="font-size:24px;margin-bottom:6px">Set a new password</h1><p class="muted">Your password was reset by a Super Admin. Choose a new one to continue.</p><form id="pwf" novalidate>'+PWF+'<p class="err" id="pe">'+esc(msg||'')+'</p><button class="b gold" style="width:100%">Save and sign in</button></form></div></div>';
  $('pn').focus();$('pwf').onsubmit=function(e){e.preventDefault();var nw=$('pn').value,er=nw!=$('pf').value?'The new passwords do not match.':nw==DEMO.pw?'Choose a different password.':pwPolicy(nw,u);if(er){$('pe').textContent=er;return}
    setPw(u,nw,false).then(function(){signIn({name:u,role:DEMO.users[u],token:'demo'})})}
}

/* map */
var MKW=800,MKH=520;
function mkView(){var a=ui.mk.area&&DB.r.mkar.filter(function(r){return r[0]==ui.mk.area&&r[4]!='removed'})[0];if(a){var c=ll(a[1]);return {lat:c[0],lng:c[1],span:Math.max(a[2]*3.4/111,.02)}}return {lat:-1.9,lng:37.7,span:8.6}}
function unpx(v,x,y){var sp=v.span,spy=sp*MKH/MKW;return [v.lat+spy/2-y/MKH*spy,v.lng-sp/2+x/MKW*sp]}
function mkSvg(){
  var v=mkView(),sp=v.span,spy=sp*MKH/MKW,w0=v.lng-sp/2,n0=v.lat+spy/2,m=ui.mk,pick=m.mode!='select';
  var X=function(g){return (g-w0)/sp*MKW},Y=function(t){return (n0-t)/spy*MKH},st=[5,2,1,.5,.2,.1,.05,.02,.01,.005].filter(function(z){return z<=sp/4})[0]||.005,dp=st>=1?0:st>=.1?1:st>=.01?2:3,h='',g,t;
  for(g=Math.ceil(w0/st)*st;g<w0+sp;g+=st){h+='<line x1="'+X(g).toFixed(1)+'" y1="0" x2="'+X(g).toFixed(1)+'" y2="'+MKH+'" stroke="var(--line)"/><text x="'+(X(g)+4).toFixed(1)+'" y="'+(MKH-6)+'" font-size="10" fill="var(--muted)">'+Math.abs(g).toFixed(dp)+(g<0?'W':'E')+'</text>'}
  for(t=Math.floor(n0/st)*st;t>n0-spy;t-=st){h+='<line x1="0" y1="'+Y(t).toFixed(1)+'" x2="'+MKW+'" y2="'+Y(t).toFixed(1)+'" stroke="var(--line)"/><text x="6" y="'+(Y(t)-4).toFixed(1)+'" font-size="10" fill="var(--muted)">'+Math.abs(t).toFixed(dp)+(t<0?'S':'N')+'</text>'}
  DB.r.mkar.filter(function(a){return a[4]!='removed'}).forEach(function(a){var c=ll(a[1]),cx=X(c[1]),cy=Y(c[0]),r=a[2]/111/sp*MKW,sel=m.area==a[0],on=a[4]=='active';
    h+='<g'+(pick?'':' data-a="mkarea" data-id="'+esc(a[0])+'" style="cursor:pointer"')+'><circle cx="'+cx.toFixed(1)+'" cy="'+cy.toFixed(1)+'" r="'+Math.max(r,3).toFixed(1)+'" fill="'+(on?'rgba(246,178,27,'+(sel?.16:.07)+')':'rgba(141,151,169,.1)')+'" stroke="'+(on?'var(--gold)':'var(--muted)')+'" stroke-width="'+(sel?2.5:1.5)+'" stroke-dasharray="6 4"/><text x="'+(cx+Math.max(r,3)+6).toFixed(1)+'" y="'+(cy+4).toFixed(1)+'" font-size="'+(sel?14:12)+'" font-weight="600" fill="var(--text)" paint-order="stroke" stroke="var(--soft)" stroke-width="3">'+esc(a[0])+'</text></g>'});
  DB.r.mkst.filter(function(x){return x[4]!='removed'}).forEach(function(x){var c=ll(x[2]),cx=X(c[1]),cy=Y(c[0]);if(cx<-10||cx>MKW+10||cy<-10||cy>MKH+10)return;var sel=m.st==x[0],col=x[4]=='closed'?'var(--muted)':x[3]=='Unassigned'?'var(--gold)':'var(--ok)';
    h+='<g'+(pick?'':' data-a="mkst" data-id="'+esc(x[0])+'" style="cursor:pointer"')+'>'+(sel?'<circle cx="'+cx.toFixed(1)+'" cy="'+cy.toFixed(1)+'" r="13" fill="none" stroke="var(--text)" stroke-width="1.5"/>':'')+'<circle cx="'+cx.toFixed(1)+'" cy="'+cy.toFixed(1)+'" r="'+(sel?8:6)+'" fill="'+col+'" stroke="var(--bg)" stroke-width="2"/>'+(sp<1.2||sel?'<text x="'+(cx+11).toFixed(1)+'" y="'+(cy+4).toFixed(1)+'" font-size="11" fill="var(--text)" paint-order="stroke" stroke="var(--soft)" stroke-width="3">'+esc(x[0])+'</text>':'')+'</g>'});
  return '<svg id="mkmap" class="'+(pick?'pick':'')+'" viewBox="0 0 '+MKW+' '+MKH+'" role="img" aria-label="Map of supermarket areas">'+h+'</svg>';
}
function mkIdx(bid,name){var r=DB.r[bid];for(var i=0;i<r.length;i++)if(r[i][0]==name)return i;return -1}
function mkActs(bid,i){var b=blkOf[bid],r=DB.r[bid][i];return b.a.map(function(a,k){return !a.from||a.from.indexOf(r[b.s])>-1?btn(a,b,i,k,0,'markets'):''}).join('')}
function marketsV(){
  var m=ui.mk,can2=can('markets'),ars=DB.r.mkar.filter(function(a){return a[4]!='removed'}),sts=DB.r.mkst.filter(function(x){return x[4]!='removed'}),
  area=m.area&&ars.filter(function(a){return a[0]==m.area})[0],store=m.st&&sts.filter(function(x){return x[0]==m.st})[0];
  var kp=[['Areas',ars.length],['Supermarkets',sts.length],['Without a packing handler',sts.filter(function(x){return x[3]=='Unassigned'&&x[4]=='open'}).length],['Packers available',availPk().length]];
  var tb='<div class="mkt"><button class="b'+(m.mode=='area'?' on':'')+'" data-a="mkmode" data-id="area"'+(can2?'':' disabled')+'>Add area on the map</button><button class="b'+(m.mode=='store'?' on':'')+'" data-a="mkmode" data-id="store"'+(can2&&area&&area[4]=='active'?'':' disabled title="Select an active area first"')+'>Add supermarket</button>'+(area?'<button class="b" data-a="mkall">Show all areas</button>':'')
   +(m.mode=='select'?'<span class="muted" style="font-size:13px">Select an area or a pin to see its details.</span>':'<span style="font-size:13px"><b>'+(m.mode=='area'?'Click the map to place the area centre.':'Click inside the dashed circle of '+esc(m.area)+'.')+'</b></span><span style="display:flex;gap:6px;align-items:center"><input id="mklat" placeholder="lat" aria-label="Latitude" style="width:88px;min-height:34px;padding:4px 8px"><input id="mklng" placeholder="lng" aria-label="Longitude" style="width:88px;min-height:34px;padding:4px 8px"><button class="b" data-a="mkcoord">Use</button><button class="b" data-a="mkmode" data-id="select">Cancel</button></span>')+'</div>';
  var lg='<div class="mkl"><span><i style="background:var(--ok)"></i>Open, packer assigned</span><span><i style="background:var(--gold)"></i>Open, needs a packer</span><span><i style="background:var(--muted)"></i>Closed</span><span>Schematic map. Your production map provider replaces this view.</span></div>';
  var side='';
  if(store){var si=mkIdx('mkst',store[0]),pi=mkIdx('mkpk',store[3]);side='<div class="card"><h3>'+esc(store[0])+'</h3><p class="muted" style="margin:0 0 8px">'+esc(store[1])+', '+esc(store[2])+'</p><p style="margin:0 0 6px">Status '+badge(store[4])+'</p><p style="margin:0 0 10px">Packing handler: <b>'+esc(store[3])+'</b>'+(pi>-1?' <span class="muted">('+esc(DB.r.mkpk[pi][1])+', '+esc(DB.r.mkpk[pi][3])+' shift)</span>':'')+'</p><div class="tools">'+mkActs('mkst',si)+'</div></div>'}
  if(area){var ai=mkIdx('mkar',area[0]),mine=sts.filter(function(x){return x[1]==area[0]});side+='<div class="card"><h3>'+esc(area[0])+'</h3><p class="muted" style="margin:0 0 8px">'+esc(area[1])+', radius '+area[2]+' km</p><p style="margin:0 0 8px">Status '+badge(area[4])+'</p><div class="tools">'+mkActs('mkar',ai)+'</div><div>'+(mine.length?mine.map(function(x){return '<button class="it" data-a="mkst" data-id="'+esc(x[0])+'"><span>'+esc(x[0])+'</span><span class="muted">'+esc(x[3])+'</span></button>'}).join(''):'<p class="muted" style="margin:8px 0 0">No supermarkets here yet. Choose Add supermarket, then click inside the circle.</p>')+'</div></div>'}
  if(!area&&!store)side='<div class="card"><h3>All areas</h3>'+(ars.length?ars.map(function(a){var n=sts.filter(function(x){return x[1]==a[0]}),u=n.filter(function(x){return x[3]=='Unassigned'&&x[4]=='open'}).length;return '<button class="it" data-a="mkarea" data-id="'+esc(a[0])+'"><span><b>'+esc(a[0])+'</b><br><span class="muted">'+n.length+' supermarket'+(n.length==1?'':'s')+(u?', '+u+' need a packer':'')+'</span></span>'+badge(a[4])+'</button>'}).join(''):'<p class="muted">No areas yet. Choose Add area on the map.</p>')+'</div>';
  return '<div class="kpis">'+kp.map(function(x){return '<div class="kpi"><small>'+x[0]+'</small><b>'+x[1]+'</b></div>'}).join('')+'</div><div class="mk" style="margin-top:14px"><div class="mkm">'+tb+mkSvg()+lg+'</div><div class="mkp">'+side+'</div></div>'
   +block(PG.markets,blkOf.mkpk)+block(PG.markets,blkOf.mkst)+block(PG.markets,blkOf.mkar);
}
function mkPlace(lat,lng){
  var m=ui.mk;if(!can('markets')){toast('Your role cannot do this');return}
  if(m.mode=='area'){var hit=DB.r.mkar.filter(function(a){var c=ll(a[1]);return a[4]!='removed'&&kmd(lat,lng,c[0],c[1])<a[2]})[0];if(hit){toast('That spot is already inside the '+hit[0]+' area');return}
    m.mode='select';render();run('mkar','',0,true,{lat:lat.toFixed(4),lng:lng.toFixed(4)})}
  else if(m.mode=='store'){var a=DB.r.mkar.filter(function(x){return x[0]==m.area&&x[4]=='active'})[0];if(!a){toast('Select an active area first');m.mode='select';render();return}
    var c=ll(a[1]);if(kmd(lat,lng,c[0],c[1])>a[2]){toast('Click inside the dashed circle of '+a[0]);return}
    m.mode='select';render();run('mkst','',0,true,{area:a[0],lat:lat.toFixed(4),lng:lng.toFixed(4)})}
}
VA.mkmode=function(el){ui.mk.mode=el.dataset.id;render()};
VA.mkarea=function(el){ui.mk.area=el.dataset.id;ui.mk.st=null;ui.mk.mode='select';render()};
VA.mkst=function(el){var x=DB.r.mkst.filter(function(r){return r[0]==el.dataset.id})[0];if(x){ui.mk.st=x[0];ui.mk.area=x[1]}render()};
VA.mkall=function(){ui.mk.area=null;ui.mk.st=null;ui.mk.mode='select';render()};
VA.mkcoord=function(){var a=parseFloat($('mklat').value),b=parseFloat($('mklng').value);if(isNaN(a)||isNaN(b)||Math.abs(a)>90||Math.abs(b)>180){toast('Enter a valid latitude and longitude');return}mkPlace(a,b)};
VA.mkplace=function(el){mkPlace(+el.dataset.lat,+el.dataset.lng)};
on(document,'click',function(e){var sv=e.target.closest&&e.target.closest('#mkmap');if(!sv||ui.mk.mode=='select')return;var r=sv.getBoundingClientRect(),p=unpx(mkView(),(e.clientX-r.left)/r.width*MKW,(e.clientY-r.top)/r.height*MKH);mkPlace(p[0],p[1])});

/* admin details window */
VA.awd=function(el){var r=DB.r.awho[+el.dataset.r],u=r[0],L=DB.log.filter(function(l){return (l.u||l.who)==u}),day=Date.now()-864e5,d=L.filter(function(l){return l.t>=day}),by={0:0,1:0,2:0,3:0};
  d.forEach(function(l){var t=Math.min(l.tier||0,3);by[t]++});
  var F=watchFlags().filter(function(x){return x.who==u}),lg=(DB.r.log||[]).filter(function(x){return x[1]==u});
  if(!live()){DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Opened admin details for '+u,tier:0,au:'Read access'});save()}
  modal('<div class="ov"><div class="mod" style="max-width:660px"><h3 style="margin-bottom:2px">'+esc(u)+'</h3><p class="muted" style="margin:0 0 10px">'+esc(r[1])+'</p><div>'+badge(r[5])+' <span class="badge'+(r[2]=='on'?' g':' y')+'">2FA '+esc(r[2])+'</span> <span class="muted">Last seen '+esc(r[3])+'</span></div>'
   +'<div class="kpis" style="margin:14px 0"><div class="kpi"><small>Actions in 24 h</small><b>'+d.length+'</b></div><div class="kpi"><small>Sign-ins</small><b>'+by[0]+'</b></div><div class="kpi"><small>Tier 1</small><b>'+by[1]+'</b></div><div class="kpi"><small>Tier 2 and 3</small><b>'+(by[2]+by[3])+'</b></div></div>'
   +(F.length?'<h4 style="margin:0 0 6px">Flags</h4><div class="list" style="margin-bottom:10px">'+F.map(function(x){return '<div><span><span class="badge '+(x.sev=='high'?'r':'y')+'">'+x.sev+'</span> '+esc(x.msg)+'</span></div>'}).join('')+'</div>':'')
   +'<h4 style="margin:0 0 6px">Recent actions</h4><div class="list" style="max-height:220px;overflow:auto">'+(L.slice(0,10).map(function(l){return '<div><span>'+esc(l.m)+'</span><span class="muted">'+ago(l.t)+'</span></div>'}).join('')||'<div class="muted">No recorded actions.</div>')+'</div>'
   +(lg.length?'<h4 style="margin:12px 0 6px">Sign-in attempts</h4><div class="list">'+lg.slice(0,5).map(function(x){return '<div><span>'+esc(x[0])+', '+esc(x[2])+'</span>'+badge(x[3])+'</div>'}).join('')+'</div>':'')
   +'<div class="mb"><button class="b" data-a="awf" data-id="'+esc(u)+'" id="mf">Show in activity feed</button><button class="b gold" id="mc">Close</button></div></div></div>');
  $('mc').onclick=closeM;$('mf').onclick=function(){closeM()}};

var CUSTOM={markets:marketsV,home:homeV,watch:watchV,roles:rolesV,overview:overview,approvals:approvals,audit:audit,monitor:monitorV,preview:previewV,broadcast:broadcastV,lock:lockV,connect:connectV};

on(document,'click',function(e){
  var el=e.target.closest('[data-a]');if(!el||el.disabled)return;var a=el.dataset.a;
  if(a=='nav'){ui.tab=el.dataset.id;if(ui.tab=='watch'&&!live()){DB.log.unshift({u:sess?sess.name:'',t:Date.now(),who:role,m:'Opened the Admin activity monitor',tier:0,au:'Read access'});save()}render();window.scrollTo(0,0);syncPage(ui.tab)}
  else if(VA[a])VA[a](el);else if(a=='act')run(el.dataset.b,+el.dataset.r,+el.dataset.i,el.dataset.top=='1');
  else if(a=='qa')decide(el.dataset.id,1);else if(a=='qr')decide(el.dataset.id,0);
  else if(a=='csvlog')showText('Audit log (CSV)',csv(['Time','Role','Action','Tier','Authorization'],ALOG().map(function(l){return [new Date(l.t).toISOString(),l.who,l.m,l.tier||'',l.au||'']})));
});
on(document,'input',function(e){var t=e.target;if(t.dataset&&t.dataset.aw=='q'){ui.aw.q=t.value;var f=$('awfeed');if(f)f.innerHTML=awFeed()}});
on(document,'change',function(e){var t=e.target;if(t.dataset&&(t.dataset.aw=='who'||t.dataset.aw=='tier')){ui.aw[t.dataset.aw]=t.value;var f=$('awfeed');if(f)f.innerHTML=awFeed()}});
$('role').innerHTML=Object.keys(R).map(function(r){return '<option>'+r+'</option>'}).join('');
$('role').onchange=function(){role=this.value;render();toast('Now acting as '+role)};
$('reset').onclick=function(){ask('Reset all demo data?',[{k:'c',l:'Type RESET to confirm',ph:'RESET'}],function(v){if(v.c!='RESET'){toast('Not reset');return}DB=seedDB();save();render();toast('Demo data reset')},'Reset')};
on(document,'keydown',function(e){if(e.key=='Escape')closeM()});

boot();

return function () {
  offs.forEach(function (f) { f() });
  ints.forEach(function (i) { window.clearInterval(i) });
  document.body.classList.remove('out');
};
}
