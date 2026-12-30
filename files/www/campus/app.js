'use strict';
const RPC='/ubus', NULLSID='00000000000000000000000000000000';
const LOG='/var/run/bitsrunlogin-go/bitsrunlogin-go.log';
let sid=sessionStorage.getItem('campus_sid')||'';
let timer=null, speedTimer=null, lastSample=null;
let orig={ssid:'',key:'',disabled:false,user:'',pass:'',enable:true,uplinkMode:'ethernet',uplinkSsid:'HQXY-LG',uplinkRadio:'radio1',uplinkSection:'campus_sta'};
let devices=[], speedHist=[], speedUpHist=[], homeEpoch=0, uplinkDev='wan';
let upstreamLabel='读取中';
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
const uiVersion=new URL(document.currentScript.src).searchParams.get('v');
if(uiVersion) document.querySelectorAll('[data-ui-version]').forEach(el=>{el.textContent=' v'+uiVersion;});
const MB=1048576;
const out=r=>(r&&typeof r==='object')?(r.stdout||''):String(r||'');
// 传参不用 base64（R3G 默认镜像没有 base64 命令）；转成 \xHH 字节转义，由远端 printf '%b' 还原。
function encodeArg(value){ const bytes=new TextEncoder().encode(String(value??'')); let out=''; bytes.forEach(v=>{out+='\\x'+v.toString(16).padStart(2,'0')}); return out; }

let routerOffset=480;
function routerTime(ms){return new Date(ms+routerOffset*60000).toISOString().slice(11,19);}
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
  if(kb>0) return Math.round(kb*1024)+' B/s';
  return '0 B/s';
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
  const candidates=list.filter(i=>i.up).flatMap(i=>(i.route||[])
    .filter(r=>r.target==='0.0.0.0'&&Number(r.mask)===0&&!r.table)
    .map(r=>({i,metric:Number(r.metric??i.metric??0)})));
  const withDefault=candidates.sort((a,b)=>a.metric-b.metric)[0]?.i;
  const chosen=withDefault||list.find(i=>i.up&&['wan','wwan'].includes(i.interface)&&i['ipv4-address']?.[0]?.address);
  if(!chosen) return {up:false,ip:'',dev:'wan'};
  return {
    up:!!chosen.up,
    ip:((chosen['ipv4-address']||[{}])[0]||{}).address||'',
    dev:chosen.l3_device||chosen.device||'wan'
  };
}

async function routerTimeMs(){
  const sec=Number(out(await exec('/bin/date',['+%s'])).trim());
  return Number.isFinite(sec)&&sec>0?sec*1000:Math.floor(Date.now()/1000)*1000;
}
async function readAuth(){
  const [res,interval]=await Promise.all([
    exec('/usr/bin/tail',['-n','120',LOG]),
    uciGet('bitsrunlogin-go','config','duration').catch(()=>null)
  ]);
  const text=out(res);
  if(!text||/No such file|cannot open/i.test(text)) return {state:'unknown',detail:'读取不到认证日志'};
  const lines=text.split('\n').filter(Boolean);
  let lastOk=null,lastJson=null,lastFail=null;
  for(const ln of lines){
    const m=ln.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
    // 本机 bitsrunlogin-go 用 UTC 写不带时区的时间戳，不能按手机本地时间解析。
    const ts=m?Date.parse(m[1].replace(' ','T')+'Z'):null;
    if(!Number.isFinite(ts)) continue;
    // 守护进程会在同一秒先报告未登录，再完成重登；以日志顺序判断最终状态。
    if(/已登录|登录成功/.test(ln)){ lastOk=ts; lastFail=null; }
    if(/"error"\s*:\s*"([^"]*)"/.test(ln)){ lastJson=ln; if(/"error"\s*:\s*"(?!ok)[^"]*"/.test(ln)) lastFail=ts; }
    if(/未登录|登录失败|认证失败|密码错误|login failed/i.test(ln)) lastFail=ts;
  }
  // 路由器首次联网前 NTP 可能尚未同步；日志时间与本机时钟可能相差数月。
  // 以路由器自己的 UTC epoch 判断日志新鲜度，避免把刚登录成功误判成旧结果。
  // system.info.localtime 是本地墙面时间，不是 UTC epoch，所以改问 /bin/date。
  const now=await routerTimeMs();
  // 四次检查都没收到结果就不再显示正常；读不到配置时兼容旧版的 20 分钟窗口。
  const maxAge=interval>0?Math.min(1200,4*interval):1200;
  const fresh=ts=>ts&&ts<=now&&now-ts<maxAge*1000;
  let onlineIp='',total='';
  if(lastJson){
    const ipm=lastJson.match(/"online_ip"\s*:\s*"([^"]*)"/);
    const totm=lastJson.match(/"online_device_total"\s*:\s*"([^"]*)"/);
    if(ipm) onlineIp=ipm[1]; if(totm) total=totm[1];
  }
  if(lastOk>now||lastFail>now) return {state:'unknown',detail:'认证日志时间超前，请核对设备时间'};
  if(fresh(lastFail)&&(!lastOk||lastFail>=lastOk)) return {state:'fail',detail:'认证服务报告登录失败',onlineIp,total};
  if(fresh(lastOk)) return {state:'ok',detail:'校园网认证有效',checkedAt:lastOk,onlineIp,total};
  if(lastOk) return {state:'stale',detail:`上次登录成功在 ${ago((now-lastOk)/1000)}前，暂未收到新结果`,onlineIp,total};
  return {state:'unknown',detail:'日志里没有可用的认证结果',onlineIp,total};
}

