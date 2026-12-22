/* 하천구역 편입 지번조서 앱 */
{
proj4.defs("EPSG:5176","+proj=tmerc +lat_0=38 +lon_0=129.002890277778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs +towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43");
proj4.defs("EPSG:5183","+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs");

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
let ZONE=null;   // 저장된 구역선 {name, source, crs, rings, area, saved}

cfg=Object.assign({drop:1,rev:3,dec:0,zone:"하천구역",dzone:"",river:"낙동강",page:30,project:"낙동강 하류",areaRule:"full",gukName:"",crs:"EPSG:5176",merge:"1",lastRiver:""},store.get("rj.cfg",{}));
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
  $("dsSel").innerHTML=DS.map((d,i)=>`<option value="${i}">${esc(d.data.source)} (${fmt(d.F.length)}개${d.data.source_type==="shp"?", SHP":""}${d.data.engine==="browser"?", 브라우저 계산":""})</option>`).join("");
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

function setZone(z,persist){
  ZONE=z;
  $("zoneInfo").textContent=z?`구역선: ${z.name} (${fmt(z.area||0,2)}㎢)`:"구역선: 없음";
  $("zoneInfo").title=z?`${z.source} · ${z.crs} · 저장 ${z.saved||""}`:"";
  if(persist&&z)store.set("rj.zone",z);
  if($("job").classList.contains("on"))updJob();
}
async function loadInitial(){
  // 구역선: 이 브라우저에 저장된 것 → 없으면 저장소의 data/zone.json
  let z=store.get("rj.zone",null);
  if(!z){try{const r=await fetch("data/zone.json",{cache:"no-cache"});if(r.ok)z=await r.json()}catch(e){}}
  setZone(z,false);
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
  if(+cfg.page===70||+cfg.page===40)cfg.page=30;   // 이전 기본값 → 샘플 인쇄(B4 가로 82%) 기준 30줄
  $("cProject").value=cfg.project||"";$("cProject").oninput=()=>{cfg.project=$("cProject").value;saveCfg()};
  $("cDzone").value=cfg.dzone;$("cRiver").value=cfg.river;$("cPage").value=cfg.page;
  $("cGukName").value=cfg.gukName||"";$("cGukName").oninput=()=>{cfg.gukName=$("cGukName").value.trim();saveCfg()};
  $("cAreaRule").value=cfg.areaRule;$("cAreaRule").onchange=()=>{cfg.areaRule=$("cAreaRule").value;saveCfg()};
  $("cDzone").oninput=()=>{cfg.dzone=$("cDzone").value;saveCfg()};
  $("cRiver").oninput=()=>{cfg.river=$("cRiver").value;saveCfg()};
  $("cPage").oninput=()=>{cfg.page=Math.max(5,parseInt($("cPage").value)||30);saveCfg()};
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
  $("btnShp").onclick=()=>{if(!ZONE){ask("구역선이 없습니다","먼저 '구역선 설정'에서 하천구역이 든 구역선 DXF를 지정하세요. 한 번만 하면 됩니다.",[["구역선 설정",()=>setTimeout(()=>$("fZone").click(),50),"pri"],["취소",null]]);return}$("fShp").click()};
  $("btnZone").onclick=()=>{
    if(!ZONE){$("fZone").click();return}
    ask("구역선 설정",`현재: <b>${esc(ZONE.name)}</b> (${fmt(ZONE.area||0,2)}㎢, ${esc(ZONE.crs)})<br><small>${esc(ZONE.source||"")} · ${esc(ZONE.saved||"")}</small>`,
      [["다른 구역선 고르기",()=>setTimeout(()=>$("fZone").click(),50),"pri"],["저장소용 파일로 저장 (zone.json)",()=>download(new Blob([JSON.stringify(ZONE)],{type:"application/json"}),"zone.json")],["닫기",null]],true)};
  $("fZone").onchange=e=>{const files=[...e.target.files];e.target.value="";if(files.length)runZone(files)};
  $("fShp").onchange=e=>{const files=[...e.target.files];e.target.value="";if(files.length)runShp(files)};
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
    if(stFilter==="noledger")return !ledgerOf(f);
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
  if(LEDGER.n){const L=ledgerOf(f);$("dM").textContent+=L?` · 대장: ${L.jimokFull||L.jimok} ${fmt(L.area,1)}㎡, ${L.name}${L.share>0?" 외 "+L.share+"인":""} (${L.own})`:" · 대장에 없음"}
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
  const sggs=new Set(all.filter(f=>status(f)!=="out").map(f=>{const a=adminOf(f);return a.sido+" "+a.sgg}));
  const body=`<label style="display:block;margin:4px 0"><input type="radio" name="xs" value="deliv" checked> <b>납품 양식</b>: 불러온 도면 ${DS.length}개 전체를 시군구별 파일로 (${sggs.size}개 시군구${sggs.size>1?", zip으로 묶음":""})</label>`+
    `<div style="font-size:12px;margin:-2px 0 8px 22px">실행 / 하 천 구 역 집 계 / 하 천 구 역 지 번 조 서 시트</div>`+
    `<div style="font-size:12px;margin:8px 0 2px">검토용 엑셀</div><label style="display:block;margin:4px 0"><input type="radio" name="xs" value="cur"> 현재 도면만 (검토 대기 ${fmt(pendCur)}건)</label>`+
    (DS.length>1?`<label style="display:block;margin:4px 0"><input type="radio" name="xs" value="merge"> 전체 ${DS.length}개 도면을 합쳐서 1개 파일 (도면 경계 중복 필지 제거)</label>
     <label style="display:block;margin:4px 0"><input type="radio" name="xs" value="each"> 도면별 파일 ${DS.length}개를 zip으로 묶어서</label>`:"")+
    `<label style="display:block;margin:10px 0 4px">남은 검토 대기는 <select id="xPend"><option value="in">포함</option><option value="out">제외</option></select> 로 처리 (전체 ${fmt(pendAll)}건, 판단 기록은 그대로)</label>`;
  ask("엑셀 내보내기",body,[["내보내기",()=>{const mode=document.querySelector("input[name=xs]:checked").value,p=$("xPend").value;setTimeout(()=>runExport(mode,p),30)},"pri"],["취소",null]],true);
}
async function runExport(mode,pendAs){
  const XL="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if(mode==="deliv"){
    try{const files=await buildDelivery(DS,pendAs);const names=Object.keys(files);
      if(names.length===1)download(new Blob([files[names[0]]],{type:XL}),names[0]);
      else download(new Blob([fflate.zipSync(files,{level:6})],{type:"application/zip"}),`${cfg.river||"하천"}_지번조서_시군구별_${today()}.zip`);
      const lg=LEDGER.n?` · 토지대장 매칭 ${fmt(LEDGER.last.hit)}/${fmt(LEDGER.last.hit+LEDGER.last.miss)}필지`:" · 토지대장 없음(소유자 칸 비움)";
      if(LEDGER.n&&LEDGER.last.miss)ask(`납품 양식 ${names.length}개 파일을 내보냈습니다`,`토지대장 매칭 ${fmt(LEDGER.last.hit)}/${fmt(LEDGER.last.hit+LEDGER.last.miss)}필지. 찾지 못한 필지는 지적 칸이 도면면적, 소유자 칸이 빈칸입니다.\n\n시군구별 미매칭: ${Object.entries(LEDGER.last.bySgg||{}).map(([k,v])=>k+" "+fmt(v)).join(", ")}\n예: ${LEDGER.last.missList.join(", ")}`,[["확인",null]]);
      else toast(`납품 양식 ${names.length}개 파일을 내보냈습니다${lg}`)}catch(e){console.error(e);ask("내보내기 실패",String(e.message||e),[["확인",null]])}
    return}
  if(mode==="cur"){const wb=buildWb([cur],pendAs);download(new Blob([XLSX.write(wb,{bookType:"xlsx",type:"array"})],{type:XL}),`편입조서_${baseName(cur.data.source)}_${today()}.xlsx`);toast("내보냈습니다");return}
  if(mode==="merge"){const wb=buildWb(DS,pendAs);download(new Blob([XLSX.write(wb,{bookType:"xlsx",type:"array"})],{type:XL}),`편입조서_전체${DS.length}개도면_${today()}.xlsx`);toast("내보냈습니다");return}
  const files={};
  for(const d of DS){files[`편입조서_${baseName(d.data.source)}.xlsx`]=new Uint8Array(XLSX.write(buildWb([d],pendAs),{bookType:"xlsx",type:"array"}))}
  download(new Blob([fflate.zipSync(files,{level:6})],{type:"application/zip"}),`편입조서_도면별_${today()}.zip`);toast(`${DS.length}개 파일을 zip으로 내보냈습니다`);
}
function collectRows(dsList,pendAs){
  const dec=cfg.dec,rnd=v=>Math.round(v*10**dec+1e-9)/10**dec;
  const fin=f=>{const s=status(f);return s==="rev"?pendAs:s};
  const why=f=>{const s=status(f),d=decOf(f)||{};let w=isManual(f)?"수동 "+ST_LABEL[s]:s==="rev"?`검토대기→${ST_LABEL[pendAs]}`:`자동 ${ST_LABEL[s]}`;if(d.memo)w+=" / "+d.memo;if(f.flag)w+=" / "+f.flag;return w};
  const admKey=f=>{const a=adminOf(f);return [a.sido,a.sgg,a.emd,a.ri]};
  const multi=dsList.length>1;
  // 도면 경계 중복 제거: 다른 도면에 같은 소재지·지번·도면면적(㎡ 반올림) 조각이 있으면 편입면적이 큰 쪽 하나만
  let inc=dsList.flatMap(d=>d.F).filter(f=>fin(f)==="in"),dupRemoved=[];
  if(multi){
    // 다른 도면(데이터)에 같은 필지가 또 있으면 하나만: 소재지·지번이 같고 도면면적 차이 1% 이내(지번 없으면 위치·면적)
    const groupsD=new Map();
    for(const f of inc){let k;if(f.jibun)k=[...admKey(f),f.jibun].join("|");else{const c=f.geom[0][0];k=`#${Math.round(c.reduce((s,p)=>s+p[0],0)/c.length/5)},${Math.round(c.reduce((s,p)=>s+p[1],0)/c.length/5)}`}
      if(!groupsD.has(k))groupsD.set(k,[]);groupsD.get(k).push(f)}
    for(const list of groupsD.values()){
      if(list.length<2)continue;
      const keep=[];
      for(const f of list.sort((x,y)=>y.area_in-x.area_in)){
        const twin=keep.find(o=>o._ds!==f._ds&&Math.abs(o.area_dwg-f.area_dwg)<=Math.max(1,0.01*Math.max(o.area_dwg,f.area_dwg)));
        if(twin)dupRemoved.push(f);else keep.push(f)}
    }
    const rm=new Set(dupRemoved);inc=inc.filter(f=>!rm.has(f))}
  const groups=new Map();
  for(const f of inc){const a=admKey(f);const k=f.pnu?"P"+f.pnu:cfg.merge==="1"&&f.jibun?[...a,f.jibun].join("|"):"#"+f._ds.sig+"#"+f.id;
    if(!groups.has(k))groups.set(k,{a,jibun:f.jibun,jimok:f.jimok,pnu:f.pnu||"",dwg:0,ain:0,n:0,notes:new Set(),jms:new Set(),src:new Set()});
    const g=groups.get(k);g.dwg+=f.area_dwg;g.ain+=f.area_in;g.n++;g.jms.add(f.jimok);g.src.add(f._ds.data.source);
    const d=decOf(f)||{};if(d.memo)g.notes.add(d.memo);if(f.flag)g.notes.add(f.flag);if(isManual(f))g.notes.add("수동포함");else if(status(f)==="rev")g.notes.add("검토대기→포함");}
  const rows=[...groups.values()].sort((x,y)=>{for(let i=0;i<4;i++){const c=(x.a[i]||"").localeCompare(y.a[i]||"","ko");if(c)return c}
    const p=jibunKey(x.jibun),q=jibunKey(y.jibun);for(let i=0;i<3;i++)if(p[i]!==q[i])return p[i]-q[i];return 0});
  return {rows,dupRemoved,fin,why,admKey,rnd,dec};
}
function buildWb(dsList,pendAs){
  const {rows,dupRemoved,fin,why,admKey,rnd,dec}=collectRows(dsList,pendAs);const multi=dsList.length>1;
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
        const pick=m.zones.find(z=>z.layer.startsWith("[저장된 구역선] "))||m.zones.find(z=>z.layer===cfg.lastRiver)||cand[0]||m.zones[0];
        const list=m.zones.map(z=>`<label><input type="radio" name="zr" value="${esc(z.layer)}" ${z===pick?"checked":""}> ${esc(z.layer)}<small>${z.count}개 · ${fmt(z.area,2)}㎢</small></label>`).join("");
        ask(`하천구역 선택 (${tag})`,`<p style="margin:0 0 6px">${esc(m.name)} · 지적 레이어 ${m.cadLayers}개 · DXF ${esc(m.version)}</p><div class="zlist">${list}</div>`,
          [["이 레이어로 계산",()=>{const v=document.querySelector("input[name=zr]:checked")?.value;if(!v.startsWith("[저장된")){cfg.lastRiver=v;saveCfg()}progressDialog(`DXF 처리 ${tag}: ${file.name}`);w.postMessage({cmd:"compute",river:v});return false},"pri"],["건너뛰기",()=>{w.terminate();resolve(false)}]],true);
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
    w.postMessage({cmd:"parse",file,zone:ZONE});
  });
}

