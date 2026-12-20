/* 하천구역 편입 지번조서 앱 */
{
proj4.defs("EPSG:5176","+proj=tmerc +lat_0=38 +lon_0=129.002890277778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs +towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43");
proj4.defs("EPSG:5183","+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +units=m +no_defs");

const $=id=>document.getElementById(id);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt=(n,d=0)=>Number(n).toLocaleString("ko-KR",{minimumFractionDigits:d,maximumFractionDigits:d});
const store={get(k,def){try{const v=localStorage.getItem(k);return v?JSON.parse(v):def}catch(e){return def}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}};
const toast=m=>{const t=$("toast");t.textContent=m;t.style.display="block";clearTimeout(toast.h);toast.h=setTimeout(()=>t.style.display="none",2600)};
// 28개 지목 약어 (집계표 열 순서)
const JIMOK=["천","전","답","도","대","임","구","제","잡","장","목","과","묘","유","학","철","종","수","창","공","사","주","원","광","염","차","양","체"];
const ST_LABEL={in:"포함",out:"제외",rev:"검토"};

let DS=[],cur=null;              // 불러온 도면들, 현재 도면
let F=[],GADMIN={},cfg,sel=null,view=[],sortK="ri",sortDir=1,stFilter="all";
let map,layerParts,layerParcels,riverLayer,selMark,partById={};

cfg=Object.assign({drop:1,rev:3,dec:0,zone:"하천구역",crs:"EPSG:5176",merge:"1",lastRiver:""},store.get("rj.cfg",{}));
const saveCfg=()=>store.set("rj.cfg",cfg);

/* ---------- 도면(데이터셋) ---------- */
function addDataset(data,origin,quiet){
  const sig=`${data.source}|${data.river_layer}|${data.features.length}`;
  const old=DS.findIndex(d=>d.data.source===data.source);
  const ds={sig,data,origin,F:data.features,dec:store.get("rj.dec."+sig,{}),admin:store.get("rj.admin."+sig,{})};
  for(const f of ds.F)f._ds=ds;
  if(data._fileDec)Object.assign(ds.dec,Object.assign({},data._fileDec,ds.dec));
  if(old>=0)DS[old]=ds;else DS.push(ds);
  renderDsSel();if(!quiet)setCurrent(ds);
  return ds;
}
function renderDsSel(){
  $("dsSel").innerHTML=DS.map((d,i)=>`<option value="${i}">${esc(d.data.source)} (${fmt(d.F.length)}개${d.data.engine==="browser"?", 브라우저 계산":""})</option>`).join("");
  if(cur)$("dsSel").value=DS.indexOf(cur);
  $("empty").classList.toggle("on",!DS.length);
  for(const id of["btnDsSave","btnDsDel","btnXlsx"])$(id).disabled=!DS.length;
}
function setCurrent(ds){
  cur=ds;sel=null;F=ds?ds.F:[];
  $("detail").classList.remove("on");
  if(!ds){$("src").textContent="도면을 불러오세요";$("dsInfo").textContent="";renderDsSel();applyAll();clearMap();return}
  $("dsSel").value=DS.indexOf(ds);
  $("src").textContent=`${ds.data.source} · 신규 하천구역 레이어: ${ds.data.river_layer}`;
  $("dsInfo").textContent=`하천구역과 겹치는 지적 조각 ${fmt(F.length)}개 · 불러온 도면 ${DS.length}개`;
  fillFilters();renderAdmin();buildMapLayers(true);applyAll();
}
const keyOf=f=>`${f.layer}|${f.jibun}|${f.area_dwg}`;
const decOf=f=>f._ds.dec[keyOf(f)];
function auto(f){return f.area_in<cfg.drop?"out":f.area_in<cfg.rev?"rev":"in"}
function status(f){const d=decOf(f);return d&&d.d?d.d:auto(f)}
function isManual(f){const d=decOf(f);return !!(d&&d.d)}
const saveDec=ds=>store.set("rj.dec."+ds.sig,ds.dec);
function adminOf(f){const ds=f._ds,L=f.layer;return Object.assign({sido:"",sgg:"",emd:"",ri:f.ri},GADMIN[L]||{},ds.data.admin_default?.[L]?.sido?ds.data.admin_default[L]:{},ds.admin[L]||{})}

async function loadInitial(){
  try{const a=await fetch("data/admin.json",{cache:"no-cache"});if(a.ok)GADMIN=await a.json()}catch(e){}
  let fileDec={};
  try{const r=await fetch("data/decisions.json",{cache:"no-cache"});if(r.ok)fileDec=(await r.json()).decisions||{}}catch(e){}
  let list=[];
  try{const m=await fetch("data/manifest.json",{cache:"no-cache"});if(m.ok)list=await m.json()}catch(e){}
  if(!list.length)list=["parcels.json"];
  let n=0;
  for(const name of list){
    try{
      $("src").textContent=`불러오는 중: ${name}`;
      const r=await fetch("data/"+encodeURIComponent(name),{cache:"no-cache"});if(!r.ok)continue;
      const d=await r.json();const flat=Object.keys(fileDec).some(k=>k.includes("|"));d._fileDec=flat?fileDec:(fileDec[d.source]||{});addDataset(d,"data/"+name,true);n++;
    }catch(e){console.warn(name,e)}
  }
  if(DS.length)setCurrent(DS[0]);else setCurrent(null);
}

/* ---------- 화면 요소 ---------- */
function initControls(){
  document.querySelectorAll(".tabs button").forEach(b=>b.onclick=()=>{
    document.querySelectorAll(".tabs button").forEach(x=>x.setAttribute("aria-selected",x===b));
    document.querySelectorAll(".pane").forEach(p=>p.classList.toggle("on",p.id==="p-"+b.dataset.t));
    if(b.dataset.t==="list")renderRows();
  });
  $("stChips").onclick=e=>{const b=e.target.closest(".chip");if(!b)return;stFilter=b.dataset.s;
    document.querySelectorAll("#stChips .chip").forEach(x=>x.setAttribute("aria-pressed",x===b));applyView()};
  for(const id of["fRi","fJm","q"])$(id).addEventListener("input",applyView);
  $("thead").onclick=e=>{const k=e.target.dataset.k;if(!k)return;sortDir=sortK===k?-sortDir:1;sortK=k;applyView()};
  $("cDrop").value=cfg.drop;$("cRev").value=cfg.rev;$("cDec").value=cfg.dec;$("cZone").value=cfg.zone;$("cCrs").value=cfg.crs;$("cMerge").value=cfg.merge;
  const onRule=()=>{let d=parseFloat($("cDrop").value)||0,r=parseFloat($("cRev").value)||0;if(r<d)r=d;cfg.drop=d;cfg.rev=r;saveCfg();applyAll()};
  $("cDrop").addEventListener("input",onRule);$("cRev").addEventListener("input",onRule);
  $("cDec").onchange=()=>{cfg.dec=+$("cDec").value;saveCfg()};
  $("cZone").oninput=()=>{cfg.zone=$("cZone").value;saveCfg()};
  $("cMerge").onchange=()=>{cfg.merge=$("cMerge").value;saveCfg()};
  $("cCrs").onchange=()=>{cfg.crs=$("cCrs").value;saveCfg();if(cur)buildMapLayers(false);toast("좌표계를 바꿨습니다. 배경지도와 지적선이 맞는지 확인하세요")};
  // 판단 저장/불러오기 (모든 도면을 도면 이름별로)
  $("btnDecSave").onclick=()=>{const all={};for(const d of DS)if(Object.keys(d.dec).length)all[d.data.source]=d.dec;
    download(new Blob([JSON.stringify({saved:new Date().toLocaleString("ko-KR"),rule:{drop:cfg.drop,rev:cfg.rev},decisions:all},null,1)],{type:"application/json"}),"decisions.json")};
  $("btnDecLoadBtn").onclick=()=>$("decFile").click();
  $("decFile").onchange=async e=>{const fl=e.target.files[0];if(!fl)return;try{const j=JSON.parse(await fl.text());let n=0;
      for(const d of DS){const src=j.decisions?.[d.data.source];if(src){Object.assign(d.dec,src);saveDec(d);n+=Object.keys(src).length}}
      applyAll();restyle();toast(`판단 ${fmt(n)}건을 불러왔습니다`)}catch(err){toast("파일을 읽지 못했습니다")}e.target.value=""};
  $("btnDecClear").onclick=()=>cur&&ask("이 도면의 수동 판단을 모두 지울까요?","포함/제외를 직접 누른 기록과 메모가 지워지고 자동 기준으로 돌아갑니다.",[["지우기",()=>{cur.dec={};saveDec(cur);applyAll();restyle()},"pri"],["취소",null]]);
  $("btnAdmSave").onclick=()=>{const all=Object.assign({},GADMIN);for(const d of DS)for(const f of d.F)if(!all[f.layer]||d.admin[f.layer])all[f.layer]=Object.assign({},adminOf(f),{check:(d.admin[f.layer]?"":(GADMIN[f.layer]?.check||""))});
    download(new Blob([JSON.stringify(all,null,1)],{type:"application/json"}),"admin.json")};
  $("btnAdmReset").onclick=()=>{if(!cur)return;cur.admin={};store.set("rj.admin."+cur.sig,{});renderAdmin();applyView()};
  $("btnXlsx").onclick=exportDialog;
  // 도면 바
  $("dsSel").onchange=()=>setCurrent(DS[+$("dsSel").value]);
  $("btnJson").onclick=()=>$("fJson").click();
  $("fJson").onchange=async e=>{for(const fl of e.target.files){try{const d=JSON.parse(await fl.text());if(!d.features)throw 0;addDataset(d,fl.name)}catch(err){toast(`${fl.name}: 변환 파일 형식이 아닙니다`)}}e.target.value=""};
  $("btnDxf").onclick=()=>$("fDxf").click();
  $("fDxf").onchange=e=>{const files=[...e.target.files];e.target.value="";runDxfQueue(files)};
  $("btnDsSave").onclick=()=>{if(!cur)return;const d=Object.assign({},cur.data);delete d._fileDec;
    download(new Blob([JSON.stringify(d,(k,v)=>k==="_ds"?undefined:v)],{type:"application/json"}),(cur.data.source.replace(/\.(dxf|zip)$/i,"").replace(/[^0-9A-Za-z.-]+/g,"_").replace(/^[_.]+|[_.]+$/g,"")||"drawing")+".json")};
  $("btnDsDel").onclick=()=>{if(!cur)return;const i=DS.indexOf(cur);DS.splice(i,1);renderDsSel();setCurrent(DS[Math.max(0,i-1)]||null)};
  // 상세 패널
  $("dSeg").onclick=e=>{const b=e.target.closest("button");if(b&&sel)decide(sel,b.dataset.d)};
  $("dMemo").addEventListener("input",()=>{if(!sel)return;const ds=sel._ds,k=keyOf(sel);ds.dec[k]=Object.assign(ds.dec[k]||{},{memo:$("dMemo").value});if(!ds.dec[k].d&&!ds.dec[k].memo)delete ds.dec[k];saveDec(ds)});
  // 가상 스크롤 목록
  $("vwrap").addEventListener("scroll",renderRows);
  new ResizeObserver(renderRows).observe($("vwrap"));
  $("vspace").onclick=e=>{const r=e.target.closest(".row");if(!r)return;const f=F[+r.dataset.i];const b=e.target.closest("button[data-d]");
    if(b){decide(f,b.dataset.d===status(f)&&isManual(f)?"auto":b.dataset.d);return}select(f,true)};
  $("vwrap").addEventListener("keydown",e=>{
    const i=sel?view.indexOf(sel):-1;
    if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();const n=Math.max(0,Math.min(view.length-1,i+(e.key==="ArrowDown"?1:-1)));if(view[n])select(view[n],true,true)}
    else if(sel&&/^[ioa]$/i.test(e.key)){decide(sel,{i:"in",o:"out",a:"auto"}[e.key.toLowerCase()])}
  });
}
function fillFilters(){
  const ris=[...new Set(F.map(f=>f.ri))].sort((a,b)=>a.localeCompare(b,"ko"));
  $("fRi").innerHTML=`<option value="">모든 리</option>`+ris.map(r=>`<option>${esc(r)}</option>`).join("");
  const jms=[...new Set(F.map(f=>f.jimok||"(없음)"))].sort((a,b)=>a.localeCompare(b,"ko"));
  $("fJm").innerHTML=`<option value="">모든 지목</option>`+jms.map(r=>`<option>${esc(r)}</option>`).join("");
}
function renderAdmin(){
  if(!cur){$("admBody").innerHTML="";return}
  const layers=[...new Set(F.map(f=>f.layer))];
  const rows=layers.map(L=>{const f=F.find(x=>x.layer===L);return [L,adminOf(f)]}).sort((a,b)=>a[1].ri.localeCompare(b[1].ri,"ko"));
  const n=L=>F.filter(f=>f.layer===L).length;
  $("admBody").innerHTML=rows.map(([L,a])=>{const chk=cur.admin[L]?"":(GADMIN[L]?.check||(!a.sido?"행정구역 입력 필요":""));
    return `<tr><td title="${esc(L)}">${esc(a.ri)} <small>(${n(L)})</small>${chk?`<div class="warn">${esc(chk)}</div>`:""}</td>`+
    ["sido","sgg","emd","ri"].map(k=>`<td><input data-l="${esc(L)}" data-k="${k}" value="${esc(a[k])}" aria-label="${k}"></td>`).join("")+"</tr>"}).join("");
  $("admBody").oninput=e=>{const t=e.target;if(!t.dataset.l)return;const L=t.dataset.l;const f=F.find(x=>x.layer===L);
    cur.admin[L]=Object.assign({},adminOf(f),cur.admin[L]||{},{[t.dataset.k]:t.value});store.set("rj.admin."+cur.sig,cur.admin)};
}
function decide(f,d){
  const ds=f._ds,k=keyOf(f),c=ds.dec[k]||{};
  if(d==="auto"){delete c.d}else c.d=d;
  if(c.d||c.memo)ds.dec[k]=c;else delete ds.dec[k];
  saveDec(ds);styleOne(f);updateKpi();renderRows();showDetail(f);
}
function applyAll(){updateBands();updateKpi();applyView();if(layerParts)restyle();if(sel)showDetail(sel)}
function updateBands(){
  let a=0,b=0,c=0;for(const f of F){const s=auto(f);s==="out"?a++:s==="rev"?b++:c++}
  $("bands").innerHTML=`<div style="background:var(--out);flex:${Math.max(a,1)}">${fmt(cfg.drop,1)}㎡ 미만 자동 제외 ${fmt(a)}</div><div style="background:var(--rev);flex:${Math.max(b,1)}">${fmt(cfg.drop,1)}~${fmt(cfg.rev,1)}㎡ 검토 ${fmt(b)}</div><div style="background:var(--in);flex:${Math.max(c,1)}">${fmt(cfg.rev,1)}㎡ 이상 포함 ${fmt(c)}</div>`;
  const man=cur?Object.values(cur.dec).filter(d=>d.d).length:0;
  $("bandCnt").textContent=`막대 길이는 현재 도면의 조각 수 비율입니다 (${fmt(F.length)}개). 기준값은 모든 도면에 같이 적용되고, 수동 판단 ${fmt(man)}건은 기준과 관계없이 유지됩니다.`;
}
function updateKpi(){
  let i=0,r=0,o=0,ar=0;for(const f of F){const s=status(f);if(s==="in"){i++;ar+=f.area_in}else if(s==="rev")r++;else o++}
  $("kIn").textContent=fmt(i);$("kRev").textContent=fmt(r);$("kOut").textContent=fmt(o);$("kArea").textContent=fmt(ar);
}
function jibunKey(j){const san=j.startsWith("산")?1:0;const [a,b]=j.replace("산","").split("-");return [san,+a||0,+b||0]}
function cmp(a,b){
  let x,y;
  if(sortK==="jibun"){x=jibunKey(a.jibun);y=jibunKey(b.jibun);for(let i=0;i<3;i++)if(x[i]!==y[i])return (x[i]-y[i])*sortDir;return 0}
  if(sortK==="ri"){const c=a.ri.localeCompare(b.ri,"ko");if(c)return c*sortDir;x=jibunKey(a.jibun);y=jibunKey(b.jibun);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0}
  x=a[sortK];y=b[sortK];return (typeof x==="string"?x.localeCompare(y,"ko"):x-y)*sortDir;
}
let viewIdx=new Map();
function applyView(){
  const ri=$("fRi").value,jm=$("fJm").value,q=$("q").value.trim();
  view=F.filter(f=>{
    if(ri&&f.ri!==ri)return false;
    if(jm&&(f.jimok||"(없음)")!==jm)return false;
    if(q&&!f.jibun.includes(q))return false;
    if(stFilter==="flag")return !!f.flag;
    if(stFilter!=="all"&&status(f)!==stFilter)return false;
    return true;
  }).sort(cmp);
  viewIdx=new Map(view.map((f,i)=>[f,i]));
  F.forEach((f,i)=>f._i=i);
  $("cnt").textContent=`${fmt(view.length)}개 표시`;
  $("vspace").style.height=view.length*RH+"px";
  renderRows();
}
const RH=32;
function rowHtml(f,k){
  const s=status(f),m=isManual(f);
  return `<div class="row${f===sel?" sel":""}" data-i="${f._i}" style="top:${k*RH}px">
   <div class="seg"><button data-d="in" class="${s==="in"&&m?"on-in":""}" title="포함">포함</button><button data-d="out" class="${s==="out"&&m?"on-out":""}" title="제외">제외</button></div>
   <div class="ri">${esc(f.ri)}</div>
   <div class="jb">${esc(f.jibun||"지번없음")} <span class="st ${s}">${ST_LABEL[s]}${m?"·수동":""}</span>${f.flag?` <span class="flag" title="${esc(f.flag)}">⚑</span>`:""}</div>
   <div>${esc(f.jimok)}</div><div class="num">${fmt(f.area_in,2)}</div><div class="num">${fmt(f.area_dwg,1)}</div><div class="num">${fmt(f.ratio*100,1)}%</div></div>`;
}
function renderRows(){
  const w=$("vwrap");if(!w.clientHeight)return;
  const a=Math.max(0,Math.floor(w.scrollTop/RH)-10),b=Math.min(view.length,a+Math.ceil(w.clientHeight/RH)+20);
  let h="";for(let k=a;k<b;k++)h+=rowHtml(view[k],k);
  $("vspace").innerHTML=h;
}
addEventListener("claude:export",e=>e.detail?.setRows?.("#vspace",view.map(f=>({리:f.ri,지번:f.jibun,지목:f.jimok,편입면적:f.area_in,도면면적:f.area_dwg,판단:ST_LABEL[status(f)]}))));