/* ---------- 设备 ---------- */
// 运行频率优先于配置。仅旧固件缺少频段时才回退到 R3G 的 radio 编号。
function apBand(radioKey,radio,iface){
  const rc=radio?.config||{}, ic=iface?.config||{};
  for(const value of [rc.band,ic.band,rc.hwmode,ic.hwmode,radioKey,iface?.section,ic.device,iface?.device]){
    const s=String(value||'').trim().toLowerCase();
    if(/^(5g(hz)?|11a)$|(?:^|_)radio1$/.test(s)) return '5 GHz';
    if(/^(2(\.?4)?g(hz)?|11[gb])$|(?:^|_)radio0$/.test(s)) return '2.4 GHz';
  }
  return '';
}
function collectAps(wl){
  const aps=[];
  for(const [key,radio] of Object.entries(wl||{})){
    if(radio?.up===false||radio?.disabled) continue;
    for(const iface of radio?.interfaces||[]){
      const c=iface.config||{}, device=iface.ifname||iface.device;
      if(c.mode==='ap'&&device) aps.push({device,band:apBand(key,radio,iface),ssid:c.ssid||''});
    }
  }
  return aps;
}
async function readStations(ap){
  const params={device:ap.device};
  const [assoc,info]=await Promise.all([
    rpc('iwinfo','assoclist',params).catch(()=>null),
    rpc('iwinfo','info',params).catch(()=>null)
  ]);
  if(!Array.isArray(assoc?.results)) return null;
  const freq=Number(info?.frequency);
  const band=freq>=2400&&freq<2500?'2.4 GHz':freq>=4900&&freq<5925?'5 GHz':ap.band;
  return assoc.results.filter(c=>c.authorized!==false&&c.associated!==false).map(c=>({
    mac:c.mac,wifi:true,band,signal:Number.isFinite(c.signal)&&c.signal<0?c.signal:null,time:c.connected_time,txRate:c.tx?.rate,rxRate:c.rx?.rate
  }));
}
let deviceEpoch=0, deviceWarning='';
async function loadDevices(wl){
  const epoch=++deviceEpoch;
  if(wl===undefined) wl=await rpc('network.wireless','status').catch(()=>null);
  if(epoch!==deviceEpoch) return;
  const [assoc,wired,arpText,leasesText]=await Promise.all([
    Promise.all(collectAps(wl).map(readStations)),exec('/usr/bin/campus-clients'),
    readFile('/proc/net/arp'),readFile('/tmp/dhcp.leases')
  ]);
  if(epoch!==deviceEpoch) return;
  const missing=[];
  if(!wl||assoc.includes(null)) missing.push('无线');
  if(wired?.code!==0) missing.push('有线');
  deviceWarning=missing.length?missing.join('、')+'设备读取不完整':'';
  // ARP 和租约可能在设备离开后保留数分钟甚至数小时，只用于补充已确认终端的信息。
  const leases=new Map(), addresses=new Map(), connected=new Map();
  for(const line of leasesText.split('\n')){
    const [,mac,ip,name]=line.trim().split(/\s+/);
    if(mac&&ip) leases.set(mac.toLowerCase(),{ip,name:name==='*'?'':name});
  }
  for(const line of arpText.split('\n')){
    const [ip,,flags,mac,,dev]=line.trim().split(/\s+/);
    if(dev==='br-lan'&&(Number(flags)&2)) addresses.set(mac.toLowerCase(),ip);
  }
  function add(link){
    const mac=String(link.mac||'').toLowerCase();
    if(!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)||mac==='00:00:00:00:00:00') return;
    const lease=leases.get(mac), autoName=lease?.name||guessName(mac);
    connected.set(mac,{...link,mac,autoName,name:deviceNames[mac]||autoName,ip:lease?.ip||addresses.get(mac)||''});
  }
  if(wired?.code===0) for(const line of out(wired).split('\n')){
    const [mac,port]=line.trim().split(/\s+/);
    if(/^lan[12]$/.test(port)) add({mac,wifi:false,port:port.toUpperCase()});
  }
  // 从网线切回 Wi-Fi 时旧桥记录可能尚未过期，实时关联表优先。
  for(const stations of assoc) for(const link of stations||[]) add(link);
  devices=[...connected.values()];
  rememberClients(leases);
}
// Ping 只辅助定位；校园网未认证时也可能允许 ICMP，甚至把网页重定向到登录页。
// 用两份内容很小、可识别的 HTTPS 响应验证路由器出口，不发送用户信息。
const WEB_CHECKS=[
  {key:'apple',name:'Apple',host:'www.apple.com'},
  {key:'baidu',name:'百度',host:'www.baidu.com'}
];
async function probeWeb(){
  const result=await exec('/usr/bin/campus-webcheck');
  const status=result?.code===0?parseKV(out(result)):{};
  const sites=await Promise.all(WEB_CHECKS.map(async({key,name,host})=>{
    const ok=status[key]==='ok';
    // 已经拿到对应 HTTPS 内容时无需再次查 DNS。失败时不要把 DNS 服务器自身当成解析结果。
    if(ok) return {name,ok,dns:true};
    const lookup=await exec('/usr/bin/nslookup',[host]);
    const dns=lookup?.code===0&&/Name:\s*\S+[\s\S]*?Address(?: \d+)?:\s*\d+(?:\.\d+){3}/i.test(out(lookup));
    return {name,ok,dns,unavailable:status[key]!=='failed'};
  }));
  const passed=sites.filter(site=>site.ok).length;
  const unknown=passed===0&&sites.some(site=>site.unavailable);
  return {sites,internet:unknown?null:passed>0,partial:passed>0&&passed<sites.length,dns:sites.every(site=>site.dns)};
}
function webSummary(web){
  if(!web) return ['未连接','请检查上游网络','bad'];
  if(web.internet===null) return ['未确认','请重新登录；若仍未确认，请检查检测组件','warn'];
  if(web.partial) return ['部分可达',web.sites.find(s=>!s.ok).name+' 网页检测未通过','warn'];
  if(!web.dns) return ['解析异常','DNS 未能返回有效地址','bad'];
  if(!web.internet) return ['访问异常','HTTPS 网页验证未通过','bad'];
  return ['可访问','路由器已验证两个 HTTPS 站点','ok'];
}
async function probePing(){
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

async function currentAuth(){
  const [a,service,enabled]=await Promise.all([readAuth(),rpc('service','list',{name:'bitsrunlogin-go'}).catch(()=>null),
    uciGet('bitsrunlogin-go','config','enabled').catch(()=>null)]);
  const running=service?Object.values(service['bitsrunlogin-go']?.instances||{}).some(i=>i.running):null;
  const reason=enabled==='0'?'自动认证已关闭':running===false?'认证服务未运行':running===null?'认证服务状态未知':'';
  if(reason) return {state:'unknown',running,detail:reason};
  return {...a,running};
}
// 仅在手动诊断时发出无凭据的跨站请求。opaque 只能证明收到了响应，不能验证正文。
async function probeBrowser(){
  if(navigator.onLine===false) return {level:'bad',title:'浏览器报告离线',detail:'请检查本机 Wi-Fi 或网络设置'};
  const ctl=new AbortController(), stop=setTimeout(()=>ctl.abort(),4200);
  try{
    await Promise.any(['https://www.apple.com/library/test/success.html','https://www.baidu.com/robots.txt'].map(url=>
      fetch(url,{mode:'no-cors',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:ctl.signal})));
    return {level:'ok',title:'本机收到网页响应',detail:'浏览器可连接至少一个测试站点，不代表所有应用均可访问'};
  }catch(e){return {level:'warn',title:'浏览器侧未确认',detail:'本机浏览器没有收到测试站响应；这不代表路由器出口异常。可能受本机 DNS、代理、VPN 或浏览器网络策略影响。'};}
  finally{clearTimeout(stop);ctl.abort();}
}
function renderHealth(up,auth,web,wifiOn){
  const authState=auth.state==='ok'?'ok':auth.state==='fail'?'bad':'warn';
  const rows=[
    ['路由器','正常','设备在线','ok'],
    ['Wi-Fi',wifiOn?'已开启':'已关闭',wifiOn?'无线网络可用':'已关闭，请在设置中开启',wifiOn?'ok':'bad'],
    ['上游网络',up.up?'已连接':'未连接',up.up?(up.ip?'地址 '+up.ip:'已获取地址'):'检查 HQXY-LG 或网线',up.up?'ok':'bad'],
    ['认证服务',auth.running===true?'运行中':auth.running===false?'已停止':'待确认',auth.running?'自动检查登录状态':auth.detail,auth.running?'ok':'warn'],
    ['校园认证',auth.state==='ok'?'已登录':auth.state==='fail'?'认证失败':'待确认',auth.detail+(auth.checkedAt?' · '+routerTime(auth.checkedAt):''),authState],
    ['互联网',...webSummary(web)]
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
async function loadHome(previous=null){
  if(!sid) return;
  const epoch=++homeEpoch;
  try{
    const [sys,board,dump,wl,auth]=await Promise.all([
      rpc('system','info'),
      rpc('system','board').catch(()=>null),
      rpc('network.interface','dump'),
      rpc('network.wireless','status').catch(()=>null),
      currentAuth()
    ]);
    if(epoch!==homeEpoch) return;
    if(currentTab==='settings'&&settingsReady&&!saving&&backupSlots.some(i=>orig.backups[i])){
      const active=Number(await authOption('campus_pool_active').catch(()=>null));
      if(epoch!==homeEpoch) return;
      if(settingsReady&&!saving&&[1,2,3].includes(active)){ orig.active=active; renderAccountStatus(); }
    }
    const up=pickUplink(dump); uplinkDev=up.dev||'wan';
    upstreamLabel=!up.up?'上游断开':/sta|wlan|wwan/.test(up.dev)?'校园 Wi-Fi':up.dev==='wan'?'有线 WAN':'网络出口';

    let wifiOn=false,ssid='';
    if(wl){
      const radios=Object.values(wl);
      wifiOn=radios.some(r=>r?.up&&!r.disabled&&r.interfaces?.some(i=>i.config?.mode==='ap'));
      // 与设备列表共用同一份 AP/频段解析，不再重复遍历裸 interfaces。
      const ap=collectAps(wl).filter(a=>a.ssid).pop();
      if(ap) ssid=ap.ssid;
    }
    $('lanIp').textContent=dump.interface?.find(i=>i.interface==='lan')?.['ipv4-address']?.[0]?.address||location.hostname;
    // 仅复用刚刚完成的手动诊断；不跨刷新或上游地址变化复用历史成功结果。
    const sameLink=previous&&previous.dev===up.dev&&previous.ip===up.ip;
    const [web]=await Promise.all([up.up?(sameLink?previous.web:probeWeb()):null,loadDevices(wl)]);
    if(epoch!==homeEpoch) return;
    renderClients();
    // 上游都没连上时，旧的“已登录”日志不能当作当前认证状态。
    const authView=up.up?auth:Object.assign({},auth,{state:auth.state==='fail'?'fail':'unknown',detail:up.up?auth.detail:'上游未连接，无法确认'});

    $('i-model').textContent=(board&&board.model)||'—';
    $('i-uptime').textContent=fmtUptime(sys.uptime||0);
    $('i-version').textContent=(board&&board.release&&(board.release.distribution+' '+board.release.version))||'—';
    const used=sys.memory.total-sys.memory.available, mpct=Math.round(used/sys.memory.total*100);
    $('i-mem').textContent=mpct+'%';
    const load=(sys.load||[0,0,0])[0]/65536;
    $('i-load').textContent=load.toFixed(2);

    renderHealth(up,authView,web,wifiOn);
    const s=judge({up,auth:authView,web});
    $('h-status').textContent=s.title;
    $('h-desc').textContent=s.desc;
    $('h-status').className='st-'+s.level;
    if(s.level==='ok'&&$('pill').classList.contains('bad')&&!reduced.matches)
      $('pill').animate([{transform:'scale(.55)'},{transform:'scale(1.45)',offset:.48},{transform:'none'}],{duration:680,easing:'ease-out'});
    $('pill').textContent=s.pill; $('pill').className='pill '+s.level;
    $('h-desc').classList.toggle('hidden',s.level==='ok');

    $('a-auth').textContent=authText(authView);
    $('a-auth').className='val '+(authView.state==='ok'?'good':authView.state==='fail'?'bad':'');
    const dup=(authView.state==='ok')&&s.level==='ok';
    $('authLine').classList.toggle('hidden',dup);
    $('a-wifi').textContent=wifiOn?(ssid||'—'):'已关闭';
    $('h-updated').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  }catch(e){
    if(epoch!==homeEpoch) return;
    if(String(e.message).includes('Access denied')||String(e.message).includes('ubus:6')) return showLogin();
    $('pill').textContent='连接中断'; $('pill').className='pill bad';
    $('h-desc').classList.remove('hidden');
    deviceEpoch++; devices=[]; deviceWarning='设备状态待确认'; renderClients();
    $('authLine').classList.add('hidden');
    $('healthToggle').disabled=true;
    $('healthChecks').replaceChildren(Object.assign(document.createElement('p'),{className:'health-loading',textContent:'无法确认当前链路状态'}));
    $('h-updated').textContent='更新失败';
    $('h-status').textContent='读取状态失败';
    $('h-status').className='st-bad';
    $('h-desc').textContent='路由器没有返回状态，请稍后刷新或点“网络诊断”。';
  }
}
function authText(a){
  return {ok:'正常',fail:'失败',stale:'待确认',unknown:'待确认'}[a.state]||'待确认';
}
function judge({up,auth,web}){
  if(!up.up) return {level:'bad',title:'上游未连接',desc:'路由器没有拿到上游地址，请检查校园 Wi-Fi 或网线。',pill:'未联网'};
  if(web.internet===null) return {level:'warn',title:'联网状态待确认',desc:'未能在路由器上完成 HTTPS 检测，请稍后刷新。',pill:'待确认'};
  if(auth.state==='fail') return web.internet
    ?{level:'warn',title:'校园认证异常',desc:'路由器仍能访问测试网页，但认证服务报告了失败，请检查账号。',pill:'注意'}
    :{level:'bad',title:'可能需要重新认证',desc:'校园网认证和网页检测均未通过，请检查账号或点“重新连接”。',pill:'需处理'};
  if(web.partial) return {level:'warn',title:'部分站点可达',desc:webSummary(web)[1]+'，请运行网络诊断查看详情。',pill:'注意'};
  if(!web.dns) return {level:'bad',title:'DNS 解析异常',desc:'路由器无法正常解析测试域名，网页可能打不开。',pill:'需处理'};
  if(!web.internet) return {level:'bad',title:'网页访问异常',desc:'域名可以解析，但两个 HTTPS 测试均未通过。请检查校园认证和路由器时间。',pill:'未联网'};
  if(auth.running===false) return {level:'warn',title:'网页可达，认证服务已停止',desc:auth.detail,pill:'注意'};
  if(auth.state!=='ok') return {level:'warn',title:'网页可达，认证待确认',desc:'路由器可以访问测试网页，尚未收到近期的认证成功记录。',pill:'待确认'};
  return {level:'ok',title:'路由器联网正常',desc:'路由器已验证两个 HTTPS 站点。',pill:'已联网'};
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
/* 两分钟的真实采样；网格由 CSS 绘制，Canvas 只更新流量点。 */
const SPARK_N=60;
let sparkRAF=0, speedEpoch=0;
function displayRate(key,value){
  const el=$('a-'+key), [num,unit='']=typeof value==='number'?fmtSpeed(value).split(' '):[value];
  if(el.textContent!==num && !reduced.matches){
    el.animate([{opacity:.25,transform:'translateY(5px) scale(.97)'},{opacity:1,transform:'translateY(-1px) scale(1.025)',offset:.65},{transform:'none'}],{duration:430,easing:'ease-out'});
  }
  el.textContent=num; $(key+'Unit').textContent=unit;
}
function drawSpark(animate=false){
  cancelAnimationFrame(sparkRAF);
  const c=$('spark'), w=c.clientWidth,h=c.clientHeight;
  if(!w||!h||document.hidden) return;
  const ctx=c.getContext('2d'), d=Math.min(2,window.devicePixelRatio||1);
  if(!ctx) return;
  c.width=Math.round(w*d); c.height=Math.round(h*d);
  ctx.setTransform(d,0,0,d,0,0);
  const step=w<650?9:12, rows=Math.floor(h/(2*step))-2;
  const cols=Math.ceil(w/step), stride=cols/SPARK_N;
  const start=performance.now(), light=document.documentElement.dataset.theme==='light';
  const series=[speedHist,speedUpHist].map((hist,k)=>{
    const scale=Math.max(.02,...hist);
    const color=ctx.createLinearGradient(0,h/2,0,k?h:0);
    color.addColorStop(0,k?(light?'#0c9d77':'#3cc9a0'):(light?'#2673dc':'#5096ff'));
    color.addColorStop(1,k?'#74e9c2':'#70d6ff');
    return {hist,scale,color,dir:k?1:-1};
  });
  // 每个采样占一段等宽时间，线性插值。窄屏合并同一列中的峰值。
  function paint(now){
    const t=animate&&!reduced.matches?Math.min(1,Math.max(0,(now-start)/570)):1;
    const spring=t===1?1:1-Math.exp(-6*t)*Math.cos(8*t);
    ctx.clearRect(0,0,w,h);
    for(const {hist,scale,color,dir} of series){
      ctx.fillStyle=color; ctx.beginPath();
      for(let i=0;i<cols;i++){
        const x=w-step*(i+.5), p=i/stride+(1-t)**3;
        const idx=hist.length-1-Math.floor(p), frac=p%1;
        let v=(hist[idx]||0)*(1-frac)+(hist[idx-1]||0)*frac;
        if(stride<1) for(let j=1;j<1/stride;j++) v=Math.max(v,hist[idx-j]||0);
        const height=Math.max(0,rows*v/scale-.4)*(idx===hist.length-1?spring:1);
        for(let j=0;j<=Math.ceil(height);j++){
          const r=j?step*.36*Math.min(1,Math.sqrt(height-j+1)):step*(.18+.13*Math.min(1,height));
          const y=h/2+dir*step*(j+1);
          ctx.moveTo(x+r,y); ctx.arc(x,y,r,0,2*Math.PI);
        }
      }
      ctx.fill();
    }
    if(t<1 && !document.hidden) sparkRAF=requestAnimationFrame(paint);
  }
  paint(start);
}
function startSpeed(){
  clearInterval(speedTimer);
  const epoch=++speedEpoch;
  lastSample=null;
  let busy=false;
  async function sample(){
    if(busy||document.hidden) return;
    busy=true;
    const [now]=await Promise.all([readNetDev().catch(()=>null),pollUsage().catch(()=>null)]);
    busy=false;
    if(epoch!==speedEpoch) return;
    if(!now||!lastSample||lastSample.dev!==now.dev||now.t-lastSample.t>6000){
      displayRate('down','—'); displayRate('up','—');
      speedHist=[]; speedUpHist=[]; drawSpark();
    }else{
      const dt=(now.t-lastSample.t)/1000;
      if(dt<=.5) return;
      const down=Math.max(0,(now.rx-lastSample.rx)/MB/dt);
      const upv=Math.max(0,(now.tx-lastSample.tx)/MB/dt);
      displayRate('down',down); displayRate('up',upv);
      speedHist.push(down); speedUpHist.push(upv);
      if(speedHist.length>SPARK_N){ speedHist.shift(); speedUpHist.shift(); }
      drawSpark(true);
    }
    lastSample=now;
  }
  drawSpark(); sample(); speedTimer=setInterval(sample,2000);
}

/* ---------- 诊断 ---------- */
async function repairNetwork(){
  if($('repairBtn').disabled||$('diagBtn').disabled||$('reconnectBtn').disabled) return;
  if(!confirm('将重新获取上游地址并重启校园网认证，可能短暂断网。继续吗？')) return;
  const buttons=[$('repairBtn'),$('diagRepair')].filter(Boolean);
  buttons.forEach(b=>{b.disabled=true;b.textContent='修复中…';});
  $('diagBtn').disabled=$('reconnectBtn').disabled=true;
  try{
    const started=await routerTimeMs();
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
    const {internet,dns,auth,running,partial}=check;
    const status=internet===null?'网页访问待确认':partial?'仅部分站点可达':!dns?'DNS 解析异常':!internet?'网页暂不可达':'外网可达';
    if(receipt) return showToast(receipt+status+'，请查看诊断结果。');
    if(running===false) return showToast(`已执行修复，${status}。认证服务未运行。`);
    const confirmed=auth.state==='ok'&&auth.checkedAt>=started;
    if(internet&&!partial&&dns&&confirmed&&running) return showToast('修复完成，校园网已登录，外网可达。');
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
  let check=null;
  try{
    const [sys,dump,auth,ping,web,client]=await Promise.all([
      rpc('system','info'),
      rpc('network.interface','dump'),
      currentAuth(),probePing(),probeWeb(),probeBrowser()
    ]);
    const up=pickUplink(dump);
    const {dns,partial,sites}=web;
    const running=auth.running;
    check={internet:up.up&&web.internet,dns,partial,auth,running,client,dev:up.dev,ip:up.ip,web};

    rows.push(['路由器运行','ok','已连续运行 '+fmtUptime(sys.uptime||0)]);
    rows.push([up.up?'已获取上游地址':'没有上游地址',up.up?'ok':'bad',up.up?('地址 '+up.ip):'请检查 HQXY-LG 信号或网线']);
    rows.push(running===null?['认证服务状态未知','warn','未能读取服务状态']:
      [running?'认证服务在运行':'认证服务未运行',running?'ok':'bad',running?'':'可在“高级管理”中检查服务']);
    rows.push([auth.state==='ok'?'认证有效':auth.state==='fail'?'认证失败':'认证待确认',auth.state==='ok'?'ok':auth.state==='fail'?'bad':'warn',auth.detail]);
    rows.push([client.title,client.level,client.detail]);
    rows.push([ping?'IP 可达':'IP 未响应',ping?'ok':'warn','Ping 只检测 IP 连通性，不能确认网页可用']);
    rows.push([dns?'DNS 解析正常':'DNS 解析异常',dns?'ok':'bad',dns?'两个测试域名均可解析':'未能解析：'+sites.filter(s=>!s.dns).map(s=>s.name).join('、')]);
    sites.forEach(site=>rows.push([site.name+' · HTTPS',site.ok?'ok':site.unavailable?'warn':'bad',
      site.ok?'网页内容验证通过':site.unavailable?'检测工具不可用':'未收到预期网页，可能超时或被重定向']));
  }catch(e){
    rows.push(['检查过程中出错','warn',e.message]);
  }finally{ $('diagBtn').disabled=false; }
  const mark={ok:'[ 正常 ]',bad:'[ 异常 ]',warn:'[ 未知 ]'};
  const hint=(()=>{
    if(!check) return '未完成检查，暂时无法判断网络状态。';
    if(!check.ip) return '请先检查校园 Wi-Fi 或网线。';
    if(check.internet===null) return '无法运行网页检测，不能只靠 Ping 判断联网状态。';
    if(check.partial) return '只有部分测试站点可达。请对比打不开的域名与其他网站，检查 DNS 和代理设置。';
    if(!check.dns) return '路由器解析域名失败，请检查上游网络和 DNS。';
    if(!check.internet) return '路由器解析成功但 HTTPS 检测未通过。请核对设备时间和校园网登录状态。';
    if(check.auth.state==='fail') return '网页可达，但校园认证报告失败。请检查账号或重新连接。';
    if(check.running!==true) return check.auth.detail+'，上网可用但无法确认自动重连。';
    if(check.client.level!=='ok') return '路由器出口正常，请核对本机的 DNS、代理、VPN 或浏览器限制。';
    return '路由器能打开两个测试网页。若本机仍无法访问，请检查本机的 DNS、代理、VPN 和默认网络。';
  })();
  box.innerHTML='<div class="diag-title">检查结果<button type="button" id="closeDiag" class="link-inline">收起</button></div>'+rows.map(r=>
    '<div class="diag-row"><span class="'+r[1]+'">'+mark[r[1]]+'</span><div><b>'+escapeHtml(r[0])+'</b><small>'+escapeHtml(r[2]||'')+'</small></div></div>'
  ).join('')+'<p class="diag-hint">'+hint+'<br>检查时间 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+'</p><div class="diag-actions"><button id="diagRepair" class="ghost" type="button">尝试自动修复</button><button id="diagSettings" class="ghost" type="button">打开设置</button></div>';
  $('closeDiag').onclick=()=>{ box.classList.add('hidden'); $('diagBtn').focus(); };
  const routerHealthy=check?.internet===true&&check.auth.state==='ok'&&check.running===true;
  $('diagRepair').disabled=!!routerHealthy;
  $('diagRepair').textContent=routerHealthy?'路由器侧无需修复':'尝试自动修复';
  $('diagRepair').title=routerHealthy?'路由器网络与认证检查均正常；自动修复只会重连上游并重新认证。':'';
  $('diagRepair').onclick=repairNetwork;
  $('diagSettings').onclick=()=>switchTab('settings');
  loadHome(check);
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
    const a=await currentAuth();
    showToast(a.state==='ok'?'已重新连接，认证正常。':'已重新连接，但认证状态仍是「'+authText(a)+'」。可以运行网络诊断查看原因。');
  }catch(e){
    showToast('重新连接失败：'+e.message);
  }finally{ btn.disabled=false; btn.textContent=old; }
}

/* 设备图标仅按主机名推断，不虚构型号或时延。 */
function icon(name){ return `<svg class="icon" aria-hidden="true"><use href="#ic-${name}"/></svg>`; }
function deviceIcon(d){
  if(/phone|android|手机|pixel|redmi|ipad|vivo|oppo/i.test(d.name)) return icon('phone');
  if(/book|laptop|笔记本/i.test(d.name)) return icon('laptop');
  if(/win|pc|desktop|电脑/i.test(d.name)) return icon('monitor');
  return icon(d.wifi?'devices':'lan');
}
let lastCards='';
function renderClients(){
  $('a-devices').textContent=deviceWarning&&!devices.length?'—':(deviceWarning?'至少 ':'')+devices.length+' 台';
  const cards=devices.map(d=>`<button type="button" class="client" data-client="${escapeHtml(d.mac)}">
    ${deviceIcon(d)}<span class="device-main"><b>${escapeHtml(d.name)}${peerIp&&peerIp===d.ip?'<em>本机</em>':''}</b><small>${escapeHtml(d.ip||'地址未知')}</small></span>
    <span class="band ${d.wifi?'wireless':'wired'}">${icon(d.wifi?'wifi':'lan')}${escapeHtml(linkLabel(d))}</span></button>`).join('');
  const html=cards+(deviceWarning?`<p class="hint">${deviceWarning}</p>`:cards?'':'<p class="hint">暂无在线设备</p>');
  if(html!==lastCards){
    const grid=$('homeDevices'), old=new Map([...grid.querySelectorAll('[data-client]')].map(el=>[el.dataset.client,el]));
    const live=new Set(devices.map(d=>d.mac));
    if(!reduced.matches&&currentTab==='home') for(const [mac,el] of old){
      if(live.has(mac)) continue;
      const rect=el.getBoundingClientRect(),ghost=el.cloneNode(true);
      ghost.removeAttribute('data-client'); ghost.inert=true;
      Object.assign(ghost.style,{position:'fixed',top:rect.top+'px',left:rect.left+'px',width:rect.width+'px',pointerEvents:'none'});
      grid.after(ghost); ghost.animate([{opacity:1},{opacity:0,transform:'scale(.87) translateY(8px)'}],{duration:210}).onfinish=()=>ghost.remove();
    }
    const focused=document.activeElement?.dataset.client;
    grid.innerHTML=html;lastCards=html;
    for(const el of grid.querySelectorAll('[data-client]')){
      if(!old.has(el.dataset.client)&&!reduced.matches) el.animate([{opacity:0,transform:'translateY(12px) scale(.94)'},{opacity:1,transform:'none'}],{duration:480,easing:'cubic-bezier(.25,1.46,.44,1)'});
      if(focused===el.dataset.client) el.focus({preventScroll:true});
    }
  }
  if(currentTab==='devices') renderDevices();
  if(currentTab==='topology') renderMap();
  paintUsage();
}
function focusClient(mac){
  switchTab('devices',{keepDevices:true});
  const item=[...$('deviceList').querySelectorAll('[data-mac]')].find(btn=>btn.dataset.mac===mac);
  if(!item) return;
  item.focus({preventScroll:true});
  item.closest('li').scrollIntoView({block:'center',behavior:reduced.matches?'instant':'smooth'});
}
$('homeDevices').onclick=e=>{
  const client=e.target.closest('[data-client]');
  if(client) focusClient(client.dataset.client);
};

/* 拓扑的路径和节点使用同一坐标系。设备较多时按圈扩展，可拖动和缩放。 */
let mapScale=1, mapX=0, mapY=0, mapDrag=null, mapNodeDrag=null, mapIgnoreClick=false, mapKey='';
const mapNodePositions=new Map();
function placeMap(){
  const scene=$('mapScene');
  const limitX=scene.clientWidth*mapScale/2, limitY=scene.clientHeight*mapScale/2;
  mapX=Math.max(-limitX,Math.min(limitX,mapX)); mapY=Math.max(-limitY,Math.min(limitY,mapY));
  scene.style.transform=`translate(${mapX}px,${mapY}px) scale(${mapScale})`;
  $('zoomIn').disabled=mapScale>=2; $('zoomOut').disabled=mapScale<=.4;
}
function linkLabel(d){
  return d.wifi?(d.band||'Wi-Fi'):'有线 · '+d.port;
}
function nodeInfo(d){
  return linkLabel(d)+(Number.isFinite(d.signal)?` · ${d.signal} dBm`:'');
}
function linkStrength(d){return d.signal?Math.min(.9,Math.max(.22,(d.signal+95)/65)):.72;}
function mapCurve(cx,cy,x,y){return `M${cx} ${cy} Q${(cx+x)/2+(y-cy)*.16} ${(cy+y)/2-(x-cx)*.16} ${x} ${y}`;}
function renderMap(){
  const view=$('mapWindow'), scene=$('mapScene'), w=view.clientWidth,h=view.clientHeight;
  if(!w||!h) return;
  const list=devices;
  $('mapCount').textContent=deviceSummary();
  const key=JSON.stringify([w,h,upstreamLabel,peerIp,list.map(d=>[d.mac,d.name,linkLabel(d)])]);
  if(key===mapKey){
    scene.querySelectorAll('[data-client] small').forEach((el,i)=>el.textContent=nodeInfo(list[i]));
    scene.querySelectorAll('g path:first-child').forEach((el,i)=>el.style.opacity=linkStrength(list[i]));
    return;
  }
  mapKey=key;
  const compact=w<600, capacity=compact?8:10, rings=Math.max(1,Math.ceil(list.length/capacity));
  const width=Math.max(w,compact?348:680)*rings,height=Math.max(h,compact?490:460)*rings;
  const resize=!scene.children.length||scene.clientWidth!==width||scene.clientHeight!==height;
  scene.style.width=width+'px'; scene.style.height=height+'px';
  const cx=width/2,cy=height/2;
  let paths='', nodes='';
  list.forEach((d,i)=>{
    const ring=Math.floor(i/capacity), n=Math.min(capacity,list.length-ring*capacity);
    const angle=(i%capacity)*Math.PI*2/n+(compact?(n%2?-.5:-.5+1/n)*Math.PI:-.48)+ring*.16;
    // 竖屏把椭圆向四角撑开，给长设备名和信号值留出空间。
    const spread=v=>compact?Math.sign(v)*Math.pow(Math.abs(v),.7):v;
    const x=cx+spread(Math.cos(angle))*(cx-(compact?55:68))*(ring+1)/rings;
    const y=cy+spread(Math.sin(angle))*(cy-76)*(ring+1)/rings;
    const pos=mapNodePositions.get(d.mac), nx=pos?.x??x, ny=pos?.y??y;
    const curve=mapCurve(cx,cy,nx,ny);
    paths+=`<g class="${d.wifi?'wireless':'wired'}" data-link-mac="${escapeHtml(d.mac)}"><path d="${curve}" style="opacity:${linkStrength(d)}"/><path class="packet" data-stream="${escapeHtml(d.mac)}" pathLength="100" d="${curve}" style="animation-delay:-${i*.47}s"/></g>`;
    nodes+=`<button class="node" type="button" style="left:${nx}px;top:${ny}px;--delay:${Math.min(i,8)*40}ms" data-client="${escapeHtml(d.mac)}">
      <i>${deviceIcon(d)}</i><b>${peerIp&&peerIp===d.ip?'本机 · ':''}${escapeHtml(d.name)}</b><small>${escapeHtml(nodeInfo(d))}</small></button>`;
  });
  scene.innerHTML=`<svg width="100%" height="100%" aria-hidden="true">${paths}<path class="wan-line" d="M${cx} ${cy}v-${compact?98:128}"/></svg>
    <div class="wan-node">${icon(/Wi-Fi/.test(upstreamLabel)?'wifi':'lan')}${upstreamLabel}</div>
    <button class="node center-node" type="button" aria-label="R3G 首页"><i class="hub">${icon('router')}</i><b>R3G</b></button>${nodes}`;
  if(resize) fitMap(); else placeMap();
  paintUsage();
}
$('zoomOut').onclick=()=>{ mapScale=Math.max(.4,mapScale/1.2); placeMap(); };
$('zoomIn').onclick=()=>{ mapScale=Math.min(2,mapScale*1.2); placeMap(); };
$('fitMap').onclick=()=>{ mapNodePositions.clear();mapKey='';renderMap();fitMap(); };
function fitMap(){
  mapScale=Math.min(1,$('mapWindow').clientWidth/$('mapScene').clientWidth,$('mapWindow').clientHeight/$('mapScene').clientHeight);
  mapX=mapY=0; placeMap();
}
$('mapScene').onclick=e=>{
  const node=e.target.closest('button');
  if(!node) return;
  if(mapIgnoreClick){mapIgnoreClick=false;return;}
  node.dataset.client?openClient(node.dataset.client):switchTab('home');
};
$('mapScene').onpointerdown=e=>{
  const node=e.target.closest('.node[data-client]');
  if(!node||!e.isPrimary||e.button!==0) return;
  mapNodeDrag={node,mac:node.dataset.client,x:e.clientX,y:e.clientY,left:parseFloat(node.style.left),top:parseFloat(node.style.top),moved:false};
  node.setPointerCapture(e.pointerId);
};
$('mapScene').onpointermove=e=>{
  const d=mapNodeDrag;if(!d||!e.isPrimary) return;
  const dx=(e.clientX-d.x)/mapScale,dy=(e.clientY-d.y)/mapScale;
  if(!d.moved&&Math.hypot(dx,dy)<5) return;
  d.moved=true;d.node.classList.add('is-dragging');
  const x=d.left+dx,y=d.top+dy;d.node.style.left=x+'px';d.node.style.top=y+'px';mapNodePositions.set(d.mac,{x,y});
  const group=[...$('mapScene').querySelectorAll('[data-link-mac]')].find(el=>el.dataset.linkMac===d.mac);
  if(group){group.classList.add('node-moving');const cx=$('mapScene').clientWidth/2,cy=$('mapScene').clientHeight/2,path=mapCurve(cx,cy,x,y);group.querySelectorAll('path').forEach(el=>el.setAttribute('d',path));}
};
$('mapScene').onpointerup=$('mapScene').onpointercancel=e=>{
  const d=mapNodeDrag;if(!d)return;mapNodeDrag=null;
  d.node.classList.remove('is-dragging');
  const group=[...$('mapScene').querySelectorAll('[data-link-mac]')].find(el=>el.dataset.linkMac===d.mac);group?.classList.remove('node-moving');
  if(d.moved){mapIgnoreClick=true;d.node.classList.add('was-dragged');setTimeout(()=>d.node.classList.remove('was-dragged'),360);}
};
$('mapWindow').onpointerdown=e=>{
  if(e.button!==0||e.target.closest('button')||!e.isPrimary) return;
  mapDrag={x:e.clientX-mapX,y:e.clientY-mapY};
  e.currentTarget.setPointerCapture(e.pointerId);
  e.currentTarget.classList.add('dragging');
};
$('mapWindow').onpointermove=e=>{
  if(!mapDrag||!e.isPrimary) return;
  mapX=e.clientX-mapDrag.x; mapY=e.clientY-mapDrag.y; placeMap();
};
$('mapWindow').onlostpointercapture=e=>{ mapDrag=null; e.currentTarget.classList.remove('dragging'); };

/* ---------- 设备页 ---------- */
function deviceSummary(){
  const count=devices.length?`${devices.length} 台设备在线`:'';
  if(deviceWarning) return [count,deviceWarning].filter(Boolean).join(' · ');
  return count||'暂无在线设备';
}
function renderDevices(){
  const ul=$('deviceList');
  const focused=ul.contains(document.activeElement)?document.activeElement.dataset.mac:null;
  $('d-count').textContent=deviceSummary();
  renderHistory();
  if(!devices.length){ ul.replaceChildren(); return; }
  ul.innerHTML=devices.map(d=>{
    const sub=[d.ip,linkLabel(d)].filter(Boolean).join(' / ');
    let side=Number.isFinite(d.signal)?'<span class="device-signal">'+signalBar(d.signal)+'</span> '+signalText(d.signal):'在线';
    if(d.time>0) side+='<br>'+(d.time<60?'不到 1 分钟':ago(d.time));
    return '<li><span class="device-icon">'+deviceIcon(d)+'</span>'+
      '<span class="device-main"><b>'+escapeHtml(d.name)+(peerIp&&peerIp===d.ip?'<em>本机</em>':'')+'</b><small>'+escapeHtml(sub)+'</small>'+
      '<small data-traffic="'+escapeHtml(d.mac)+'"></small></span>'+
      '<span class="device-side">'+side+'<button class="device-rename" data-mac="'+escapeHtml(d.mac)+'" type="button">详情</button></span></li>';
  }).join('');
  ul.querySelectorAll('.device-rename').forEach(btn=>btn.onclick=()=>openClient(btn.dataset.mac));
  if(focused) [...ul.querySelectorAll('.device-rename')].find(btn=>btn.dataset.mac===focused)?.focus({preventScroll:true});
  paintUsage();
}
$('clientClose').onclick=()=>$('clientSheet').close();
$('clientForm').onsubmit=saveClient;
$('historyList').onclick=e=>{const item=e.target.closest('[data-history]');if(item) openClient(item.dataset.history);};

/* ---------- 设置 ---------- */
let settingsReady=false, saving=false, settingsEpoch=0;
const ssidBytes=value=>new TextEncoder().encode(value).length;
function hasDraft(){ return settingsReady && (wifiChanged()||accountChanged()||extraChanged()||uplinkChanged()); }
function setMessage(text,kind=''){
  $('savebar').classList.toggle('idle',kind==='idle');
  $('saveMsg').textContent=text;
  $('saveMsg').className='message'+(kind?' '+kind:'');
}
const backupSlots=[2,3];
const authOption=option=>uciGet('bitsrunlogin-go','config',option);
const slotName=slot=>slot===1?'主账号':`备用账号 ${slot-1}`;
function renderAccountStatus(){
  const count=backupSlots.filter(i=>orig.backups[i]).length;
  const active=orig.enable&&orig.user?`当前认证账号：${slotName(orig.active)}`:orig.user?'自动重连已关闭':'尚未设置主账号';
  $('accountStatus').textContent=active+' · '+(count?`已设 ${count} 个备用账号`:'最多可添加 2 个备用账号');
}
function syncBackupUI(){
  $('addBackup').classList.toggle('hidden',backupSlots.every(i=>!$('backup-'+i).classList.contains('hidden')));
  for(const i of backupSlots){
    const saved=orig.backups[i]&&orig.backups[i]===$('f-user'+i).value.trim();
    $('f-pass'+i).placeholder=saved?'密码已保存，留空不修改':'校园网密码';
  }
}
function renderBackups(){
  for(const i of backupSlots){
    $('f-user'+i).value=orig.backups[i]; $('f-pass'+i).value='';
    $('backup-'+i).classList.toggle('hidden',!orig.backups[i]);
  }
  renderAccountStatus(); syncBackupUI();
}
$('addBackup').onclick=()=>{
  const i=backupSlots.find(slot=>$('backup-'+slot).classList.contains('hidden'));
  if(!i) return;
  const row=$('backup-'+i);
  row.classList.remove('hidden'); syncBackupUI();
  if(!reduced.matches) row.animate([{opacity:0,transform:'translateY(-7px) scale(.97)'},{opacity:1,transform:'none'}],{duration:400,easing:'cubic-bezier(.27,1.56,.44,1)'});
  $('f-user'+i).focus();
};
document.querySelectorAll('[data-remove-account]').forEach(button=>button.onclick=()=>{
  const i=Number(button.dataset.removeAccount);
  $('f-user'+i).value=''; $('f-pass'+i).value='';
  $('backup-'+i).classList.add('hidden'); updateDirty(); $('addBackup').focus();
});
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
    const ar=await exec('/usr/bin/campus-autoreboot',['schedule']);
    if(ar?.code!==0) throw new Error('无法读取定时重启设置');
    const [on,period,at]=out(ar).trim().split(/\s+/);
    next.autoreboot=on==='on'; next.period=period||'daily'; next.at=at||'04:00';
    const [duration,enabled,active,primary,b2,b3]=await Promise.all(
      ['duration','enabled','campus_pool_active','campus_pool1_username','campus_pool2_username','campus_pool3_username'].map(authOption));
    next.interval=duration||'30'; next.enable=enabled==='1';
    next.active=['2','3'].includes(active)?Number(active):1;
    next.backups={2:b2||'',3:b3||''};
    // Legacy devices have only username/password. Never show the active backup as the primary.
    if(!primary&&next.active!==1) throw new Error('缺少主账号配置');
    next.user=primary||await authOption('username')||'';
    next.pass=await authOption(primary?'campus_pool1_password':'password')||'';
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
    $('f-period').value=orig.period; $('f-at').value=orig.at;
    const interval=$('f-interval');
    if(![...interval.options].some(o=>o.value===orig.interval)) interval.add(new Option(orig.interval+' 秒',orig.interval));
    interval.value=orig.interval;
    $('f-user').value=orig.user; $('f-pass').value=orig.pass; $('f-enable').checked=orig.enable;
    renderBackups();
    $('f-uplink-mode').value=orig.uplinkMode; $('f-campus-ssid').value=orig.uplinkSsid; $('f-campus-radio').value=orig.uplinkRadio;
    syncUplinkUI();
    updateDirty();
}
function wifiChanged(){ return $('f-ssid').value.trim()!==orig.ssid||$('f-wkey').value!==orig.key||(!$('f-wifi').checked)!==orig.disabled||$('f-band5').checked!==orig.band5; }
function extraChanged(){ return ($('f-isolate').checked!==(!orig.isolate))||($('f-sqm').checked!==orig.sqm)||scheduleChanged(); }
function scheduleChanged(){return $('f-autoreboot').checked!==orig.autoreboot||($('f-autoreboot').checked&&($('f-period').value!==orig.period||$('f-at').value!==orig.at));}
function changedParts(){
  return [accountChanged()?'A':'',wifiChanged()||$('f-isolate').checked===orig.isolate?'W':'',uplinkChanged()?'U':'',$('f-sqm').checked!==orig.sqm?'S':'',scheduleChanged()?'R':''].join('');
}
function accountChanged(){ return $('f-interval').value!==orig.interval||$('f-user').value.trim()!==orig.user||$('f-pass').value!==orig.pass||$('f-enable').checked!==orig.enable||
  backupSlots.some(i=>$('f-user'+i).value.trim()!==orig.backups[i]||$('f-pass'+i).value!==''); }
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
  const parts=changedParts(),interval=$('f-interval').value,period=$('f-period').value,at=$('f-at').value;
  const backups={},poolArgs=[];
  if(parts.includes('A')){
    const users=new Set();
    for(const i of [1,...backupSlots]){
      const suffix=i===1?'':i,uid='f-user'+suffix,pid='f-pass'+suffix;
      const name=$(uid).value.trim(),secret=$(pid).value;
      const keep=i!==1&&name&&name===orig.backups[i]&&!secret;
      if(i===1&&!name&&(enabled==='1'||backupSlots.some(n=>$('f-user'+n).value.trim()))) return fail(uid,'请先填写主账号');
      if(!name&&secret) return fail(uid,`请填写${slotName(i)}`);
      if(i!==1&&!name&&orig.backups[i]&&!$('backup-'+i).classList.contains('hidden')) return fail(uid,'请填写账号，或点移除删除备用账号');
      if(name&&users.has(name)) return fail(uid,'账号不能重复');
      if(name&&!secret&&!keep) return fail(pid,`请填写${slotName(i)}的密码`);
      if(ssidBytes(name)>128||/[\x00-\x1f\x7f]/.test(name)) return fail(uid,'账号最多 128 字节，不能包含控制字符');
      if(ssidBytes(secret)>256||/[\x00-\x1f\x7f]/.test(secret)) return fail(pid,'密码最多 256 字节，不能包含控制字符');
      users.add(name);
      if(i!==1){ backups[i]=name; poolArgs.push(encodeArg(name),keep?'@keep':encodeArg(secret)); }
    }
  }
  if(autoreboot==='1'&&!at) return fail('f-at','请选择重启时间');
  if(parts.includes('W')&&!ssid) return fail('f-ssid','Wi-Fi 名称不能为空');
  if(ssidBytes(ssid)>32) return fail('f-ssid','Wi-Fi 名称最多 32 字节（约 10 个汉字）');
  if(parts.includes('W')&&ssidBytes(key)<8) return fail('f-wkey','Wi-Fi 密码至少 8 位');
  if(parts.includes('W')&&ssidBytes(key)>63) return fail('f-wkey','Wi-Fi 密码最多 63 位');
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
    const params=['apply',encodeArg(ssid),parts.includes('W')?encodeArg(key):'',on?'1':'0',band5?'1':'0',iso,sqm,autoreboot,
      parts.includes('A')?encodeArg(user):'',parts.includes('A')?encodeArg(pass):'',enabled,
      uplinkMode,encodeArg(uplinkSsid),uplinkRadio,parts,interval===orig.interval?'':interval,period,at,...poolArgs];
    const r=await rpc('file','exec',{command:'/usr/bin/campus-apply',params},20000);
    if(!r||r.code!==0){ const err=new Error(out(r)||'路由器没有完成保存'); err.commandFailure=true; throw err; }
    const {id:ticket,active}=parseKV(out(r));
    if(parts.includes('A')&&!['1','2','3'].includes(active)){
      setMessage('路由器未确认账号设置，请更新控制中心后重新读取。','bad'); return;
    }
    if(ticket){
      setMessage('配置已写入，正在确认服务状态…');
      let result;
      for(let i=0;i<12;i++){
        await new Promise(resolve=>setTimeout(resolve,1250));
        if(!sid) return;
        result=parseKV(out(await exec('/usr/bin/campus-apply',['status'])));
        if(result.id===ticket&&result.state!=='pending') break;
      }
      if(result?.id!==ticket||result.state!=='done'){
        setMessage(result?.id===ticket&&result.state==='error'?'配置已保存，应用异常：'+result.detail:'配置已写入，尚未确认服务状态，请重新连接后核对。','bad');
        return;
      }
    }
    Object.assign(orig,{interval,period,at,ssid,key,disabled:!on,band5,isolate:iso==='1',sqm:sqm==='1',autoreboot:autoreboot==='1',user,pass,enable:enabled==='1',uplinkMode,uplinkSsid,uplinkRadio});
    if(parts.includes('A')){ orig.backups=backups; orig.active=Number(active); renderBackups(); }
    setMessage(ticket?'已保存，配置已回读并应用':'已保存，等待路由器应用','ok');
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
  syncBackupUI();
  $('upstream').textContent=$('f-uplink-mode').value==='wifi'?'校园 Wi-Fi':'有线 WAN';
  $('wifiState').textContent=$('f-wifi').checked?'Wi-Fi':'Wi-Fi 已关闭';
  $('wifiState').parentElement.classList.toggle('off',!$('f-wifi').checked);
  if(reduced.matches) syncFlow();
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
  $('scheduleFields').classList.toggle('hidden',!$('f-autoreboot').checked);
  const parts=changedParts(), affected=devices.filter(d=>d.wifi).length;
  const impact=parts.includes('W')?`Wi-Fi 将重载，影响 ${affected} 台无线设备${deviceWarning?'（统计不完整）':''}`:
    parts.includes('U')?'切换上游会短暂断网':parts.includes('A')?'只更新认证设置，不重载 Wi-Fi':parts.includes('S')?'仅调整队列和维护设置，不重载 Wi-Fi':'不影响当前连接';
  setMessage(dirty?impact:'未修改',dirty?'dirty':'idle');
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
  if(backupSlots.some(i=>orig.backups[i]===u)) return wzFail('主账号不能与备用账号重复');
  wzInfo('正在保存账号并登录…');
  // bitsrunlogin-go 1.6.7 只有 debug=true 才写日志；控制中心靠该日志确认登录结果。
  await uciSet('bitsrunlogin-go','config',{username:u,password:p,campus_pool1_username:u,campus_pool1_password:p,campus_pool_active:'1',enabled:'1',debug:'1'});
  await uciCommit('bitsrunlogin-go');
  await exec('/etc/init.d/bitsrunlogin-go',['restart']);
  $('f-user').value=u; $('f-pass').value=p; $('f-enable').checked=true;
  orig.user=u; orig.pass=p; orig.enable=true; orig.active=1; renderAccountStatus();
  return true;
}
async function wzVerify(){
  wzInfo('正在验证校园网认证…');
  for(let i=0;i<12;i++){
    await new Promise(r=>setTimeout(r,3000));
    const a=await currentAuth();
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
  $('upTitle').textContent='检查更新';
  $('updateDlg').classList.remove('hidden');
  upLatest=''; $('upApply').disabled=true; $('upClose').disabled=false;
  $('upMeta').textContent='当前版本：读取中…'; $('upNotes').classList.add('hidden'); $('upNotes').textContent='';
  upMsg('正在检查更新…');
  checkUpdate();
}
function closeUpdate(){ if(!upBusy){upCheckSeq++;$('updateDlg').classList.add('hidden');} }
async function checkUpdate(){
  const seq=++upCheckSeq;
  const r=await rpc('file','exec',{command:'/usr/bin/campus-update',params:['check']},90000).catch(e=>({code:-1,stdout:e.message}));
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
  $('upTitle').textContent='正在更新控制中心'; $('upApply').textContent='更新中…';
  upMsg('正在准备 v'+upLatest+'…');
  const bar=$('updateProgress');bar.removeAttribute('value');bar.classList.remove('hidden');
  $('upCancel').disabled=true;
  let polling=false;
  const progress=setInterval(async()=>{
    if(polling) return;
    polling=true;
    const state=parseKV(out(await exec('/usr/bin/campus-update',['status'])));
    polling=false;
    if(!upBusy||!Number(state.total)) return;
    const install=state.phase==='install';
    bar.max=2*Number(state.total); bar.value=(install?Number(state.total):0)+Number(state.step)-1;
    upMsg((install?'安装并回读':'下载并校验')+' · '+state.step+' / '+state.total);
  },1000);
  try{
    let d={};
    for(;;){
      const r=await rpc('file','exec',{command:'/usr/bin/campus-update',params:['apply']},1800000);
      d=parseKV(out(r));
      if(!r||r.code!==0||d.ok!=='1') throw new Error(d.error||out(r)||'更新失败');
      if(d.pending!=='1') break;
      const total=Number(d.total)||1, step=Number(d.step)||0;
      bar.max=2*total; bar.value=d.phase==='download'?step:0;
      upMsg(d.phase==='prepare'?'正在准备分段更新…':`下载并校验 · ${step} / ${total}`);
    }
    $('upTitle').textContent='更新完成';
    if(d.updated==='0'){ upMsg('已是最新版本 v'+(d.version||upLatest)+'。','ok'); return; }
    $('updateBadge').textContent='v'+(d.version||upLatest);
    upMsg('已更新到 v'+(d.version||upLatest)+'，正在刷新页面…','ok');
    setTimeout(()=>location.reload(),1500);
  }catch(e){
    const timeout=String(e.message||e)==='ubus:7';
    $('upTitle').textContent=isConnectionLost(e)?'更新结果待确认':timeout?'更新暂时中断':'未完成更新';
    upMsg(isConnectionLost(e)?'连接中断，安装结果待确认。重新登录后核对版本，请勿立即重试。':timeout?'单次更新调用超时。请重新检查版本后再继续，分段更新会保留已校验文件。':'更新失败：'+e.message,'bad');
  }finally{
    clearInterval(progress);bar.classList.add('hidden');$('upCancel').disabled=false;
    upBusy=false; upLatest=''; $('upClose').disabled=false; $('upApply').textContent='安装更新';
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
function renderTimeline(auth,ops){
  const events=[];
  let previous='';
  for(const line of auth.split('\n')){
    const match=line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/);
    if(!match) continue;
    const title=/未登录/.test(line)?'检测到校园网掉线':/登录失败|认证失败|密码错误|login failed with error:/i.test(line)?'校园网认证失败':/登录成功/.test(line)?'校园网重新登录成功':/已登录/.test(line)?'校园认证正常':'';
    if(!title) continue;
    const time=Date.parse(match[1].replace(' ','T')+'Z')+routerOffset*60000;
    if(!Number.isFinite(time)) continue;
    if(title==='校园认证正常'&&previous===title) events.pop();
    events.push({time,title});previous=title;
  }
  for(const line of ops.split('\n')){
    const match=line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+\[[^\]]+\]\s+(.+)$/);
    if(!match) continue;
    const time=Date.parse(match[1].replace(' ','T')+'Z');
    if(Number.isFinite(time)) events.push({time,title:match[2]});
  }
  $('timeline').innerHTML=events.reverse().sort((a,b)=>b.time-a.time).slice(0,35).map(({time,title})=>
    `<li class="${/失败|掉线|异常|未确认/.test(title)?'issue':''}"><time>${new Date(time).toISOString().slice(5,19).replace('T',' ')}</time><span>${escapeHtml(title)}</span></li>`).join('')||'<li>暂无可用事件</li>';
}
async function loadLog(){
  const session=sid;
  const [auth,ops]=await Promise.all([
    exec('/usr/bin/tail',['-n','120',LOG]),
    exec('/usr/bin/tail',['-n','80','/var/log/campus.log'])
  ]);
  if(!sid||sid!==session) return;
  const at=out(auth).trim(), ot=out(ops).trim();
  renderTimeline(at,ot);
  $('authLog').textContent=at||(auth&&auth.code!==0?'读取不到认证日志（认证服务可能未运行）。':'认证日志为空。');
  $('opLog').textContent=ot||'暂无后台操作记录。';
  $('logUpdated').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
}

/* ---------- 导航与启动 ---------- */
const TAB_NAMES=['home','devices','topology','settings','log'];
const TAB_TITLES={home:'首页',devices:'连接的设备',topology:'网络拓扑',settings:'设置',log:'状态日志'};
let currentTab='home';
function tabFromHash(hash=location.hash){
  const name=String(hash||'').replace(/^#/,'');
  return TAB_NAMES.includes(name)?name:null;
}
function showLogin(){
  clearInterval(timer); clearInterval(speedTimer); resetUsage();
  settingsEpoch++; settingsReady=false; orig={};
  sid=''; sessionStorage.removeItem('campus_sid');
  $('settingsForm').reset(); $('pw').value='';
  $('diagBox').classList.add('hidden');
  document.querySelectorAll('#wizard input').forEach(el=>el.value='');
  $('app').classList.add('hidden'); $('login').classList.remove('hidden');
  closeWizard(true);
  document.title='登录 · 校园网路由器';
  homeEpoch++; speedEpoch++; cancelAnimationFrame(sparkRAF);
  deviceEpoch++; deviceWarning=''; devices=[]; mapKey=''; $('mapScene').replaceChildren(); $('homeDevices').replaceChildren(); lastCards='';
  $('deviceList').replaceChildren();
  $('snapshotSheet').close();$('snapshotList').replaceChildren();
  for(const id of ['timeline','authLog','opLog','diagBox']) $(id).replaceChildren();
  $('lanIp').textContent=$('a-devices').textContent=$('a-wifi').textContent='—';
}
function showApp(){
  $('login').classList.add('hidden'); $('app').classList.remove('hidden');
  const wizardHash=location.hash==='#wizard';
  switchTab(tabFromHash()||'home',{history:wizardHash?'none':'replace',keepDevices:true});
  loadSettings().then(async ready=>{
    if(!ready) return;
    if(wizardHash){ openWizard(false); return; }
    // pending 只说明向导还没标完成；账号已配置完整时不再每次登录自动弹窗，手动入口保留。
    if(orig.user&&orig.pass) return;
    if(currentTab!=='home'||saving||hasDraft()||!$('wizard').classList.contains('hidden')) return;
    if(await wizardPending() && settingsReady && currentTab==='home' && !saving && !hasDraft() && $('wizard').classList.contains('hidden')) openWizard(false);
  });
  if(currentTab!=='home') loadHome();
  getPeer(); startSpeed(); clearInterval(timer); timer=setInterval(()=>{ if(!document.hidden) loadHome(); },20000);
}

function switchTab(name,opts={}){
  if(!TAB_NAMES.includes(name)) name='home';
  const historyMode=opts.history===undefined?'push':opts.history;
  if(historyMode==='push'&&location.hash!=='#'+name) history.pushState({tab:name},'','#'+name);
  else if(historyMode==='replace'&&location.hash!=='#'+name) history.replaceState({tab:name},'','#'+name);
  currentTab=name;
  document.querySelector('.tabs').style.setProperty('--pos',TAB_NAMES.indexOf(name));
  TAB_NAMES.forEach(p=>$('page-'+p).classList.toggle('hidden',p!==name));
  document.querySelectorAll('.tab').forEach(t=>{const on=t.dataset.tab===name; t.classList.toggle('active',on); if(on) t.setAttribute('aria-current','page'); else t.removeAttribute('aria-current');});
  document.title=TAB_TITLES[name]+' · 校园网路由器';
  $('savebar').classList.toggle('hidden',name!=='settings');
  if(name==='home'){ loadHome(); drawSpark(); }
  if(name==='devices'||name==='topology'){
    if(name==='topology') renderMap(); else renderDevices();
    if(!opts.keepDevices) loadDevices().then(renderClients).catch(()=>showToast('读取设备失败'));
  }
  if(name==='settings' && settingsReady && !saving && !hasDraft()) loadSettings();
  if(name==='log') loadLog();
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
  const button=$('refreshBtn'); button.disabled=true;
  $('h-updated').textContent='正在检查…';
  try{
    if(currentTab==='log') await loadLog();
    else await loadHome();
    if(sid) showToast(currentTab==='log'?$('logUpdated').textContent:$('h-updated').textContent);
  }finally{ button.disabled=false; }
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

/* 外观与快捷操作，不依赖外部资源。 */
const reduced=matchMedia('(prefers-reduced-motion: reduce)'), systemLight=matchMedia('(prefers-color-scheme: light)');
/* 设置页用固定间距的点传递波峰，而不是整条虚线平移。 */
const flow=$('routeFlow'), routeButtons=[...document.querySelectorAll('.route button')];
let flowFrame=0, flowVisible=false;
function syncFlow(){
  cancelAnimationFrame(flowFrame);
  const w=flow.clientWidth,h=flow.clientHeight;
  if(!flowVisible||document.hidden||!w||!h) return;
  const ctx=flow.getContext('2d'); if(!ctx) return;
  const d=Math.min(2,window.devicePixelRatio||1), compact=w<650;
  flow.width=Math.round(w*d); flow.height=Math.round(h*d); ctx.setTransform(d,0,0,d,0,0);
  const nodes=routeButtons.map(button=>{
    const badge=button.querySelector('i');
    const left=button.offsetLeft+badge.offsetLeft;
    return {left,right:left+badge.offsetWidth,y:button.offsetTop+badge.offsetTop+badge.offsetHeight/2};
  });
  const light=document.documentElement.dataset.theme==='light';
  const colors=light?['#2169ce','#058060']:['#5198ff','#41d4aa'];
  const peaks=light?['#0086ef','#00ab80']:['#72d3ff','#81f3cb'];
  const dot=(x,y,r,color,alpha)=>{
    ctx.globalAlpha=alpha; ctx.fillStyle=color;
    ctx.beginPath(); ctx.arc(x,y,r,0,Math.PI*2); ctx.fill();
  };
  let last=-Infinity;
  function paint(now){
    if(!reduced.matches) flowFrame=requestAnimationFrame(paint);
    if(now-last<30) return;
    last=now; ctx.clearRect(0,0,w,h);
    const time=reduced.matches?1.3:now/1000;
    for(let i=0;i<nodes.length-1;i++){
      const a=nodes[i], b=nodes[i+1], length=b.left-a.right;
      const count=Math.max(4,Math.round(length/(compact?7:12)));
      if(i===0&&routeButtons[0].classList.contains('off')){
        for(let j=0;j<count;j++) dot(a.right+length*(j+.5)/count,a.y,1.7,'#949ca6',.4);
        continue;
      }
      for(let lane=0;lane<2;lane++){
        const sign=lane?1:-1;
        const phase=(time/(lane?3.3:2.8)+i*.34+lane*.18)%1;
        const head=phase*1.35-.16;
        for(let j=0;j<count;j++){
          const t=(j+.5)/count, delta=head-(lane?t:1-t);
          const energy=Math.exp(-((delta/(delta>0?.16:.067))**2));
          const wave=Math.sin(t*Math.PI)*(8+4*Math.sin(time*1.65+t*5+i*2+lane));
          const x=a.right+length*t, y=a.y+sign*(compact?.45:1)*(5+wave+energy*3);
          const r=(compact?.68:1)*(2.35+energy*2.85);
          dot(x,y,r,colors[lane],.44+energy*.46);
          if(energy>.05){
            dot(x,y,r*1.85,peaks[lane],energy*.09);
            dot(x,y,r,peaks[lane],energy);
          }
        }
      }
    }
  }
  paint(performance.now());
}
new IntersectionObserver(([entry])=>{ flowVisible=entry.isIntersecting; syncFlow(); }).observe(flow);
new ResizeObserver(syncFlow).observe(flow);
document.addEventListener('visibilitychange',syncFlow);
reduced.addEventListener('change',syncFlow);

let mode='dark';
try{ mode=localStorage.getItem('campus_theme')||mode; }catch(e){}
function applyTheme(){
  const light=mode==='light'||(mode==='auto'&&systemLight.matches);
  document.documentElement.dataset.theme=light?'light':'dark';
  document.querySelector('meta[name=theme-color]').content=light?'#f4f5f6':'#1d1f20';
  document.querySelectorAll('[data-mode]').forEach((btn,i)=>{
    btn.setAttribute('aria-pressed',String(btn.dataset.mode===mode));
    if(btn.dataset.mode===mode) btn.parentElement.style.setProperty('--pos',i);
  });
  drawSpark(); syncFlow();
}
applyTheme();
systemLight.addEventListener('change',applyTheme);
document.querySelectorAll('[data-mode]').forEach(btn=>btn.onclick=()=>{
  mode=btn.dataset.mode; applyTheme();
  try{ localStorage.setItem('campus_theme',mode); }catch(e){}
});
$('copyIp').onclick=async()=>{
  const value=$('lanIp').textContent;
  if(value==='—') return;
  try{
    if(navigator.clipboard&&isSecureContext) await navigator.clipboard.writeText(value);
    else{
      // 局域网的 HTTP 页面没有 Clipboard API。
      const range=document.createRange(), selection=getSelection();
      range.selectNodeContents($('lanIp')); selection.removeAllRanges(); selection.addRange(range);
      if(!document.execCommand('copy')) throw new Error('copy');
      selection.removeAllRanges();
    }
    $('copyIp').innerHTML=icon('check'); showToast('已复制路由器地址');
    setTimeout(()=>$('copyIp').innerHTML=icon('copy'),1300);
  }catch(e){ showToast('请手动复制路由器地址'); }
};
document.querySelectorAll('[data-field]').forEach(btn=>btn.onclick=()=>{
  const field=$(btn.dataset.field);
  field.focus({preventScroll:true});
  field.closest('.group').scrollIntoView({block:'center',behavior:reduced.matches?'instant':'smooth'});
});
addEventListener('resize',()=>{ drawSpark(); if(currentTab==='topology') renderMap(); });
document.addEventListener('visibilitychange',()=>{ drawSpark(); if(!document.hidden&&sid) loadHome(); });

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

/* 快照清理为显式操作；只允许处理后端确认过的目录。 */
let snapshotBusy=false;
async function manageSnapshots(params=['list']){
  if(snapshotBusy||!sid) return;
  const session=sid;
  snapshotBusy=true; $('snapPrune').disabled=true;
  $('snapStatus').textContent='正在校验快照…';
  const run=args=>rpc('file','exec',{command:'/usr/bin/campus-snapshots',params:args},45000);
  try{
    if(params[0]!=='list'){
      const change=await run(params);
      if(change?.code!==0) throw Error('操作未完成，请重新核对快照列表');
    }
    if(sid!==session) return;
    const result=await run(['list']);
    if(sid!==session) return;
    if(result?.code!==0) throw Error('快照组件不可用');
    const rows=out(result).split('\n').map(line=>line.split(' ')).filter(([id,state])=>/^\d{8}-\d{6}-\d+$/.test(id)&&['keep','candidate','pinned','damaged'].includes(state));
    const labels={keep:'近期',candidate:'可清理',pinned:'已保留',damaged:'校验异常'};
    $('snapshotList').innerHTML=rows.map(([id,state])=>`<div class="row"><span title="${id}">${id.slice(0,4)}-${id.slice(4,6)}-${id.slice(6,8)} ${id.slice(9,11)}:${id.slice(11,13)}:${id.slice(13,15)}<small>${labels[state]}</small></span>${state==='damaged'?'':`<button class="link-inline" data-snap="${id}" data-action="${state==='pinned'?'unpin':'pin'}">${state==='pinned'?'取消保留':'保留'}</button>`}</div>`).join('');
    const count=rows.filter(([,state])=>state==='candidate').length;
    $('snapStatus').textContent=`共 ${rows.length} 份 · 可清理 ${count} 份`;
    $('snapPrune').disabled=!count;
  }catch(e){$('snapStatus').textContent=e.message;}
  finally{snapshotBusy=false;}
}
$('snapshotsBtn').onclick=()=>{$('snapshotSheet').showModal();manageSnapshots();};
$('snapClose').onclick=()=>$('snapshotSheet').close();
$('snapshotList').onclick=e=>{const b=e.target.closest('[data-snap]');if(b) manageSnapshots([b.dataset.action,b.dataset.snap]);};
$('snapPrune').onclick=()=>{if(confirm('删除标有「可清理」的旧快照？此操作不可撤销。')) manageSnapshots(['prune','5','CONFIRM']);};