/* ---------- 납품 양식 (시군구별 xlsx, ExcelJS) ---------- */
const DJIMOK=["천","전","답","도","대","임","구","제","잡","장","목","과","묘","유","학","철","종","수","창","공"];
const SIDO_SHORT={"부산광역시":"부산","대구광역시":"대구","울산광역시":"울산","경상남도":"경남","경상북도":"경북"};
// 소재지 3칸: 리가 있으면 [시군구, 읍면, 리], 없으면 [시도, 시군구, 동]
const loc3=a=>a[3]&&a[3]!==a[2]?[a[1],a[2],a[3]]:[a[0],a[1],a[2]];
async function buildDelivery(dsList,pendAs){
  const {rows}=collectRows(dsList,pendAs);
  const bySgg=new Map();
  for(const g of rows){const k=g.a[0]+"|"+g.a[1];if(!bySgg.has(k))bySgg.set(k,[]);bySgg.get(k).push(g)}
  const out={};LEDGER.last={hit:0,miss:0,missList:[]};
  for(const [k,list] of bySgg){
    const [sido,sgg]=k.split("|");
    const wb=await deliveryBook(sido,sgg,list);
    const buf=await wb.xlsx.writeBuffer();
    const nm=`${SIDO_SHORT[sido]||sido} ${sgg||"미상"} 지번조서.xlsx`.trim();
    out[nm]=new Uint8Array(buf);
  }
  if(!Object.keys(out).length)throw new Error("내보낼 포함 필지가 없습니다");
  return out;
}
async function deliveryBook(sido,sgg,list){
  const river=cfg.river||"낙동강",zone=cfg.dzone||"";
  const rows=list.map(g=>{
      const L=ledgerOf(g),ratio=g.dwg>0?g.ain/g.dwg:0;let dwg=g.dwg,ain=g.ain,jm=g.jimok||"";
      if(L){if(L.area>0){dwg=L.area;if(cfg.areaRule==="ratio")ain=L.area*ratio;else if(cfg.areaRule!=="dwg"&&ratio>=0.999)ain=L.area}if(L.jimok)jm=L.jimok}
      return {zone,loc:loc3(g.a),jibun:g.jibun||"",jimok:jm,dwg:Math.round(dwg*10)/10,ain:Math.round(ain),raw:g,L,
        addr:L?L.addr:"",name:L?(cfg.gukName&&/국유/.test(L.own)?cfg.gukName:L.name)+(L.share>0?` 외 ${L.share}인`:""):"",gub:L?ownGubun(L.own):""}})
    .map(r=>{if(LEDGER.n){if(r.L)LEDGER.last.hit++;else{LEDGER.last.miss++;const k=r.loc[0]+" "+r.loc[1];LEDGER.last.bySgg=LEDGER.last.bySgg||{};LEDGER.last.bySgg[k]=(LEDGER.last.bySgg[k]||0)+1;if(LEDGER.last.missList.length<6)LEDGER.last.missList.push(r.loc.join(" ")+" "+(r.jibun||"지번없음"))}}return r})
    .sort((x,y)=>(x.zone.localeCompare(y.zone,"ko"))||x.loc.join(" ").localeCompare(y.loc.join(" "),"ko")||((!x.jibun)-(!y.jibun))||cmpJ(x.jibun,y.jibun));
  const wb=new ExcelJS.Workbook();wb.creator="하천구역 편입 지번조서 앱";
  const F8={name:"돋움",size:8},F10={name:"돋움",size:10};
  const BD={top:{style:"thin"},left:{style:"thin"},bottom:{style:"thin"},right:{style:"thin"}};
  const C={horizontal:"center",vertical:"middle",wrapText:true};
  const W=v=>v/256;
  // 1) 실행
  const s1=wb.addWorksheet("실행");
  s1.columns=Array.from({length:15},()=>({width:W(2275)}));
  s1.addRow([river,"","","토지소재지","","","","편입 면적(m2)","편입 면적(m2)","편입 면적(m2)","편입 면적(m2)","                                       소  유  자","","구분항",""]);
  s1.addRow(["구역","시.군","구.면","동.리","번지","지목","지적","하천구역","예정지","기존폐천","신생폐천","주소","성명","구분1","구분2"]);
  for(const r of [1,2])s1.getRow(r).eachCell({includeEmpty:true},c=>{c.font=F8;c.border=BD;c.alignment=C});
  for(const r of rows){const x=s1.addRow([r.zone,...r.loc,r.jibun,r.jimok,r.dwg,r.ain,null,null,null,r.addr,r.name,r.gub,""]);
    x.eachCell({includeEmpty:true},c=>{c.font=F8;c.alignment=C});x.getCell(5).numFmt="@";x.getCell(7).numFmt="0";x.getCell(8).numFmt="0"}
  s1.pageSetup={paperSize:9,orientation:"portrait"};
  // 2) 하 천 구 역 집 계 — 샘플처럼 실행 시트를 참조하는 수식(COUNTIFS/SUMIFS) + 계산값
  const s2=wb.addWorksheet("하 천 구 역 집 계",{views:[{zoomScale:70}]});
  const extra=[...new Set(rows.map(r=>r.jibun?r.jimok:"무지번"))].filter(x=>x&&x!=="무지번"&&!DJIMOK.includes(x));
  const JM=[...DJIMOK,...extra,"무지번"],NC=5+JM.length+1;
  const col=n=>{let s="";n++;while(n){const m=(n-1)%26;s=String.fromCharCode(65+m)+s;n=Math.floor((n-1)/26)}return s};
  const last=col(NC-1),NR=rows.length+2;
  const groups=new Map();for(const r of rows){const k=r.loc.join("|");if(!groups.has(k))groups.set(k,{loc:r.loc,cnt:{},ar:{}});const o=groups.get(k),m=r.jibun?r.jimok||"무지번":"무지번";o.cnt[m]=(o.cnt[m]||0)+1;o.ar[m]=(o.ar[m]||0)+r.ain}
  // 칸 너비: 샘플 값, 숫자가 안 들어가면 그 지목 칸만 넓힘
  const wid=[1479,1109,1109,1109,1991,2759,1479,1479,1991,1479,1479,1479,1991,1479,1479,1479,1479,1479,1479,1479,1479,1479,1479,1479,1479,1991];
  const maxLen=JM.map(m=>Math.max(...[...groups.values()].map(o=>fmt(o.ar[m]||0).length),fmt([...groups.values()].reduce((s,o)=>s+(o.ar[m]||0),0)).length));
  s2.columns=Array.from({length:NC},(_,i)=>{let w=i===NC-1?2759/256:W(wid[i]||1479);if(i>=5&&i<NC-1)w=Math.max(w,maxLen[i-5]*0.95+1.5);if(i===NC-1)w=Math.max(w,fmt(rows.reduce((s,r)=>s+r.ain,0)).length*0.95+1.5);return {width:w}});
  s2.mergeCells(`A1:${last}1`);s2.getCell("A1").value=`${river} 하천구역 집계표(${sido} ${sgg})`;s2.getCell("A1").font={name:"돋움",size:22,bold:true};s2.getCell("A1").alignment={horizontal:"center",vertical:"middle"};
  s2.mergeCells(`A2:${last}2`);
  for(const r of [1,2,3,4,5])s2.getRow(r).height=34.5;
  s2.getCell("A4").value="하천명";s2.getCell("B4").value="시.군";s2.getCell("C4").value="구.면";s2.getCell("D4").value="읍.리";
  for(const c of "ABCD")s2.mergeCells(`${c}4:${c}5`);
  s2.getCell("E4").value="필지수(EA)";s2.getCell("E5").value="편입면적(m2)";
  s2.mergeCells(`F4:${col(4+JM.length)}4`);s2.getCell("F4").value="지    목    별    구    분";
  JM.forEach((m,i)=>s2.getCell(`${col(5+i)}5`).value=m);
  s2.getCell(`${last}4`).value="계";s2.mergeCells(`${last}4:${last}5`);
  const NF='_-* #,##0_-;\\-* #,##0_-;_-* "-"_-;_-@_-';
  const R1=`실행!$C$3:$C$${NR}`,R2=`실행!$D$3:$D$${NR}`,RJ=`실행!$F$3:$F$${NR}`,RB=`실행!$E$3:$E$${NR}`,RA=`실행!$H$3:$H$${NR}`;
  let rr=6;const first=rr;
  for(const o of groups.values()){
    s2.getRow(rr).height=50.1;s2.getRow(rr+1).height=50.1;
    s2.getCell(rr,1).value=rr===first?river:null;
    [o.loc[0],o.loc[1],o.loc[2]].forEach((v,i)=>{s2.getCell(rr,2+i).value=v;s2.mergeCells(rr,2+i,rr+1,2+i)});
    s2.getCell(rr,5).value="필지수";s2.getCell(rr+1,5).value="편입면적";
    JM.forEach((m,i)=>{const c=col(5+i),cr=`$C${rr}`,dr=`$D${rr}`;
      const cntF=m==="무지번"?`COUNTIFS(${R1},${cr},${R2},${dr},${RB},"")`:`COUNTIFS(${R1},${cr},${R2},${dr},${RJ},${c}$5,${RB},"<>")`;
      const sumF=m==="무지번"?`SUMIFS(${RA},${R1},${cr},${R2},${dr},${RB},"")`:`SUMIFS(${RA},${R1},${cr},${R2},${dr},${RJ},${c}$5,${RB},"<>")`;
      s2.getCell(`${c}${rr}`).value={formula:cntF,result:o.cnt[m]||0};s2.getCell(`${c}${rr+1}`).value={formula:sumF,result:o.ar[m]||0}});
    const cs=JM.reduce((s,m)=>s+(o.cnt[m]||0),0),as=JM.reduce((s,m)=>s+(o.ar[m]||0),0);
    s2.getCell(`${last}${rr}`).value={formula:`SUM(F${rr}:${col(4+JM.length)}${rr})`,result:cs};s2.getCell(`${last}${rr+1}`).value={formula:`SUM(F${rr+1}:${col(4+JM.length)}${rr+1})`,result:as};
    rr+=2}
  // 합계
  const tr=rr;s2.getRow(tr).height=50.1;s2.getRow(tr+1).height=50.1;
  s2.getCell(tr,2).value="합  계";s2.mergeCells(tr,2,tr+1,4);s2.getCell(tr,5).value="필지수";s2.getCell(tr+1,5).value="편입면적";
  for(let i=0;i<=JM.length;i++){const c=col(5+i);
    const tc=[...groups.values()].reduce((s,o)=>s+(i<JM.length?(o.cnt[JM[i]]||0):JM.reduce((t,m)=>t+(o.cnt[m]||0),0)),0),ta=[...groups.values()].reduce((s,o)=>s+(i<JM.length?(o.ar[JM[i]]||0):JM.reduce((t,m)=>t+(o.ar[m]||0),0)),0);
    s2.getCell(`${c}${tr}`).value={formula:`SUMIF($E$${first}:$E$${tr-1},"필지수",${c}$${first}:${c}$${tr-1})`,result:tc};
    s2.getCell(`${c}${tr+1}`).value={formula:`SUMIF($E$${first}:$E$${tr-1},"편입면적",${c}$${first}:${c}$${tr-1})`,result:ta}}
  s2.mergeCells(first,1,tr+1,1);
  for(let r=4;r<=tr+1;r++)for(let c=1;c<=NC;c++){const x=s2.getRow(r).getCell(c);x.font=F10;x.border=BD;x.alignment=C;if(r>=first&&c>=6)x.numFmt=NF}
  s2.pageSetup={paperSize:12,orientation:"landscape",scale:80,fitToPage:false,horizontalCentered:true,printArea:`A1:${last}${tr+1}`,printTitlesRow:"1:5",
    margins:{left:0.7875,right:0.7875,top:0.984,bottom:0.984,header:0.5,footer:0.5}};
  // 3) 하 천 구 역 지 번 조 서 — 좌우 2단, 머리글은 맨 위 한 번(인쇄 때 1~2행 반복), B4 가로 82%, 한 쪽에 좌우 각 N줄
  const s3=wb.addWorksheet("하 천 구 역 지 번 조 서");
  const w3=[1479,1109,1109,1109,1479,967,1991,1991,6200,2787,967,1479,1109,1109,1109,1479,967,1991,1991,6200,2787];
  s3.columns=w3.map(v=>({width:W(v)}));
  const N=Math.max(5,+cfg.page||30);
  const sidoWrap=s=>s.replace(/^(.+?)(광역시|특별시|특별자치시|특별자치도)$/,"$1 $2");   // 샘플처럼 '부산 광역시'
  const head=c0=>{
    const L=i=>col(c0+i);
    s3.getCell(`${L(0)}1`).value="구역";s3.mergeCells(`${L(0)}1:${L(0)}2`);
    s3.getCell(`${L(1)}1`).value="토지소재지";s3.mergeCells(`${L(1)}1:${L(4)}1`);
    ["시.군","구.면","동.리","번.지"].forEach((t,i)=>s3.getCell(`${L(1+i)}2`).value=t);
    [["지목",5],["지적",6],["편입면적",7]].forEach(([t,i])=>{s3.getCell(`${L(i)}1`).value=t;s3.mergeCells(`${L(i)}1:${L(i)}2`)});
    s3.getCell(`${L(8)}1`).value="소  유  자";s3.mergeCells(`${L(8)}1:${L(9)}1`);
    s3.getCell(`${L(8)}2`).value="주   소";s3.getCell(`${L(9)}2`).value="성   명";
    for(const rw of [1,2]){s3.getRow(rw).height=20.45;for(let i=0;i<10;i++){const x=s3.getCell(`${L(i)}${rw}`);x.font=F8;x.border=BD;x.alignment=C}}};
  head(0);head(11);
  const pages=Math.max(1,Math.ceil(rows.length/(2*N)));
  for(let p=0;p<pages;p++){
    for(let i=0;i<N;i++){
      const rw=3+p*N+i;s3.getRow(rw).height=21.95;
      for(const [side,c0] of [[0,0],[1,11]]){
        const it=rows[p*2*N+side*N+i];
        const vals=it?[it.zone,it.loc[0]===sido?sidoWrap(it.loc[0]):it.loc[0],it.loc[1],it.loc[2],it.jibun,it.jimok,it.dwg,it.ain,it.addr,it.name]:Array(10).fill("");
        vals.forEach((v,k)=>{const x=s3.getCell(`${col(c0+k)}${rw}`);x.value=v===""?null:v;x.font=F8;x.border=BD;x.alignment=C;if(k===6||k===7)x.numFmt="#,##0_ ";if(k===4)x.numFmt="@"});
      }
    }
    if(p<pages-1)s3.getRow(2+(p+1)*N).addPageBreak();
  }
  s3.pageSetup={paperSize:12,orientation:"landscape",scale:82,fitToPage:false,horizontalCentered:true,printArea:`A1:U${2+pages*N}`,printTitlesRow:"1:2",
    margins:{left:0.7875,right:0.7875,top:1.18125,bottom:0.5903,header:0.5,footer:0.3}};
  s3.headerFooter={oddHeader:`&C&"돋움,굵게"&14${(cfg.project||cfg.river||"")} 하천구역 지번조서(${sido} ${sgg})`};
  return wb;
}
function cmpJ(x,y){const p=jibunKey(x||""),q=jibunKey(y||"");for(let i=0;i<3;i++)if(p[i]!==q[i])return p[i]-q[i];return 0}

