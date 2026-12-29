'use strict';
const RPC='/ubus', NULLSID='00000000000000000000000000000000';
const LOG='/var/run/bitsrunlogin-go/bitsrunlogin-go.log';
let sid=sessionStorage.getItem('campus_sid')||'';
let timer=null, speedTimer=null, lastSample=null;
let orig={ssid:'',key:'',disabled:false,user:'',pass:'',enable:true,uplinkMode:'ethernet',uplinkSsid:'HQXY-LG',uplinkRadio:'radio1',uplinkSection:'campus_sta'};
let devices=[], speedHist=[], lastDiag=null, uplinkDev='wan';
let deviceNames={};
try{ deviceNames=JSON.parse(localStorage.getItem('campus_device_names')||'{}'); }catch(e){}

async function rpc(obj,method,params={},timeout=12000,session=sid){
  const ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),timeout);
  try{
    const r=await fetch(RPC,{method:'POST',headers:{'Content-Type':'application/json'},signal:ctl.signal,
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'call',params:[session,obj,method,params]})});
    if(!r.ok) throw new Error(`路由器返回 HTTP ${r.status}`);
    const j=await r.json();
    if(j.error) throw new Error(j.error.message||'rpc');
    if(j.result[0]!==0) throw new Error('ubus:'+j.result[0]);
    return j.result[1];
  }catch(e){
    if(e.name==='AbortError'){ const err=new Error('路由器响应超时'); err.network=true; throw err; }
    // fetch 断网时 Chrome/Safari/Firefox 的异常类型和文案不同；响应读到一半断开也会落在这里。
    if(e instanceof TypeError||e instanceof SyntaxError||e.name==='NetworkError'){ const err=new Error(e.message||'网络连接中断'); err.network=true; throw err; }
    throw e;
  }
  finally{ clearTimeout(timer); }
}
async function login(p){
  const data=await rpc('session','login',{username:'root',password:p},12000,NULLSID);
  if(!data?.ubus_rpc_session) throw new Error('路由器未返回登录结果');
  sid=data.ubus_rpc_session;
  sessionStorage.setItem('campus_sid',sid);
}
async function uciGet(config,section,option){
  // rpcd 对未设置的选项既可能返回 [0]（无数据对象），也可能返回 [4]。
  try{ return (await rpc('uci','get',{config,section,option}))?.value ?? null; }
  catch(e){ if(e.message==='ubus:4') return null; throw e; }
}
const uciSet=(c,s,values)=>rpc('uci','set',{config:c,section:s,values});
const uciCommit=(c)=>rpc('uci','commit',{config:c});
const exec=(cmd,params=[])=>rpc('file','exec',{command:cmd,params}).catch(()=>({code:-1,stdout:'',stderr:''}));
const $=id=>document.getElementById(id);
const MB=1048576;
const out=r=>(r&&typeof r==='object')?(r.stdout||''):String(r||'');
// 传参不用 base64（R3G 默认镜像没有 base64 命令）；转成 \xHH 字节转义，由远端 printf '%b' 还原。
function encodeArg(value){ const bytes=new TextEncoder().encode(String(value??'')); let out=''; bytes.forEach(v=>{out+='\\x'+v.toString(16).padStart(2,'0')}); return out; }

function fmtUptime(s){
  const d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);
  if(d) return d+' 天 '+(h?h+' 小时':'');
  if(h) return h+' 小时 '+(m?m+' 分':'');
  return m+' 分钟';
}
function fmtSpeed(mb){
  if(mb>=1) return mb.toFixed(1)+' MB/s';
  const kb=mb*1024;
  if(kb>=10) return Math.round(kb)+' KB/s';
  if(kb>=1) return kb.toFixed(1)+' KB/s';
  if(kb>0) return '< 1 KB/s';
  return '0 KB/s';
}
function ago(sec){
  const m=Math.floor(sec/60),h=Math.floor(m/60);
  if(h>=24) return Math.floor(h/24)+' 天';
  if(h) return h+' 小时';
  return Math.max(1,m)+' 分钟';
}
function signalText(dbm){
  if(dbm>=-55) return '信号很好';
  if(dbm>=-67) return '一般';
  if(dbm>=-75) return '偏弱';
  return '很弱';
}
function signalBar(dbm){
  if(dbm>=-55) return '▂▄▆█';
  if(dbm>=-67) return '▂▄▆';
  if(dbm>=-75) return '▂▄';
  return '▂';
}
async function readFile(path){
  try{ const r=await rpc('file','read',{path}); return (r&&r.data)||''; }catch(e){ return ''; }
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}

/* ---------- 上游与认证状态 ---------- */
function pickUplink(dump){
  const list=dump.interface||[];
  const withDefault=list.find(i=>i.up&&(i.route||[]).some(r=>r.target==='0.0.0.0'&&r.mask===0));
  const chosen=withDefault||list.find(i=>i.up&&['wan','wwan'].includes(i.interface)&&i['ipv4-address']?.[0]?.address);
  if(!chosen) return {up:false,ip:'',dev:'wan'};
  return {
    up:!!chosen.up,
    ip:((chosen['ipv4-address']||[{}])[0]||{}).address||'',
    dev:chosen.l3_device||chosen.device||'wan'
  };
}

async function readAuth(){
  const res=await exec('/usr/bin/tail',['-n','120',LOG]);
  const text=out(res);
  if(!text||/No such file|cannot open/i.test(text)) return {state:'unknown',detail:'读取不到认证日志'};
  const lines=text.split('\n').filter(Boolean);
  let lastOk=null,lastJson=null,lastFail=null;
  for(const ln of lines){
    const m=ln.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
    // 本机 bitsrunlogin-go 用 UTC 写不带时区的时间戳，不能按手机本地时间解析。
    const ts=m?Date.parse(m[1].replace(' ','T')+'Z'):null;
    if(/已登录/.test(ln)) lastOk=ts;
    if(/"error"\s*:\s*"([^"]*)"/.test(ln)){ lastJson=ln; if(/"error"\s*:\s*"(?!ok)[^"]*"/.test(ln)) lastFail=ts; }
    if(/登录失败|认证失败|密码错误|login failed/i.test(ln)) lastFail=ts;
  }
  // 路由器首次联网前 NTP 可能尚未同步；日志时间与本机时钟可能相差数月。
  // 以路由器自己的 UTC epoch 判断日志新鲜度，避免把刚登录成功误判成旧结果。
  // system.info.localtime 是本地墙面时间，不是 UTC epoch，所以改问 /bin/date。
  let now=Date.now();
  const dr=await exec('/bin/date',['+%s']);
  const sec=parseInt(out(dr).trim(),10);
  if(Number.isFinite(sec)&&sec>0) now=sec*1000;
  const fresh=ts=>ts&&ts<=now&&now-ts<20*60*1000;
  let onlineIp='',total='';
  if(lastJson){
    const ipm=lastJson.match(/"online_ip"\s*:\s*"([^"]*)"/);
    const totm=lastJson.match(/"online_device_total"\s*:\s*"([^"]*)"/);
    if(ipm) onlineIp=ipm[1]; if(totm) total=totm[1];
  }
  if(lastOk>now||lastFail>now) return {state:'unknown',detail:'认证日志时间超前，请核对设备时间'};
  if(fresh(lastFail)&&(!lastOk||lastFail>lastOk)) return {state:'fail',detail:'认证服务报告登录失败',onlineIp,total};
  if(fresh(lastOk)) return {state:'ok',detail:'校园网认证有效',checkedAt:lastOk,onlineIp,total};
  if(lastOk) return {state:'stale',detail:`上次登录成功在 ${ago((now-lastOk)/1000)}前，暂未收到新结果`,onlineIp,total};
  return {state:'unknown',detail:'日志里没有可用的认证结果',onlineIp,total};
}

/* ---------- 设备 ---------- */
/* 真机 network.wireless status 的接口对象没有 device（只有 config/ifname/section/...）。
   频段要综合顶层 radio key、radio.config.band/hwmode、接口 section，以及旧 mock 的 device 判断。 */
