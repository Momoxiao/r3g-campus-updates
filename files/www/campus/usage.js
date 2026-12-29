'use strict';
// Statistics are reported by the router. No attribution by hostname, UA or WAN speed.
let peerIp='', usage=new Map(), preferences=new Map(), routerNow=0, usageEpoch=0, usageDay='', seenClients=null;
let usageReady=false, clientHistory=new Map();
function formatBytes(n){
  if(!Number.isFinite(n)) return '—';
  const unit=n>=1073741824?'GB':n>=1048576?'MB':'KB';
  return (n/({GB:1073741824,MB:1048576,KB:1024})[unit]).toFixed(unit==='KB'?0:1)+' '+unit;
}
function resetUsage(){
  usageEpoch++; usageReady=false; usage.clear(); preferences.clear(); peerIp=''; usageDay=''; seenClients=null; clientHistory.clear();
  $('clientSheet').close(); $('historyList').replaceChildren(); $('clientFacts').replaceChildren();
  $('clientForm').reset(); $('clientTitle').textContent=''; $('clientName').placeholder='';
  delete $('clientSheet').dataset.mac;
  $('todayBytes').textContent=$('stableTime').textContent='—';
}
async function getPeer(){
  const session=sid;
  try{
    const response=await fetch('/cgi-bin/campus-peer',{cache:'no-store'});
    const ip=(await response.text()).trim();
    if(sid===session&&response.ok&&/^\d+(\.\d+){3}$/.test(ip)){peerIp=ip;renderClients();}
  }catch(e){} // A reverse proxy or older image may not expose a usable local IPv4.
}
function rememberClients(leases){
  const now=new Set(devices.map(d=>d.mac));
  for(const d of devices){
    if(seenClients&&!deviceWarning&&!seenClients.has(d.mac)&&!clientHistory.has(d.mac)) showToast('新设备接入 · '+d.name);
    clientHistory.set(d.mac,{name:d.autoName,ip:d.ip});
  }
  if(!deviceWarning) seenClients=now;
  for(const [mac,row] of usage){
    if(!now.has(mac)&&!clientHistory.has(mac)) clientHistory.set(mac,{name:leases.get(mac)?.name||guessName(mac),ip:row.ip});
  }
}
function previousClients(){
  const online=new Set(devices.map(d=>d.mac));
  return [...clientHistory].filter(([mac])=>!online.has(mac)).sort(([a],[b])=>(usage.get(b)?.last||0)-(usage.get(a)?.last||0));
}
function renderHistory(){
  const previous=previousClients();
  $('historyTitle').textContent=`历史记录 · ${previous.length}`;
  $('historyList').innerHTML=previous.map(([mac,d])=>`<button type="button" data-history="${escapeHtml(mac)}"><span>${escapeHtml(deviceNames[mac]||d.name)}<small>${escapeHtml(d.ip||mac)}</small></span><small>${lastActive(usage.get(mac))}</small></button>`).join('');
}
function lastActive(row){
  if(!row?.last) return '未记录到流量';
  const sec=Math.max(0,routerNow-row.last);
  return sec<60?'刚刚有流量':ago(sec)+'前有流量';
}
function applyUsage(text){
  const rows=text.trim().split('\n').map(line=>line.split(/\s+/));
  const [type,stamp,zone,since,present,day]=rows.shift();
  if(type!=='clock'||!Number(stamp)) return false;
  routerNow=Number(stamp);
  if(/^[+-]\d{4}$/.test(zone)) routerOffset=(zone[0]==='-'?-1:1)*(Number(zone.slice(1,3))*60+Number(zone.slice(3)));
  const next=new Map(), prefs=new Map(), active=new Set();
  let total=0;
  for(const [kind,mac,...v] of rows){
    if(kind==='pref'){
      let name='';
      try{ name=decodeURIComponent(v[0].slice(1)); }catch(e){continue;}
      prefs.set(mac,{name,down:Number(v[1]),up:Number(v[2])});
      if(name) deviceNames[mac]=name; else delete deviceNames[mac];
    }else if(kind==='active') active.add(mac);
    else if(kind==='device'){
      const prev=usage.get(mac),down=Number(v[2]),up=Number(v[3]);
      const dt=prev&&usageDay===day?routerNow-prev.stamp:0;
      const rate=(n,k)=>dt>0&&dt<=15&&prev.active&&n>=prev[k]?(n-prev[k])/MB/dt:null;
      next.set(mac,{ip:v[0],down,up,stamp:routerNow,last:Number(v[6]),first:Number(v[7]),rx:rate(down,'down'),tx:rate(up,'up')});
      total+=down+up;
    }
  }
  for(const [mac,row] of next){
    row.active=present==='1'&&active.has(mac);
    if(!row.active) row.rx=row.tx=null;
  }
  usageDay=day; usage=next; preferences=prefs; usageReady=present==='1';
  $('todayBytes').textContent=usageReady?formatBytes(total):'待采集';
  $('stableTime').textContent=+since>0&&routerNow>=+since?fmtUptime(routerNow-since):'待确认';
  return true;
}
async function pollUsage(){
  const epoch=++usageEpoch;
  const res=await exec('/usr/bin/campus-usage',['read']);
  if(epoch!==usageEpoch||!sid) return;
  if(res?.code!==0||!applyUsage(out(res))){
    usageReady=false; usage.clear(); $('todayBytes').textContent=$('stableTime').textContent='—';
  }
  let renamed=false;
  for(const d of devices){
    const name=deviceNames[d.mac]||d.autoName;
    if(name!==d.name){d.name=name;renamed=true;}
  }
  if(renamed) renderClients();
  paintUsage();
}
function paintUsage(){
  document.querySelectorAll('[data-traffic]').forEach(el=>{
    const info=usage.get(el.dataset.traffic);
    const speed=info?.rx!=null?'↓ '+fmtSpeed(info.rx)+'   ↑ '+fmtSpeed(info.tx):'速度待采集';
    el.textContent=info&&usageReady?speed+'\n今日 '+formatBytes(info.down+info.up):speed;
  });
  for(const el of document.querySelectorAll('[data-stream]')){
    const row=usage.get(el.dataset.stream), rate=(row?.rx||0)+(row?.tx||0);
    el.style.animationDuration=Math.max(.9,5.8/(1+Math.log2(1+rate*6)))+'s';
    el.style.opacity=row?.rx==null?'.3':rate>0?'1':'0';
  }
  if($('clientSheet').open) paintClientFacts($('clientSheet').dataset.mac);
}
function paintClientFacts(mac){
  const d=devices.find(d=>d.mac===mac),row=usage.get(mac);
  const data=[['连接方式',d?linkLabel(d):'未确认在线'],['设备地址',d?.ip||row?.ip||'—'],['MAC',mac.toUpperCase()]];
  if(d?.time>0) data.push(['连接时长',d.time<60?'不足 1 分钟':ago(d.time)]);
  if(d?.signal) data.push(['信号',d.signal+' dBm · '+signalText(d.signal)]);
  if(d?.txRate||d?.rxRate) data.push(['协商速率 ↓ / ↑',[d.txRate,d.rxRate].map(n=>n>0?(n/1000).toFixed(1):'—').join(' / ')+' Mbps']);
  data.push(['最后活跃',lastActive(row)],['当前下载 / 上传',row?.rx!=null?fmtSpeed(row.rx)+' / '+fmtSpeed(row.tx):'—'],['今日下载 / 上传',formatBytes(row?.down)+' / '+formatBytes(row?.up)]);
  $('clientFacts').innerHTML=data.map(([k,v])=>`<div class="row"><span>${k}</span><b>${escapeHtml(v)}</b></div>`).join('');
}
function openClient(mac){
  const d=devices.find(d=>d.mac===mac)||clientHistory.get(mac); if(!d) return;
  const sheet=$('clientSheet'),pref=preferences.get(mac);
  sheet.dataset.mac=mac; $('clientTitle').textContent=deviceNames[mac]||d.name;
  $('clientName').value=deviceNames[mac]||''; $('clientName').placeholder=d.autoName||d.name;
  $('limitDown').value=pref?.down||''; $('limitUp').value=pref?.up||''; $('clientError').textContent='';
  paintClientFacts(mac); sheet.showModal();
}
async function saveClient(e){
  e.preventDefault();
  const mac=$('clientSheet').dataset.mac, name=$('clientName').value.trim();
  const rates=['limitDown','limitUp'].map(id=>String(Number($(id).value)));
  const encoded='n'+encodeURIComponent(name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
  const session=sid;
  $('clientSave').disabled=true;
  try{
    const result=await exec('/usr/bin/campus-usage',['set',mac,encoded,...rates]);
    if(session!==sid) return;
    if(result?.code!==0){$('clientError').textContent=out(result)||'保存未确认，请检查路由器统计组件。';return;}
    if(name) deviceNames[mac]=name; else delete deviceNames[mac];
    try{localStorage.setItem('campus_device_names',JSON.stringify(deviceNames));}catch(e){}
    await pollUsage();
    if(session!==sid) return;
    const pref=preferences.get(mac);
    if(!pref||pref.name!==name||pref.down!==+rates[0]||pref.up!==+rates[1]){ $('clientError').textContent='未能确认保存结果，请刷新后核对。';return; }
    $('clientSheet').close(); renderClients(); showToast('已保存到路由器');
  }finally{$('clientSave').disabled=false;}
}