/* ---------- SHP 지적 처리 ---------- */
let SHPINFO={total:0,skipped:[],noPrj:[]};
function runShp(files){
  return new Promise(resolve=>{
    let w;try{w=new Worker("js/dxf-worker.js")}catch(e){toast("이 브라우저에서는 처리할 수 없습니다");return resolve(null)}
    const t0=Date.now();
    progressDialog(`SHP 지적 처리: 파일 ${files.length}개`);
    dxfAbort=()=>{w.terminate();resolve(null)};
    w.onerror=e=>{w.terminate();ask("SHP 처리 실패",String(e.message||e),[["확인",null]]);resolve(false)};
    w.onmessage=e=>{
      const m=e.data;
      if(m.type==="progress"){const s=$("pgStage"),p=document.querySelector("#prog i");if(s)s.textContent=`${m.stage} ${m.pct}%`;if(p)p.style.width=m.pct+"%"}
      else if(m.type==="zones"){
        SHPINFO={total:m.cadLayers||0,skipped:m.skipped||[],noPrj:m.noPrj||[]};
        const dateOf=s=>{const d=s.match(/(\d{2})\.(\d{2})\.(\d{2})/);return d?d[1]+d[2]+d[3]:""};
        const cand=m.zones.filter(z=>/하천구역/.test(z.layer)&&!/기수립|해치|폐천|홍수/.test(z.layer)).sort((a,b)=>dateOf(b.layer).localeCompare(dateOf(a.layer))||b.area-a.area);
        const stored=m.zones.find(z=>z.layer.startsWith("[저장된 구역선] "));
        if(stored&&m.zones.length===1){progressDialog("SHP 지적 처리");w.postMessage({cmd:"computeShp",river:stored.layer,zoneCrs:ZONE.crs});return}
        const pick=stored||m.zones.find(z=>z.layer===cfg.lastRiver)||cand[0]||m.zones[0];
        const list=m.zones.map(z=>`<label><input type="radio" name="zr" value="${esc(z.layer)}" ${z===pick?"checked":""}> ${esc(z.layer)}<small>${z.count}개${z.area?" · "+fmt(z.area,2)+"㎢":""}</small></label>`).join("");
        const crs=`<label style="display:block;margin:8px 0">구역선 DXF 좌표계 <select id="zCrs"><option value="EPSG:5176">Bessel 동부원점 (EPSG:5176)</option><option value="EPSG:5183">GRS80 동부원점 Y500000 (5183)</option><option value="EPSG:5187">GRS80 동부원점 Y600000 (5187)</option><option value="EPSG:5186">GRS80 중부원점 Y600000 (5186)</option></select></label>`;
        ask("신규 하천구역 선택 (SHP 지적)",`<p style="margin:0 0 6px">지적 SHP: ${esc(m.name)}<br>지적 SHP는 .prj 파일의 좌표계를 읽어 구역선 좌표계로 맞춥니다.</p><div class="zlist">${list}</div>${crs}`,
          [["이 구역으로 계산",()=>{const v=document.querySelector("input[name=zr]:checked")?.value,zc=$("zCrs").value;cfg.lastRiver=v;cfg.crs=zc;saveCfg();$("cCrs").value=zc;progressDialog("SHP 지적 처리");w.postMessage({cmd:"computeShp",river:v,zoneCrs:zc});return false},"pri"],["취소",()=>{w.terminate();resolve(false)}]],true);
        setTimeout(()=>{const s=$("zCrs");if(s)s.value=(stored&&ZONE?ZONE.crs:cfg.crs)||"EPSG:5176"},0);
      }
      else if(m.type==="done"){
        w.terminate();$("modal").classList.remove("on");
        const ds=(m.datas||[]).filter(d=>d.features.length);
        if(!ds.length){ask("편입 필지 없음","선택한 하천구역과 겹치는 지적이 없습니다. 구역 레이어와 좌표계를 확인하세요.",[["확인",null]]);return resolve(false)}
        for(const d of ds)addDataset(d,"browser-shp");
        const empty=(m.datas||[]).length<SHPINFO.total?SHPINFO.total-(m.datas||[]).length:0;
        const notes=[];if(SHPINFO.skipped.length)notes.push(`.dbf가 없어 건너뜀: ${SHPINFO.skipped.join(", ")}`);if(SHPINFO.noPrj.length)notes.push(`.prj가 없어 구역선 좌표계로 가정: ${SHPINFO.noPrj.join(", ")}`);if(empty)notes.push(`하천구역과 겹치는 필지가 없는 세트 ${empty}개`);
        const msg=`SHP ${ds.length}개 세트: ${ds.map(d=>`${d.source} ${fmt(d.features.length)}`).join(", ")} (${Math.round((Date.now()-t0)/1000)}초)`;
        if(notes.length)ask("SHP 처리 완료",msg+"\n\n"+notes.join("\n"),[["확인",null]]);else toast(msg);resolve(true);
      }
      else if(m.type==="error"){w.terminate();ask("SHP 처리 실패",m.message,[["확인",null]]);resolve(false)}
    };
    w.postMessage({cmd:"parseShp",files,paths:files.map(f=>f.webkitRelativePath||f.name),zone:ZONE});
  });
}