function bandHint(...values){
  for(const value of values){
    const s=String(value||'').trim().toLowerCase();
    if(!s) continue;
    if(/5g|5ghz|11a|radio1/.test(s)) return '5G';
    if(/2\.?4g|2g|2ghz|11g|11b|radio0/.test(s)) return '2.4G';
  }
  return '';
}
function apBand(radioKey,radio,iface){
  const rc=radio?.config||{}, ic=iface?.config||{};
  return bandHint(rc.band,rc.hwmode,radioKey,ic.band,ic.hwmode,iface?.section,ic.device,iface?.device,iface?.ifname)||'2.4G';
}
function collectAps(wl){
  const aps=[];
  Object.entries(wl&&typeof wl==='object'?wl:{}).forEach(([radioKey,radio])=>{
    (radio?.interfaces||[]).forEach(iface=>{
      const c=iface.config||{};
      const dev=iface.ifname||iface.device;
      if(c.mode==='ap'&&dev) aps.push({device:dev,band:apBand(radioKey,radio,iface),radio:radioKey,section:iface.section||'',ssid:c.ssid||''});
    });
  });
  return aps;
}
async function loadDevices(wl=null){
  if(!wl) wl=await rpc('network.wireless','status').catch(()=>null);
  const aps=collectAps(wl);
  const [assoc,arpText,leasesText]=await Promise.all([
    Promise.all(aps.map(ap=>rpc('iwinfo','assoclist',{device:ap.device}).then(r=>({r,ap})).catch(()=>({r:{results:[]},ap})))),
    readFile('/proc/net/arp'), readFile('/tmp/dhcp.leases')
  ]);
  const leases={};
  (leasesText||'').split('\n').forEach(l=>{
    const p=l.trim().split(/\s+/);
    if(p.length>=4&&p[1]) leases[p[1].toLowerCase()]={ip:p[2],name:(p[3]==='*'?'':p[3])};
  });
  const map=new Map();
  const put=(mac,extra)=>{
    const k=String(mac||'').toLowerCase();
    if(!k||k==='00:00:00:00:00:00') return;
    const l=leases[k]||{};
    map.set(k,Object.assign({mac:k,name:l.name||'',ip:l.ip||'',wifi:false,signal:0,time:0,band:'',online:false},map.get(k)||{},extra));
  };
  assoc.forEach(({r,ap})=>(r.results||[]).forEach(c=>put(c.mac,{wifi:true,band:ap.band,signal:c.signal,time:c.connected_time||0,online:true})));
  (arpText||'').split('\n').slice(1).forEach(l=>{
    const p=l.trim().split(/\s+/);
    if(p.length>=6&&p[3]&&p[3]!=='00:00:00:00:00:00'&&p[5]==='br-lan'&&p[2]==='0x2') put(p[3],{ip:leases[p[3].toLowerCase()]?undefined:p[0],online:true});
  });
  devices=[...map.values()].map(d=>({...d,name:deviceNames[d.mac]||d.name||guessName(d.mac)}));
  devices.sort((a,b)=>(b.online?1:0)-(a.online?1:0));
  return devices;
}
async function probeInternet(){
  const targets=['223.5.5.5','1.1.1.1','8.8.8.8'];
  const results=await Promise.all(targets.map(ip=>exec('/bin/ping',['-c','1','-W','2',ip])));
  return results.some(r=>r&&r.code===0);
}
function setHealthExpanded(open){
  const toggle=$('healthToggle');
  toggle.setAttribute('aria-expanded',String(open));
  toggle.querySelector('span').textContent=open?'收起':'详情';
}
$('healthToggle').onclick=()=>setHealthExpanded($('healthToggle').getAttribute('aria-expanded')!=='true');

function renderHealth(up,auth,internet,wifiOn){
  const authState=auth.state==='ok'?'ok':auth.state==='fail'?'bad':'warn';
  const rows=[
    ['路由器','正常','设备在线','ok'],
    ['Wi-Fi',wifiOn?'已开启':'已关闭',wifiOn?'无线网络可用':'已关闭，请在设置中开启',wifiOn?'ok':'bad'],
    ['上游网络',up.up?'已连接':'未连接',up.up?(up.ip?'地址 '+up.ip:'已获取地址'):'检查 HQXY-LG 或网线',up.up?'ok':'bad'],
    ['校园认证',auth.state==='ok'?'已登录':auth.state==='fail'?'认证失败':'待确认',auth.detail,authState],
    ['互联网',internet===true?'可访问':internet===false?'不可访问':'检查中',internet===true?'外网探测通过':internet===false?'请运行网络诊断':'正在探测',internet===true?'ok':internet===false?'bad':'warn']
  ];
  const el=$('healthChecks'); if(!el) return;
  const newIssue=rows.some((r,i)=>r[3]!=='ok' && !el.querySelector(`li:nth-child(${i+1}).${r[3]}`));
  if(newIssue) setHealthExpanded(true);
  $('healthToggle').disabled=false;
  el.innerHTML='<ol class="health-list">'+rows.map(r=>
    '<li class="health-item '+r[3]+'"><span class="health-dot" aria-hidden="true"></span><span class="health-main"><span class="health-label">'+r[0]+'</span><b class="health-value">'+r[1]+'</b><small class="health-note">'+escapeHtml(r[2])+'</small></span></li>'
  ).join('')+'</ol>';
}
function guessName(mac){
  const p=mac.slice(0,8).toUpperCase();
  if(/^(A4:C3|F0:18|3C:CD|8C:85|D0:81)/.test(p)) return '手机';
  if(/^(44:FA|C0:35|DE:B2)/.test(p)) return '电脑';
  return '未知设备';
}

/* ---------- 首页 ---------- */
async function loadHome(){
  try{
    const [sys,board,dump,wl,auth]=await Promise.all([
      rpc('system','info'),
      rpc('system','board').catch(()=>null),
      rpc('network.interface','dump'),
      rpc('network.wireless','status').catch(()=>null),
      readAuth()
    ]);
    const up=pickUplink(dump); uplinkDev=up.dev||'wan';

    let wifiOn=false,ssid='';
    if(wl){
      const radios=Object.values(wl);
      wifiOn=radios.some(r=>r&&r.up&&!r.disabled);
      // 与设备列表共用同一份 AP/频段解析，不再重复遍历裸 interfaces。
      const ap=collectAps(wl).filter(a=>a.ssid).pop();
      if(ap) ssid=ap.ssid;
    }
    const list=await loadDevices(wl);
    const onlineCount=list.filter(d=>d.online).length;
    // 上游都没连上时，旧的“已登录”日志不能当作当前认证状态。
    const authView=up.up?auth:Object.assign({},auth,{state:auth.state==='fail'?'fail':'unknown',detail:up.up?auth.detail:'上游未连接，无法确认'});

    $('i-model').textContent=(board&&board.model)||'—';
    $('i-uptime').textContent=fmtUptime(sys.uptime||0);
    $('i-version').textContent=(board&&board.release&&(board.release.distribution+' '+board.release.version))||'—';
    const used=sys.memory.total-sys.memory.available, mpct=Math.round(used/sys.memory.total*100);
    $('i-mem').textContent=mpct+'%';
    const load=(sys.load||[0,0,0])[0]/65536;
    $('i-load').textContent=load.toFixed(2);

    if(!lastDiag||Date.now()-lastDiag.at>60000){ lastDiag={internet:await probeInternet(),at:Date.now()}; }
    const internet=up.up ? lastDiag?.internet ?? null : false;
    renderHealth(up,authView,internet,wifiOn);
    const s=judge({up,auth:authView,internet,sys});
    $('h-status').textContent=s.title;
    $('h-desc').textContent=s.desc;
    $('h-status').className='st-'+s.level;
    $('pill').textContent=s.pill; $('pill').className='pill '+s.level;
    $('globe').className='st-'+s.level;

    $('a-auth').textContent=authText(authView);
    $('a-auth').className='val '+(authView.state==='ok'?'good':authView.state==='fail'?'bad':'');
    const dup=(authView.state==='ok')&&s.level==='ok';
    $('authLine').classList.toggle('hidden',dup);
    $('a-devices').textContent=onlineCount+' 台';
    $('a-wifi').textContent=wifiOn?(ssid||'—'):'已关闭';
    $('h-updated').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  }catch(e){
    if(String(e.message).includes('Access denied')||String(e.message).includes('ubus:6')) return showLogin();
    $('pill').textContent='连接中断'; $('pill').className='pill bad';
    $('globe').className='st-bad';
    $('authLine').classList.add('hidden');
    $('healthToggle').disabled=true;
    $('healthChecks').replaceChildren(Object.assign(document.createElement('p'),{className:'health-loading',textContent:'无法确认当前链路状态'}));
    $('h-updated').textContent='更新失败';
    $('h-status').textContent='读取状态失败';
    $('h-status').className='st-bad';
    $('h-desc').textContent='路由器没有返回状态，请稍后刷新或点“网络诊断”。';
  }finally{ syncSphere(); }
}
function authText(a){
  return {ok:'正常',fail:'失败',stale:'待确认',unknown:'待确认'}[a.state]||'待确认';
}
function judge({up,auth,internet,sys}){
  const minutes=(sys.uptime||0)/60;
  if(internet===true){
    if(auth.state==='ok') return {level:'ok',title:'网络正常',desc:'校园网认证通过，可以上网。',pill:'已联网'};
    if(auth.state==='fail') return {level:'warn',title:'能上网，但认证异常',desc:'目前还能访问网络，认证服务报告了失败，可能会在稍后断开。',pill:'注意'};
    return {level:'ok',title:'网络正常',desc:'可以正常上网，认证状态暂时无法确认。',pill:'已联网'};
  }
  if(internet===false){
    if(up.up&&auth.state==='fail') return {level:'bad',title:'可能需要重新认证',desc:'网络已连接，但校园网认证没有通过。可以到设置里检查账号，或点“重新连接”。',pill:'需处理'};
    if(!up.up) return {level:'bad',title:'网络不可用',desc:'路由器没有拿到上游地址，可能是网线没插好或学校网络中断。',pill:'未联网'};
    return {level:'bad',title:'网络不可用',desc:'已连上学校网络，但暂时打不开网页。可以运行一次网络诊断看看原因。',pill:'未联网'};
  }
  /* 还没做过诊断 */
  if(!up.up) return {level:minutes<3?'warn':'bad',title:minutes<3?'正在连接':'网络不可用',desc:minutes<3?'正在获取上游地址，请稍等。':'没有拿到上游地址，请检查 HQXY-LG 信号或网线。',pill:'连接中'};
  if(auth.state==='fail') return {level:'warn',title:'可能需要重新认证',desc:'校园网认证没有通过，建议检查账号后重新连接。',pill:'注意'};
  if(auth.state==='ok') return {level:'ok',title:'网络已连接',desc:'校园网认证有效。点“网络诊断”可以确认能否打开网页。',pill:'已连接'};
  return {level:'warn',title:'网络已连接',desc:'已获取上游地址，认证状态暂时无法确认。',pill:'已连接'};
}