/* ---------- 지도 ---------- */
const COLOR={in:"#0b4f8a",out:"#c1121f",rev:"#e07b00"};
function toLL(c){const p=proj4(cfg.crs,"EPSG:4326",c);return [p[1],p[0]]}
function ringsLL(polys){return polys.map(rings=>rings.map(r=>r.map(toLL)))}
function initMap(){
  map=L.map("map",{preferCanvas:true,zoomControl:true}).setView([35.75,128.45],11);
  const osm=L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:20,maxNativeZoom:19,attribution:"© OpenStreetMap"});
  const sat=L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",{maxZoom:20,maxNativeZoom:19,attribution:"Esri World Imagery"});
  sat.addTo(map);
  map.layerCtl=L.control.layers({"위성영상 (Esri)":sat,"일반지도 (OSM)":osm,"배경 없음":L.layerGroup()},{},{collapsed:true}).addTo(map);
  const lg=L.control({position:"bottomright"});
  lg.onAdd=()=>{const d=L.DomUtil.create("div","legend");d.innerHTML=`<div><i style="background:${COLOR.in}"></i>포함</div><div><i style="background:${COLOR.rev}"></i>검토 대기</div><div><i style="background:${COLOR.out}"></i>제외</div><div><i style="border:2px solid #00c2ff"></i>신규 하천구역</div>`;return d};
  lg.addTo(map);
}
function clearMap(){for(const l of[layerParts,layerParcels,riverLayer,selMark])if(l)map.removeLayer(l);if(layerParcels)map.layerCtl.removeLayer(layerParcels);layerParts=layerParcels=riverLayer=selMark=null}
function buildMapLayers(fit){
  const center=map.getCenter(),zoom=map.getZoom();
  clearMap();
  const rend=L.canvas({padding:.3});
  riverLayer=L.polygon(ringsLL(cur.data.river),{renderer:rend,color:"#00c2ff",weight:2,fill:false,interactive:false}).addTo(map);
  layerParcels=L.layerGroup();layerParts=L.layerGroup();partById={};
  for(const f of F){
    f._ll=ringsLL(f.part);
    L.polygon(ringsLL(f.geom),{renderer:rend,color:"#ffffff",weight:.7,opacity:.8,fill:false,interactive:false}).addTo(layerParcels);
    const p=L.polygon(f._ll,{renderer:rend,weight:1,fillOpacity:.45});
    p.on("click",()=>select(f,false));
    p.bindTooltip(()=>`${esc(f.ri)} ${esc(f.jibun||"지번없음")} ${esc(f.jimok)} · 편입 ${fmt(f.area_in,2)}㎡`,{sticky:true});
    partById[f.id]=p;p.addTo(layerParts);
  }
  layerParcels.addTo(map);layerParts.addTo(map);
  map.layerCtl.addOverlay(layerParcels,"지적 경계");
  restyle();
  if(fit){const b=layerParts.getLayers().length?L.featureGroup(layerParts.getLayers()).getBounds():riverLayer.getBounds();if(b.isValid())map.fitBounds(b)}else map.setView(center,zoom);
}
function styleOne(f){const p=partById[f.id];if(!p||f._ds!==cur)return;const s=status(f);p.setStyle({color:COLOR[s],fillColor:COLOR[s],weight:f===sel?3:1})}
function restyle(){for(const f of F)styleOne(f)}
function select(f,pan,scrollList){
  const prev=sel;sel=f;if(prev)styleOne(prev);styleOne(f);
  if(selMark)map.removeLayer(selMark);
  const b=L.latLngBounds(f._ll.flat(2));
  selMark=L.circleMarker(b.getCenter(),{radius:14,color:"#00e5e5",weight:3,fill:false,interactive:false}).addTo(map);
  if(pan)map.setView(b.getCenter(),Math.max(map.getZoom(),18));
  partById[f.id]?.bringToFront();
  showDetail(f);
  const i=viewIdx.get(f),w=$("vwrap");
  if(i!==undefined&&(scrollList||!pan)&&(i*RH<w.scrollTop||i*RH>w.scrollTop+w.clientHeight-RH))w.scrollTop=i*RH-w.clientHeight/2;
  renderRows();
}
function showDetail(f){
  const a=adminOf(f),s=status(f),d=decOf(f)||{};
  $("detail").classList.add("on");
  $("dT").textContent=`${[a.sido,a.sgg,a.emd,a.ri].filter(Boolean).join(" ")} ${f.jibun||"지번없음"} ${f.jimok}`;
  $("dM").textContent=`편입 ${fmt(f.area_in,2)}㎡ / 도면 ${fmt(f.area_dwg,2)}㎡ (${fmt(f.ratio*100,1)}%) · 자동판단 ${ST_LABEL[auto(f)]} → 현재 ${ST_LABEL[s]}${isManual(f)?"(수동)":""}${f.flag?" · ⚑ "+f.flag:""}`;
  document.querySelectorAll("#dSeg button").forEach(b=>b.className=b.dataset.d===s&&isManual(f)?(s==="in"?"on-in":"on-out"):(b.dataset.d==="auto"&&!isManual(f)?"on-in":""));
  $("dMemo").value=d.memo||"";
}