/* ---------- 토지대장 (지번별조서 엑셀) ---------- */
const JIMOK_ABBR={"전":"전","답":"답","과수원":"과","목장용지":"목","임야":"임","광천지":"광","염전":"염","대":"대","공장용지":"장","학교용지":"학","주차장":"차","주유소용지":"주","창고용지":"창","도로":"도","철도용지":"철","제방":"제","하천":"천","구거":"구","유지":"유","양어장":"양","수도용지":"수","공원":"공","체육용지":"체","유원지":"원","종교용지":"종","사적지":"사","묘지":"묘","잡종지":"잡"};
const ownGubun=o=>!o?"":/국유/.test(o)?"국":/(시\s*도유|군유|시유|구유|도유|공유지)/.test(o)?"공":"사";
const LEDGER={byPnu:new Map(),byName:new Map(),files:[],n:0,recs:[]};
let BJDM=null;async function loadBjd(){if(!BJDM){try{BJDM=await(await fetch("data/bjd.json")).json()}catch(e){BJDM={}}}return BJDM}
const idb={open(){return new Promise((res,rej)=>{const r=indexedDB.open("rj",1);r.onupgradeneeded=()=>r.result.createObjectStore("kv");r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)})},
  async get(k){try{const db=await this.open();return await new Promise(res=>{const t=db.transaction("kv").objectStore("kv").get(k);t.onsuccess=()=>res(t.result);t.onerror=()=>res(null)})}catch(e){return null}},
  async set(k,v){try{const db=await this.open();await new Promise(res=>{const t=db.transaction("kv","readwrite");t.objectStore("kv").put(v,k);t.oncomplete=res;t.onerror=res})}catch(e){}}};