/* ---------- 网速 ---------- */
async function readNetDev(){
  const text=await readFile('/proc/net/dev');
  let sample=null;
  text.split('\n').forEach(line=>{
    const m=line.trim().match(/^([^:]+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/);
    if(m&&m[1].trim()===uplinkDev) sample={rx:Number(m[2]),tx:Number(m[3]),dev:uplinkDev,t:Date.now()};
  });
  return sample;
}
function drawSpark(){
  const n=24, arr=speedHist.slice(-n);
  while(arr.length<n) arr.unshift(0);
  const max=Math.max(0.01,...arr);
  const chars='▁▂▃▄▅▆▇█';
  if(speedHist.length<8){ $('spark').textContent=''; return; }
  $('spark').textContent=arr.map(v=>{
    const i=Math.floor(v/max*(chars.length-1));
    return v<=0.0005?' ':chars[Math.max(0,Math.min(chars.length-1,i))];
  }).join('');
}
async function startSpeed(){
  clearInterval(speedTimer);
  $('a-down').textContent=$('a-up').textContent='测量中…';
  speedHist=[]; drawSpark();
  lastSample=await readNetDev().catch(()=>null);
  speedTimer=setInterval(async()=>{
    const now=await readNetDev().catch(()=>null);
    if(!now || !lastSample || lastSample.dev!==now.dev){
      $('a-down').textContent=$('a-up').textContent=now?'测量中…':'—';
      speedHist=[]; drawSpark(); lastSample=now; return;
    }
    const dt=(now.t-lastSample.t)/1000;
    if(dt>0.5){
      const down=Math.max(0,(now.rx-lastSample.rx)/MB/dt);
      const upv=Math.max(0,(now.tx-lastSample.tx)/MB/dt);
      $('a-down').textContent=fmtSpeed(down);
      $('a-up').textContent=fmtSpeed(upv);
      speedHist.push(down); if(speedHist.length>24) speedHist.shift();
      drawSpark();
    }
    lastSample=now;
  },2000);
}

/* ---------- 诊断 ---------- */
async function repairNetwork(){
  if($('repairBtn').disabled||$('diagBtn').disabled||$('reconnectBtn').disabled) return;
  if(!confirm('将重新获取上游地址并重启校园网认证，可能短暂断网。继续吗？')) return;
  const buttons=[$('repairBtn'),$('diagRepair')].filter(Boolean);
  buttons.forEach(b=>{b.disabled=true;b.textContent='修复中…';});
  $('diagBtn').disabled=$('reconnectBtn').disabled=true;
  const started=Math.floor(Date.now()/1000)*1000;
  try{
    // 重连可能中断 HTTP 请求。只发一次，不能把丢失回执视为命令失败或自动重试。
    let receipt='',result;
    try{
      result=await rpc('file','exec',{command:'/usr/bin/campus-repair',params:[]},30000);
    }catch(e){
      if(/ubus:6|Access denied/i.test(e.message)) return showToast('没有修复权限，请重新登录控制中心。');
      if(e.message==='ubus:4') return showToast('未找到修复命令，请检查路由器后台版本。');
      const reason=e.message==='ubus:7'?'路由器响应超时':e.message==='Failed to fetch'?'连接中断':e.message;
      receipt=`未收到修复结果（${reason}）。`;
    }
    if(!Number.isInteger(result?.code)){
      receipt=receipt||'未收到修复结果。';
    }else if(result.code!==0){
      const reason={2:'无法确定上游接口',3:'上游接口启动失败',4:'认证服务启动失败'}[result.code];
      receipt=`自动修复失败：${reason||'命令退出码 '+result.code}。`;
    }
    showToast(receipt+'正在重新检查网络…');
    await new Promise(r=>setTimeout(r,5000));
    if(!sid) return;
    const check=await diagnose();
    if(!check) return showToast(receipt+'暂时无法连接路由器，请连回 Wi-Fi 后刷新。');
    const {internet,dns,auth,running}=check;
    const status=!internet?'外网暂不可达':!dns?'外网可达，但 DNS 解析异常':'外网可达';
    if(receipt) return showToast(receipt+status+'，请查看诊断结果。');
    if(running===false) return showToast(`已执行修复，${status}。认证服务未运行。`);
    const confirmed=auth.state==='ok'&&auth.checkedAt>=started;
    if(internet&&dns&&confirmed&&running) return showToast('修复完成，校园网已登录，外网可达。');
    const detail=auth.state==='fail'?'校园认证失败。':confirmed?'':'尚未确认新的登录结果。';
    showToast(`已执行修复，${status}。${detail}`);
  }finally{
    $('diagBtn').disabled=$('reconnectBtn').disabled=false;
    buttons.forEach(b=>{b.disabled=false;b.textContent=b.id==='diagRepair'?'再次修复':'自动修复';});
  }
}

async function diagnose(){
  const box=$('diagBox'); box.classList.remove('hidden');
  $('diagBtn').disabled=true;
  box.innerHTML='<div class="diag-title">正在检查网络…</div>';
  const rows=[];
  let internet=false,dns=false,check=null;
  try{
    const [sys,dump,auth,ping,dnsRes,svc]=await Promise.all([
      rpc('system','info'),
      rpc('network.interface','dump'),
      readAuth(),
      probeInternet(),
      exec('/usr/bin/nslookup',['www.baidu.com']),
      rpc('service','list',{name:'bitsrunlogin-go'}).catch(()=>null)
    ]);
    const up=pickUplink(dump);
    internet=up.up&&ping===true;
    dns=dnsRes?.code===0&&/Name:\s*\S+/i.test(out(dnsRes));
    const running=svc ? Object.values(svc['bitsrunlogin-go']?.instances||{}).some(i=>i.running) : null;
    check={internet,dns,auth,running};
    lastDiag={...check,at:Date.now()};

    rows.push(['路由器运行','ok','已连续运行 '+fmtUptime(sys.uptime||0)]);
    rows.push([up.up?'已获取上游地址':'没有上游地址',up.up?'ok':'bad',up.up?('地址 '+up.ip):'请检查 HQXY-LG 信号或网线']);
    rows.push(running===null?['认证服务状态未知','warn','未能读取服务状态']:
      [running?'认证服务在运行':'认证服务未运行',running?'ok':'bad',running?'':'可在“高级管理”中检查服务']);
    rows.push([auth.state==='ok'?'认证有效':auth.state==='fail'?'认证失败':'认证待确认',auth.state==='ok'?'ok':auth.state==='fail'?'bad':'warn',auth.detail]);
    rows.push([internet?'可以访问互联网':'无法访问互联网',internet?'ok':'bad',internet?'外网测试通过':'外网测试未通过']);
    rows.push([dns?'DNS 解析正常':'DNS 解析异常',dns?'ok':'bad',dns?'域名可以正常解析':'域名解析失败，网页会打不开']);
  }catch(e){
    rows.push(['检查过程中出错','warn',e.message]);
  }finally{ $('diagBtn').disabled=false; }
  const mark={ok:'[ 正常 ]',bad:'[ 异常 ]',warn:'[ 未知 ]'};
  const hint=(()=>{
    if(!check) return '未完成检查，暂时无法判断网络状态。';
    if(internet&&dns) return '外网和域名解析正常。';
    if(!internet) return '暂时无法上网。可以先点“重新连接”尝试重新认证；仍然不行时，检查网线或联系学校网络中心。';
    if(!dns) return '能连上网络但网页打不开，通常是 DNS 问题，可稍后再试或重启路由器。';
    return '暂时无法判断具体原因，可以稍后再试。';
  })();
  box.innerHTML='<div class="diag-title">检查结果<button type="button" id="closeDiag" class="link-inline">收起</button></div>'+rows.map(r=>
    '<div class="diag-row"><span class="'+r[1]+'">'+mark[r[1]]+'</span><div><b>'+escapeHtml(r[0])+'</b><small>'+escapeHtml(r[2]||'')+'</small></div></div>'
  ).join('')+'<p class="diag-hint">'+hint+'<br>检查时间 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+'</p><div class="diag-actions"><button id="diagRepair" class="ghost" type="button">尝试自动修复</button><button id="diagSettings" class="ghost" type="button">打开设置</button></div>';
  $('closeDiag').onclick=()=>{ box.classList.add('hidden'); $('diagBtn').focus(); };
  $('diagRepair').onclick=repairNetwork;
  $('diagSettings').onclick=()=>switchTab('settings');
  loadHome();
  return check;
}

async function reconnect(){
  const btn=$('reconnectBtn');
  if(!confirm('会重新登录校园网，过程中可能短暂断网。继续？')) return;
  btn.disabled=true; const old=btn.textContent; btn.textContent='重连中…';
  try{
    const r=await exec('/etc/init.d/bitsrunlogin-go',['restart']);
    if(!r||r.code!==0) throw new Error(out(r)||'认证服务没有启动');
    await new Promise(r=>setTimeout(r,4000));
    await loadHome();
    const a=await readAuth();
    showToast(a.state==='ok'?'已重新连接，认证正常。':'已重新连接，但认证状态仍是「'+authText(a)+'」。可以运行网络诊断查看原因。');
  }catch(e){
    showToast('重新连接失败：'+e.message);
  }finally{ btn.disabled=false; btn.textContent=old; }
}

/* ---------- 设备页 ---------- */
function renderDevices(){
  const ul=$('deviceList');
  const on=devices.filter(d=>d.online).length;
  $('d-count').textContent=devices.length?('共 '+on+' 台设备在线'):'目前没有设备连接';
  if(!devices.length){ ul.innerHTML='<li><span class="device-main"><b>还没有设备连接</b><small>连接路由器的 Wi-Fi 后，可在这里查看设备。</small></span></li>'; return; }
  ul.innerHTML=devices.map(d=>{
    const sub=[d.ip,d.wifi?d.band:'有线'].filter(Boolean).join(' / ');
    const side=d.online?(d.wifi?'<span class="device-signal">'+signalBar(d.signal)+'</span> '+signalText(d.signal)+'<br>'+ago(d.time):'在线'):'离线';
    return '<li'+(d.online?'':' class="off"')+'><span class="device-icon">'+(d.wifi?'▮':'▭')+'</span>'+
      '<span class="device-main"><b>'+escapeHtml(d.name)+'</b><small>'+escapeHtml(sub)+'</small>'+
      '<small class="mac">'+escapeHtml(d.mac.toUpperCase())+'</small></span>'+
      '<span class="device-side">'+side+'<button class="device-rename" data-mac="'+escapeHtml(d.mac)+'" type="button">重命名</button></span></li>';
  }).join('');
  ul.querySelectorAll('.device-rename').forEach(btn=>btn.onclick=()=>renameDevice(btn.dataset.mac));
}
function renameDevice(mac){
  const current=deviceNames[mac]||devices.find(d=>d.mac===mac)?.name||'';
  const name=prompt('给这台设备起个名字（留空恢复自动名称）',current);
  if(name===null) return;
  const value=name.trim().slice(0,32);
  if(value) deviceNames[mac]=value; else delete deviceNames[mac];
  localStorage.setItem('campus_device_names',JSON.stringify(deviceNames));
  devices=devices.map(d=>d.mac===mac?({...d,name:value||guessName(mac)}):d);
  renderDevices();
}

/* ---------- 设置 ---------- */
let settingsReady=false, saving=false, settingsEpoch=0;
const ssidBytes=value=>new TextEncoder().encode(value).length;
function hasDraft(){ return settingsReady && (wifiChanged()||accountChanged()||extraChanged()||uplinkChanged()); }
function setMessage(text,kind=''){
  $('saveMsg').textContent=text;
  $('saveMsg').className='message'+(kind?' '+kind:'');
}
async function loadSettings(){
  const epoch=++settingsEpoch, next={};
  settingsReady=false;
  $('settingsFields').disabled=true;
  $('saveBtn').disabled=true;
  $('discardBtn').classList.add('hidden');
  setMessage('正在读取设置…');
  try{
    next.ssid=await uciGet('wireless','default_radio1','ssid')||await uciGet('wireless','default_radio0','ssid')||'';
    next.key=await uciGet('wireless','default_radio1','key')||await uciGet('wireless','default_radio0','key')||'';
    const d0=await uciGet('wireless','default_radio0','disabled');
    const d1=await uciGet('wireless','default_radio1','disabled');
    next.disabled=(d0==='1'&&d1==='1');
    next.band5=(d1!=='1');
    next.isolate=(await uciGet('wireless','default_radio1','isolate'))==='1';
    next.sqm=(await uciGet('sqm','wan','enabled'))==='1';
    const ar=await exec('/usr/bin/campus-autoreboot',['status']);
    if(ar?.code!==0) throw new Error('无法读取定时重启设置');
    next.autoreboot=/on/.test(out(ar));
    next.user=await uciGet('bitsrunlogin-go','config','username')||'';
    next.pass=await uciGet('bitsrunlogin-go','config','password')||'';
    next.enable=(await uciGet('bitsrunlogin-go','config','enabled'))==='1';
    let staSection='campus_sta';
    let staMode=await uciGet('wireless',staSection,'mode');
    if(staMode!=='sta'){
      // 实机 STA 段名是 wwan（不是 campus_sta），先直接探测这个名字。
      const mode=await uciGet('wireless','wwan','mode');
      if(mode==='sta'){ staSection='wwan'; staMode=mode; }
    }
    if(staMode!=='sta'){
      for(let i=0;i<8;i++){
        const section='@wifi-iface['+i+']';
        const mode=await uciGet('wireless',section,'mode');
        const network=await uciGet('wireless',section,'network');
        if(mode==='sta' && /(^|\s)wwan(\s|$)/.test(String(network||''))){ staSection=section; staMode=mode; break; }
      }
    }
    next.uplinkSection=staSection;
    const staManaged=(staMode==='sta');
    next.uplinkMode=staManaged?'wifi':'ethernet';
    next.uplinkSsid=await uciGet('wireless',staSection,'ssid')||'HQXY-LG';
    next.uplinkRadio=await uciGet('wireless',staSection,'device')||'radio1';
    if(epoch!==settingsEpoch) return false;
    if(!next.ssid) throw new Error('未读取到 Wi-Fi 名称');
    orig=next;
    settingsReady=true;
    $('settingsFields').disabled=false;
    renderSettings();
    return true;
  }catch(e){
    if(epoch!==settingsEpoch) return false;
    setMessage('读取失败，请检查连接','bad');
    $('discardBtn').textContent='重试';
    $('discardBtn').classList.remove('hidden');
    return false;
  }
}
function renderSettings(){
    $('f-ssid').value=orig.ssid; $('f-wkey').value=orig.key; $('f-wifi').checked=!orig.disabled;
    $('f-band5').checked=orig.band5; $('f-isolate').checked=!orig.isolate;
    $('f-sqm').checked=orig.sqm; $('f-autoreboot').checked=orig.autoreboot;
    $('f-user').value=orig.user; $('f-pass').value=orig.pass; $('f-enable').checked=orig.enable;
    $('f-uplink-mode').value=orig.uplinkMode; $('f-campus-ssid').value=orig.uplinkSsid; $('f-campus-radio').value=orig.uplinkRadio;
    syncUplinkUI();
    updateDirty();
}
function wifiChanged(){ return $('f-ssid').value.trim()!==orig.ssid||$('f-wkey').value!==orig.key||(!$('f-wifi').checked)!==orig.disabled||$('f-band5').checked!==orig.band5; }
function extraChanged(){ return ($('f-isolate').checked!==(!orig.isolate))||($('f-sqm').checked!==orig.sqm)||($('f-autoreboot').checked!==orig.autoreboot); }
function accountChanged(){ return $('f-user').value.trim()!==orig.user||$('f-pass').value!==orig.pass||$('f-enable').checked!==orig.enable; }
function uplinkChanged(){ return $('f-uplink-mode').value!==orig.uplinkMode||$('f-campus-ssid').value.trim()!==orig.uplinkSsid||$('f-campus-radio').value!==orig.uplinkRadio; }
function syncUplinkUI(){ const el=$('uplinkWifiFields'); if(el) el.classList.toggle('hidden',$('f-uplink-mode').value!=='wifi'); }

function isConnectionLost(e){
  if(!e||e.commandFailure) return false;
  if(e.network===true) return true;
  return /Failed to fetch|Load failed|NetworkError|network ?error|fetch failed|timed? ?out|超时|aborted|AbortError/i.test(String(e.message||e));
}
async function save(){
  if(!settingsReady||saving) return;
  const btn=$('saveBtn');
  const ssid=$('f-ssid').value.trim(), key=$('f-wkey').value, on=$('f-wifi').checked;
  // 勾选框是“允许设备互相访问”，对应 UCI isolate=0；取消勾选才写入 isolate=1。
  const band5=$('f-band5').checked, iso=$('f-isolate').checked?'0':'1';
  const sqm=$('f-sqm').checked?'1':'0', autoreboot=$('f-autoreboot').checked?'1':'0';
  const user=$('f-user').value.trim(), pass=$('f-pass').value, enabled=$('f-enable').checked?'1':'0';
  if(!ssid) return fail('f-ssid','Wi-Fi 名称不能为空');
  if(ssidBytes(ssid)>32) return fail('f-ssid','Wi-Fi 名称最多 32 字节（约 10 个汉字）');
  if(key.length<8) return fail('f-wkey','Wi-Fi 密码至少 8 位');
  if(key.length>63) return fail('f-wkey','Wi-Fi 密码最多 63 位');
  const uplinkMode=$('f-uplink-mode').value, uplinkSsid=$('f-campus-ssid').value.trim(), uplinkRadio=$('f-campus-radio').value;
  if(uplinkMode==='wifi'&&!uplinkSsid) return fail('f-campus-ssid','校园 Wi-Fi 名称不能为空');
  if(uplinkMode==='wifi'&&ssidBytes(uplinkSsid)>32) return fail('f-campus-ssid','校园 Wi-Fi 名称最多 32 字节（约 10 个汉字）');
  if(!wifiChanged()&&!accountChanged()&&!extraChanged()&&!uplinkChanged()){ $('saveMsg').textContent='没有需要保存的修改'; $('saveMsg').className='message'; return; }
  if(!on&&!orig.disabled&&!confirm('关闭后所有无线设备都会断开，需要用网线才能重新打开。确定关闭吗？')) return;

  saving=true; $('settingsFields').disabled=true; $('discardBtn').disabled=true;
  btn.disabled=true; btn.textContent='保存中…'; setMessage('正在应用设置…');
  try{
    // 直接调用 rpc：campus-apply 提交后立即回执、后台重载。网络中断或超时时命令可能已经生效，
    // 不能把“没收到回执”当成普通失败，也不能自动重试或更新 orig。
    const r=await rpc('file','exec',{command:'/usr/bin/campus-apply',params:['apply',encodeArg(ssid),encodeArg(key),on?'1':'0',band5?'1':'0',iso,sqm,autoreboot,encodeArg(user),encodeArg(pass),enabled,uplinkMode,encodeArg(uplinkSsid),uplinkRadio]},20000);
    if(!r||r.code!==0){ const err=new Error(out(r)||'路由器没有完成保存'); err.commandFailure=true; throw err; }
    Object.assign(orig,{ssid,key,disabled:!on,band5,isolate:iso==='1',sqm:sqm==='1',autoreboot:autoreboot==='1',user,pass,enable:enabled==='1',uplinkMode,uplinkSsid,uplinkRadio});
    setMessage(on?'已保存，网络正在重新应用':'已保存，Wi-Fi 已关闭','ok');
    setTimeout(loadHome,3000);
  }catch(e){
    if(isConnectionLost(e)) setMessage('连接中断，设置可能已生效。请重新连接后刷新页面核对，不要重复提交。','bad');
    else setMessage('保存失败：'+((e&&e.message)||'路由器没有完成保存'),'bad');
  }finally{
    saving=false;
    $('settingsFields').disabled=!settingsReady;
    $('discardBtn').disabled=false;
    $('discardBtn').classList.toggle('hidden',!hasDraft());
    btn.disabled=!hasDraft(); btn.textContent='保存';
  }
}
function fail(id,message){
  const field=$(id);
  field.setAttribute('aria-invalid','true');
  // 保留帮助提示的 aria-describedby，再把校验消息追加进去。
  const ids=(field.getAttribute('aria-describedby')||'').split(/\s+/).filter(x=>x&&x!=='saveMsg');
  field.setAttribute('aria-describedby',ids.concat('saveMsg').join(' '));
  setMessage(message,'bad');
  field.focus({preventScroll:true});
  field.scrollIntoView({block:'center'});
}
function updateDirty(){
  if(!settingsReady||saving) return;
  const invalid=$('settingsForm').querySelector('[aria-invalid]');
  if(invalid){
    invalid.removeAttribute('aria-invalid');
    const ids=(invalid.getAttribute('aria-describedby')||'').split(/\s+/).filter(x=>x&&x!=='saveMsg');
    if(ids.length) invalid.setAttribute('aria-describedby',ids.join(' ')); else invalid.removeAttribute('aria-describedby');
  }
  const dirty=hasDraft();
  $('saveBtn').disabled=!dirty;
  $('discardBtn').classList.toggle('hidden',!dirty);
  $('discardBtn').textContent='撤销';
  setMessage(dirty?'有未保存的修改':'未修改',dirty?'dirty':'');
}
$('discardBtn').onclick=()=>{
  if(!settingsReady) return loadSettings();
  if(!saving && confirm('撤销本页所有未保存的修改？')) renderSettings();
};
$('settingsForm').onsubmit=e=>{e.preventDefault(); save();};
window.addEventListener('beforeunload',e=>{ if(hasDraft()){ e.preventDefault(); e.returnValue=''; } });

/* ---------------- 首次向导 ---------------- */
async function wizardPending(){ const r=await exec('/usr/bin/campus-wizard',['status']); return r?.code===0 && out(r).trim()==='pending'; }
let wzStep=1, wzBusy=false, wzReturnFocus=null;
const WZ_TEXT={
 1:{title:'设置管理密码',intro:'先给路由器设一个管理密码，以后进入后台都用它。'},
 2:{title:'设置 Wi-Fi',intro:'手机和电脑连的就是这个网络，改完需要重新连接一次。'},
 3:{title:'登录校园网',intro:'填学校给的账号，完成后会自动验证一次，成功才算设置好。'}
};
function wizardFocusable(){
  return [...$('wizard').querySelectorAll('button,input,select,textarea,a[href],[tabindex]')]
    .filter(el=>!el.disabled&&el.tabIndex>=0&&el.getClientRects().length>0&&getComputedStyle(el).visibility!=='hidden');
}
function focusWizardFirst(){
  const step=$('wizard').querySelector('.wz-step:not(.hidden)');
  const first=step&&[...step.querySelectorAll('input,select,textarea')].find(el=>!el.disabled&&el.getClientRects().length>0);
  (first||$('wzClose')).focus({preventScroll:true});
}
function openWizard(fromSettings,opener){
  if(!settingsReady||saving||hasDraft()) return showToast('请先保存或撤销当前修改');
  // 手动打开时记住触发按钮；自动弹出时退回到当前标签，关闭后焦点有处可回。
  const active=opener||document.activeElement;
  const returnable=active&&active!==document.body&&active.getClientRects().length>0&&!active.closest('#login')&&!$('wizard').contains(active);
  wzReturnFocus=returnable?active:(document.querySelector('.tab.active')||document.querySelector('.tab'));
  wzBusy=false;
  wzStep=1;
  $('wz-ssid').value=$('f-ssid').value||'';
  $('wz-key').value=$('f-wkey').value||'';
  $('wz-user').value=$('f-user').value||'';
  $('wz-pass').value=$('f-pass').value||'';
  $('wz-pass1').value=''; $('wz-pass2').value='';
  $('wzStatus').textContent=''; $('wzStatus').className='wz-status';
  $('wizard').classList.remove('hidden');
  $('app').inert=true;
  renderWizard();
  document.body.style.overflow='hidden';
}
function showToast(text){
  let el=$('toast');
  if(!el){ el=document.createElement('div'); el.id='toast'; el.className='toast'; document.body.appendChild(el); }
  el.textContent=text; el.classList.add('show');
  clearTimeout(showToast.t);
  showToast.t=setTimeout(()=>el.classList.remove('show'),6000);
}
function closeWizard(force){
  if(wzBusy&&!force) return;
  const box=$('wizard');
  if(box.classList.contains('hidden')) return;
  box.classList.add('hidden');
  document.body.style.overflow='';
  $('app').inert=false;
  // #wizard 是深链，不是标签；关闭后回到当前标签的 hash。
  if(location.hash==='#wizard') history.replaceState({tab:currentTab},'','#'+currentTab);
  const saved=wzReturnFocus; wzReturnFocus=null;
  const fallback=document.querySelector('.tab.active')||document.querySelector('.tab');
  const target=(saved&&saved.isConnected&&!saved.disabled&&saved.getClientRects().length>0&&!saved.closest('.hidden'))?saved:fallback;
  if(target&&target.getClientRects().length>0) target.focus({preventScroll:true});
  return saved;
}
function renderWizard(){
  document.querySelectorAll('.wz-step').forEach(el=>el.classList.toggle('hidden',Number(el.dataset.step)!==wzStep));
  $('wzStepLabel').textContent='第 '+wzStep+' 步 / 共 3 步';
  $('wzTitle').textContent=WZ_TEXT[wzStep].title;
  $('wzIntro').textContent=WZ_TEXT[wzStep].intro;
  $('wzBack').style.visibility=wzStep===1?'hidden':'visible';
  $('wzNext').textContent=wzStep===3?'完成并验证':'下一步';
  $('wzStatus').textContent=''; $('wzStatus').className='wz-status';
  focusWizardFirst();
}
function wzFail(msg){ const el=$('wzStatus'); el.textContent=msg; el.className='wz-status bad'; return false; }
function wzInfo(msg,cls){ const el=$('wzStatus'); el.textContent=msg; el.className='wz-status '+(cls||''); }

async function wzApplyPassword(){
  const p1=$('wz-pass1').value, p2=$('wz-pass2').value;
  if(p1.length<8) return wzFail('管理密码至少 8 位');
  if(p1!==p2) return wzFail('两次输入的密码不一致');
  wzInfo('正在设置管理密码…');
  const r=await exec('/usr/bin/campus-setpass',[p1]);
  if(!r||r.code!==0) return wzFail('设置失败：'+(out(r)||'请稍后重试'));
  await login(p1);
  return true;
}
function wzCheckWifi(){
  const ssid=$('wz-ssid').value.trim(), key=$('wz-key').value;
  if(!ssid) return wzFail('Wi-Fi 名称不能为空');
  if(ssidBytes(ssid)>32) return wzFail('Wi-Fi 名称最多 32 字节（约 10 个汉字）');
  if(key.length<8) return wzFail('Wi-Fi 密码至少 8 位');
  if(key.length>63) return wzFail('Wi-Fi 密码最多 63 位');
  return true;
}
async function wzApplyWifiFinal(){
  const ssid=$('wz-ssid').value.trim(), key=$('wz-key').value;
  const band5=$('f-band5').checked;
  const changed = ssid!==orig.ssid || key!==orig.key || ($('f-band5').checked!==orig.band5);
  $('f-ssid').value=ssid; $('f-wkey').value=key;
  if(!changed) return;
  await uciSet('wireless','default_radio0',{ssid,key,encryption:'psk2',disabled:'0'});
  await uciSet('wireless','default_radio1',{ssid,key,encryption:'psk2',disabled:band5?'0':'1'});
  await uciCommit('wireless');
  orig.ssid=ssid; orig.key=key; orig.disabled=false; orig.band5=band5;
  await Promise.race([
    exec('/sbin/wifi',['reload']).catch(()=>{}),
    new Promise(r=>setTimeout(r,8000))
  ]);
}
async function wzApplyAccount(){
  const u=$('wz-user').value.trim(), p=$('wz-pass').value;
  if(!u) return wzFail('请填写校园网账号');
  if(!p) return wzFail('请填写校园网密码');
  wzInfo('正在保存账号并登录…');
  // bitsrunlogin-go 1.6.7 只有 debug=true 才写日志；控制中心靠该日志确认登录结果。
  await uciSet('bitsrunlogin-go','config',{username:u,password:p,enabled:'1',debug:'1'});
  await uciCommit('bitsrunlogin-go');
  await exec('/etc/init.d/bitsrunlogin-go',['restart']);
  $('f-user').value=u; $('f-pass').value=p; $('f-enable').checked=true;
  orig.user=u; orig.pass=p; orig.enable=true;
  return true;
}
async function wzVerify(){
  wzInfo('正在验证校园网认证…');
  for(let i=0;i<12;i++){
    await new Promise(r=>setTimeout(r,3000));
    const a=await readAuth();
    if(a.state==='ok'){ wzInfo('验证成功，校园网已登录。','ok'); return true; }
    if(a.state==='fail') return wzFail('认证失败：账号或密码可能不对，请返回上一步修改');
    wzInfo('正在等待认证结果…（'+(i+1)+'/12）');
  }
  return wzFail('暂时没拿到认证结果。可以稍后重试，或到设置里检查账号。');
}
async function wzNext(){
  if(wzBusy) return;
  const btn=$('wzNext');
  wzBusy=true; btn.disabled=true;
  try{
    if(wzStep===1){ if(!(await wzApplyPassword())) return; }
    else if(wzStep===2){ if(!wzCheckWifi()) return; }
    else{
      if(!(await wzApplyAccount())) return;
      const ok=await wzVerify();
      if(!ok) return;
      // 先写完成标记再应用 Wi‑Fi：应用 Wi‑Fi 的瞬间页面可能断网，断网后无法再写标记。
      // 若同步阶段就报错，则立即 reset，避免把失败误记为完成。
      const marked=await exec('/usr/bin/campus-wizard',['done']);
      if(marked?.code!==0) throw new Error(out(marked)||'未能保存向导完成状态');
      wzInfo('校园网已登录，正在应用 Wi-Fi 设置…','ok');
      try {
        await wzApplyWifiFinal();
      } catch(e) {
        await exec('/usr/bin/campus-wizard',['reset']);
        throw e;
      }
      const returnFocus=closeWizard(true);
      loadHome();
      loadSettings().then(ok=>{
        if(ok&&returnFocus&&returnFocus.isConnected&&!returnFocus.disabled&&returnFocus.getClientRects().length>0) returnFocus.focus({preventScroll:true});
      });
      showToast('设置完成。如果手机刚才连着 Wi-Fi，请用新的名称和密码重新连接。');
      return;
    }
    wzStep++; renderWizard();
  }catch(e){
    wzFail('出错了：'+e.message);
  }finally{
    wzBusy=false; btn.disabled=false; btn.textContent=wzStep===3?'完成并验证':'下一步';
  }
}
$('wzNext').onclick=wzNext;
$('wzBack').onclick=()=>{ if(wzBusy) return; if(wzStep>1){ wzStep--; renderWizard(); } };
$('wzClose').onclick=()=>closeWizard(false);
$('toWizard').addEventListener('click',e=>{ e.preventDefault(); e.stopPropagation(); openWizard(true,e.currentTarget); });

/* ---------------- 在线更新 ---------------- */
let upBusy=false, upLatest='', upCheckSeq=0;
function upMsg(t,cls){ const el=$('upStatus'); el.textContent=t; el.className='wz-status '+(cls||''); }
function parseKV(text){ const o={}; String(text||'').split(/\r?\n/).forEach(line=>{ const i=line.indexOf('='); if(i>0) o[line.slice(0,i)]=line.slice(i+1); }); return o; }
function openUpdate(){
  if(saving) return showToast('正在保存，请稍候');
  $('updateDlg').classList.remove('hidden');
  upLatest=''; $('upApply').disabled=true; $('upClose').disabled=false;
  $('upMeta').textContent='当前版本：读取中…'; $('upNotes').classList.add('hidden'); $('upNotes').textContent='';
  upMsg('正在检查更新…');
  checkUpdate();
}
function closeUpdate(){ if(!upBusy) $('updateDlg').classList.add('hidden'); }
async function checkUpdate(){
  const seq=++upCheckSeq;
  const r=await exec('/usr/bin/campus-update',['check']);
  if(seq!==upCheckSeq) return;
  const d=parseKV(out(r));
  if(!r||r.code!==0||d.ok!=='1') return upMsg('检查失败：'+(d.error||out(r)||'请稍后重试'),'bad');
  const cur=d.current||'未知', latest=d.latest||'';
  $('upMeta').textContent='当前版本：v'+cur;
  if(d.update==='1'){
    upLatest=latest;
    $('updateBadge').textContent='v'+latest;
    const notes=(d.notes||'').trim();
    $('upNotes').textContent=notes?('新版本内容：'+notes):'';
    $('upNotes').classList.toggle('hidden',!notes);
    upMsg('发现新版本 v'+latest+'（当前 v'+cur+'），点击「安装更新」开始下载。','');
    $('upApply').disabled=false;
  }else{
    upLatest=''; $('updateBadge').textContent='已是最新';
    upMsg('已是最新版本 v'+cur+'。','ok'); $('upApply').disabled=true;
  }
}
async function applyUpdate(){
  if(upBusy||!upLatest) return;
  upBusy=true; $('upApply').disabled=true; $('upClose').disabled=true;
  upMsg('正在下载并安装 v'+upLatest+'…');
  try{
    const r=await rpc('file','exec',{command:'/usr/bin/campus-update',params:['apply']},180000);
    const d=parseKV(out(r));
    if(!r||r.code!==0||d.ok!=='1') throw new Error(d.error||out(r)||'更新失败');
    if(d.updated==='0'){ upMsg('已是最新版本 v'+(d.version||upLatest)+'。','ok'); return; }
    $('updateBadge').textContent='v'+(d.version||upLatest);
    upMsg('已更新到 v'+(d.version||upLatest)+'，正在刷新页面…','ok');
    setTimeout(()=>location.reload(),1500);
  }catch(e){
    upMsg('更新失败：'+e.message,'bad');
  }finally{
    upBusy=false; $('upClose').disabled=false; $('upApply').disabled=false;
  }
}
$('updateBtn').addEventListener('click',e=>{ e.preventDefault(); openUpdate(); });
$('upClose').onclick=closeUpdate;
$('upCancel').onclick=closeUpdate;
$('upApply').onclick=applyUpdate;
document.addEventListener('keydown',e=>{
  if($('updateDlg').classList.contains('hidden')) return;
  if(e.key==='Escape'){ e.preventDefault(); closeUpdate(); }
});

/* ---------------- 恢复出厂设置 ---------------- */
let rsBusy=false;
function resetMsg(t,cls){ const el=$('rsStatus'); el.textContent=t; el.className='wz-status '+(cls||''); }
function openReset(){
  if(saving) return showToast('正在保存，请稍候');
  $('rsPass').value=''; resetMsg('');
  $('rsConfirm').disabled=false; $('rsClose').disabled=false;
  $('resetDlg').classList.remove('hidden');
  setTimeout(()=>$('rsPass').focus(),30);
}
function closeReset(){ if(rsBusy) return; $('resetDlg').classList.add('hidden'); }
async function doFactoryReset(){
  if(rsBusy) return;
  const pw=$('rsPass').value;
  if(!pw) return resetMsg('请输入当前管理密码','bad');
  rsBusy=true; $('rsConfirm').disabled=true; $('rsClose').disabled=true;
  resetMsg('正在验证管理密码…');
  try{
    await login(pw);
    resetMsg('正在恢复出厂设置…');
    const r=await rpc('file','exec',{command:'/usr/bin/campus-reset',params:['confirm']},30000);
    if(!r||r.code!==0) throw new Error(out(r)||'恢复出厂失败');
    const m=String(r.stdout||'').match(/R3G-Campus-[A-Z0-9]{4}/);
    resetMsg('已恢复出厂设置'+(m?'，新 Wi-Fi 为 '+m[0]+'（开放网络，无密码）':'')+'。路由器正在重启，请重新连接后使用空密码登录，并按向导重新设置。','ok');
    sessionStorage.removeItem('campus_sid'); sid='';
    setTimeout(()=>{ location.reload(); },6000);
  }catch(e){
    resetMsg(/ubus:6|Access denied/i.test(String(e.message))?'管理密码不正确':'恢复出厂失败：'+e.message,'bad');
  }finally{
    rsBusy=false; $('rsConfirm').disabled=false; $('rsClose').disabled=false;
  }
}
$('factoryResetBtn').addEventListener('click',e=>{ e.preventDefault(); openReset(); });
$('rsClose').onclick=closeReset;
$('rsCancel').onclick=closeReset;
$('rsConfirm').onclick=doFactoryReset;
$('rsPass').addEventListener('keydown',e=>{ if(e.key==='Enter'){ e.preventDefault(); doFactoryReset(); } });
document.addEventListener('keydown',e=>{
  if($('resetDlg').classList.contains('hidden')) return;
  if(e.key==='Escape'){ e.preventDefault(); closeReset(); }
});

document.addEventListener('keydown',e=>{
  if($('wizard').classList.contains('hidden')) return;
  if(e.key==='Escape'){ if(wzBusy) return; e.preventDefault(); closeWizard(); return; }
  if(e.key!=='Tab') return;
  const list=wizardFocusable();
  if(!list.length){ e.preventDefault(); return; }
  const first=list[0], last=list[list.length-1], active=document.activeElement;
  if(!$('wizard').contains(active)){ e.preventDefault(); (e.shiftKey?last:first).focus(); return; }
  if(e.shiftKey&&active===first){ e.preventDefault(); last.focus(); }
  else if(!e.shiftKey&&active===last){ e.preventDefault(); first.focus(); }
});

/* ---------- 状态日志 ---------- */
async function loadLog(){
  const [auth,ops]=await Promise.all([
    exec('/usr/bin/tail',['-n','120',LOG]),
    exec('/usr/bin/tail',['-n','80','/var/log/campus.log'])
  ]);
  const at=out(auth).trim(), ot=out(ops).trim();
  $('authLog').textContent=at||(auth&&auth.code!==0?'读取不到认证日志（认证服务可能未运行）。':'认证日志为空。');
  $('opLog').textContent=ot||'暂无后台操作记录。';
  $('logUpdated').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
}

/* ---------- 导航与启动 ---------- */
const TAB_NAMES=['home','devices','settings','log'];
const TAB_TITLES={home:'首页',devices:'连接的设备',settings:'设置',log:'状态日志'};
let currentTab='home';
function tabFromHash(hash=location.hash){
  const name=String(hash||'').replace(/^#/,'');
  return TAB_NAMES.includes(name)?name:null;
}
function showLogin(){
  clearInterval(timer); clearInterval(speedTimer);
  settingsEpoch++; settingsReady=false; orig={};
  sid=''; sessionStorage.removeItem('campus_sid');
  $('settingsForm').reset(); $('pw').value='';
  $('diagBox').classList.add('hidden');
  document.querySelectorAll('#wizard input').forEach(el=>el.value='');
  $('app').classList.add('hidden'); $('login').classList.remove('hidden');
  closeWizard(true);
  document.title='登录 · 校园网路由器';
  document.querySelector('.login-head').append(sphere);
  syncSphere();
}
function showApp(){
  $('login').classList.add('hidden'); $('app').classList.remove('hidden');
  $('globe').append(sphere);
  const wizardHash=location.hash==='#wizard';
  switchTab(tabFromHash()||'home',{history:wizardHash?'none':'replace'});
  loadSettings().then(async ready=>{
    if(!ready) return;
    if(wizardHash){ openWizard(false); return; }
    // pending 只说明向导还没标完成；账号已配置完整时不再每次登录自动弹窗，手动入口保留。
    if(orig.user&&orig.pass) return;
    if(currentTab!=='home'||saving||hasDraft()||!$('wizard').classList.contains('hidden')) return;
    if(await wizardPending() && settingsReady && currentTab==='home' && !saving && !hasDraft() && $('wizard').classList.contains('hidden')) openWizard(false);
  });
  startSpeed(); clearInterval(timer); timer=setInterval(loadHome,20000);
}

function switchTab(name,opts={}){
  if(!TAB_NAMES.includes(name)) name='home';
  const historyMode=opts.history===undefined?'push':opts.history;
  if(historyMode==='push'&&location.hash!=='#'+name) history.pushState({tab:name},'','#'+name);
  else if(historyMode==='replace'&&location.hash!=='#'+name) history.replaceState({tab:name},'','#'+name);
  currentTab=name;
  TAB_NAMES.forEach(p=>$('page-'+p).classList.toggle('hidden',p!==name));
  document.querySelectorAll('.tab').forEach(t=>{const on=t.dataset.tab===name; t.classList.toggle('active',on); if(on) t.setAttribute('aria-current','page'); else t.removeAttribute('aria-current');});
  document.title=TAB_TITLES[name]+' · 校园网路由器';
  $('savebar').classList.toggle('hidden',name!=='settings');
  if(name==='home') loadHome();
  if(name==='devices') loadDevices().then(renderDevices).catch(()=>{});
  if(name==='settings' && settingsReady && !saving && !hasDraft()) loadSettings();
  if(name==='log') loadLog();
  syncSphere();
  window.scrollTo(0,0);
}
function syncTabFromHash(){
  if($('app').classList.contains('hidden')) return;
  const name=tabFromHash()||'home';
  if(name!==currentTab||$('page-'+name).classList.contains('hidden')) switchTab(name,{history:false});
}
window.addEventListener('popstate',syncTabFromHash);
window.addEventListener('hashchange',()=>{ if(tabFromHash()) syncTabFromHash(); });
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>switchTab(t.dataset.tab));
$('saveBtn').onclick=save;
document.querySelectorAll('#settingsForm input,#settingsForm select').forEach(el=>{el.addEventListener('input',updateDirty);el.addEventListener('change',updateDirty);});
$('deviceLink').onclick=()=>switchTab('devices');
$('wifiLink').onclick=()=>switchTab('settings');
$('diagBtn').onclick=diagnose;
$('reconnectBtn').onclick=reconnect;
$('repairBtn').onclick=repairNetwork;
$('refreshBtn').onclick=async()=>{
  const button=$('refreshBtn'); button.disabled=true; lastDiag=null;
  $('h-updated').textContent='正在检查…';
  try{ await loadHome(); if(sid) startSpeed(); }finally{ button.disabled=false; }
};
$('logRefreshBtn').onclick=loadLog;
$('f-uplink-mode').addEventListener('change',()=>{ syncUplinkUI(); updateDirty(); });
$('logoutBtn').onclick=()=>{
  if(saving) return showToast('正在保存，请稍候');
  if(!hasDraft()||confirm('退出后未保存的修改将丢失，仍要退出吗？')) showLogin();
};
$('toDevices').onclick=e=>{e.preventDefault();switchTab('devices');};

$('loginForm').onsubmit=async e=>{
  e.preventDefault(); const v=$('pw').value;
  const btn=$('loginBtn'); if(btn.disabled) return;
  $('loginErr').textContent=''; btn.disabled=true; btn.textContent='正在连接…';
  try{ await login(v); $('pw').value=''; showApp(); }
  catch(err){
    $('loginErr').textContent=/ubus:6|Access denied/i.test(err.message)?'管理密码不正确，请重试':
      '暂时无法连接路由器，请确认已连上它的 Wi-Fi 或 LAN 口。';
  }finally{ btn.disabled=false; btn.textContent='进入控制中心'; }
};

/* 球体：按真实字符宽高比绘制，任何字体下都是正圆 */
const sphere=$('sphere'), reduced=matchMedia('(prefers-reduced-motion: reduce)');
const COLS=48; let ROWS=28,frame;
function measureCell(){
  const cs=getComputedStyle(sphere), fs=parseFloat(cs.fontSize)||8;
  const lh=parseFloat(cs.lineHeight)||fs*1.02;
  let cw=fs*0.6;
  try{const ctx=document.createElement('canvas').getContext('2d');ctx.font=fs+'px '+cs.fontFamily;cw=ctx.measureText('M').width||cw}catch(e){}
  ROWS=Math.max(10,Math.round(COLS*(cw/lh)));
}
function renderSphere(t){
  const ramp=' ..::++#%@', a=t*.00013+.45,b=.38;
  const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b);
  const cx=COLS/2,cy=ROWS/2; const lin=[];
  for(let y=0;y<ROWS;y++){
    let s='';
    for(let x=0;x<COLS;x++){
      const nx=(x+.5-cx)/cx, ny=(y+.5-cy)/cy, r=nx*nx+ny*ny;
      if(r>1){s+=' ';continue}
      const pz=Math.sqrt(1-r);
      const ry=ny*cb-pz*sb, z=ny*sb+pz*cb;
      const lon=Math.atan2(nx*ca+z*sa,z*ca-nx*sa),lat=Math.asin(ry);
      const grid=Math.max(Math.pow(Math.abs(Math.cos(lon*6)),12), Math.pow(Math.abs(Math.cos(lat*6)),14));
      const light=Math.max(0,-.55*nx-.45*ny+.7*pz);
      const d=Math.min(1,.09+.24*light+.76*grid+.53*Math.pow(r,12));
      s+=ramp[Math.floor(d*(ramp.length-1))];
    }
    lin.push(s);
  }
  sphere.textContent=lin.join('\n');
}
// 只在登录或首页可见时更新字符球；减少动态效果时保留静态图。
function syncSphere(){
  clearInterval(frame);
  if(document.hidden || !sphere.getClientRects().length) return;
  measureCell();
  const draw=()=>renderSphere(reduced.matches?0:performance.now());
  draw();
  if(!reduced.matches) frame=setInterval(draw,125);
}
addEventListener('resize',syncSphere);
document.addEventListener('visibilitychange',syncSphere);
reduced.addEventListener?.('change',syncSphere);

(async function init(){
  if(!sid){ showLogin(); return; }
  try{ await rpc('system','info'); showApp(); }
  catch(e){ sessionStorage.removeItem('campus_sid'); sid=''; showLogin(); }
})();
/* 控制中心必须连上路由器才有意义，离线缓存只会让改动看不到，这里主动清掉 */
if('serviceWorker' in navigator){
  navigator.serviceWorker.getRegistrations().then(rs=>rs.forEach(r=>r.unregister())).catch(()=>{});
  if(window.caches) caches.keys().then(ks=>ks.forEach(k=>caches.delete(k))).catch(()=>{});
}