/* ---------- 대화상자, 내려받기 ---------- */
function ask(title,body,buttons,html){
  $("mT").textContent=title;if(html)$("mP").innerHTML=body;else $("mP").textContent=body;$("mB").innerHTML="";
  for(const [label,fn,cls] of buttons){const b=document.createElement("button");b.textContent=label;if(cls)b.className=cls;b.onclick=()=>{if(fn&&fn()===false)return;$("modal").classList.remove("on")};$("mB").append(b)}
  $("modal").classList.add("on");$("mB").firstChild?.focus();
}
function download(blob,name){const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;document.body.append(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},1000)}
const today=()=>{const d=new Date();return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,"0")}${String(d.getDate()).padStart(2,"0")}`};
const baseName=s=>s.replace(/\.(dxf|zip|json)$/i,"").replace(/[^0-9A-Za-z가-힣.-]+/g,"_");

/* ---------- 엑셀 ---------- */
function exportDialog(){
  if(!DS.length)return;
  const all=DS.flatMap(d=>d.F),pendCur=F.filter(f=>status(f)==="rev").length,pendAll=all.filter(f=>status(f)==="rev").length;
  const body=`<label style="display:block;margin:4px 0"><input type="radio" name="xs" value="cur" checked> 현재 도면만 (검토 대기 ${fmt(pendCur)}건)</label>`+
    (DS.length>1?`<label style="display:block;margin:4px 0"><input type="radio" name="xs" value="merge"> 전체 ${DS.length}개 도면을 합쳐서 1개 파일 (도면 경계 중복 필지 제거)</label>
     <label style="display:block;margin:4px 0"><input type="radio" name="xs" value="each"> 도면별 파일 ${DS.length}개를 zip으로 묶어서</label>`:"")+
    `<label style="display:block;margin:10px 0 4px">남은 검토 대기는 <select id="xPend"><option value="in">포함</option><option value="out">제외</option></select> 로 처리 (전체 ${fmt(pendAll)}건, 판단 기록은 그대로)</label>`;
  ask("엑셀 내보내기",body,[["내보내기",()=>{const mode=document.querySelector("input[name=xs]:checked").value,p=$("xPend").value;setTimeout(()=>runExport(mode,p),30)},"pri"],["취소",null]],true);
}
function runExport(mode,pendAs){
  const XL="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if(mode==="cur"){const wb=buildWb([cur],pendAs);download(new Blob([XLSX.write(wb,{bookType:"xlsx",type:"array"})],{type:XL}),`편입조서_${baseName(cur.data.source)}_${today()}.xlsx`);toast("내보냈습니다");return}
  if(mode==="merge"){const wb=buildWb(DS,pendAs);download(new Blob([XLSX.write(wb,{bookType:"xlsx",type:"array"})],{type:XL}),`편입조서_전체${DS.length}개도면_${today()}.xlsx`);toast("내보냈습니다");return}
  const files={};
  for(const d of DS){files[`편입조서_${baseName(d.data.source)}.xlsx`]=new Uint8Array(XLSX.write(buildWb([d],pendAs),{bookType:"xlsx",type:"array"}))}
  download(new Blob([fflate.zipSync(files,{level:6})],{type:"application/zip"}),`편입조서_도면별_${today()}.zip`);toast(`${DS.length}개 파일을 zip으로 내보냈습니다`);
}
function buildWb(dsList,pendAs){
  const dec=cfg.dec,rnd=v=>Math.round(v*10**dec+1e-9)/10**dec;
  const fin=f=>{const s=status(f);return s==="rev"?pendAs:s};
  const why=f=>{const s=status(f),d=decOf(f)||{};let w=isManual(f)?"수동 "+ST_LABEL[s]:s==="rev"?`검토대기→${ST_LABEL[pendAs]}`:`자동 ${ST_LABEL[s]}`;if(d.memo)w+=" / "+d.memo;if(f.flag)w+=" / "+f.flag;return w};
  const admKey=f=>{const a=adminOf(f);return [a.sido,a.sgg,a.emd,a.ri]};
  const multi=dsList.length>1;
  // 도면 경계 중복 제거: 다른 도면에 같은 소재지·지번·도면면적(㎡ 반올림) 조각이 있으면 편입면적이 큰 쪽 하나만
  let inc=dsList.flatMap(d=>d.F).filter(f=>fin(f)==="in"),dupRemoved=[];
  if(multi){const best=new Map();
    for(const f of inc){const c=f.geom[0][0],cx=Math.round(c.reduce((s,p)=>s+p[0],0)/c.length),cy=Math.round(c.reduce((s,p)=>s+p[1],0)/c.length);const k=f.jibun?[...admKey(f),f.jibun,Math.round(f.area_dwg)].join("|"):`#${cx},${cy},${Math.round(f.area_dwg)}`;const o=best.get(k);
      if(!o)best.set(k,f);else if(o._ds!==f._ds){if(f.area_in>o.area_in){dupRemoved.push(o);best.set(k,f)}else dupRemoved.push(f)}}
    const rm=new Set(dupRemoved);inc=inc.filter(f=>!rm.has(f))}
  const groups=new Map();
  for(const f of inc){const a=admKey(f);const k=cfg.merge==="1"&&f.jibun?[...a,f.jibun].join("|"):"#"+f._ds.sig+"#"+f.id;
    if(!groups.has(k))groups.set(k,{a,jibun:f.jibun,jimok:f.jimok,dwg:0,ain:0,n:0,notes:new Set(),jms:new Set(),src:new Set()});
    const g=groups.get(k);g.dwg+=f.area_dwg;g.ain+=f.area_in;g.n++;g.jms.add(f.jimok);g.src.add(f._ds.data.source);
    const d=decOf(f)||{};if(d.memo)g.notes.add(d.memo);if(f.flag)g.notes.add(f.flag);if(isManual(f))g.notes.add("수동포함");else if(status(f)==="rev")g.notes.add("검토대기→포함");}
  const rows=[...groups.values()].sort((x,y)=>{for(let i=0;i<4;i++){const c=(x.a[i]||"").localeCompare(y.a[i]||"","ko");if(c)return c}
    const p=jibunKey(x.jibun),q=jibunKey(y.jibun);for(let i=0;i<3;i++)if(p[i]!==q[i])return p[i]-q[i];return 0});
  const H1=["연번","구역","시도","시군구","읍면동","리","지번","지목","지적(도면면적,㎡)","편입면적(㎡)","편입비율(%)","조각수","비고","소유자 주소","소유자 성명",...(multi?["도면"]:[])];
  const A1=[H1];rows.forEach((g,i)=>{if(g.jms.size>1)g.notes.add("지목 여러개:"+[...g.jms].join(","));if(g.src.size>1)g.notes.add("여러 도면에 걸침");
    A1.push([i+1,cfg.zone,...g.a,g.jibun||"지번없음",g.jimok,rnd(g.dwg),rnd(g.ain),Math.round(g.ain/g.dwg*1000)/10,g.n,[...g.notes].join(" / "),"","",...(multi?[[...g.src].join(", ")]:[])])});
  const tot=rows.reduce((s,g)=>s+rnd(g.ain),0);
  A1.push(["","합계","","","","",`${fmt(rows.length)}필지`,"","",Math.round(tot*10**dec)/10**dec,"","","","",""]);
  // 집계표
  const extra=[...new Set(rows.map(g=>g.jimok&&g.jibun?g.jimok:"무지번"))].filter(j=>!JIMOK.includes(j)&&j!=="무지번");
  const COLS=[...JIMOK,...extra,"무지번"];
  const H2=["구역","시도","시군구","읍면동","리","구분",...COLS,"계"];
  const agg=new Map(),add=(k,a,g)=>{if(!agg.has(k))agg.set(k,{a,cnt:{},ar:{}});const o=agg.get(k),j=g.jimok&&g.jibun?g.jimok:"무지번";o.cnt[j]=(o.cnt[j]||0)+1;o.ar[j]=(o.ar[j]||0)+rnd(g.ain)};
  for(const g of rows)add(g.a.join("|"),g.a,g);
  const A2=[H2],R=v=>Math.round(v*10**dec)/10**dec,line=(lab,o)=>{const c=COLS.map(j=>o.cnt[j]||0),r=COLS.map(j=>R(o.ar[j]||0));
    A2.push([cfg.zone,...lab,"필지수",...c,c.reduce((s,v)=>s+v,0)]);A2.push(["","","","","","편입면적",...r,R(r.reduce((s,v)=>s+v,0))])};
  const keys=[...agg.keys()].sort((x,y)=>x.localeCompare(y,"ko"));
  let curEmd=null,sub=null;const total={cnt:{},ar:{}};
  const merge=(t,o)=>{for(const j in o.cnt){t.cnt[j]=(t.cnt[j]||0)+o.cnt[j];t.ar[j]=(t.ar[j]||0)+o.ar[j]}};
  for(const k of keys){const o=agg.get(k),emd=o.a.slice(0,3).join(" ");
    if(curEmd!==null&&emd!==curEmd)line(["","",curEmd+" 소계",""],sub);
    if(emd!==curEmd){curEmd=emd;sub={cnt:{},ar:{}}}
    line(o.a,o);merge(sub,o);merge(total,o)}
  if(sub)line(["","",curEmd+" 소계",""],sub);
  line(["합계","","",""],total);
  // 제외·검토목록
  const H3=["도면","레이어","시도","시군구","읍면동","리","지번","지목","도면면적(㎡)","편입면적(㎡)","편입비율(%)","최종","판단 근거"];
  const rmSet=new Set(dupRemoved);
  const A3=[H3,...dsList.flatMap(d=>d.F).filter(f=>fin(f)==="out"||status(f)==="rev"||isManual(f)||rmSet.has(f)).sort((a,b)=>a.area_in-b.area_in)
    .map(f=>[f._ds.data.source,f.layer,...admKey(f),f.jibun||"지번없음",f.jimok,f.area_dwg,f.area_in,Math.round(f.ratio*1000)/10,rmSet.has(f)?"중복제외":ST_LABEL[fin(f)],rmSet.has(f)?"다른 도면과 중복된 조각":why(f)])];
  const A4=[["항목","값"],...dsList.map((d,i)=>[`원본 도면 ${i+1}`,`${d.data.source} (하천구역 레이어: ${d.data.river_layer}${d.data.engine==="browser"?", 브라우저 계산":""})`]),
    ["버림 기준(자동 제외)",`${cfg.drop}㎡ 미만`],["검토 구간",`${cfg.drop}㎡ 이상 ${cfg.rev}㎡ 미만`],["검토 대기 처리",ST_LABEL[pendAs]],["면적 반올림",`소수 ${dec}자리`],
    ["같은 지번 조각",cfg.merge==="1"?"합쳐서 1행":"조각마다 1행"],...(multi?[["도면 경계 중복 제거",`${fmt(dupRemoved.length)}개 조각`]]:[]),["좌표계",cfg.crs],
    ["수동 판단 건수",dsList.reduce((s,d)=>s+Object.values(d.dec).filter(x=>x.d).length,0)],["내보낸 시각",new Date().toLocaleString("ko-KR")],["주의","지적(면적)은 도면에서 잰 면적입니다. 공부면적과 다를 수 있습니다."]];
  const wb=XLSX.utils.book_new();
  const sh=(A,w)=>{const s=XLSX.utils.aoa_to_sheet(A);s["!cols"]=w.map(x=>({wch:x}));return s};
  XLSX.utils.book_append_sheet(wb,sh(A1,[6,10,12,10,10,10,12,6,14,12,10,7,36,20,14,30]),"편입조서");
  XLSX.utils.book_append_sheet(wb,sh(A2,[10,12,10,16,10,9,...COLS.map(()=>8),10]),"집계표");
  XLSX.utils.book_append_sheet(wb,sh(A3,[28,28,12,10,10,10,12,6,12,12,10,8,40]),"제외·검토목록");
  XLSX.utils.book_append_sheet(wb,sh(A4,[22,80]),"작업정보");
  return wb;
}