function ledgerIndex(recs){LEDGER.byPnu.clear();LEDGER.byName.clear();for(const r of recs){LEDGER.byPnu.set(r.pnu,r);if(r.nk)LEDGER.byName.set(r.nk,r)}LEDGER.n=recs.length;LEDGER.recs=recs;
  $("ledgerInfo").textContent=LEDGER.n?`토지대장: ${fmt(LEDGER.n)}필지`:"토지대장: 없음";$("ledgerInfo").title=LEDGER.files.join(", ");$("chipNoLedger").hidden=!LEDGER.n}
function ledgerOf(x){
  if(!LEDGER.n)return null;
  if(x.pnu&&LEDGER.byPnu.has(x.pnu))return LEDGER.byPnu.get(x.pnu);
  const a=x.a||(x._ds?(()=>{const m=adminOf(x);return [m.sido,m.sgg,m.emd,m.ri]})():null);if(!a||!x.jibun)return null;
  return LEDGER.byName.get([a[0],a[1],a[2],a[3]||a[2],x.jibun].join("|"))||null;
}
async function parseLedger(file){
  // 지역마다 양식이 달라도 읽도록: 머리글 이름으로 열을 찾고, PNU는 ① 법정동코드(토지코드 앞 10자리, 글자일 때만 믿음)
  // 또는 ② 행정구역 이름 → 법정동코드 + 대장구분 + 본번 + 부번 으로 다시 만든다. (숫자로 저장된 토지코드는 엑셀이 15자리까지만 보관해 뒷자리가 틀림)
  const wb=XLSX.read(new Uint8Array(await file.arrayBuffer()),{type:"array",dense:true});
  const B=await loadBjd(),out=[];
  const rev=new Map();for(const [c,v] of Object.entries(B)){const k=v.slice(0,4).filter(Boolean).join(" ");if(!rev.has(k)||v.length===4)rev.set(k,c)}
  const nameCode=s=>{s=String(s||"").replace(/\s+/g," ").trim();if(!s)return "";if(rev.has(s))return rev.get(s);
    const t=s.split(" ");for(let n=t.length;n>=2;n--){const k=t.slice(0,n).join(" ");if(rev.has(k))return rev.get(k)}return ""};
  const stats={rows:0,byCode:0,byName:0,fail:0};
  for(const sn of wb.SheetNames){
    const A=XLSX.utils.sheet_to_json(wb.Sheets[sn],{header:1,raw:true,defval:""});
    const hi=A.slice(0,30).findIndex(r=>r&&r.some(c=>/토지코드|PNU|고유번호|본번/i.test(String(c)))&&r.some(c=>/소유|면적/.test(String(c))));
    if(hi<0)continue;
    const H=A[hi].map(c=>String(c??"").replace(/\s/g,""));
    const ix=(...ns)=>{let i=H.findIndex(h=>ns.includes(h));if(i<0)i=H.findIndex(h=>h&&ns.some(n=>h.includes(n)));return i};
    const c={code:ix("토지코드","PNU","고유번호"),adm:ix("행정구역","소재지","토지소재"),gb:ix("대장구분"),bon:ix("본번"),bu:ix("부번"),jm:ix("지목"),area:ix("면적","토지면적"),
      addr:ix("소유자주소","주소"),name:ix("소유자명","성명","소유자"),own:ix("소유구분"),share:ix("공유인수")};
    // 행정구역이 여러 칸(시도|시군구|동|전체)으로 나뉜 양식: 뒤따르는 머리글 없는 칸까지 묶어 씀
    let admEnd=c.adm;while(c.adm>=0&&admEnd+1<H.length&&!H[admEnd+1])admEnd++;
    const v=(r,i)=>i>=0&&r&&r[i]!=null?r[i]:"";
    for(let i=hi+1;i<A.length;i++){
      const r=A[i];if(!r||(v(r,c.code)===""&&v(r,c.bon)===""))continue;
      stats.rows++;
      const raw=v(r,c.code),codeStr=typeof raw==="string"?raw.replace(/\D/g,""):"";
      const hasParts=c.bon>=0;
      let code10="";
      if(codeStr.length>=10){code10=codeStr.slice(0,10);stats.byCode++}
      else if(c.adm>=0){const parts=[];for(let k=c.adm;k<=admEnd;k++)parts.push(String(r[k]??"").trim());
        code10=nameCode(parts[parts.length-1])||nameCode(parts.filter(Boolean).slice(0,4).join(" "))||nameCode(parts[0]);if(code10)stats.byName++}
      if(!code10){stats.fail++;continue}
      let pnu;
      if(hasParts)pnu=code10+String(parseInt(v(r,c.gb))||1)+String(parseInt(v(r,c.bon))||0).padStart(4,"0")+String(parseInt(v(r,c.bu))||0).padStart(4,"0");
      else if(codeStr.length===19)pnu=codeStr;else{stats.fail++;continue}
      const bu=+pnu.slice(15,19),j=(pnu[10]==="2"?"산":"")+(+pnu.slice(11,15))+(bu?"-"+bu:"");
      const a=B[pnu.slice(0,10)],jf=String(v(r,c.jm)).trim();
      out.push({pnu,jibun:j,jimok:JIMOK_ABBR[jf]||jf.slice(0,1),jimokFull:jf,area:+v(r,c.area)||0,addr:String(v(r,c.addr)).trim(),name:String(v(r,c.name)).trim(),
        own:String(v(r,c.own)).replace(/\s+/g," ").trim(),share:+v(r,c.share)||0,nk:a?[a[0],a[1],a[2],a[3]||a[2],j].join("|"):""});
    }
  }
  out.stats=stats;
  return out;
}
async function addLedgerFiles(files){
  progressDialog(`토지대장 읽는 중: ${files.length}개 파일`);
  try{
    const map=new Map(LEDGER.recs.map(r=>[r.pnu,r]));let n=0;
    const report=[];
    for(const f of files){const s=$("pgStage");if(s)s.textContent=`읽는 중: ${f.name}`;await new Promise(r=>setTimeout(r,30));
      const recs=await parseLedger(f);const st=recs.stats||{};
      report.push(`${f.name}: ${fmt(recs.length)}필지${st.fail?` (위치를 못 정한 행 ${fmt(st.fail)}개)`:""}`);
      if(!recs.length){continue}
      for(const r of recs)map.set(r.pnu,r);n+=recs.length;if(!LEDGER.files.includes(f.name))LEDGER.files.push(f.name)}
    ledgerIndex([...map.values()]);await idb.set("ledger",{files:LEDGER.files,recs:LEDGER.recs});
    $("modal").classList.remove("on");
    if(report.some(x=>/위치를 못 정한|: 0필지/.test(x)))ask("토지대장 읽기",report.join("\n")+`\n\n전체 ${fmt(LEDGER.n)}필지`,[["확인",null]]);
    else toast(`토지대장 ${fmt(n)}필지를 읽었습니다 (전체 ${fmt(LEDGER.n)})`);
  }catch(e){$("modal").classList.remove("on");ask("토지대장 읽기 실패",String(e.message||e),[["확인",null]])}
  if($("job").classList.contains("on"))updJob();
  applyView();if(sel)showDetail(sel);
}

/* ---------- 작업 추가 창 ---------- */
let JOB={shp:[],dxf:null,ledger:[]};
function openJob(){JOB={shp:[],dxf:null,ledger:[]};updJob();$("job").classList.add("on");$("jRun").focus()}
function updJob(){
  $("jZone").textContent=ZONE?`${ZONE.name} (${fmt(ZONE.area||0,2)}㎢ · ${ZONE.crs})`:"없음 — '변경'을 눌러 지정하세요";$("jZone").classList.toggle("warn",!ZONE);
  const k=document.querySelector("input[name=jk]:checked").value;
  $("jShpBox").hidden=$("jShpHelp").hidden=k!=="shp";$("jDxfBox").hidden=$("jDxfHelp").hidden=k!=="dxf";
  const shps=JOB.shp.filter(f=>/\.shp$/i.test(f.name)),zips=JOB.shp.filter(f=>/\.zip$/i.test(f.name));
  const base=n=>n.replace(/\.[^.]+$/,"").replace(/[\s_\-]+/g,"").toLowerCase();
  const dirOf=f=>(f.webkitRelativePath||f.name).split("/").slice(0,-1).join("/");
  const noDbf=shps.filter(s=>!JOB.shp.some(f=>/\.dbf$/i.test(f.name)&&dirOf(f)===dirOf(s)&&base(f.name)===base(s.name))&&JOB.shp.filter(f=>/\.dbf$/i.test(f.name)&&dirOf(f)===dirOf(s)).length!==1);
  $("jShpSel").textContent=JOB.shp.length?`SHP ${shps.length}개${zips.length?`, zip ${zips.length}개`:""}: ${shps.slice(0,3).map(f=>f.name).join(", ")}${shps.length>3?" …":""}${noDbf.length?` · .dbf 없음 ${noDbf.length}개`:""}`:"선택 안 함";
  $("jShpSel").classList.toggle("warn",!!noDbf.length);
  $("jDxfSel").textContent=JOB.dxf?JOB.dxf.name:"선택 안 함";
  const fromDir=JOB.ledger.length?`SHP 폴더에서 찾음(실행 때 읽음): ${JOB.ledger.map(f=>f.name).join(", ")}`:"";
  $("jLedgerSel").textContent=[LEDGER.n?`${fmt(LEDGER.n)}필지 · ${LEDGER.files.join(", ")}`:(fromDir?"":"없음"),fromDir].filter(Boolean).join(" / ");
}
function initJob(){
  $("btnJob").onclick=openJob;
  $("jCancel").onclick=()=>$("job").classList.remove("on");
  $("job").addEventListener("keydown",e=>{if(e.key==="Escape")$("job").classList.remove("on")});
  document.querySelectorAll("input[name=jk]").forEach(r=>r.onchange=updJob);
  $("jZoneBtn").onclick=()=>$("fZone").click();
  const keep=f=>/\.(shp|dbf|shx|prj|cpg|zip)$/i.test(f.name);
  $("jShpDir").onclick=()=>$("fShpDir").click();
  // 폴더 선택: SHP 묶음 + 같은 폴더의 토지대장 엑셀(.xls .xlsx)을 함께 잡음. txt 등 다른 파일은 무시
  $("fShpDir").onchange=e=>{const all=[...e.target.files];JOB.shp=all.filter(keep);
    JOB.ledger=all.filter(f=>/\.(xls|xlsx)$/i.test(f.name)&&!f.name.startsWith("~$")&&!LEDGER.files.includes(f.name));e.target.value="";updJob()};
  $("jShpFiles").onclick=()=>$("fShp").click();
  $("fShp").onchange=e=>{JOB.shp=[...e.target.files].filter(keep);e.target.value="";updJob()};
  $("jDxfFiles").onclick=()=>$("fDxf").click();
  $("fDxf").onchange=e=>{JOB.dxf=e.target.files[0]||null;e.target.value="";updJob()};
  $("jLedger").onclick=()=>$("fLedger").click();
  $("fLedger").onchange=e=>{const fs=[...e.target.files];e.target.value="";if(fs.length)addLedgerFiles(fs)};
  $("jLedgerClear").onclick=async()=>{LEDGER.files=[];ledgerIndex([]);await idb.set("ledger",null);updJob();applyView()};
  $("jRun").onclick=async()=>{
    const k=document.querySelector("input[name=jk]:checked").value;
    if(JOB.ledger.length){const ls=JOB.ledger;JOB.ledger=[];await addLedgerFiles(ls)}
    if(k==="shp"&&JOB.shp.length){if(!ZONE){toast("하천구역선을 먼저 지정하세요");return}
      if(!JOB.shp.some(f=>/\.(shp|zip)$/i.test(f.name))){toast(".shp 파일이 없습니다");return}
      $("job").classList.remove("on");await runShp(JOB.shp)}
    else if(k==="dxf"&&JOB.dxf){$("job").classList.remove("on");await runDxf(JOB.dxf,"1/1")}
    else{$("job").classList.remove("on");if(LEDGER.n)toast("토지대장을 반영했습니다. 지적을 추가하려면 SHP 폴더나 DXF를 고르세요")}
  };
}