/* ---------- DXF 바로 처리 (시험) ---------- */
function progressDialog(title){
  ask(title,`<div id="pgStage">준비 중…</div><div id="prog" style="margin-top:8px"><i></i></div><p style="margin-top:8px;font-size:12px">200MB 도면은 1~3분 걸릴 수 있습니다. 창을 닫지 마세요.</p>`,[["중지",()=>{dxfAbort&&dxfAbort()}]],true);
}
let dxfAbort=null;
async function runDxfQueue(files){
  for(let i=0;i<files.length;i++){
    const ok=await runDxf(files[i],`${i+1}/${files.length}`);
    if(ok===null)break;
  }
}
function runDxf(file,tag){
  return new Promise(resolve=>{
    let w;
    try{w=new Worker("js/dxf-worker.js")}catch(e){toast("이 브라우저에서는 DXF 처리를 할 수 없습니다");return resolve(null)}
    const t0=Date.now();
    progressDialog(`DXF 처리 ${tag}: ${file.name}`);
    dxfAbort=()=>{w.terminate();resolve(null)};
    w.onerror=e=>{w.terminate();ask("DXF 처리 실패",String(e.message||e),[["확인",null]]);resolve(false)};
    w.onmessage=e=>{
      const m=e.data;
      if(m.type==="progress"){const s=$("pgStage"),p=document.querySelector("#prog i");if(s)s.textContent=`${m.stage} ${m.pct}%`;if(p)p.style.width=m.pct+"%"}
      else if(m.type==="zones"){
        if(!m.zones.length){w.terminate();ask("하천구역 레이어 없음","이 도면에서 '구역'이나 '하천'이 들어간 레이어의 닫힌 도형을 찾지 못했습니다.",[["확인",null]]);return resolve(false)}
        const dateOf=s=>{const d=s.match(/(\d{2})\.(\d{2})\.(\d{2})/);return d?d[1]+d[2]+d[3]:""};
        const cand=m.zones.filter(z=>/하천구역/.test(z.layer)&&!/기수립|해치|폐천|홍수/.test(z.layer)).sort((a,b)=>dateOf(b.layer).localeCompare(dateOf(a.layer))||b.area-a.area);
        const pick=m.zones.find(z=>z.layer===cfg.lastRiver)||cand[0]||m.zones[0];
        const list=m.zones.map(z=>`<label><input type="radio" name="zr" value="${esc(z.layer)}" ${z===pick?"checked":""}> ${esc(z.layer)}<small>${z.count}개 · ${fmt(z.area,2)}㎢</small></label>`).join("");
        ask(`신규 하천구역 레이어 선택 (${tag})`,`<p style="margin:0 0 6px">${esc(m.name)} · 지적 레이어 ${m.cadLayers}개 · DXF ${esc(m.version)}</p><div class="zlist">${list}</div>`,
          [["이 레이어로 계산",()=>{const v=document.querySelector("input[name=zr]:checked")?.value;cfg.lastRiver=v;saveCfg();progressDialog(`DXF 처리 ${tag}: ${file.name}`);w.postMessage({cmd:"compute",river:v});return false},"pri"],["건너뛰기",()=>{w.terminate();resolve(false)}]],true);
      }
      else if(m.type==="done"){
        w.terminate();$("modal").classList.remove("on");
        if(!m.data.features.length){ask("편입 필지 없음","선택한 하천구역과 겹치는 지적이 없습니다. 레이어 선택을 확인하세요.",[["확인",null]]);return resolve(false)}
        addDataset(m.data,"browser");
        toast(`${m.data.source}: ${fmt(m.data.features.length)}개 조각 (${Math.round((Date.now()-t0)/1000)}초). '변환 결과 저장'으로 .json을 남겨두세요`);
        resolve(true);
      }
      else if(m.type==="error"){w.terminate();ask("DXF 처리 실패",m.message,[["확인",null]]);resolve(false)}
    };
    w.postMessage({cmd:"parse",file});
  });
}

initControls();initMap();
loadInitial().catch(e=>{$("src").textContent="오류: "+e.message+" (로컬에서 열 때는 간단한 웹서버가 필요합니다. README 참고)"});
}