function runZone(files){
  let w;try{w=new Worker("js/dxf-worker.js")}catch(e){toast("이 브라우저에서는 처리할 수 없습니다");return}
  progressDialog("구역선 읽는 중");
  dxfAbort=()=>w.terminate();
  w.onerror=e=>{w.terminate();ask("구역선 읽기 실패",String(e.message||e),[["확인",null]])};
  w.onmessage=e=>{
    const m=e.data;
    if(m.type==="progress"){const s=$("pgStage"),p=document.querySelector("#prog i");if(s)s.textContent=`${m.stage} ${m.pct}%`;if(p)p.style.width=m.pct+"%"}
    else if(m.type==="zones"){
      const dateOf=s=>{const d=s.match(/(\d{2})\.(\d{2})\.(\d{2})/);return d?d[1]+d[2]+d[3]:""};
      const cand=m.zones.filter(z=>/하천구역/.test(z.layer)&&!/기수립|해치|폐천|홍수/.test(z.layer)).sort((a,b)=>dateOf(b.layer).localeCompare(dateOf(a.layer))||b.area-a.area);
      const pick=m.zones.find(z=>z.layer===cfg.lastRiver)||cand[0]||m.zones[0];
      const list=m.zones.map(z=>`<label><input type="radio" name="zr" value="${esc(z.layer)}" ${z===pick?"checked":""}> ${esc(z.layer)}<small>${z.count}개${z.area?" · "+fmt(z.area,2)+"㎢":""}</small></label>`).join("");
      const crs=`<label style="display:block;margin:8px 0">구역선 좌표계 <select id="zCrs"><option value="EPSG:5176">Bessel 동부원점 (EPSG:5176)</option><option value="EPSG:5183">GRS80 동부원점 Y500000 (5183)</option><option value="EPSG:5187">GRS80 동부원점 Y600000 (5187)</option><option value="EPSG:5186">GRS80 중부원점 Y600000 (5186)</option></select></label>`;
      ask("구역선으로 쓸 신규 하천구역 선택",`<p style="margin:0 0 6px">${esc(m.name)}</p><div class="zlist">${list}</div>${crs}`,
        [["이 구역선으로 저장",()=>{const v=document.querySelector("input[name=zr]:checked")?.value,zc=$("zCrs").value;cfg.lastRiver=v;saveCfg();w.postMessage({cmd:"getZone",layer:v,zoneCrs:zc});return false},"pri"],["취소",()=>w.terminate()]],true);
      setTimeout(()=>{const s=$("zCrs");if(s)s.value=cfg.crs||"EPSG:5176"},0);
    }
    else if(m.type==="zone"){
      w.terminate();$("modal").classList.remove("on");
      setZone(Object.assign(m.zone,{saved:new Date().toLocaleString("ko-KR")}),true);
      ask("구역선을 저장했습니다",`<b>${esc(m.zone.name)}</b> (${fmt(m.zone.area,2)}㎢)<br>이 브라우저에 저장되어 다음부터 SHP 묶음만 고르면 됩니다.<br><br>다른 사람도 같은 구역선을 쓰게 하려면 아래 버튼으로 <code>zone.json</code>을 받아 저장소의 <code>data/</code>에 올리세요. PC 변환 도구(convert.bat)도 이 파일을 씁니다.`,
        [["zone.json 받기",()=>download(new Blob([JSON.stringify(ZONE)],{type:"application/json"}),"zone.json"),"pri"],["닫기",null]],true);
    }
    else if(m.type==="error"){w.terminate();ask("구역선 읽기 실패",m.message,[["확인",null]])}
  };
  w.postMessage({cmd:"parseZones",files});
}

initControls();initJob();initMap();
(async()=>{const L=await idb.get("ledger");if(L&&L.recs){LEDGER.files=L.files||[];ledgerIndex(L.recs)}})();
loadInitial().catch(e=>{$("src").textContent="오류: "+e.message+" (로컬에서 열 때는 간단한 웹서버가 필요합니다. README 참고)"});
}
