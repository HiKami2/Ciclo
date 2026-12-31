"use strict";
/* ================= Utilidades ================= */
const MESES=["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];
const MES3=["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];
const EUR=new Intl.NumberFormat("pt-PT",{style:"currency",currency:"EUR"});
const eur=v=>EUR.format(v||0);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const $=s=>document.querySelector(s);
const pad=n=>String(n).padStart(2,"0");
const iso=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const parseISO=s=>{const [y,m,d]=s.split("-").map(Number);return new Date(y,m-1,d)};
const perKey=(y,m)=>`${y}-${pad(m)}`;            // m = 1..12
const perParts=k=>k.split("-").map(Number);
const addMonths=(k,n)=>{let [y,m]=perParts(k);m+=n;while(m>12){m-=12;y++}while(m<1){m+=12;y--}return perKey(y,m)};
const fmtD=s=>{if(!s)return"sem data";const d=parseISO(s);return `${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()}`};
const fmtDshort=d=>`${pad(d.getDate())}/${pad(d.getMonth()+1)}`;
const uid=()=>"x"+Date.now().toString(36)+Math.random().toString(36).slice(2,7);
function toast(t){const e=$("#toast");e.textContent=t;e.classList.add("show");clearTimeout(e._t);e._t=setTimeout(()=>e.classList.remove("show"),2200)}

/* ================= Dados, encriptação e sincronização (GitHub) ================= */
const LS_KEY="minhasDespesas.web.v1", LS_SYNC="minhasDespesas.web.sync";
const CFG=Object.assign({dataRepo:"",dataPath:"dados.enc.json"},window.APP_CONFIG||{});
let DB=null;
let SYNC=null;            // {repo,path,token}
let KEY=null;             // CryptoKey (não exportável) + salt
let syncState="off";      // off | idle | syncing | offline | error | locked
let lastSync=null, syncErr="", syncTimer=null, pending=false, remoteSha=null;

function lsGet(){try{const s=localStorage.getItem(LS_KEY);return s?JSON.parse(s):null}catch(e){return null}}
function lsSet(){try{localStorage.setItem(LS_KEY,JSON.stringify(DB));return true}catch(e){return false}}
function syncGet(){try{return JSON.parse(localStorage.getItem(LS_SYNC)||"null")}catch(e){return null}}
function syncSet(v){try{v?localStorage.setItem(LS_SYNC,JSON.stringify(v)):localStorage.removeItem(LS_SYNC)}catch(e){}}

function idb(){return new Promise((res,rej)=>{const r=indexedDB.open("minhasDespesasWeb",1);r.onupgradeneeded=()=>r.result.createObjectStore("kv");r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)})}
async function kvGet(k){try{const db=await idb();return await new Promise(r=>{const q=db.transaction("kv").objectStore("kv").get(k);q.onsuccess=()=>r(q.result);q.onerror=()=>r(null)})}catch(e){return null}}
async function kvSet(k,v){try{const db=await idb();await new Promise(r=>{const t=db.transaction("kv","readwrite");t.objectStore("kv").put(v,k);t.oncomplete=r;t.onerror=r})}catch(e){}}
async function kvDel(k){try{const db=await idb();await new Promise(r=>{const t=db.transaction("kv","readwrite");t.objectStore("kv").delete(k);t.oncomplete=r;t.onerror=r})}catch(e){}}

/* --- base64 / utf8 --- */
const enc=new TextEncoder(), dec=new TextDecoder();
function b64e(bytes){let s="";const b=new Uint8Array(bytes);for(let i=0;i<b.length;i+=0x8000)s+=String.fromCharCode.apply(null,b.subarray(i,i+0x8000));return btoa(s)}
function b64d(str){const s=atob(str.replace(/\s/g,""));const b=new Uint8Array(s.length);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b}

/* --- encriptação AES-GCM com chave derivada da palavra-passe (PBKDF2) --- */
const ITER=310000;
async function deriveKey(pass,salt){
  const base=await crypto.subtle.importKey("raw",enc.encode(pass),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",salt,iterations:ITER},base,{name:"AES-GCM",length:256},false,["encrypt","decrypt"])}
async function encryptDB(obj){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ct=await crypto.subtle.encrypt({name:"AES-GCM",iv},KEY.key,enc.encode(JSON.stringify(obj)));
  return JSON.stringify({app:"eciclo",formato:1,kdf:"PBKDF2-SHA256",iter:ITER,salt:KEY.salt,iv:b64e(iv),dados:b64e(ct)})}
async function decryptEnvelope(env,key){
  const pt=await crypto.subtle.decrypt({name:"AES-GCM",iv:b64d(env.iv)},key,b64d(env.dados));return JSON.parse(dec.decode(pt))}

/* --- GitHub API --- */
async function gh(method,body){
  const url=`https://api.github.com/repos/${SYNC.repo}/contents/${encodeURIComponent(SYNC.path)}`;
  const r=await fetch(url,{method,cache:"no-store",headers:{"Authorization":"Bearer "+SYNC.token,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28",...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});
  return r}
async function ghRead(){ // → {sha, env} | null (não existe)
  const r=await gh("GET");
  if(r.status===404){const rr=await fetch(`https://api.github.com/repos/${SYNC.repo}`,{cache:"no-store",headers:{"Authorization":"Bearer "+SYNC.token,"Accept":"application/vnd.github+json"}});
    if(rr.status===404)throw new Error("repo");return null}
  if(r.status===401)throw new Error("token");
  if(r.status===403)throw new Error("permissao");
  if(!r.ok)throw new Error("http"+r.status);
  const j=await r.json();const env=JSON.parse(dec.decode(b64d(j.content)));return{sha:j.sha,env}}
async function ghWrite(text,sha){
  const r=await gh("PUT",{message:`Atualização ${new Date().toLocaleString("pt-PT")}`,content:b64e(enc.encode(text)),...(sha?{sha}:{})});
  if(r.status===409||r.status===422)return{conflict:true};
  if(r.status===401)throw new Error("token");
  if(r.status===403||r.status===404)throw new Error("permissao");
  if(!r.ok)throw new Error("http"+r.status);
  const j=await r.json();return{sha:j.content.sha}}
function errMsg(e){const m=String(e&&e.message||e);
  return m==="token"?"O token do GitHub é inválido ou expirou.":m==="repo"?"Repositório não encontrado (ou o token não tem acesso a ele).":m==="permissao"?"O token não tem permissão de escrita. No GitHub, edita o token e põe Contents em “Read and write”.":m==="pass"?"Palavra-passe errada.":
    (!navigator.onLine||m.includes("Failed to fetch")||m.includes("NetworkError"))?"Sem ligação à internet.":"Erro: "+m}

/* --- registo de alterações por item (para juntar dados de vários dispositivos) --- */
let SNAP=null;
function snapOf(d){const s={m:new Map(),p:new Map(),pl:new Map(),c:new Map(),cfg:""};
  (d.contaMovs||[]).forEach(x=>{const {u,...r}=x;s.c.set(x.id,JSON.stringify(r))});
  d.movimentos.forEach(x=>{const {u,...r}=x;s.m.set(x.id,JSON.stringify(r))});
  d.poupancas.forEach(x=>{const {u,...r}=x;s.p.set(x.id,JSON.stringify(r))});
  d.plano.forEach(x=>{const {u,...r}=x;s.pl.set(x.per,JSON.stringify(r))});
  const {u,...c}=d.config;s.cfg=JSON.stringify(c);return s}
function stamp(){
  const now=Date.now(),old=SNAP||snapOf({movimentos:[],poupancas:[],plano:[],contaMovs:[],config:{}});const cur=snapOf(DB);
  DB.apagados=DB.apagados||{};
  DB.movimentos.forEach(x=>{if(old.m.get(x.id)!==cur.m.get(x.id))x.u=now});
  DB.poupancas.forEach(x=>{if(old.p.get(x.id)!==cur.p.get(x.id))x.u=now});
  DB.plano.forEach(x=>{if(old.pl.get(x.per)!==cur.pl.get(x.per))x.u=now});
  DB.contaMovs.forEach(x=>{if(old.c.get(x.id)!==cur.c.get(x.id))x.u=now});
  for(const id of old.c.keys())if(!cur.c.has(id))DB.apagados[id]=now;
  if(old.cfg!==cur.cfg)DB.config.u=now;
  for(const id of old.m.keys())if(!cur.m.has(id))DB.apagados[id]=now;
  for(const id of old.p.keys())if(!cur.p.has(id))DB.apagados[id]=now;
  SNAP=cur}
function mergeDB(a,b){ // junta dois conjuntos de dados; vence a alteração mais recente de cada item
  const ap={...(a.apagados||{})};for(const[k,v]of Object.entries(b.apagados||{}))ap[k]=Math.max(ap[k]||0,v);
  const byKey=(x,y,key)=>{const m=new Map();for(const it of x)m.set(it[key],it);for(const it of y){const c=m.get(it[key]);if(!c||(it.u||0)>(c.u||0))m.set(it[key],it)}
    return [...m.values()].filter(it=>!(ap[it[key]]&&ap[it[key]]>=(it.u||0)))};
  const ca=a.config||{},cb=b.config||{};
  return normalize({versao:Math.max(a.versao||1,b.versao||1),config:(cb.u||0)>(ca.u||0)?cb:ca,
    movimentos:byKey(a.movimentos||[],b.movimentos||[],"id"),poupancas:byKey(a.poupancas||[],b.poupancas||[],"id"),
    plano:byKey(a.plano||[],b.plano||[],"per"),contaMovs:byKey(a.contaMovs||[],b.contaMovs||[],"id"),apagados:ap})}

/* --- ciclo de sincronização --- */
function changedQuiet(){SUMC=new Map();DB.alterado=new Date().toISOString();stamp();lsSet();scheduleSync(500);setTimeout(renderQuandoLivre,0)}
function changed(){SUMC=new Map();DB.alterado=new Date().toISOString();stamp();lsSet();scheduleSync(500);render()}
function scheduleSync(ms){clearTimeout(syncTimer);if(!SYNC||!KEY)return;pending=true;renderSaveState();syncTimer=setTimeout(syncNow,ms)}
let syncing=false;
/* se o utilizador mudou algo enquanto se esperava pela rede, junta essas alterações (são as mais recentes) e volta a sincronizar */
/* não redesenhar a página enquanto se escreve numa caixa: espera que se saia dela */
let renderAdiado=false;
function renderQuandoLivre(){const a=document.activeElement;if(a&&/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)&&a.closest("#main")){if(!renderAdiado){renderAdiado=true;a.addEventListener("blur",()=>{renderAdiado=false;setTimeout(()=>{const b=document.activeElement;if(!(b&&/^(INPUT|TEXTAREA|SELECT)$/.test(b.tagName)&&b.closest("#main")))render();else renderQuandoLivre()},0)},{once:true})}return}render()}
function keepLocal(merged,antes){if(JSON.stringify(DB)===antes)return merged;pending=true;return mergeDB(merged,DB)}
async function syncNow(){
  if(!SYNC||!KEY){syncState=SYNC?"locked":"off";renderSaveState();return}
  if(syncing){pending=true;return}
  syncing=true;syncState="syncing";renderSaveState();const antes=JSON.stringify(DB);
  try{
    for(let tent=0;tent<3;tent++){
      const rem=await ghRead();let merged=DB,sha=null;
      if(rem){sha=rem.sha;let rdata;try{rdata=await decryptEnvelope(rem.env,KEY.key)}catch(e){throw new Error("pass")}
        merged=mergeDB(DB,rdata);
        if(JSON.stringify(merged)===JSON.stringify(normalize(rdata))&&!pending){DB=keepLocal(merged,antes);break}}
      pending=false;
      const w=await ghWrite(await encryptDB(merged),sha);
      if(w.conflict)continue;
      DB=keepLocal(merged,antes);remoteSha=w.sha;break}
    SNAP=snapOf(DB);lsSet();refreshFer();lastSync=new Date();syncState="idle";syncErr="";
  }catch(e){syncErr=errMsg(e);syncState=(!navigator.onLine||syncErr.startsWith("Sem ligação"))?"offline":"error";if(String(e.message)==="pass")syncState="locked"}
  finally{syncing=false;renderSaveState();if(!$("#modalBg").classList.contains("open")&&JSON.stringify(DB)!==antes)renderQuandoLivre();if(pending&&syncState==="idle")scheduleSync(300)}
}
async function connectSync(repo,token,pass,pass2){
  const prev=SYNC;SYNC={repo:repo.trim(),path:CFG.dataPath||"dados.enc.json",token:token.trim()};
  try{
    const rem=await ghRead();
    if(rem){ // já existem dados: valida a palavra-passe
      const salt=b64d(rem.env.salt);const key=await deriveKey(pass,salt);
      let rdata;try{rdata=await decryptEnvelope(rem.env,key)}catch(e){throw new Error("pass")}
      KEY={key,salt:rem.env.salt};DB=mergeDB(DB,rdata);
    }else{
      if(pass.length<10)return "A palavra-passe tem de ter pelo menos 10 caracteres.";
      if(pass!==pass2)return "As palavras-passe não coincidem.";
      const salt=crypto.getRandomValues(new Uint8Array(16));KEY={key:await deriveKey(pass,salt),salt:b64e(salt)};
      stamp();
    }
    await kvSet("key",KEY);syncSet(SYNC);SNAP=snapOf(DB);lsSet();refreshFer();
    await syncNow();return syncState==="idle"?null:syncErr;
  }catch(e){SYNC=prev;return errMsg(e)}
}
async function probeRepo(repo,token){ // diz se já há dados no repositório
  const prev=SYNC;SYNC={repo:repo.trim(),path:CFG.dataPath||"dados.enc.json",token:token.trim()};
  try{const r=await ghRead();return{exists:!!r}}catch(e){return{error:errMsg(e)}}finally{SYNC=prev}}
async function logoutDevice(){
  try{localStorage.removeItem(LS_KEY);localStorage.removeItem(LS_SYNC)}catch(e){}
  await kvDel("key");location.reload()}

function validData(d){return d&&Array.isArray(d.movimentos)&&d.config}
function normalize(d){
  d.versao=d.versao||1;d.plano=d.plano||[];d.poupancas=d.poupancas||[];d.movimentos=d.movimentos||[];d.contaMovs=d.contaMovs||[];d.apagados=d.apagados||{};
  d.config=d.config||{};d.config.categorias=d.config.categorias||[];d.config.destinos=d.config.destinos||[];d.config.metas=d.config.metas||{};d.config.feriados=d.config.feriados||[];
  d.config.diaOrdenado=d.config.diaOrdenado||22;
  for(const n of ["Poupança Mensal","Mealheiro"])if(d.config.destinos.includes(n)){const m=d.config.metas[n]||(d.config.metas[n]={});if(m.guardar===undefined)m.guardar=true}
  return d}
function easter(y){const a=y%19,b=Math.floor(y/100),c=y%100,d=(19*a+b-Math.floor(b/4)-Math.floor((b-Math.floor((b+8)/25)+1)/3)+15)%30,
  e=(32+2*(b%4)+2*Math.floor(c/4)-d-(c%4))%7,f=d+e-7*Math.floor((a+11*d+22*e)/451)+114;return new Date(y,Math.floor(f/31)-1,f%31+1)}
function feriadosPT(y0,n){const out=[];for(let y=y0;y<y0+n;y++){const E=easter(y),add=k=>{const d=new Date(E);d.setDate(d.getDate()+k);return iso(d)};
  out.push(`${y}-01-01`,add(-2),add(0),`${y}-04-25`,`${y}-05-01`,add(60),`${y}-06-10`,`${y}-08-15`,`${y}-10-05`,`${y}-11-01`,`${y}-12-01`,`${y}-12-08`,`${y}-12-25`)}return out.sort()}
function emptyDB(){const y=new Date().getFullYear();return normalize({versao:2,config:{diaOrdenado:22,feriados:feriadosPT(y-1,6),
  categorias:["Subscrições","Carro","Combustível","Casa","Restauração","Compras","Viagens","Lazer","Prendas","Apostas","Família e amigos","Saúde e desporto","Banco e taxas","Dia a dia","Entradas","Ajustes","Outros"].map(n=>({nome:n,orcamento:null})),
  destinos:["Poupança Mensal","Carro - Imprevistos","Férias"]},movimentos:[],plano:[],poupancas:[],contaMovs:[]})}

function download(name,content,type){
  const b=new Blob([content],{type});const a=document.createElement("a");a.href=URL.createObjectURL(b);a.download=name;document.body.appendChild(a);a.click();
  setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},500)}
function exportJSON(){const {apagados,...d}=DB;download(`eciclo-copia-${iso(new Date())}.json`,JSON.stringify(d,null,1),"application/json");toast("Cópia de segurança exportada (não encriptada — guarda-a em local seguro)")}
function exportCSV(){
  const q=s=>`"${String(s??"").replace(/"/g,'""')}"`;const num=v=>v==null?"":String(v).replace(".",",");
  const lines=[["Data","Descrição","Valor","Gasto","Recebido","Categoria","Tipo","Pausado","Ano","Mês","Situação","Notas"].join(";")];
  for(const m of sortedMovs()){const p=periodOf(m);const [y,mm]=p?perParts(p):["",""];
    lines.push([m.data?fmtD(m.data):"",q(m.desc),num(m.valor),num(gasto(m)),num(recebido(m)),q(m.cat),m.tipo,m.pausado?"Sim":"",y,mm?MESES[mm-1]:"",status(m).txt,q(m.nota)].join(";"))}
  download(`despesas-${iso(new Date())}.csv`,"﻿"+lines.join("\r\n"),"text/csv;charset=utf-8");toast("Exportado para Excel (CSV)")}

/* ================= Regras ================= */
let ferSet=new Set();
function refreshFer(){ferSet=new Set(DB.config.feriados);repararFixas()}
/* v116: fixas criadas para os meses seguintes ficaram sem data quando o dia caía fora do período; dá-lhes o dia das outras */
function repararFixas(){if(!DB||!DB.movimentos)return;const desde=Date.parse("2026-12-30");let n=0;
  for(const x of DB.movimentos){if(x.tipo!=="Fixa"||x.data||!x.ajuste||x.prest||!(x.u>=desde))continue;
    const irm=DB.movimentos.find(y=>y!==x&&y.tipo==="Fixa"&&y.data&&!y.prest&&N0(y.desc)===N0(x.desc)&&(y.cat||"")===(x.cat||""));if(!irm)continue;
    const d=diaNoPeriodo(x.ajuste,+irm.data.slice(8,10),null);if(!d)continue;x.data=d;if(periodOfDate(parseISO(d))===x.ajuste)x.ajuste=null;n++}
  if(n)setTimeout(()=>changed(),0)}
function payday(y,m){ // m 1..12 → dia do ordenado ou, se não for útil, o dia útil seguinte (mês de calendário: sempre o dia 1)
  if(DB.config.mesCalendario)return new Date(y,m-1,1);
  const last=new Date(y,m,0).getDate();let d=new Date(y,m-1,Math.min(DB.config.diaOrdenado,last));
  while(d.getDay()===0||d.getDay()===6||ferSet.has(iso(d)))d.setDate(d.getDate()+1);return d}
function periodOfDate(d){const y=d.getFullYear(),m=d.getMonth()+1;return d>=payday(y,m)?perKey(y,m):addMonths(perKey(y,m),-1)}
function periodOf(mv){if(mv.ajuste)return mv.ajuste;if(!mv.data)return null;return periodOfDate(parseISO(mv.data))}
function periodRange(k){const [y,m]=perParts(k);const s=payday(y,m);const [y2,m2]=perParts(addMonths(k,1));const e=payday(y2,m2);e.setDate(e.getDate()-1);return [s,e]}
const today0=()=>{const t=new Date();t.setHours(0,0,0,0);return t};
function status(mv){
  if(mv.pausado)return{k:"paus",txt:"Pausado"};
  if(mv.valor==null||mv.valor==="")return{k:"sem",txt:"Sem valor"};
  if(mv.valor<0)return{k:"rec",txt:"Recebido"};
  if(mv.data&&parseISO(mv.data)<=today0())return{k:"pago",txt:"Pago"};
  return{k:"pend",txt:"Pendente"}}
const gasto=m=>(!m.pausado&&typeof m.valor==="number"&&m.valor>0)?m.valor:0;
const recebido=m=>(typeof m.valor==="number"&&m.valor<0)?-m.valor:0;
const sortedMovs=()=>[...DB.movimentos].sort((a,b)=>(a.data||"9999").localeCompare(b.data||"9999"));
function movsOf(k){return DB.movimentos.filter(m=>periodOf(m)===k)}
/* só a conta principal (gerida): os pagos com outras contas não contam no plafond nem no Mensal/Anual */
/* ordem escolhida à mão (m.ord); os sem ordem ficam no fim (novosNoFim) ou no princípio */
function ordSort(arr,novosNoFim){if(!arr.some(x=>typeof x.ord==="number"))return arr;const k=x=>typeof x.ord==="number"?x.ord:(novosNoFim?1e12:-1);return arr.map((x,i)=>[x,i]).sort((a,b)=>k(a[0])-k(b[0])||a[1]-b[1]).map(z=>z[0])}
const orgBtn=key=>`<button type="button" class="btn small org-t ${UI.org===key?"on":""}" data-act="orgtoggle" data-k="${esc(key)}" title="Arrastar as linhas para mudar a ordem">${UI.org===key?"Feito":ico("grip")+'<span class="org-tx"> Organizar</span>'}</button>`;
function movsP(k){return DB.movimentos.filter(m=>!m.banco&&periodOf(m)===k)}
function planOf(k){return DB.plano.find(p=>p.per===k)}
const fontesSum=p=>Object.values((p&&p.fontes)||{}).reduce((s,v)=>s+(+v||0),0);
function rendOf(k){const p=planOf(k);return p?(+p.salario||0)+(+p.outros||0)+fontesSum(p):0}
function poupOf(k){return DB.poupancas.filter(p=>p.per===k).reduce((s,p)=>s+(+p.valor||0),0)}
/* --- depósitos em contas mostrados como linhas (só leitura; os dados continuam em DB.poupancas) --- */
function depsOf(k){return DB.poupancas.filter(p=>p.per===k)}
const depDesc=p=>"Depósito em "+p.destino;
/* transferências entre contas como linhas (só leitura). Ponto de vista: GER, id de conta ou "" (todas) */
const trfNome=id=>id===GER?gerNome():bancoNome(id);
function trfVirt(t,vista){const v=+t.valor||0;let lado=null;
  if(vista&&vista!=="")lado=t.de===vista?"out":t.para===vista?"in":null;else lado=t.de===GER?"out":t.para===GER?"in":"neu";
  if(!lado)return null;const outra=lado==="out"?t.para:t.de;
  return {trfv:true,id:"trf_"+t.id,tid:t.id,data:t.data,lado,outra,cat:"Transferências",
    desc:lado==="out"?`Transferência para ${trfNome(t.para)}`:lado==="in"?`Transferência de ${trfNome(t.de)}`:`${trfNome(t.de)} → ${trfNome(t.para)}`,
    valor:lado==="out"?v:lado==="in"?-v:v}}
function trfsPeriodo(k,vista){const [a,b]=periodRange(k),x=iso(a),y=iso(b);return (DB.config.bancosTrf||[]).filter(t=>t.data>=x&&t.data<=y).map(t=>trfVirt(t,vista)).filter(Boolean)}
function trfRowHTML(x,meta){const val=x.lado==="in"?`+ ${eur(-x.valor)}`:eur(x.valor);
  return `<div class="row trfv" data-gotrf="${esc(x.outra)}" title="Transferência entre contas · abrir a conta ${esc(trfNome(x.outra))}"><div class="av ci" style="--ch:${x.lado==="in"?145:x.lado==="out"?222:262};--cl:48%">${ico("swap")}</div>
  <div class="txt"><div class="d">${esc(x.desc)}</div><div class="m">${meta}</div></div>
  <div class="rt"><div class="v ${x.lado==="in"?"in":x.lado==="neu"?"dep":""}">${val}</div><span class="chip trf">Transferência</span></div></div>`}
function depRowHTML(p,meta){return `<div class="row dep" data-godep="${esc(p.destino)}" title="Abrir a conta ${esc(p.destino)}"><div class="av ci" style="--ch:222;--cl:50%">${ico("bank")}</div>
  <div class="txt"><div class="d">${esc(depDesc(p))}</div><div class="m">${meta}</div></div>
  <div class="rt"><div class="v dep">${eur(+p.valor||0)}</div><span class="chip dep">Depositado</span></div></div>`}
/* --- saldo transitado do mês anterior --- */
let SUMC=new Map();
function trCfg(){const t=DB.config.transitar||{};return{ativo:t.ativo!==false,desde:t.desde||"2026-11",negativo:!!t.negativo,ano:t.ano!==false,anos:t.anos||{}}}
function hasData(k){return rendOf(k)>0||movsP(k).length>0}
function carry(k){const c=trCfg();if(!c.ativo||k<c.desde)return 0;if(c.anos[perParts(k)[0]]===false)return 0;if(!c.ano&&perParts(k)[1]===1)return 0;const prev=addMonths(k,-1);if(!hasData(prev))return 0;
  const p=sums(prev).plafond;return c.negativo?Math.round(p*100)/100:Math.max(0,Math.round(p*100)/100)}
/* conta gerida pela app (a dos movimentos, ex.: CGD): saldo = balanço do mês atual; transferências de/para ela contam no mês */
const GER="__gerida";const gerNome=()=>((DB.config.contaGerida||{}).nome||"Conta principal");
function trfGerida(k){const [s,e]=periodRange(k),a=iso(s),b=iso(e);let out=0,inn=0;for(const t of (DB.config.bancosTrf||[])){if(t.data<a||t.data>b)continue;if(t.de===GER)out+=+t.valor||0;if(t.para===GER)inn+=+t.valor||0}return{out,in:inn}}
function bancoEf(id){const t=today0();let v=0;for(const m of DB.movimentos){if(m.banco!==id||m.pausado||!m.data||parseISO(m.data)>t)continue;v+=recebido(m)-gasto(m)}return Math.round(v*100)/100}
/* conta do cartão refeição (b.refeicao): recebe o cartão refeição do Plano no dia do ordenado de cada período depois de b.refDesde; só serve para gastar */
function refCreds(b){if(!b||!b.refeicao||!b.refDesde)return[];const out=[],t=today0(),cur=curPeriod();let k=addMonths(b.refDesde,1),n=0;
  while(k<=cur&&n<600){const d=periodRange(k)[0];if(d<=t){const v=+((planOf(k)||{}).cartao)||0;if(v)out.push({k,data:iso(d),valor:v})}k=addMonths(k,1);n++}return out}
const refTot=b=>Math.round(refCreds(b).reduce((s,x)=>s+x.valor,0)*100)/100;
function refProx(b){const k=addMonths(curPeriod(),1);return{data:iso(periodRange(k)[0]),valor:+((planOf(k)||{}).cartao)||0}}
function bSaldo(b){return Math.round(((+b.saldo||0)+bancoEf(b.id)+refTot(b))*100)/100}
const bancoNome=id=>{const b=(DB.config.bancos||[]).find(x=>x.id===id);return b?(b.nome||"Sem nome"):"(conta apagada)"};
function gerSaldo(){return Math.round(sums(curPeriod()).balanco*100)/100}
function sums(k){if(SUMC.has(k))return SUMC.get(k);const r=sumsBase(k);r.trans=carry(k);r.plafond=r.plafondBase+r.trans;r.balanco+=r.trans;SUMC.set(k,r);return r}
function sumsBase(k){const ms=movsP(k);const r={fixas:0,variaveis:0,rec:0,pago:0,pend:0,n:ms.length};
  for(const m of ms){const g=gasto(m);if(m.tipo==="Fixa")r.fixas+=g;else r.variaveis+=g;r.rec+=recebido(m);
    const s=status(m).k;if(s==="pago")r.pago+=g;if(s==="pend")r.pend+=g}
  r.rend=rendOf(k);r.poup=poupOf(k);{const t=trfGerida(k);r.trfOut=t.out;r.trfIn=t.in;r.variaveis+=t.out;r.pago+=t.out;r.rec+=t.in}r.plafondBase=r.rend+r.rec-r.poup-r.fixas-r.variaveis;r.balanco=r.rend+r.rec-r.poup-r.pago;return r}
function curPeriod(){return periodOfDate(today0())}

/* ================= Estado da interface ================= */
const UI={view:"mensal",per:null,ano:null,filtro:{q:"",anos:[],meses:[],tipo:"",cats:[],sit:[],dir:"",min:"",max:"",prest:false,ord:"data"}};
function setView(v){UI.view=v;UI.movLim=60;try{localStorage.setItem(LS_KEY+".view",v)}catch(e){}render();window.scrollTo(0,0);const mm=document.querySelector("main");if(mm)mm.scrollTop=0}

/* ================= Render ================= */
function render(){SUMC=new Map();if(UI.view==="transf"&&(window.innerWidth<=900||!modOn("transf")))UI.view="mensal";
  document.querySelectorAll("nav.side button").forEach(b=>b.classList.toggle("on",b.dataset.view===UI.view));{const sb=$("#setBtn");if(sb)sb.classList.toggle("on",UI.view==="definicoes")}
  const v={mensal:vMensal,anual:vAnual,movimentos:vMovimentos,transf:vTransf,contas:vContas,plano:vPlano,definicoes:vDefinicoes}[UI.view]||vMensal;
  $("#main").innerHTML=banner()+dica()+v();bindView();renderSaveState();renderNav()}
/* menu lateral: contadores e resumo do mês atual */
function renderNav(){document.documentElement.classList.toggle("sem-ajuda",!ajudaOn());document.documentElement.classList.toggle("sem-transf",!modOn("transf"));const k=curPeriod(),S=sums(k),[,m]=perParts(k),[,e]=periodRange(k);
  const pend=movsP(k).filter(x=>status(x).k==="pend"&&gasto(x)>0).length;
  const nb=$("#nb-mensal");if(nb){nb.textContent=pend?(pend+" por pagar"):"";nb.dataset.n=pend||"";nb.title=pend?pend+" por pagar este mês":""}
  const acab=contasList().map(contaInfo).filter(r=>r.ativa&&r.fim&&r.dias>=0&&r.dias<=14).length;
  const nc=$("#nb-contas");if(nc){nc.textContent="";nc.dataset.n="";nc.title=""}
  {const hr=new Date().getHours(),sd=hr<6?"Boa noite":hr<12?"Bom dia":hr<20?"Boa tarde":"Boa noite",nome=(DB.config.nome||"").trim();
   const prox=new Date(e);prox.setDate(prox.getDate()+1);const fal=Math.max(0,Math.round((prox-today0())/864e5));
   const sub=DB.config.mesCalendario?(fal<=1?"Último dia do mês":`Fim do mês em ${fal} dias`):fal===0?"Hoje é dia de ordenado":fal===1?"Ordenado amanhã":`Ordenado em ${fal} dias`;
   const nh=$("#navHello");if(nh)nh.innerHTML=`<b>${esc(sd)}${nome?", "+esc(nome):""}</b><small>${sub}</small>`;
   const bh=$("#barHello");if(bh)bh.innerHTML=`<b>${nome?"Olá, "+esc(nome):esc(sd)}</b><small>${sub}</small>`}
  const mm=$("#navMini");if(mm){const avail=S.rend+S.rec+Math.max(0,S.trans),used=avail>0?Math.min(1,(S.fixas+S.variaveis+S.poup+Math.max(0,-S.trans))/avail):0;
    const dias=Math.max(0,Math.round((e-today0())/864e5));
    mm.innerHTML=`<small>${MESES[m-1]} · plafond restante</small><b class="${S.plafond<0?"neg":""}">${eur(S.plafond)}</b><span class="gbar"><i style="width:${(used*100).toFixed(0)}%"></i></span><small>até ${fmtDshort(e)} · ${dias} ${dias===1?"dia":"dias"}</small>`;mm.title="Abrir o mês atual"}}
/* ---------- Ajuda: tutorial e dicas por separador (DB.config.ajuda, .tutVisto, .dicas) ---------- */
const ajudaOn=()=>DB.config.ajuda!==false;
const TUT=[
 ["star","Bem-vindo à Gestão Financeira","Esta app ajuda-te a saber, em cada mês, quanto dinheiro entrou, quanto já saiu e quanto ainda podes gastar até ao próximo ordenado.<br><br>São só alguns passos. Podes voltar a ver este guia quando quiseres, no botão <b>?</b> lá em cima."],
 ["calendar","O mês vai de ordenado a ordenado","Aqui o mês não começa no dia 1: começa no <b>dia em que recebes o ordenado</b> e acaba na véspera do seguinte.<br><br>Exemplo: se recebes a 22, “Novembro” vai de 22 de novembro a 21 de dezembro. Se o dia calhar num fim de semana ou feriado, passa para o dia útil seguinte.<br><br>O dia muda-se em <b>Definições → Mês e ordenado</b>."],
 ["wallet","Primeiro: o teu rendimento","No separador <b>Plano</b> escreves quanto recebes em cada mês (salário e extras). É a partir daqui que a app calcula o resto.<br><br>Toca no mês para pôr o valor. Podes preencher o ano todo de uma vez."],
 ["cash","Registar uma despesa","Carrega em <b>Adicionar movimento</b> (no telemóvel, o botão redondo <b>+</b> lá em cima).<br><br>Escreve o valor, uma descrição (ex.: “Supermercado”) e escolhe a categoria. Guarda e pronto: aparece logo no mês."],
 ["home","Fixas e variáveis","<b>Fixas</b> são as contas que se repetem todos os meses: renda, luz, água, telemóvel, mensalidades.<br><br><b>Variáveis</b> são o dia a dia: compras, combustível, cafés, restaurantes.<br><br>No início de cada mês, o botão <b>Copiar fixas do mês anterior</b> poupa-te o trabalho de as escrever outra vez."],
 ["tag","Pago ou por pagar","Cada despesa tem uma situação: <b>Pago</b> (✓), <b>Pendente</b> (relógio, ainda por pagar), <b>Pausado</b> ou <b>Sem valor</b>.<br><br>Assim vês num instante o que ainda falta pagar este mês. Para mudar, toca na despesa."],
 ["scale","O plafond","No topo do <b>Mensal</b>, o cartão <b>Plafond restante</b> diz quanto ainda podes gastar este mês:<br><br>rendimento − fixas − variáveis − poupança.<br><br>Se ficar a vermelho, já gastaste mais do que entrou."],
 ["bank","Contas","Em <b>Contas</b> tens o saldo de cada banco, em dois quadros: <b>Contas à ordem</b> e <b>Contas investimento</b> (depósitos a prazo, certificados, PPR…).<br><br>A conta principal (a dos movimentos) é a única que conta no plafond. Se pagares algo com outra conta, escolhe-a em <b>Pago com</b> ao adicionar o movimento: o saldo dessa conta desce sozinho. Toca numa conta para ver o detalhe e acertar o saldo. Para passar dinheiro de uma conta para outra, usa <b>Transferir</b>. As contas investimento não têm gastos: defines a taxa de juro para veres quanto rendem, registas os juros e levantas para uma conta à ordem."],
 ["book","Ver tudo e procurar","<b>Movimentos</b> mostra todos os registos, com pesquisa e filtros (mês, categoria, pago/por pagar…).<br><br><b>Anual</b> mostra o ano inteiro num gráfico: toca num mês para o abrir."],
 ["cloud","Os dados guardam-se sozinhos","Tudo o que fazes é guardado logo e enviado, <b>encriptado</b>, para o teu espaço privado. Assim tens os mesmos dados no telemóvel e no PC.<br><br>O botão das <b>setas</b> lá em cima sincroniza na hora e instala as novidades da app."],
 ["heart","Já está!","Começa por pôr o rendimento no <b>Plano</b> e as despesas fixas no <b>Mensal</b>.<br><br>Vão aparecer pequenas dicas em cada separador. Quando já não precisares, desliga-as em <b>Definições → Ajuda</b>."]];
const TUT_VIEW={mensal:3,plano:2,contas:7,movimentos:8,anual:8,definicoes:10,transf:8};
const DICAS={
 mensal:"Este é o mês atual, de ordenado a ordenado. O cartão <b>Plafond restante</b> diz quanto ainda podes gastar. Usa <b>Adicionar movimento</b> para registar despesas e as setas ‹ › para mudar de mês.",
 anual:"O ano inteiro num gráfico. Toca num mês para o abrir, ou numa categoria para ver as despesas dela.",
 movimentos:"Todos os registos. Usa a pesquisa e os <b>Filtros</b> para encontrar uma despesa; toca nela para a editar ou apagar.",
 transf:"As transferências por pessoa: o que enviaste, o que recebeste e quem deve a quem.",
 contas:"O dinheiro que tens em cada banco. Toca numa conta para ver o detalhe e acertar o saldo; o que pagas com ela (em “Pago com”) desce o saldo sozinho. Usa <b>Transferir</b> para passar dinheiro de uma conta à ordem para outra.",
 plano:"Começa aqui: toca em cada mês para pôr o salário. É com estes valores que a app calcula o plafond.",
 definicoes:"Toca numa secção para a abrir. Em <b>Ajuda</b> podes rever o tutorial ou desligar estas dicas."};
function dica(){if(!ajudaOn())return"";const v=UI.view,t=DICAS[v];if(!t||(DB.config.dicas||[]).includes(v))return"";
  return `<div class="dica">${ico("help")}<div class="dica-t">${t}</div><div class="dica-b"><button class="btn small" data-act="tutopen" data-p="${TUT_VIEW[v]||0}">Ver guia</button><button class="btn small primary" data-act="dicaok" data-v="${v}">Percebi</button></div></div>`}
function openTutorial(i){UI.tut=Math.max(0,Math.min(TUT.length-1,i||0));editing={tut:1};drawTut();$("#modalBg").classList.add("open")}
function drawTut(){const i=UI.tut,last=i===TUT.length-1;let [ic,t,x]=TUT[i];if(i===1&&DB.config.mesCalendario){t="Cada mês vai do dia 1 ao último dia";x="Os teus meses são os do calendário: “Janeiro” vai de 1 a 31 de janeiro, como no Excel.<br><br>Se um dia preferires contar de ordenado a ordenado, muda em <b>Definições → Mês e ordenado</b>."}
  $("#modal").innerHTML=`<header>Como funciona<button class="iconbtn x" data-act="tutfim">✕</button></header>
  <div class="body tut"><div class="tut-ic">${ico(ic)}</div><div class="tut-n">${i+1} de ${TUT.length}</div><h3>${t}</h3><p>${x}</p>
  <div class="tut-dots">${TUT.map((_,k)=>`<button type="button" class="${k===i?"on":""}" data-act="tutgo" data-p="${k}" aria-label="Passo ${k+1}"></button>`).join("")}</div></div>
  <div class="actions"><button class="btn" data-act="${i?"tutgo":"tutfim"}" data-p="${i-1}">${i?"Anterior":"Saltar"}</button><button class="btn primary" data-act="${last?"tutfim":"tutgo"}" data-p="${i+1}">${last?"Começar":"Seguinte"}</button></div>`}
function tutFim(){closeModal()}
function maybeTut(){if(ajudaOn()&&!DB.config.tutVisto&&syncState!=="locked"&&!$("#modalBg").classList.contains("open"))openTutorial(0)}
/* ---------- Perfil: partes da app que cada pessoa usa (DB.config.modulos) ---------- */
const MODS=[["transf","Transferências por pessoa","Quem te deve e a quem deves, a partir das transferências do extrato (só no PC).",true],
 ["prest","Prestações","Compras pagas de 2 a 12 vezes, com o quadro no Plano.",true],
 ["importar","Importar extrato do banco","Ler o ficheiro CSV do banco e criar os movimentos (nas Definições).",true],
 ["creditos","Créditos","Empréstimos de longo prazo (casa, carro…): prestação, quanto falta pagar e quando acabam. Aparece no Plano.",false],
 ["fontes","Rendimento por origem","Separar o rendimento de cada mês por pessoa ou origem (ex.: Nuno, Paqui, Projetos). Aparece no Plano.",false],
 ["partilha","Despesas partilhadas","Dividir algumas categorias com outras pessoas, em percentagem. Aparece no Mensal.",false],
 ["fundo","Fundo de emergência","Quantos meses de despesas essenciais tens guardados. Aparece nas Contas.",false],
 ["folha","Folha diária","No Mensal, uma grelha como no Excel: um dia por linha, uma categoria por coluna. Toca numa casa para registar.",false],
 ["quadro","Quadro do ano","No Anual, receita, despesas fixas e variáveis com percentagens, média diária, balanço e médias por trimestre.",false]];
function modOn(k){const v=(DB.config.modulos||{})[k];if(v!==undefined)return !!v;const m=MODS.find(x=>x[0]===k);return m?m[3]:true}
const mesesEntre=(a,b)=>{const [y1,m1]=a.split("-").map(Number),[y2,m2]=b.split("-").map(Number);return (y2-y1)*12+(m2-m1)};
const fmtMesAno=k=>{const [y,m]=k.split("-").map(Number);return MES3[m-1]+" "+y};
const perAdd=(k,n)=>{let [y,m]=perParts(k);m+=n;while(m<1){m+=12;y--}while(m>12){m-=12;y++}return perKey(y,m)};
const catChipsSel=(attr,sel)=>`<div class="catchips">${DB.config.categorias.map(c=>`<button type="button" data-${attr}="${esc(c.nome)}" class="${sel.includes(c.nome)?"on":""}">${catIcon(c.nome)} ${esc(c.nome)}</button>`).join("")}</div>`;
function perfilCfg(){let h="";
  if(modOn("fontes")){const L=DB.config.fontes||[],eu=(DB.config.nome||"").trim(),euF=L.some(n=>n.toLowerCase()===eu.toLowerCase());
    const lin=(key,nome,i)=>`<div class="fon-row">${i==null?`<span class="fon-eu">${ico("users")} ${esc(nome)} <small>(tu)</small></span>`:`<input type="text" data-fon="${i}" value="${esc(nome)}" placeholder="Nome ou origem" maxlength="24">`}
      <label class="fon-dia">recebe a dia <input type="number" inputmode="numeric" min="1" max="31" data-fdia="${esc(key)}" value="${diaDe(key)||""}" placeholder="–"></label>
      ${i==null?"<span></span>":`<button type="button" class="iconbtn" data-act="fondel" data-i="${i}" title="Tirar" aria-label="Tirar">✕</button>`}</div>`;
    h+=`<div class="modcfg"><h4>Rendimento por origem</h4><label class="lbl2">Quem ou o quê traz rendimento, e o dia do mês em que recebe (sempre o mesmo)</label>
      ${L.map((n,i)=>lin(n,n,i)).join("")}${eu&&!euF?lin("",eu,null):""}
      <div><button type="button" class="btn small" data-act="fonadd">+ Origem</button></div>
      <div class="muted" style="font-size:12px">No Plano, cada origem tem a sua caixa em cada mês, e vês o que já entrou e o que falta entrar.</div></div>`}
  if(modOn("partilha")){const P=DB.config.partilha||{pessoas:[],cats:[]};const ps=P.pessoas||[];const tua=100-ps.reduce((s,p)=>s+(+p.pct||0),0);
    h+=`<div class="modcfg"><h4>Despesas partilhadas</h4><label class="lbl2">Com quem e quanto paga cada um</label>
      ${ps.map((p,i)=>`<div class="part-row"><input type="text" data-pn="${i}" value="${esc(p.nome)}" placeholder="Nome" maxlength="24"><input type="number" inputmode="decimal" data-pp="${i}" value="${p.pct||""}" placeholder="0" min="0" max="100"><span>%</span><button type="button" class="iconbtn" data-act="partdel" data-i="${i}" title="Tirar" aria-label="Tirar">✕</button></div>`).join("")}
      <div class="part-tua ${tua<0?"neg":""}">A tua parte: <b>${tua}%</b> <button type="button" class="btn small" data-act="partadd">+ Pessoa</button></div>
      <label class="lbl2">Categorias partilhadas</label>${catChipsSel("pc",P.cats||[])}
      ${(P.cats||[]).length&&ps.some(p=>p.nome)?`<label class="lbl2">Percentagem em cada categoria <span style="font-weight:400">(vazio = a geral de cima)</span></label>
      <div class="pcat" style="--n:${ps.filter(p=>p.nome).length}"><div class="pcat-r pcat-h"><span></span>${ps.filter(p=>p.nome).map(p=>`<span>${esc(p.nome)}</span>`).join("")}<span>Tu</span></div>${P.cats.map(c=>{const o=(P.pctCat||{})[c]||{};const tu=100-ps.filter(p=>p.nome).reduce((s,p)=>s+partPct(c,p),0);
        return `<div class="pcat-r"><span class="pcat-n">${catIcon(c)}<span>${esc(c)}</span></span>${ps.filter(p=>p.nome).map(p=>`<span class="pcat-i"><input type="number" inputmode="decimal" min="0" max="100" data-pcc="${esc(c)}" data-pcp="${esc(p.nome)}" value="${o[p.nome]??""}" placeholder="${p.pct||0}" aria-label="${esc(p.nome)} em ${esc(c)} (%)"><i>%</i></span>`).join("")}<b class="pcat-tu ${tu<0?"neg":""}">${tu}%</b></div>`}).join("")}</div>`:""}</div>`}
  if(modOn("fundo")){const F=DB.config.fundo||{meses:6,cats:[]};
    h+=`<div class="modcfg"><h4>Fundo de emergência</h4><div class="field" style="max-width:220px"><label>Meses de despesas a ter guardados</label><input type="number" inputmode="numeric" id="cfgFundoM" min="1" max="24" value="${F.meses||6}"></div>
      <label class="lbl2">Despesas essenciais (sem nenhuma escolhida, contam todas as fixas)</label>${catChipsSel("fc",F.cats||[])}</div>`}
  return h}
/* créditos de longo prazo (DB.config.creditos) */
function credInfo(c){const N=Math.max(1,mesesEntre(c.inicio,c.fim)+1),pagas=Math.max(0,Math.min(N,mesesEntre(c.inicio,curPeriod())+1)),acabou=pagas>=N,banco=!acabou&&c.divida!=null&&c.divida!=="";
  return {N,pagas,banco,divida:acabou?0:banco?+c.divida:Math.round((N-pagas)*(+c.prestacao||0)*100)/100,acabou}}
function credPanel(){if(!modOn("creditos"))return"";const cs=(DB.config.creditos||[]).slice().sort((a,b)=>a.fim.localeCompare(b.fim));const inf=cs.map(c=>({c,r:credInfo(c)}));const at=inf.filter(x=>!x.r.acabou);
  return `<div class="panel cred-p" style="margin-bottom:16px"><h2>Créditos <span class="tot">${eur(at.reduce((s,x)=>s+x.r.divida,0))} por pagar</span></h2>
  ${cs.length?`<div class="cred-l">${inf.map(({c,r})=>`<button type="button" class="cred ${r.acabou?"fim":""}" data-cred="${c.id}"><span class="cred-n"><b>${esc(c.nome)}</b><small>${eur(c.prestacao)}/mês · ${r.acabou?"já pago":"última em "+fmtMesAno(c.fim)}</small></span><span class="cred-v"><b>${r.acabou?"Pago":eur(r.divida)}</b><small>${r.banco?`dívida no banco${c.dividaData?" · "+fmtD(c.dividaData):""}`:`${r.pagas} de ${r.N} prestações`}</small></span><span class="gbar"><i style="width:${(r.pagas/r.N*100).toFixed(1)}%"></i></span></button>`).join("")}</div>
  <div class="muted cred-m">${eur(at.reduce((s,x)=>s+(+x.c.prestacao||0),0))} por mês. "Por pagar" é a dívida que o banco indica, quando a escreves no crédito; sem ela, é a soma das prestações que faltam. A prestação continua a ser registada como despesa fixa em cada mês.</div>`
  :`<div class="empty">Sem créditos. Junta aqui os empréstimos de longo prazo para veres quanto falta pagar e quando acabam.</div>`}
  <div class="foot"><button class="btn small primary" data-act="credadd">+ Novo crédito</button></div></div>`}
function openCred(id){const c=(DB.config.creditos||[]).find(x=>x.id===id)||{nome:"",prestacao:"",inicio:curPeriod(),fim:""};editing={cred:id||null};
  $("#modal").innerHTML=`<header>${id?"Editar crédito":"Novo crédito"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="credForm" autocomplete="off">
    <div class="field"><label>Nome</label><input type="text" id="crNome" maxlength="40" value="${esc(c.nome)}" placeholder="Ex.: Carro (Montepio)"></div>
    <div class="field"><label>Prestação mensal (€)</label><input type="number" inputmode="decimal" step="0.01" id="crPre" value="${c.prestacao}" placeholder="0,00"></div>
    <div class="two"><div class="field"><label>Em dívida, segundo o banco (€)</label><input type="number" inputmode="decimal" step="0.01" id="crDiv" value="${c.divida??""}" placeholder="Opcional"></div><div class="field"><label>Data desse valor</label><input type="date" id="crDivD" value="${c.dividaData||""}"></div></div>
    <div class="muted" style="font-size:12px;margin-top:-4px">Copia o capital em dívida do extrato ou da app do banco e atualiza-o de vez em quando. Vazio: a app conta as prestações que faltam.</div>
    <div class="two"><div class="field"><label>Primeira prestação (mês)</label><input type="month" id="crIni" value="${c.inicio}" placeholder="AAAA-MM"></div><div class="field"><label>Última prestação (mês)</label><input type="month" id="crFim" value="${c.fim}" placeholder="AAAA-MM"></div></div></form>
  <div class="actions">${id?`<button class="btn danger" data-act="creddel" style="margin-right:auto">Apagar</button>`:""}<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="credsave">Guardar</button></div>`;
  $("#modalBg").classList.add("open");$("#credForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=credsave]").click()})}
/* despesas partilhadas (DB.config.partilha) */
function partLine(k){if(!modOn("partilha"))return"";const P=DB.config.partilha||{};const cats=P.cats||[],ps=(P.pessoas||[]).filter(p=>p.nome&&(+p.pct>0||Object.values(P.pctCat||{}).some(o=>+o[p.nome]>0)));if(!cats.length||!ps.length)return"";
  const ms=movsOf(k).filter(m=>cats.includes(m.cat));const tot=ms.reduce((s,m)=>s+gasto(m),0);if(!tot)return"";
  const parte=ps.map(p=>ms.reduce((s,m)=>s+gasto(m)*partPct(m.cat,p)/100,0));const tua=tot-parte.reduce((s,v)=>s+v,0);
  return `<button class="pline part" data-act="partver">${ico("users")}<span>Partilhadas: <b>${eur(tot)}</b></span><span class="part-ps">${ps.map((p,i)=>`<span>${esc(p.nome)} <b>${eur(parte[i])}</b></span>`).join("")}<span>tu <b>${eur(tua)}</b></span></span></button>`}
/* percentagem de uma pessoa numa categoria: a da categoria (pctCat) se existir, senão a geral */
function partPct(cat,p){const o=((DB.config.partilha||{}).pctCat||{})[cat];const v=o&&o[p.nome];return v===undefined||v===null||v===""?(+p.pct||0):+v}
/* fundo de emergência (DB.config.fundo) */
function fundoInfo(){const F=DB.config.fundo||{};const meses=+F.meses||6,cats=F.cats||[],cur=curPeriod();const ess=m=>cats.length?cats.includes(m.cat):m.tipo==="Fixa";
  let tot=0,n=0;for(let i=1;i<=12;i++){const k=perAdd(cur,-i),ms=movsOf(k);if(!ms.length)continue;tot+=ms.filter(ess).reduce((s,m)=>s+gasto(m),0);n++}
  if(!n){tot=movsOf(cur).filter(ess).reduce((s,m)=>s+gasto(m),0);n=1}
  const base=Math.round(tot/n*100)/100,tem=contasList().map(contaInfo).filter(r=>r.g.guardar).reduce((s,r)=>s+(r.saldo||0),0)+(DB.config.bancos||[]).filter(b=>b.tipo==="prazo").reduce((s,b)=>s+bSaldo(b),0);
  return {meses,cats,n,base,obj:Math.round(base*meses*100)/100,tem}}
function fundoPanel(){if(!modOn("fundo"))return"";const f=fundoInfo(),cob=f.base?f.tem/f.base:0;
  return `<div class="panel fundo-p"><h2>${ico("heart")} Fundo de emergência <span class="tot">${f.base?cob.toFixed(1).replace(".",",")+" de "+f.meses+" meses":""}</span></h2><div class="fundo-b">
    <div class="fundo-v"><b>${eur(f.tem)}</b><span class="muted">de ${eur(f.obj)}</span></div>
    <span class="gbar big"><i style="width:${f.obj?Math.min(100,f.tem/f.obj*100).toFixed(1):0}%"></i></span>
    <div class="muted" style="font-size:12px">${f.obj&&f.tem>=f.obj?"Objetivo atingido.":"Faltam "+eur(Math.max(0,f.obj-f.tem))+"."} Despesas essenciais de ${eur(f.base)} por mês (${f.cats.length?esc(f.cats.join(", ")):"todas as fixas"}, média dos últimos ${f.n} ${f.n===1?"mês":"meses"}). Conta o saldo das contas investimento.</div></div></div>`}
/* ---------- Folha diária (como no Excel): dias × categorias ---------- */
const DIAS_S=["dom","seg","ter","qua","qui","sex","sáb"];
function folhaCats(k){const usadas=new Set();for(let i=0;i<=3;i++)movsP(perAdd(k,-i)).forEach(m=>{if(m.tipo!=="Fixa"&&gasto(m)>0&&m.cat)usadas.add(m.cat)});
  const fix=new Set(DB.movimentos.filter(m=>m.tipo==="Fixa").map(m=>m.cat));
  const base=DB.config.categorias.map(c=>c.nome).filter(n=>!["Entradas","Transferências","Ajustes"].includes(n));
  const L=usadas.size?base.filter(n=>usadas.has(n)||!fix.has(n)):base.filter(n=>!fix.has(n));return L.length?L:base}
function folhaHTML(k){const [s,e]=periodRange(k);const cats=folhaCats(k);const vs=movsP(k).filter(m=>m.tipo!=="Fixa"&&gasto(m)>0);
  const cell={},porCat={},porDia={};vs.forEach(m=>{const kk=m.data+"|"+m.cat;cell[kk]=(cell[kk]||0)+gasto(m);porCat[m.cat]=(porCat[m.cat]||0)+gasto(m);porDia[m.data]=(porDia[m.data]||0)+gasto(m)});
  const outras=Object.keys(porCat).filter(c=>!cats.includes(c));const cols=[...cats,...outras];const hoje=iso(today0());
  const dias=[];for(let d=new Date(s);d<=e;d.setDate(d.getDate()+1))dias.push(new Date(d));
  const tot=vs.reduce((t,m)=>t+gasto(m),0),nd=dias.length,passados=dias.filter(d=>iso(d)<=hoje).length||nd;
  const f=v=>v?eur(v).replace(/\s*€/,""):"";
  return `<div class="panel folha-p"><h2>Folha diária <span class="count">despesas variáveis</span><span class="tot">${eur(tot)}</span></h2>
  <div class="folha-w"><table class="folha"><thead><tr><th class="fd">Dia</th>${cols.map(c=>`<th title="${esc(c)}"><span>${catIcon(c)}</span><small>${esc(c)}</small></th>`).join("")}<th class="ft">Total</th></tr></thead><tbody>
  ${dias.map(d=>{const di=iso(d),fds=d.getDay()===0||d.getDay()===6||ferSet.has(di);return `<tr class="${di===hoje?"hoje":""} ${fds?"fds":""}"><td class="fd"><b>${d.getDate()}</b> <small>${DIAS_S[d.getDay()]}</small></td>${cols.map(c=>`<td data-fcell="${di}" data-fcat="${esc(c)}" class="${cell[di+"|"+c]?"v":""}">${f(cell[di+"|"+c])}</td>`).join("")}<td class="ft">${f(porDia[di])}</td></tr>`}).join("")}
  </tbody><tfoot><tr><td class="fd">Total</td>${cols.map(c=>`<td>${f(porCat[c])}</td>`).join("")}<td class="ft">${f(tot)}</td></tr>
  <tr class="fm"><td class="fd">Média/dia</td>${cols.map(c=>`<td>${porCat[c]?f(porCat[c]/passados):""}</td>`).join("")}<td class="ft">${f(tot/passados)}</td></tr></tfoot></table></div>
  <div class="muted folha-n">Toca numa casa para registar ou ver as despesas desse dia nessa categoria. Média por dia até hoje (${passados} de ${nd} dias). As fixas ficam na vista Lista.</div></div>`}
function openFolhaCell(di,cat){const its=DB.movimentos.filter(m=>m.data===di&&m.cat===cat&&m.tipo!=="Fixa");const d=parseISO(di);editing={folha:{di,cat}};
  $("#modal").innerHTML=`<header>${catIcon(cat)} ${esc(cat)} · ${d.getDate()} ${MES3[d.getMonth()]}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="fcForm" autocomplete="off">
    ${its.length?`<div class="fc-l">${its.map(m=>`<button type="button" class="fc-i" data-fcedit="${m.id}"><span>${esc(m.desc||cat)}</span><b>${eur(gasto(m)||-recebido(m))}</b></button>`).join("")}</div>`:""}
    <div class="two"><div class="field"><label>Valor (€)</label><input type="number" inputmode="decimal" step="0.01" id="fcVal" placeholder="0,00" required></div>
    <div class="field"><label>Descrição</label><input type="text" id="fcDesc" maxlength="60" placeholder="${esc(cat)}"></div></div></form>
  <div class="actions"><button class="btn" data-act="close">Fechar</button><button class="btn primary" data-act="fcadd">+ Registar</button></div>`;
  $("#modalBg").classList.add("open");setTimeout(()=>$("#fcVal").focus(),60);
  $("#fcForm").addEventListener("submit",e=>e.preventDefault());$("#fcForm").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();folhaAdd()}});
  $("#modal").querySelectorAll("[data-fcedit]").forEach(b=>b.addEventListener("click",()=>{const m=DB.movimentos.find(x=>x.id===b.dataset.fcedit);closeModal();if(m)openEditor(m)}))}
function folhaAdd(){const {di,cat}=editing.folha;const v=Math.round(+$("#fcVal").value*100)/100;if(!(v>0)){toast("Escreve o valor");return}
  DB.movimentos.push({id:uid(),data:di,desc:$("#fcDesc").value.trim()||cat,valor:v,cat,tipo:"Variável",pausado:false,ajuste:null,nota:""});closeModal();changed();toast(`${eur(v)} em ${cat} ✔`)}
/* ---------- Quadro do ano (como no Excel) ---------- */
function quadroAno(y){const pc=(a,b)=>b>0?Math.round(a/b*100)+"%":"–";const L=[];
  for(let m=1;m<=12;m++){const k=perKey(y,m),S=sums(k),[s,e]=periodRange(k),d=Math.round((e-s)/864e5)+1,R=S.rend+S.rec,DG=S.fixas+S.variaveis;L.push({m,k,d,R,DF:S.fixas,DV:S.variaveis,DG,B:R-DG,has:S.n||S.rend})}
  const sm=(a,f)=>a.reduce((t,x)=>t+x[f],0),usa=L.filter(x=>x.has),nU=usa.length||1;
  const linha=(nome,x,cls="",click="")=>`<tr class="${cls}" ${click}><td>${nome}</td><td>${eur(x.R)}</td><td>${eur(x.DF)}</td><td class="q-p">${pc(x.DF,x.R)}</td><td>${eur(x.DV)}</td><td class="q-p">${pc(x.DV,x.R)}</td><td class="lg-cell">${eur(x.DV/x.d)}</td><td>${eur(x.DG)}</td><td class="q-p">${pc(x.DG,x.R)}</td><td class="${x.B<0?"neg":""}"><b>${eur(x.B)}</b></td></tr>`;
  const agg=a=>({R:sm(a,"R"),DF:sm(a,"DF"),DV:sm(a,"DV"),DG:sm(a,"DG"),B:sm(a,"B"),d:sm(a,"d")||1});
  const med=(a)=>{const n=a.filter(x=>x.has).length||1,g=agg(a.filter(x=>x.has));return {R:g.R/n,DF:g.DF/n,DV:g.DV/n,DG:g.DG/n,B:g.B/n,d:(g.d||n*30)/n}};
  const cur=curPeriod();
  return `<div class="panel quadro-p" style="margin-bottom:16px"><h2>Quadro do ano ${y}</h2><div class="quadro-w"><table class="quadro">
  <thead><tr><th>Mês</th><th>Receita</th><th>Fixas</th><th class="q-p">% R</th><th>Variáveis</th><th class="q-p">% R</th><th class="lg-cell">Média/dia (DV)</th><th>Globais</th><th class="q-p">% R</th><th>Balanço</th></tr></thead><tbody>
  ${L.map(x=>x.has?linha(`<span class="lg-only">${MESES[x.m-1]}</span><span class="sm-only">${MES3[x.m-1]}</span>`,x,"click "+(x.k===cur?"cur":""),`data-gomes="${x.k}"`):`<tr class="vazio"><td><span class="lg-only">${MESES[x.m-1]}</span><span class="sm-only">${MES3[x.m-1]}</span></td><td colspan="9" class="muted">–</td></tr>`).join("")}</tbody>
  <tfoot>${linha("Total",agg(usa),"total")}${linha("Média mensal",med(L),"q-med")}
  ${[0,1,2,3].map(t=>linha(`${t+1}.º trimestre`,med(L.slice(t*3,t*3+3)),"q-tri")).join("")}</tfoot></table></div>
  <div class="muted folha-n">Receita = rendimento do Plano + recebido. Globais = fixas + variáveis. % R = parte da receita. As médias contam só os meses com registos.</div></div>`}
/* ---------- Saldos dos bancos (DB.config.bancos) ---------- */
function bancosPanel(){if(!modOn("bancos"))return"";const L=DB.config.bancos||[];
  const grupo=(tipo,tit,icon,vazio)=>{const g=L.filter(b=>(b.tipo==="prazo"?"prazo":"ordem")===tipo),tot=g.reduce((s,b)=>s+(+b.saldo||0),0);
    return `<div class="panel bancos-p"><h2>${ico(icon)} ${tit} <span class="tot">${eur(tot)}</span></h2>
    <div class="bancos-l">${g.length?g.map(b=>`<div class="banco"><input type="text" data-bn="${b.id}" value="${esc(b.nome)}" placeholder="${tipo==="prazo"?"Ex.: Certificados de Aforro":"Ex.: CGD"}" maxlength="30">
      <span class="banco-v"><input type="number" inputmode="decimal" step="0.01" data-bs="${b.id}" value="${(+b.saldo||0).toFixed(2)}" aria-label="Saldo"><i>€</i></span><small class="banco-d" title="Última atualização do saldo">${b.data?fmtDs(b.data):""}</small>
      <button type="button" class="iconbtn" data-act="bancomover" data-id="${b.id}" title="${tipo==="prazo"?"Passar para Contas à ordem":"Passar para Contas investimento"}" aria-label="Mudar de grupo">⇄</button>
      <button type="button" class="iconbtn" data-act="bancodel" data-id="${b.id}" title="Tirar" aria-label="Tirar">✕</button></div>`).join(""):`<div class="empty">${vazio}</div>`}</div>
    <div class="bancos-t"><span>${g.length} ${g.length===1?"conta":"contas"}</span><button type="button" class="btn small" data-act="bancoadd" data-tipo="${tipo}">+ Conta</button></div></div>`};
  const tO=L.filter(b=>b.tipo!=="prazo").reduce((s,b)=>s+(+b.saldo||0),0),tP=L.filter(b=>b.tipo==="prazo").reduce((s,b)=>s+(+b.saldo||0),0);
  return `<div class="bancos-w">${grupo("ordem","Contas à ordem","bank","Junta cada conta à ordem (CGD, CTT, Montepio…) e o saldo que tem.")}${grupo("prazo","Contas investimento","trend","Junta as contas de investimento: depósitos a prazo, certificados de aforro, fundos, PPR…")}</div>
  ${L.length?`<div class="bancos-sum">Total nos bancos: <b>${eur(tO+tP)}</b> · à ordem ${eur(tO)} · investimento ${eur(tP)}</div>`:""}`}
/* ---------- Mudar a palavra-passe de encriptação (num dispositivo que ainda a tem guardada) ---------- */
function openPassMudar(){if(!SYNC||!KEY){toast("Este dispositivo não está ligado com a palavra-passe");return}editing={pass:1};
  $("#modal").innerHTML=`<header>Mudar palavra-passe<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="passForm" autocomplete="off">
    <div class="muted" style="font-size:13px">Não precisas da antiga: este dispositivo já a tem guardada. Os dados no GitHub passam a ficar encriptados com a nova.</div>
    <div class="field"><label>Nova palavra-passe (mínimo 10 caracteres)</label><input type="password" id="np1" autocomplete="new-password"></div>
    <div class="field"><label>Repete a nova palavra-passe</label><input type="password" id="np2" autocomplete="new-password"></div>
    <div class="banner info" style="margin:0;font-size:12.5px">Depois, nos outros dispositivos a app vai pedir a palavra-passe: escreve lá a nova. Guarda-a num sítio seguro: sem ela, os dados sincronizados não se recuperam.</div></form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="passok">Mudar</button></div>`;
  $("#modalBg").classList.add("open");$("#passForm").addEventListener("submit",e=>{e.preventDefault();passMudar()});setTimeout(()=>$("#np1").focus(),40)}
async function passMudar(){const a=$("#np1").value,b=$("#np2").value;if(a.length<10){toast("A palavra-passe tem de ter pelo menos 10 caracteres");return}if(a!==b){toast("As palavras-passe não coincidem");return}
  const bt=$("[data-act=passok]");bt.disabled=true;bt.textContent="A mudar…";const old=KEY;
  try{await syncNow();if(syncState!=="idle")throw new Error(syncErr||"Não foi possível sincronizar antes de mudar");
    const salt=crypto.getRandomValues(new Uint8Array(16));KEY={key:await deriveKey(a,salt),salt:b64e(salt)};
    const rem=await ghRead();const w=await ghWrite(await encryptDB(DB),rem?rem.sha:null);if(w.conflict)throw new Error("Os dados mudaram noutro dispositivo. Tenta outra vez.");
    remoteSha=w.sha;await kvSet("key",KEY);closeModal();toast("Palavra-passe mudada ✔");renderSaveState();render()}
  catch(e){KEY=old;bt.disabled=false;bt.textContent="Mudar";toast(errMsg(e))}}
function setRail(on){document.documentElement.classList.toggle("nav-rail",on);try{on?localStorage.setItem("eciclo.rail","1"):localStorage.removeItem("eciclo.rail")}catch(_){}}
function banner(){
  if(!SYNC&&UI.view!=="definicoes")return `<div class="banner info"><span class="bn-t">${ico("cloud")} Liga a sincronização para usares os mesmos dados no telemóvel e no PC.</span> <button class="btn small" data-act="syncsetup">Configurar sincronização</button></div>`;
  if(syncState==="locked")return `<div class="banner">${ico("lock")} ${esc(syncErr||"Falta a palavra-passe neste dispositivo.")} <button class="btn small" data-act="syncsetup">Introduzir palavra-passe</button></div>`;
  if(syncState==="error")return `<div class="banner">⚠️ ${esc(syncErr)} <button class="btn small" data-act="syncnow">Tentar de novo</button> <button class="btn small" data-act="syncsetup">Rever configuração</button></div>`;
  return ""}
function renderSaveState(){
  const e=$("#saveState");if(!e)return;let h="";const hm=d=>d.toLocaleTimeString("pt-PT",{hour:"2-digit",minute:"2-digit"});
  if(!SYNC)h=`<span class="dot" style="background:var(--amber)"></span><b>Só neste dispositivo</b><br>Configura a sincronização`;
  else if(syncState==="syncing")h=`<span class="dot" style="background:var(--blue)"></span><b>A sincronizar…</b>`;
  else if(syncState==="offline")h=`<span class="dot" style="background:var(--amber)"></span><b>Sem internet</b><br>Guardado no dispositivo; sincroniza depois`;
  else if(syncState==="error"||syncState==="locked")h=`<span class="dot" style="background:var(--red)"></span><b>Por sincronizar</b><br>${esc(syncErr)}`;
  else h=`<span class="dot" style="background:var(--green)"></span><b>${pending?"Por sincronizar…":"Sincronizado"}</b><br>${lastSync?"às "+hm(lastSync):""} · ${ico("lock")} encriptado`;
  e.innerHTML=h;const m=$("#syncMini");if(m){const t=h.split("<br>")[0];m.innerHTML=t.replace(/<b>/,"<span class=\"sm-txt\">").replace(/<\/b>/,"</span>");m.title=t.replace(/<[^>]+>/g,"")}}

function yearsAvail(){const ys=new Set([new Date().getFullYear()]);
  DB.movimentos.forEach(m=>{const p=periodOf(m);if(p)ys.add(perParts(p)[0])});DB.plano.forEach(p=>ys.add(perParts(p.per)[0]));
  const a=[...ys].sort();a.push(a[a.length-1]+1);return a}
/* ---------- Ícones (traço, desenhados à mão; sem dependências) ---------- */
const ICO={"grip": "<circle cx=\"9\" cy=\"6\" r=\"1.4\"/><circle cx=\"15\" cy=\"6\" r=\"1.4\"/><circle cx=\"9\" cy=\"12\" r=\"1.4\"/><circle cx=\"15\" cy=\"12\" r=\"1.4\"/><circle cx=\"9\" cy=\"18\" r=\"1.4\"/><circle cx=\"15\" cy=\"18\" r=\"1.4\"/>","copy": "<rect x=\"8\" y=\"8\" width=\"12\" height=\"12\" rx=\"2.5\"/><path d=\"M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2\"/>","edit": "<path d=\"M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z\"/><path d=\"M13.5 6.5l4 4\"/>","export": "<path d=\"M12 15V4\"/><path d=\"M7.5 8.5L12 4l4.5 4.5\"/><path d=\"M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5\"/>","trend": "<path d=\"M3 17l6-6 4 4 8-8\"/><path d=\"M15 7h6v6\"/>", "help": "<circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M9.6 9.3a2.5 2.5 0 0 1 4.8 1c0 1.7-2.4 2.2-2.4 3.7\"/><path d=\"M12 17.2h.01\"/>", "tv": "<rect x=\"3\" y=\"7\" width=\"18\" height=\"13\" rx=\"2\"/><path d=\"M8 3l4 4 4-4\"/>", "car": "<path d=\"M5 17H3v-5l2-5h10l4 5h1a1 1 0 0 1 1 1v4h-2\"/><circle cx=\"7.5\" cy=\"17\" r=\"2\"/><circle cx=\"16.5\" cy=\"17\" r=\"2\"/><path d=\"M9.5 17h5M3 12h16\"/>", "fuel": "<path d=\"M4 20V6a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v14M3 20h12M4 11h10\"/><path d=\"M14 10h1.5a1.5 1.5 0 0 1 1.5 1.5V15a1.5 1.5 0 0 0 3 0V8l-3-3\"/>", "home": "<path d=\"M3 11l9-8 9 8\"/><path d=\"M5 10v9a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1v-9\"/>", "food": "<path d=\"M5 3v7a2.5 2.5 0 0 0 5 0V3M7.5 3v18\"/><path d=\"M18 21V3c-2 1-3.5 3.5-3.5 7v3H18\"/>", "bag": "<path d=\"M5.5 8h13l-1.2 11.2a2 2 0 0 1-2 1.8H8.7a2 2 0 0 1-2-1.8z\"/><path d=\"M9 11V6.5a3 3 0 0 1 6 0V11\"/>", "plane": "<path d=\"M16 10h4a2 2 0 0 1 0 4h-4l-4 7H9l2-7H7l-2 2H2l2-4-2-4h3l2 2h4L9 3h3z\"/>", "ticket": "<path d=\"M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V7a2 2 0 0 1 2-2z\"/><path d=\"M15 5v2M15 11v2M15 17v2\"/>", "gift": "<rect x=\"3\" y=\"8\" width=\"18\" height=\"4\" rx=\"1\"/><path d=\"M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7\"/><path d=\"M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5\"/>", "dice": "<rect x=\"3.5\" y=\"3.5\" width=\"17\" height=\"17\" rx=\"3\"/><circle cx=\"8.5\" cy=\"8.5\" r=\".9\" fill=\"currentColor\"/><circle cx=\"15.5\" cy=\"15.5\" r=\".9\" fill=\"currentColor\"/><circle cx=\"12\" cy=\"12\" r=\".9\" fill=\"currentColor\"/><circle cx=\"15.5\" cy=\"8.5\" r=\".9\" fill=\"currentColor\"/><circle cx=\"8.5\" cy=\"15.5\" r=\".9\" fill=\"currentColor\"/>", "users": "<circle cx=\"9\" cy=\"8\" r=\"3.5\"/><path d=\"M3 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1\"/><path d=\"M16 4.3a3.5 3.5 0 0 1 0 7M21 20v-1a5 5 0 0 0-3-4.6\"/>", "heart": "<path d=\"M19.5 12.6L12 20l-7.5-7.4A4.8 4.8 0 1 1 12 6.1a4.8 4.8 0 1 1 7.5 6.5z\"/><path d=\"M5 12.5h3l1.5-2.5 3 5 1.5-2.5h5\"/>", "bank": "<path d=\"M3 21h18M3 10h18M5 6l7-3 7 3M5 10v11M19 10v11M9 14v3M12 14v3M15 14v3\"/>", "coffee": "<path d=\"M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z\"/><path d=\"M16 10h1.5a2.5 2.5 0 0 1 0 5H16M8 3v3M12 3v3M3 21h14\"/>", "cash": "<rect x=\"2.5\" y=\"6\" width=\"19\" height=\"12\" rx=\"2\"/><circle cx=\"12\" cy=\"12\" r=\"2.5\"/><path d=\"M6 12h.01M18 12h.01\"/>", "scale": "<path d=\"M12 4v16M7 20h10M5 8h14\"/><path d=\"M5 8l-3 6a3 3 0 0 0 6 0zM19 8l-3 6a3 3 0 0 0 6 0z\"/>", "box": "<path d=\"M12 3l8 4.5v9L12 21l-8-4.5v-9z\"/><path d=\"M4 7.5l8 4.5 8-4.5M12 12v9\"/>", "cart": "<circle cx=\"7\" cy=\"19\" r=\"1.7\"/><circle cx=\"17\" cy=\"19\" r=\"1.7\"/><path d=\"M3 3h2l2 12h11\"/><path d=\"M6 6h14l-1.5 6H7\"/>", "swap": "<path d=\"M4 9h15l-4-4M20 15H5l4 4\"/>", "school": "<path d=\"M22 9L12 5 2 9l10 4 10-4v6\"/><path d=\"M6 10.6V16c0 1.7 2.7 3 6 3s6-1.3 6-3v-5.4\"/>", "tag": "<path d=\"M3 5v6.2a2 2 0 0 0 .6 1.4l8 8a2 2 0 0 0 2.8 0l6-6a2 2 0 0 0 0-2.8l-8-8A2 2 0 0 0 11 3H5a2 2 0 0 0-2 2z\"/><circle cx=\"7.5\" cy=\"7.5\" r=\"1.2\" fill=\"currentColor\"/>", "card": "<rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"2.5\"/><path d=\"M3 10h18M7 15h2M12 15h3\"/>", "carry": "<path d=\"M9 14l-5-5 5-5\"/><path d=\"M4 9h10a6 6 0 0 1 0 12h-2\"/>", "lock": "<rect x=\"5\" y=\"11\" width=\"14\" height=\"10\" rx=\"2\"/><path d=\"M8 11V7a4 4 0 0 1 8 0v4\"/>", "palette": "<path d=\"M12 21a9 9 0 1 1 9-9c0 2.5-2 3.5-4 3.5h-2a2 2 0 0 0-1.5 3.3A1.4 1.4 0 0 1 12 21z\"/><circle cx=\"7.5\" cy=\"11\" r=\"1\" fill=\"currentColor\"/><circle cx=\"10\" cy=\"7\" r=\"1\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"7.5\" r=\"1\" fill=\"currentColor\"/>", "calendar": "<rect x=\"3.5\" y=\"5\" width=\"17\" height=\"16\" rx=\"2\"/><path d=\"M3.5 10h17M8 3v4M16 3v4\"/>", "door": "<path d=\"M14 12v.01M3 21h18M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16\"/>", "wallet": "<path d=\"M17 8V5a1 1 0 0 0-1-1H6a2 2 0 0 0 0 4h12a1 1 0 0 1 1 1v3m0 4v3a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V6\"/><path d=\"M20 12v4h-4a2 2 0 0 1 0-4z\"/>", "cloud": "<path d=\"M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 9.5a4 4 0 0 1-.5 8.5z\"/>", "paw": "<circle cx=\"6.5\" cy=\"10\" r=\"1.7\"/><circle cx=\"10\" cy=\"6\" r=\"1.7\"/><circle cx=\"14.5\" cy=\"6\" r=\"1.7\"/><circle cx=\"18\" cy=\"10\" r=\"1.7\"/><path d=\"M8 17c0-2.6 1.9-4.8 4-4.8s4 2.2 4 4.8c0 1.5-1.1 2.3-2.4 2.3-.7 0-1-.4-1.6-.4s-.9.4-1.6.4C9.1 19.3 8 18.5 8 17z\"/>", "phone": "<rect x=\"7\" y=\"3\" width=\"10\" height=\"18\" rx=\"2\"/><path d=\"M11 18h2\"/>", "wifi": "<path d=\"M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.8 15.8a4.6 4.6 0 0 1 6.4 0\"/><circle cx=\"12\" cy=\"19\" r=\".9\" fill=\"currentColor\"/>", "bolt": "<path d=\"M13 3L5 14h6l-1 7 8-11h-6z\"/>", "drop": "<path d=\"M12 3.5c3 3.8 6 7.2 6 10.5a6 6 0 0 1-12 0c0-3.3 3-6.7 6-10.5z\"/>", "pill": "<path d=\"M10.5 20.5a5 5 0 0 1-7-7l6-6a5 5 0 0 1 7 7z\"/><path d=\"M7 10l7 7\"/>", "game": "<path d=\"M6.5 8h11A4.5 4.5 0 0 1 22 12.5v.5a3 3 0 0 1-5.4 1.8L15 13H9l-1.6 1.8A3 3 0 0 1 2 13v-.5A4.5 4.5 0 0 1 6.5 8z\"/><path d=\"M7 10.5v3M5.5 12h3\"/><circle cx=\"16\" cy=\"11\" r=\".9\" fill=\"currentColor\"/><circle cx=\"18\" cy=\"13\" r=\".9\" fill=\"currentColor\"/>", "book": "<path d=\"M5 19.5V5a2 2 0 0 1 2-2h12v15H7a2 2 0 0 0-2 2 2 2 0 0 0 2 2h12\"/>", "shirt": "<path d=\"M8.5 3L3 6l2 4.5 3-1V21h8V9.5l3 1L21 6l-5.5-3a3.5 3.5 0 0 1-7 0z\"/>", "bus": "<rect x=\"4\" y=\"3\" width=\"16\" height=\"15\" rx=\"3\"/><path d=\"M4 11h16M7.5 21v-3M16.5 21v-3\"/><circle cx=\"8\" cy=\"14.5\" r=\".9\" fill=\"currentColor\"/><circle cx=\"16\" cy=\"14.5\" r=\".9\" fill=\"currentColor\"/>", "bike": "<circle cx=\"6\" cy=\"16.5\" r=\"3.5\"/><circle cx=\"18\" cy=\"16.5\" r=\"3.5\"/><path d=\"M6 16.5L9.5 9h6l2.5 7.5M9.5 9L8 6H5.5M15 6h2.5\"/>", "wrench": "<path d=\"M15 3.5a5 5 0 0 0-4.6 6.9L4 16.8a2 2 0 0 0 2.8 2.8l6.4-6.4A5 5 0 0 0 20.5 9L17.5 12 14.5 11l-1-3z\"/>", "music": "<path d=\"M9 18V5.5l11-2V16\"/><circle cx=\"6.5\" cy=\"18\" r=\"2.5\"/><circle cx=\"17.5\" cy=\"16\" r=\"2.5\"/>", "plant": "<path d=\"M12 21v-9\"/><path d=\"M12 12c0-4 3-7 7-7 0 4-3 7-7 7zM12 14.5c0-3-2.5-5.5-6-5.5 0 3.5 2.5 5.5 6 5.5z\"/>", "dumbbell": "<path d=\"M6.5 7v10M3.5 9.5v5M17.5 7v10M20.5 9.5v5M6.5 12h11\"/>", "scissors": "<circle cx=\"6\" cy=\"6.5\" r=\"2.8\"/><circle cx=\"6\" cy=\"17.5\" r=\"2.8\"/><path d=\"M8.4 8.2L20 19M8.4 15.8L20 5\"/>", "star": "<path d=\"M12 3l2.8 5.8 6.2.9-4.5 4.4 1 6.3L12 17.4l-5.5 3 1-6.3L3 9.7l6.2-.9z\"/>", "heartp": "<path d=\"M19.5 12.6L12 20l-7.5-7.4A4.8 4.8 0 1 1 12 6.1a4.8 4.8 0 1 1 7.5 6.5z\"/>"};
const CAT_ICO={"Subscrições": "tv", "Carro": "car", "Combustível": "fuel", "Casa": "home", "Restauração": "food", "Compras": "bag", "Viagens": "plane", "Lazer": "ticket", "Prendas": "gift", "Apostas": "dice", "Família e amigos": "users", "Saúde e desporto": "heart", "Banco e taxas": "bank", "Dia a dia": "coffee", "Entradas": "cash", "Ajustes": "scale", "Outros": "box", "Supermercado": "cart", "Transferências": "swap", "Educação": "school"};
function ico(n,cls=""){return `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICO[n]||ICO.tag}</svg>`}
const catKey=c=>CAT_ICO[c]?c:Object.keys(CAT_ICO).find(k=>N0(k)===N0(c));
const ICO_PICK=["tv","car","fuel","home","food","bag","plane","ticket","gift","dice","users","heart","bank","coffee","cash","scale","box","cart","swap","school","paw","phone","wifi","bolt","drop","pill","game","book","shirt","bus","bike","wrench","music","plant","dumbbell","scissors","star","heartp","card","wallet","tag"];
const hashHue=c=>{let h=0;for(const ch of N0(c))h=(h*31+ch.charCodeAt(0))%360;return h};
function catCfg(c){return (DB&&DB.config.categorias||[]).find(x=>N0(x.nome)===N0(c))}
function catIco(c){const g=catCfg(c);if(g&&g.icone&&ICO[g.icone])return g.icone;const k=catKey(c);return k?CAT_ICO[k]:"tag"}
function catHue(c){if(!c)return null;const g=catCfg(c);if(g&&g.hue!=null)return g.hue;const k=catKey(c);return k?CAT_HUE[k]:hashHue(c)}
const CAT_ICON={"Subscrições":"📺","Carro":"🚗","Combustível":"⛽","Casa":"🏠","Restauração":"🍽️","Compras":"🛍️","Viagens":"✈️","Lazer":"🎭","Prendas":"🎁","Apostas":"🎲","Família e amigos":"👨‍👩‍👧","Saúde e desporto":"💪","Banco e taxas":"🏦","Dia a dia":"☕","Entradas":"💶","Ajustes":"⚖️","Outros":"📦","Supermercado":"🛒","Transferências":"↔️","Educação":"🎓"};
const CAT_HUE={"Subscrições":265,"Carro":215,"Combustível":30,"Casa":160,"Restauração":12,"Compras":330,"Viagens":195,"Lazer":285,"Prendas":350,"Apostas":45,"Família e amigos":140,"Saúde e desporto":100,"Banco e taxas":225,"Dia a dia":25,"Entradas":145,"Ajustes":0,"Outros":40,"Supermercado":120,"Transferências":210,"Educação":250};
const catL=h=>h==null?50:(h>=35&&h<=175?39:50);
const catIcon=c=>{const h=catHue(c);return `<span class="avm ci${h==null?" nohue":""}" style="--ch:${h??220};--cl:${catL(h)}%">${ico(catIco(c))}</span>`};
function avatar(c){const h=catHue(c);return `<div class="av ci${h==null?" nohue":""}" style="--ch:${h??220};--cl:${catL(h)}%">${ico(catIco(c))}</div>`}
/* logótipos das marcas (marcas.js): reconhecidas pela descrição; liga/desliga em Definições → Aspeto (eciclo.marcas) */
const MARCA_C=new Map();let MARCA_RX=null,MEUS_RX=null;
const marcasOn=()=>{try{return localStorage.getItem("eciclo.marcas")!=="0"}catch(e){return true}};
const rxPal=k=>new RegExp("(^|[^a-z0-9])"+N0(k).trim().replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"($|[^a-z0-9])");
/* logótipos escolhidos pelo utilizador (DB.config.logos [{id,k,img}]): guardados nos dados encriptados, vencem os do programa */
const meusLogos=()=>(DB&&DB.config&&DB.config.logos)||[];
function logosMudou(){MARCA_C.clear();MEUS_RX=null}
function marcaDe(desc){if(!desc||!marcasOn())return null;if(MARCA_C.has(desc))return MARCA_C.get(desc);
  if(!MEUS_RX)MEUS_RX=meusLogos().filter(l=>l.k&&l.img).map(l=>[rxPal(l.k),{t:l.k,img:l.img,meu:l.id},l.k.length]).sort((a,b)=>b[2]-a[2]);
  if(!MARCA_RX)MARCA_RX=(window.MARCAS||[]).flatMap(b=>b.m.map(k=>[rxPal(k),b,k.length])).sort((a,b)=>b[2]-a[2]);
  const t=N0(desc);let r=null;for(const [rx,b] of MEUS_RX){if(rx.test(t)){r=b;break}}
  if(!r)for(const [rx,b] of MARCA_RX){if(rx.test(t)){r=b;break}}
  /* um logótipo teu com a palavra de uma marca do programa vale para todos os nomes dessa marca (ex.: "moeve" também em "Cepsa", "auchan" em "Minipreço", "cgd" em "Caixa Geral") */
  if(r&&!r.meu&&r.m){const ks=new Set(r.m.map(k=>N0(k).trim()));const l=meusLogos().find(l=>l.img&&ks.has(N0(l.k).trim()));if(l)r={t:r.t,img:l.img,meu:l.id,m:r.m}}
  MARCA_C.set(desc,r);return r}
function avMov(m){if(m&&m.id&&DB.config&&DB.config.fotos&&isTransf(m)){const f=fotoDe(pKey(m.pessoa||pessoaAuto(m)));if(f)return `<div class="av ci marca img foto"><img src="${f}" alt=""></div>`}
  const b=marcaDe(m.desc);if(!b)return avatar(m.cat);
  if(b.img)return `<div class="av ci marca img" title="${esc(b.t)}"><img src="${b.img}" alt=""></div>`;
  const c=b.c,n=parseInt(c,16),lum=(0.299*(n>>16)+0.587*(n>>8&255)+0.114*(n&255))/255;
  const st=`--bc:#${c};--bf:${lum>.62?"#111":"#fff"}`;
  if(b.s)return `<div class="av ci marca sg${b.s.length>2?" l3":""}" style="${st}" title="${esc(b.t)}"><b>${esc(b.s)}</b></div>`;
  return `<div class="av ci marca" style="${st}" title="${esc(b.t)}"><svg viewBox="${b.v||"0 0 24 24"}" aria-hidden="true"><path d="${b.p}"/></svg></div>`}
/* palavra proposta para um logótipo: a da marca reconhecida ou a primeira palavra "a sério" da descrição */
const LOGO_STOP=new Set("compra compras pagamento pagto pag fatura factura mensalidade prestacao prest de da do das dos e a o em no na para com por trf tfi mb multibanco debito direto cartao lev levantamento".split(" "));
function logoPalavra(desc){const b=marcaDe(desc);if(b&&b.meu){const l=meusLogos().find(x=>x.id===b.meu);if(l)return l.k}if(b&&b.m)return b.m[0];
  const w=N0(desc).replace(/[^a-z0-9&+.\s-]/g," ").split(/\s+/).filter(x=>x.length>=2&&!LOGO_STOP.has(x)&&!/^\d+$/.test(x));return w[0]||""}
/* lê uma imagem e devolve um data: URL quadrado e pequeno (96 px, fundo branco, imagem inteira centrada) */
function logoLer(file){return new Promise((ok,ko)=>{if(!file||!/^image\//.test(file.type))return ko(new Error("Escolhe uma imagem"));
  const fr=new FileReader();fr.onerror=()=>ko(new Error("Não deu para ler a imagem"));fr.onload=()=>{const im=new Image();im.onerror=()=>ko(new Error(/hei[cf]/i.test(file.type+file.name)?"Fotos HEIC do iPhone não abrem aqui: usa um print ou converte para JPEG/PNG":"Formato de imagem não suportado"));
  im.onload=()=>{const S=96,c=document.createElement("canvas");c.width=c.height=S;const x=c.getContext("2d");
    const iw=im.naturalWidth||im.width||S,ih=im.naturalHeight||im.height||S;
    /* cor do fundo = a do canto da própria imagem (transparente → branco), para não aparecer moldura branca */
    let bg="#fff";try{const t=document.createElement("canvas");t.width=t.height=8;const tx=t.getContext("2d");tx.drawImage(im,0,0,iw,ih,0,0,8,8);const d=tx.getImageData(0,0,1,1).data;if(d[3]>200)bg=`rgb(${d[0]},${d[1]},${d[2]})`}catch(e){}
    x.fillStyle=bg;x.fillRect(0,0,S,S);x.imageSmoothingQuality="high";
    const quad=Math.abs(iw-ih)<=Math.max(iw,ih)*.04,pad=quad?0:6,k=Math.min((S-2*pad)/iw,(S-2*pad)/ih),w=iw*k,h=ih*k;x.drawImage(im,(S-w)/2,(S-h)/2,w,h);
    let u=c.toDataURL("image/webp",.86);if(!/^data:image\/webp/.test(u))u=c.toDataURL("image/png");ok(u)};im.src=fr.result};fr.readAsDataURL(file)})}
function logoGuardar(k,img,id){k=N0(k).trim().replace(/\s+/g," ");if(!k)return toast("Escreve a palavra a procurar na descrição"),false;
  const L=(DB.config.logos=meusLogos().slice());const i=id?L.findIndex(l=>l.id===id):L.findIndex(l=>N0(l.k)===k);
  const o={id:(i>=0&&L[i].id)||uid(),k,img:img||(i>=0?L[i].img:"")};if(!o.img)return toast("Escolhe uma imagem"),false;
  if(i>=0)L[i]=o;else L.push(o);if(L.length>200)L.splice(0,L.length-200);logosMudou();return true}
/* lê um .zip sem dependências (stored ou deflate via DecompressionStream) e devolve [{nome,blob}] das imagens */
async function zipImagens(buf){const dv=new DataView(buf),u8=new Uint8Array(buf),td=new TextDecoder();let e=-1;
  for(let i=buf.byteLength-22;i>=Math.max(0,buf.byteLength-66000);i--){if(dv.getUint32(i,true)===0x06054b50){e=i;break}}
  if(e<0)throw new Error("Zip inválido");const n=dv.getUint16(e+10,true);let p=dv.getUint32(e+16,true);const out=[];
  const TIPO={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",svg:"image/svg+xml",webp:"image/webp",gif:"image/gif"};
  for(let k=0;k<n;k++){if(dv.getUint32(p,true)!==0x02014b50)break;const met=dv.getUint16(p+10,true),cs=dv.getUint32(p+20,true),nl=dv.getUint16(p+28,true),xl=dv.getUint16(p+30,true),cl=dv.getUint16(p+32,true),lo=dv.getUint32(p+42,true);
    const nome=td.decode(u8.subarray(p+46,p+46+nl));p+=46+nl+xl+cl;const ext=(nome.split(".").pop()||"").toLowerCase();if(!TIPO[ext]||/(^|\/)(__MACOSX|\.)/.test(nome))continue;
    const ds=lo+30+dv.getUint16(lo+26,true)+dv.getUint16(lo+28,true);let dados=u8.slice(ds,ds+cs);
    if(met===8){if(typeof DecompressionStream==="undefined")throw new Error("Este navegador não abre zips: descomprime e escolhe as imagens");dados=new Uint8Array(await new Response(new Blob([dados]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer())}
    else if(met!==0)continue;out.push({nome,blob:new Blob([dados],{type:TIPO[ext]})})}
  return out}
/* nomes de ficheiro que não são palavras (descarregados da internet): ignorados ao importar */
const LOGO_LIXO=/^(desconhecido|icon|image|imagem|img|logo|logos|download|untitled|sem titulo|screenshot|captura|whatsapp image)\b|^id(?=[a-z_-]*\d)[a-z0-9_-]{6,}|^id\S{2,}( \S+)? logos?$|\d{9,}|^[a-z0-9_-]{20,}$/;
const logoNomePal=n=>N0(n.split("/").pop().replace(/\.[a-z0-9]+$/i,"")).replace(/[_]+/g," ").replace(/\s+/g," ").trim();
async function logosImportar(files){let ok=0,mal=0;const itens=[];
  for(const f of files){if(/\.zip$/i.test(f.name)||f.type==="application/zip"||f.type==="application/x-zip-compressed"){for(const z of await zipImagens(await f.arrayBuffer()))itens.push(z)}
    else if(/^image\//.test(f.type))itens.push({nome:f.name,blob:f})}
  for(const it of itens){const k=logoNomePal(it.nome);if(!k||LOGO_LIXO.test(k)){mal++;continue}
    try{const img=await logoLer(it.blob instanceof File?it.blob:new File([it.blob],it.nome,{type:it.blob.type}));if(logoGuardar(k,img))ok++;else mal++}catch(e){mal++}}
  return {ok,mal}}
function logoApagar(id){DB.config.logos=meusLogos().filter(l=>l.id!==id);logosMudou()}
function avatarMini(c){return catIcon(c)}
function rowHTML(x,meta){if(x.banco)meta=`<span class="bkbadge">${ico("bank")} ${esc(bancoNome(x.banco))}</span> `+meta;if(x.prest)meta=`<span class="pbadge">${ico("card")} ${x.prest.n}/${x.prest.total}</span> `+meta;const s=status(x);return `<div class="row ${x.pausado?"paus":""}" data-edit="${x.id}" title="${esc((x.cat||"Sem categoria")+" · "+s.txt)}">${avMov(x)}
  <div class="txt"><div class="d">${esc(x.desc)}</div><div class="m">${meta}</div></div>
  <div class="rt"><div class="v ${x.valor<0?"in":""}">${x.valor==null?"—":(x.valor<0?"+ "+eur(-x.valor):eur(x.valor))}</div>${stIcon(s)}</div></div>`}
/* estado em ícone (linhas compactas) */
const ST_SVG={pago:'<path d="M5 12.5l4.2 4.2L19 7"/>',rec:'<path d="M12 5v14M5 12l7 7 7-7"/>',pend:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',paus:'<path d="M9 6v12M15 6v12"/>',sem:'<path d="M6 12h12"/>'};
function stIcon(s){return `<span class="st ${s.k}" aria-label="${s.txt}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ST_SVG[s.k]||ST_SVG.sem}</svg></span>`}
const fmtDs=s=>{if(!s)return"sem data";const d=parseISO(s);return `${d.getDate()} ${MES3[d.getMonth()]}${d.getFullYear()!==new Date().getFullYear()?" "+String(d.getFullYear()).slice(2):""}`};
function chip(m){const s=status(m);return `<span class="chip ${s.k}">${s.txt}</span>`}

/* ---------- Mensal ---------- */
function vMensal(){
  const k=UI.per;const [y,m]=perParts(k);const [s,e]=periodRange(k);const S=sums(k);
  const avail=S.rend+S.rec+Math.max(0,S.trans),used=avail>0?Math.min(1,(S.fixas+S.variaveis+S.poup+Math.max(0,-S.trans))/avail):0;
  const prevName=MESES[perParts(addMonths(k,-1))[1]-1].toLowerCase();
  const transRow=S.trans?`<div class="row virtual" data-act="transinfo"><div class="av ci" style="--ch:145;--cl:39%">${ico("carry")}</div>
    <div class="txt"><div class="d">Saldo de ${prevName}</div><div class="m">Automático · sobra do plafond do mês anterior</div></div>
    <div class="rt"><div class="v ${S.trans>0?"in":""}">${S.trans>0?"+ "+eur(S.trans):"− "+eur(-S.trans)}</div><span class="chip ${S.trans>0?"rec":"sem"}">${S.trans>0?"Transitado":"Em falta"}</span></div></div>`:"";
  const ys=yearsAvail();
  const ms=movsP(k).sort((a,b)=>(a.data||"9999").localeCompare(b.data||"9999"));
  const fix=ordSort(ms.filter(x=>x.tipo==="Fixa"),true),vari=[...ms.filter(x=>x.tipo!=="Fixa"),...(UI.org==="var"?[]:trfsPeriodo(k,GER))].sort((a,b)=>(a.data||"9999").localeCompare(b.data||"9999"));
  const list=(arr)=>arr.length?arr.map(x=>x.trfv?trfRowHTML(x,fmtDs(x.data)):rowHTML(x,`${fmtDs(x.data)}${x.ajuste?" · ajustado":""}`)).join(""):`<div class="empty">Ainda nada neste mês.</div>`;
  const tot=arr=>arr.reduce((t,x)=>t+gasto(x)-recebido(x),0);
  const grupos=arr=>{const g={};arr.forEach(x=>{const c=x.cat||"Sem categoria";(g[c]=g[c]||[]).push(x)});
    return Object.entries(g).sort((a,b)=>tot(b[1])-tot(a[1])).map(([c,its])=>{const v=tot(its),open=UI.grpOpen===c;
      return `<div class="row grp ${open?"open":""}" data-act="grpopen" data-c="${esc(c)}">${avatar(c)}<div class="txt"><div class="d">${esc(c)}</div><div class="m">×${its.length}</div></div>
        <div class="rt"><div class="v ${v<0?"in":""}">${v<0?"+ "+eur(-v):eur(v)}</div><span class="st grp-ch">›</span></div></div>${open?`<div class="grp-it">${list(its)}</div>`:""}`}).join("")};
  const isNow=k===periodOfDate(today0());
  return `<div class="mhead">
    <div class="mnav"><button class="iconbtn" data-act="prev" title="Mês anterior">‹</button>
      <div class="mtitle"><div class="eyebrow">Controlo mensal</div><h1>${MESES[m-1]} ${y}</h1>
        ${DB.config.mesCalendario?`<div class="sub">De ${fmtDshort(s)} a ${fmtDshort(e)} · ${Math.round((e-s)/864e5)+1} dias</div>`:`<div class="sub" title="O mês começa no dia do ordenado (${DB.config.diaOrdenado}, ou dia útil seguinte).">Ordenado a ${fmtDshort(s)} · até ${fmtDshort(e)}</div>`}</div>
      <button class="iconbtn" data-act="next" title="Mês seguinte">›</button></div>
    <div class="mpick">
      <select id="selAno" aria-label="Ano">${ys.map(a=>`<option ${a===y?"selected":""}>${a}</option>`).join("")}</select>
      <div class="seg" id="segMes">${MES3.map((n,i)=>`<button data-m="${i+1}" class="${i+1===m?"on":""}">${n}</button>`).join("")}</div>
      <button class="btn small${isNow?" ghost":""}" data-act="hoje" ${isNow?"disabled":""}>Mês atual</button>
    </div>
  </div>
  <div class="cards strip">
    <div class="card hero"><div class="lbl">Plafond restante</div><div class="val">${eur(S.plafond)}</div><div class="bar"><i style="width:${(used*100).toFixed(0)}%"></i></div><div class="hint">${(used*100).toFixed(0)}% do rendimento já comprometido</div></div>
    <div class="card"><div class="lbl">Rendimento</div><div class="val">${eur(S.rend)}</div><div class="hint">${[S.trans>0?"+ "+eur(S.trans)+" do mês anterior":S.trans<0?"− "+eur(-S.trans)+" do mês anterior":"",S.rec?"+ "+eur(S.rec)+" recebido":""].filter(Boolean).join("<br>")||"&nbsp;"}</div></div>
    <div class="card"><div class="lbl">Despesas fixas</div><div class="val">${eur(S.fixas)}</div></div>
    <div class="card"><div class="lbl">Variáveis</div><div class="val">${eur(S.variaveis)}</div></div>
    <div class="card"><div class="lbl">Poupança</div><div class="val" style="color:var(--blue)">${eur(S.poup)}</div></div>
    <div class="card"><div class="lbl">Balanço atual</div><div class="val">${eur(S.balanco)}</div><div class="hint">só o que já foi pago</div></div>
    <div class="card"><div class="lbl">Por pagar</div><div class="val" style="color:var(--amber)">${eur(S.pend)}</div></div>
  </div>
  ${(()=>{const pm=movsP(k).filter(x=>x.prest);if(!pm.length||!modOn("prest"))return"";const v=pm.reduce((t,x)=>t+gasto(x),0);
    return `<button class="pline" data-act="goprest">${ico("card")} Prestações neste mês: <b>${eur(v)}</b> <span class="muted">(${pm.length})</span><span class="muted" style="margin-left:auto">ver todas ›</span></button>`})()}
  ${partLine(k)}
  ${S.rend===0?`<div class="banner info">Ainda não tens rendimento definido para ${MESES[m-1]} ${y}. <button class="btn small" data-act="goplano">Definir no Plano</button></div>`:""}
  ${modOn("folha")?`<div class="seg folha-seg"><button type="button" class="${UI.folha?"":"on"}" data-act="folhaoff">Lista</button><button type="button" class="${UI.folha?"on":""}" data-act="folhaon">${ico("calendar")} Folha diária</button></div>`:""}
  ${modOn("folha")&&UI.folha?folhaHTML(k):""}
  <div class="grid2" ${modOn("folha")&&UI.folha?'style="display:none"':""}>
    <div class="panel"><h2>Despesas fixas <span class="count">${fix.length} itens</span>${fix.length>1?orgBtn("fix"):""}<span class="tot">${eur(tot(fix))}</span></h2>
      <div class="list ${UI.org==="fix"?"org":""}" data-org="fix">${list(fix)}</div>
      ${(()=>{if(!fix.length)return"";const pg=fix.filter(x=>status(x).k==="pago"),tg=fix.reduce((t,x)=>t+gasto(x),0),vp=pg.reduce((t,x)=>t+gasto(x),0);
        const pend=fix.filter(x=>status(x).k==="pend").sort((a,b)=>(a.data||"9").localeCompare(b.data||"9"));const nx=pend[0];
        return `<div class="fix-res"><div class="fix-res-l"><span>Pagas <b>${pg.length} de ${fix.length}</b></span><span class="muted">${eur(vp)} de ${eur(tg)}</span></div>
          <div class="gbar"><i style="width:${tg?(vp/tg*100).toFixed(0):0}%;background:var(--green)"></i></div>
          ${nx?`<button type="button" class="fix-nx" data-edit="${nx.id}">${stIcon(status(nx))}<span>Próxima: <b>${esc(nx.desc)}</b> · ${fmtDs(nx.data)}</span><b>${eur(gasto(nx))}</b></button>${pend.length>1?`<div class="muted" style="font-size:12px">+ ${pend.length-1} por pagar · ${eur(pend.slice(1).reduce((t,x)=>t+gasto(x),0))}</div>`:""}`:`<div class="muted" style="font-size:12.5px">Todas as fixas deste mês estão pagas.</div>`}</div>`})()}
      <div class="foot center"><button class="btn small" data-act="addfixa">+ Fixa</button><button class="btn small" data-act="copyfix">↻ Copiar fixas do mês anterior</button></div></div>
    <div class="panel"><h2>Despesas variáveis <span class="count">${vari.length} itens</span>${UI.org==="var"?"":`<button type="button" class="btn small grp-t ${UI.agrupar?"on":""}" data-act="agrupar" title="Agrupar por categoria">${UI.agrupar?"Agrupado":"Agrupar"}</button>`}${!UI.agrupar&&vari.length>1?orgBtn("var"):""}<span class="tot">${eur(tot(vari)-S.trans)}</span></h2>
      <div class="list ${UI.org==="var"?"org":""}" data-org="var">${UI.org==="var"?"":transRow}${UI.agrupar&&vari.length?grupos(vari):vari.length||!S.trans?list(ordSort([...vari].reverse(),false).slice(0,UI.org==="var"?999:15)):""}</div>
      ${vari.length?`<button type="button" class="ver-mais" data-act="vervar" data-per="${k}">${!UI.agrupar&&vari.length>15?`Ver as ${vari.length} variáveis em Movimentos`:"Ver em Movimentos"} ›</button>`:""}</div>
  </div>
`}

/* ---------- Anual ---------- */
function vAnual(){
  const y=UI.ano;const ys=yearsAvail();const rows=[];let T={rend:0,fixas:0,variaveis:0,rec:0,poup:0,plafond:0,pend:0};
  for(let m=1;m<=12;m++){const k=perKey(y,m);const S=sums(k);const has=S.n||S.rend||S.poup;rows.push({m,k,S,has});
    if(has)for(const f in T)T[f]+=(f==="plafond"?S.plafondBase:S[f])}
  const cur=curPeriod();
  const cats={};for(const mv of DB.movimentos){const p=periodOf(mv);if(!p||perParts(p)[0]!==y)continue;const c=mv.cat||"Sem categoria";
    cats[c]=cats[c]||{g:0,r:0};cats[c].g+=gasto(mv);cats[c].r+=recebido(mv)}
  const catArr=Object.entries(cats).filter(([,v])=>v.g||v.r).sort((a,b)=>b[1].g-a[1].g);const gT=catArr.reduce((s,[,v])=>s+v.g,0);
  const nMeses=rows.filter(r=>r.S.rend>0).length||1;
  const orc=n=>{const c=DB.config.categorias.find(c=>c.nome===n);return c&&c.orcamento?+c.orcamento:null};
  const cls=v=>v<0?"neg":"";
  return `<h1>Controlo anual</h1><div class="sub">Visão do ano; clica num mês para ver o detalhe.</div>
  <div class="toolbar"><button class="iconbtn" data-act="yprev">‹</button><select id="selAnoA">${ys.map(a=>`<option ${a===y?"selected":""}>${a}</option>`).join("")}</select><button class="iconbtn" data-act="ynext">›</button><button class="btn small" data-act="exportxlsx" style="margin-left:auto">📊 Exportar Excel</button></div>
  <div class="cards">
    <div class="card"><div class="lbl">Rendimento</div><div class="val">${eur(T.rend)}</div></div>
    <div class="card"><div class="lbl">Fixas</div><div class="val">${eur(T.fixas)}</div></div>
    <div class="card"><div class="lbl">Variáveis</div><div class="val">${eur(T.variaveis)}</div></div>
    <div class="card"><div class="lbl">Recebido</div><div class="val" style="color:var(--green)">+ ${eur(T.rec)}</div></div>
    <div class="card"><div class="lbl">Poupança</div><div class="val" style="color:var(--blue)">${eur(T.poup)}</div></div>
    <div class="card hero"><div class="lbl">Plafond acumulado</div><div class="val">${eur(T.plafond)}</div></div>
  </div>
  ${anualChart(rows,y,catArr)}
  ${modOn("quadro")?quadroAno(y):""}
  <div class="panel" style="margin-bottom:16px;overflow:auto" ${modOn("quadro")?'hidden':""}><table>
    <tr><th>Mês</th><th class="lg-cell">Rendimento</th><th>Fixas</th><th>Variáveis</th><th class="lg-cell">Recebido</th><th class="lg-cell">Poupança</th><th>Plafond</th><th class="lg-cell">Por pagar</th></tr>
    ${rows.map(r=>`<tr class="click ${r.k===cur?"cur":""}" data-gomes="${r.k}"><td><span class="lg-only">${MESES[r.m-1]}</span><span class="sm-only">${MES3[r.m-1]}</span></td>${r.has?`<td class="lg-cell">${eur(r.S.rend)}</td><td>${eur(r.S.fixas)}</td><td>${eur(r.S.variaveis)}</td><td class="pos lg-cell">${r.S.rec?"+ "+eur(r.S.rec):"–"}</td><td class="lg-cell">${eur(r.S.poup)}</td><td class="${cls(r.S.plafond)}"><b>${eur(r.S.plafond)}</b></td><td class="lg-cell">${r.S.pend?eur(r.S.pend):"–"}</td>`:`<td colspan="7" class="muted" style="text-align:center">sem dados</td>`}</tr>`).join("")}
    <tr class="total"><td>Total</td><td class="lg-cell">${eur(T.rend)}</td><td>${eur(T.fixas)}</td><td>${eur(T.variaveis)}</td><td class="lg-cell">+ ${eur(T.rec)}</td><td class="lg-cell">${eur(T.poup)}</td><td class="${cls(T.plafond)}">${eur(T.plafond)}</td><td class="lg-cell">${eur(T.pend)}</td></tr>
  </table></div>
  ${(()=>{const mx=catArr.length?Math.max(...catArr.map(([,v])=>v.g)):1;return `<div class="panel" style="margin-bottom:16px"><h2>Por categoria <span class="tot">${eur(gT)}</span></h2>
    <div class="acat">${catArr.map(([n,v])=>{const md=v.g/nMeses,o=orc(n);
      return `<button type="button" class="acat-r" data-gocat="${esc(n)}" title="${esc(n)} · média ${eur(md)}/mês${o?" · orçamento "+eur(o):""}${v.r?" · recebido +"+eur(v.r):""} · ver movimentos">${avatarMini(n)}<span class="acat-n">${esc(n)}</span>
        <span class="acat-b"><i style="width:${(v.g/mx*100).toFixed(1)}%"></i></span><span class="acat-v">${eur(v.g)}</span><span class="acat-m ${o&&md>o?"over":""}">${eur(md).replace(/,\d\d(?=\s*€)/,"")}/mês</span></button>`}).join("")||`<div class="empty">Sem dados</div>`}</div>
    <div class="muted" style="font-size:12px;padding:0 18px 12px">Toca numa categoria para ver os movimentos dela neste ano.</div></div>`})()}
  <div>
    ${(()=>{const it=DB.config.destinos.map(d=>{const a=DB.poupancas.filter(p=>p.destino===d&&perParts(p.per)[0]===y).reduce((s,p)=>s+(+p.valor||0),0);
        const c=DB.poupancas.filter(p=>p.destino===d&&perParts(p.per)[0]<=y).reduce((s,p)=>s+(+p.valor||0),0);return{d,a,c,g:metaOf(d)}}).filter(x=>x.a||x.c);
      if(!it.length)return"";const tA=it.reduce((s,x)=>s+x.a,0);
      return `<div class="pdest">${it.map(x=>`<button type="button" class="pdest-c" data-gogoal="1"><small>${esc(x.d)}</small><b>${eur(x.a)}</b><small>${x.g.objetivo?`objetivo ${eur(x.g.objetivo).replace(/,00(?=\s*€)/,"")}${x.g.prazo?" · "+MES3[perParts(x.g.prazo)[1]-1]+" "+perParts(x.g.prazo)[0]:""}`:`acumulado ${eur(x.c).replace(/,00(?=\s*€)/,"")}`}</small>${x.g.objetivo?`<span class="gbar"><i style="width:${Math.min(100,x.c/x.g.objetivo*100).toFixed(0)}%"></i></span>`:""}</button>`).join("")}
        <div class="pdest-c tot"><small>Total poupado</small><b>${eur(tA)}</b><small>em ${y}</small></div></div>`})()}
  </div>`}

/* ---------- Anual: gráfico interativo (3 vistas, média, ano anterior, detalhe ao passar/tocar) ---------- */
let CH_TIPS=[],CH_GEOM={W:760,P:38,bw:60};
function anualChart(rows,y,catArr){
  const modo=UI.chModo||"gastos",med=UI.chMed!==false,cur=curPeriod();
  const prev=MESES.map((_,i)=>{const S=sums(perKey(y-1,i+1));return S.fixas+S.variaveis});const temAnt=prev.some(v=>v>0);const ant=temAnt&&UI.chAnt;
  const sm=window.innerWidth<700,W=sm?400:760,H=sm?210:150,P=sm?30:38,bw=(W-P-6)/12,base=H-22,top=8,hh=base-top;CH_GEOM={W,P,bw};
  const X=i=>P+i*bw+bw*.2,BW=bw*.6;
  let g="",lg="";const grid=(mx,mn=0)=>{let o="";for(let i=0;i<=4;i++){const v=mn+(mx-mn)*i/4,yy=base-hh*(v-mn)/(mx-mn);o+=`<line x1="${P}" x2="${W-6}" y1="${yy}" y2="${yy}" stroke="currentColor" stroke-opacity="${Math.abs(v)<1e-9?.25:.08}"/><text x="${P-6}" y="${yy+3.5}" font-size="10" text-anchor="end" fill="currentColor" fill-opacity=".5">${Math.round(v)}</text>`}return o};
  const bar=(x,y0,y1,fill,op=1,round=true)=>{const t=Math.min(y0,y1),h=Math.abs(y1-y0);if(h<.5)return"";const r=round?Math.min(3,h):0;
    return y1<y0?`<path d="M${x},${y0}V${t+r}q0,-${r} ${r},-${r}H${x+BW-r}q${r},0 ${r},${r}V${y0}Z" fill="${fill}" fill-opacity="${op}"/>`:`<path d="M${x},${y0}V${y1-r}q0,${r} ${r},${r}H${x+BW-r}q${r},0 ${r},-${r}V${y0}Z" fill="${fill}" fill-opacity="${op}"/>`};
  const tops=catArr.slice(0,4).map(([n])=>n);
  const catM=rows.map(r=>{const o={};movsP(r.k).forEach(m=>{const c=m.cat||"Sem categoria",k=tops.includes(c)?c:"Outros";o[k]=(o[k]||0)+gasto(m)});return o});
  const catCor=n=>n==="Outros"?"var(--muted)":`hsl(${catHue(n)??220} 62% ${catL(catHue(n))}%)`;
  if(modo==="saldo"){
    const sv=rows.map(r=>r.has?r.S.plafondBase:0),mx=Math.max(1,...sv.map(Math.abs))*1.1,mid=top+hh/2,yy=v=>mid-(hh/2)*(v/mx);
    for(const k of [-1,-.5,0,.5,1]){const v=mx*k;g+=`<line x1="${P}" x2="${W-6}" y1="${yy(v)}" y2="${yy(v)}" stroke="currentColor" stroke-opacity="${k?.08:.3}"/><text x="${P-6}" y="${yy(v)+3.5}" font-size="10" text-anchor="end" fill="currentColor" fill-opacity=".5">${Math.round(v)}</text>`}
    rows.forEach((r,i)=>{const v=sv[i];if(!r.has)return;g+=bar(X(i),mid,yy(v),v>=0?"var(--blue)":"var(--red)");g+=`<text x="${X(i)+BW/2}" y="${v>=0?yy(v)-3:yy(v)+10}" font-size="9.5" text-anchor="middle" fill="currentColor" fill-opacity=".65">${Math.round(v)}</text>`});
    lg=`<span style="--c:var(--blue)">Sobrou</span><span style="--c:var(--red)">Faltou</span>`;
  }else if(modo==="cats"){
    const tot=catM.map(o=>Object.values(o).reduce((a,b)=>a+b,0)),mx=Math.max(1,...tot)*1.06,yy=v=>base-hh*v/mx;g+=grid(mx);
    const ord=[...tops,"Outros"];
    rows.forEach((r,i)=>{let acc=0;const seg=ord.filter(n=>catM[i][n]>0);seg.forEach((n,j)=>{const v=catM[i][n],y0=yy(acc)-(acc?1:0),y1=yy(acc+v)+(j<seg.length-1?1:0);acc+=v;g+=bar(X(i),y0,y1,catCor(n),1,j===seg.length-1)})});
    lg=ord.map(n=>`<span style="--c:${catCor(n)}">${esc(n)}</span>`).join("");
  }else{
    const mx=Math.max(1,...rows.map(r=>Math.max(r.S.fixas+r.S.variaveis,r.S.rend)),...(ant?prev:[]))*1.06,yy=v=>base-hh*v/mx;g+=grid(mx);
    rows.forEach((r,i)=>{const yf=yy(r.S.fixas),yv=yy(r.S.fixas+r.S.variaveis);g+=bar(X(i),base,yf+(r.S.variaveis?1:0),"var(--accent)",1,!r.S.variaveis);g+=bar(X(i),yf-1,yv,"var(--accent)",.45);
      if(r.S.rend)g+=`<line x1="${X(i)-3}" x2="${X(i)+BW+3}" y1="${yy(r.S.rend)}" y2="${yy(r.S.rend)}" stroke="var(--green)" stroke-width="2.5" stroke-linecap="round"/>`;
      if(ant&&prev[i])g+=`<circle cx="${X(i)+BW/2}" cy="${yy(prev[i])}" r="3.5" fill="var(--panel)" stroke="var(--ink)" stroke-width="1.5"/>`});
    const com=rows.filter(r=>r.S.fixas+r.S.variaveis>0);if(med&&com.length){const a=com.reduce((t,r)=>t+r.S.fixas+r.S.variaveis,0)/com.length;
      g+=`<line x1="${P}" x2="${W-6}" y1="${yy(a)}" y2="${yy(a)}" stroke="currentColor" stroke-opacity=".55" stroke-dasharray="4 4"/><text x="${W-8}" y="${yy(a)-4}" font-size="10" text-anchor="end" fill="currentColor" fill-opacity=".7">média ${Math.round(a)} €</text>`}
    lg=`<span style="--c:var(--accent)">Fixas</span><span style="--c:color-mix(in srgb,var(--accent) 45%,transparent)">Variáveis</span><span style="--c:var(--green)">Rendimento</span>${ant?`<span class="ring">${y-1}</span>`:""}`;
  }
  rows.forEach((r,i)=>{g+=`<text x="${X(i)+BW/2}" y="${H-6}" font-size="11" text-anchor="middle" fill="currentColor" fill-opacity="${r.k===cur?1:.6}" font-weight="${r.k===cur?700:400}">${MES3[i]}</text><rect class="ch-hit" data-i="${i}" x="${P+i*bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>`});
  CH_TIPS=rows.map((r,i)=>{const S=r.S;let it;
    if(modo==="cats")it=[...tops,"Outros"].filter(n=>catM[i][n]>0).map(n=>[n,catM[i][n]]);
    else it=[["Rendimento",S.rend+S.rec],["Fixas",S.fixas],["Variáveis",S.variaveis],["Poupança",S.poup],["Sobrou",S.plafondBase]];
    if(ant&&modo==="gastos"&&prev[i])it.push([`Gastos em ${y-1}`,prev[i]]);
    return `<b>${MESES[i]} ${y}</b>${it.map(([n,v])=>`<div><span>${esc(n)}</span><span class="${n==="Sobrou"&&v<0?"neg":""}">${eur(v)}</span></div>`).join("")}<small>${matchMedia("(hover:hover)").matches?"Clica":"Toca outra vez"} para abrir o mês</small>`});
  return `<div class="panel" style="margin-bottom:16px"><h2><span>Por mês</span><span class="seg ch-seg">${[["gastos","Gastos"],["saldo","Saldo"],["cats","Categorias"]].map(([k,n])=>`<button type="button" data-act="chmodo" data-m="${k}" class="${modo===k?"on":""}">${n}</button>`).join("")}</span></h2>
    <div class="chart ch-wrap"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Gráfico por mês de ${y}">${g}</svg><div class="ch-tip" id="chTip"></div></div>
    <div class="legend">${lg}<span class="ch-tg">${modo==="gastos"?`<button type="button" data-act="chmed" class="${med?"on":""}">Média</button>${temAnt?`<button type="button" data-act="chant" class="${ant?"on":""}">${y-1}</button>`:""}`:""}</span></div></div>`}
function chTip(i){const t=$("#chTip"),sv=$(".ch-wrap svg");if(!t||!sv)return;UI.chSel=i;if(i==null){t.style.display="none";sv.querySelectorAll(".ch-hit").forEach(h=>h.classList.remove("on"));return}
  t.innerHTML=CH_TIPS[i];t.style.display="block";const bw=sv.getBoundingClientRect(),wr=t.parentElement.getBoundingClientRect(),sc=bw.width/CH_GEOM.W,cx=(CH_GEOM.P+(i+.5)*CH_GEOM.bw)*sc+(bw.left-wr.left);
  const pw=t.parentElement.clientWidth,cxp=cx*pw/(wr.width||pw); /* proporção: funciona também com zoom nos ecrãs grandes */
  t.style.left=Math.max(4,Math.min(cxp-t.offsetWidth/2,pw-t.offsetWidth-4))+"px";sv.querySelectorAll(".ch-hit").forEach(h=>h.classList.toggle("on",+h.dataset.i===i))}
/* ---------- Movimentos ---------- */
const SIT=[["pago","Pago"],["pend","Pendente"],["paus","Pausado"],["rec","Recebido"],["sem","Sem valor"]];
function filtroAtivo(f){const out=[];
  f.anos.forEach(v=>out.push(["anos",v,String(v)]));f.meses.forEach(v=>out.push(["meses",v,MESES[v-1]]));
  if(f.tipo)out.push(["tipo",f.tipo,f.tipo==="Fixa"?"Fixas":"Variáveis"]);f.cats.forEach(v=>out.push(["cats",v,v]));
  f.sit.forEach(v=>out.push(["sit",v,SIT.find(x=>x[0]===v)[1]]));if(f.dir)out.push(["dir",f.dir,f.dir==="g"?"Só gastos":"Só recebidos"]);
  if(f.min!=="")out.push(["min",f.min,"≥ "+eur(+f.min)]);if(f.max!=="")out.push(["max",f.max,"≤ "+eur(+f.max)]);if(f.prest)out.push(["prest",1,"Prestações"]);return out}
function passa(m,f){if(f.conta&&(f.conta===GER?!!m.banco:m.banco!==f.conta))return false;const p=periodOf(m);const [y,mm]=p?perParts(p):[null,null];
  if(f.anos.length&&!f.anos.includes(y))return false;if(f.meses.length&&!f.meses.includes(mm))return false;
  if(f.tipo&&m.tipo!==f.tipo)return false;if(f.cats.length&&!f.cats.includes(m.cat))return false;
  if(f.sit.length&&!f.sit.includes(status(m).k))return false;
  if(f.dir==="g"&&!(m.valor>0))return false;if(f.dir==="r"&&!(m.valor<0))return false;
  const a=Math.abs(+m.valor||0);if(f.min!==""&&a<+f.min)return false;if(f.max!==""&&a>+f.max)return false;
  if(f.prest&&!m.prest)return false;
  if(f.q){const q=N0(f.q);if(!N0(m.desc).includes(q)&&!N0(m.cat).includes(q)&&!N0(m.nota).includes(q))return false}return true}
const N0=s=>String(s||"").normalize("NFKD").replace(/[̀-ͯ]/g,"").toLowerCase();
/* ---------- Transferências por pessoa (só PC) ---------- */
const BAL_CATS=["Transferências","Entradas"]; // categorias que contam para o balanço (deves / devem-te)
const TFI_RE=/^\s*tfi\b[\s:.-]*/i;
const rawOf=m=>{const n=String(m.nota||"");return n.startsWith("Extrato: ")?n.slice(9):""};
// só contam as transferências do banco com o código TFI (na descrição ou no texto original do extrato)
function isTransf(m){return !!m.pessoa||TFI_RE.test(m.desc||"")||TFI_RE.test(rawOf(m))}
function pessoaAuto(m){if(!m)return"";
  let p=TFI_RE.test(m.desc||"")?m.desc.replace(TFI_RE,""):TFI_RE.test(rawOf(m))?rawOf(m).replace(TFI_RE,""):(m.desc||"");
  p=p.replace(/\s+/g," ").trim();if(!p)return"Sem nome";
  if(p===p.toUpperCase())p=p.toLowerCase().replace(/(^|\s)(\p{L})/gu,(x,a,c)=>a+c.toUpperCase());
  return p.charAt(0).toUpperCase()+p.slice(1)}
const pKey=n=>N0(n).replace(/[^a-z0-9 ]/g,"").trim();
function transfMovs(){const nomes={};const out=[];
  for(const m of DB.movimentos){if(typeof m.valor!=="number"||m.pausado||!isTransf(m))continue;
    const raw=m.pessoa||pessoaAuto(m);const k=pKey(raw);if(!nomes[k])nomes[k]=raw;out.push({m,p:nomes[k],k})}
  return out}
/* fotos das pessoas das transferências (DB.config.fotos {chave da pessoa: data URL}), nos dados encriptados */
const fotoDe=k=>((DB.config&&DB.config.fotos)||{})[k]||"";
function pAv(k,p,h){const f=fotoDe(k);return f?`<span class="trf-av foto"><img src="${f}" alt=""></span>`:`<span class="trf-av" style="--h:${h}">${esc((p||"?").charAt(0))}</span>`}
function fotoLer(file){return new Promise((ok,ko)=>{if(!file||!/^image\//.test(file.type))return ko(new Error("Escolhe uma fotografia"));
  const fr=new FileReader();fr.onerror=()=>ko(new Error("Não deu para ler a fotografia"));fr.onload=()=>{const im=new Image();
  im.onerror=()=>ko(new Error(/hei[cf]/i.test(file.type+file.name)?"Fotos HEIC do iPhone não abrem aqui: usa um print ou converte para JPEG":"Formato de imagem não suportado"));
  im.onload=()=>{const S=128,c=document.createElement("canvas");c.width=c.height=S;const x=c.getContext("2d"),w=im.naturalWidth||im.width,h=im.naturalHeight||im.height,l=Math.min(w,h);
    x.imageSmoothingQuality="high";x.drawImage(im,(w-l)/2,Math.max(0,(h-l)/2-(h>w?(h-l)*.15:0)),l,l,0,0,S,S);
    let u=c.toDataURL("image/webp",.82);if(!/^data:image\/webp/.test(u))u=c.toDataURL("image/jpeg",.85);ok(u)};im.src=fr.result};fr.readAsDataURL(file)})}
/* fotografia original reduzida (máx. 640 px) para poder voltar a ajustar */
function fotoOrig(file){return new Promise((ok,ko)=>{if(!file||!/^image\//.test(file.type))return ko(new Error("Escolhe uma fotografia"));
  const fr=new FileReader();fr.onerror=()=>ko(new Error("Não deu para ler a fotografia"));fr.onload=()=>{const im=new Image();
  im.onerror=()=>ko(new Error(/hei[cf]/i.test(file.type+file.name)?"Fotos HEIC do iPhone não abrem aqui: usa um print ou converte para JPEG":"Formato de imagem não suportado"));
  im.onload=()=>{const w=im.naturalWidth||im.width,h=im.naturalHeight||im.height,k=Math.min(1,640/Math.max(w,h)),c=document.createElement("canvas");c.width=Math.round(w*k);c.height=Math.round(h*k);
    const x=c.getContext("2d");x.imageSmoothingQuality="high";x.drawImage(im,0,0,c.width,c.height);let u=c.toDataURL("image/webp",.8);if(!/^data:image\/webp/.test(u))u=c.toDataURL("image/jpeg",.82);ok(u)};im.src=fr.result};fr.readAsDataURL(file)})}
/* janela para adaptar a fotografia: arrastar para mover, barra/roda/dois dedos para aproximar; devolve o recorte (160 px) */
function fotoAjustar(src,nome,ini){return new Promise(res=>{editing={crop:1};const V=Math.min(260,window.innerWidth-80);
  $("#modal").innerHTML=`<header>Adaptar a fotografia${nome?" · "+esc(nome):""}<button class="iconbtn x" data-act="close">✕</button></header>
  <div class="body crop-b"><div class="crop-v" id="cropV" style="width:${V}px;height:${V}px"><img id="cropImg" alt="" draggable="false"></div>
  <div class="crop-z"><span>−</span><input type="range" id="cropZ" min="1" max="4" step="0.01" value="1" aria-label="Aproximar"><span>+</span></div>
  <div class="muted" style="font-size:12px;text-align:center">Arrasta a fotografia para a centrar e usa a barra (ou dois dedos) para aproximar.</div></div>
  <div class="actions"><button class="btn" id="cropCanc">Cancelar</button><button class="btn primary" id="cropOk">Guardar</button></div>`;
  $("#modalBg").classList.add("open");const img=$("#cropImg"),vp=$("#cropV"),zr=$("#cropZ");let W=1,H=1,s0=1,z=1,x=0,y=0;
  const lim=()=>{const sw=W*s0*z,sh=H*s0*z;x=Math.min(0,Math.max(V-sw,x));y=Math.min(0,Math.max(V-sh,y))};
  const pinta=()=>{lim();img.style.width=W*s0*z+"px";img.style.height=H*s0*z+"px";img.style.transform=`translate(${x}px,${y}px)`};
  const zoomA=(nz,cx=V/2,cy=V/2)=>{nz=Math.min(4,Math.max(1,nz));const k=nz/z;x=cx-(cx-x)*k;y=cy-(cy-y)*k;z=nz;zr.value=z;pinta()};
  img.onload=()=>{W=img.naturalWidth;H=img.naturalHeight;s0=V/Math.min(W,H);
    if(ini&&ini.z){z=ini.z;x=ini.x*V;y=ini.y*V}else{x=(V-W*s0)/2;y=(V-H*s0)/2;if(H>W)y=Math.min(0,y+(H*s0-V)*.15)}zr.value=z;pinta()};img.src=src;
  const pts=new Map();let d0=0,z0=1;
  vp.addEventListener("pointerdown",e=>{vp.setPointerCapture(e.pointerId);pts.set(e.pointerId,{x:e.clientX,y:e.clientY});if(pts.size===2){const [a,b]=[...pts.values()];d0=Math.hypot(a.x-b.x,a.y-b.y);z0=z}});
  vp.addEventListener("pointermove",e=>{const p=pts.get(e.pointerId);if(!p)return;
    if(pts.size===1){x+=e.clientX-p.x;y+=e.clientY-p.y;p.x=e.clientX;p.y=e.clientY;pinta()}
    else{p.x=e.clientX;p.y=e.clientY;const [a,b]=[...pts.values()],r=vp.getBoundingClientRect();zoomA(z0*Math.hypot(a.x-b.x,a.y-b.y)/(d0||1),(a.x+b.x)/2-r.left,(a.y+b.y)/2-r.top)}});
  const fim=e=>{pts.delete(e.pointerId)};vp.addEventListener("pointerup",fim);vp.addEventListener("pointercancel",fim);
  vp.addEventListener("wheel",e=>{e.preventDefault();const r=vp.getBoundingClientRect();zoomA(z*(e.deltaY<0?1.1:1/1.1),e.clientX-r.left,e.clientY-r.top)},{passive:false});
  zr.addEventListener("input",()=>zoomA(+zr.value));
  $("#cropCanc").onclick=()=>{closeModal();res(null)};
  $("#cropOk").onclick=()=>{const S=160,c=document.createElement("canvas");c.width=c.height=S;const cx=c.getContext("2d"),k=s0*z;cx.imageSmoothingQuality="high";
    cx.drawImage(img,-x/k,-y/k,V/k,V/k,0,0,S,S);let u=c.toDataURL("image/webp",.85);if(!/^data:image\/webp/.test(u))u=c.toDataURL("image/jpeg",.88);
    closeModal();res({img:u,aj:{z,x:x/V,y:y/V}})}})}
async function fotoEscolher(k,nome,file){try{const o=file?await fotoOrig(file):((DB.config.fotosOrig||{})[k]||"");if(!o)return;
  const r=await fotoAjustar(o,nome,file?null:(DB.config.fotosAj||{})[k]);if(!r)return;
  DB.config.fotos={...(DB.config.fotos||{}),[k]:r.img};DB.config.fotosOrig={...(DB.config.fotosOrig||{}),[k]:o};DB.config.fotosAj={...(DB.config.fotosAj||{}),[k]:r.aj};changed();toast("Fotografia guardada")}catch(err){toast(err.message)}}
function vTransf(){
  const f=UI.trf||(UI.trf={ano:perParts(curPeriod())[0],dir:"",q:"",sel:null});
  const ys=yearsAvail();
  let all=transfMovs().filter(t=>{const p=periodOf(t.m);if(t.m.cat==="Apostas")return false;return f.ano==="todos"||(p&&perParts(p)[0]===+f.ano)});
  if(f.dir)all=all.filter(t=>f.dir==="env"?t.m.valor>0:t.m.valor<0);
  if(f.q){const q=N0(f.q);all=all.filter(t=>N0(t.p).includes(q)||N0(t.m.desc).includes(q))}
  const g={};for(const t of all){const x=g[t.k]||(g[t.k]={k:t.k,p:t.p,env:0,rec:0,envA:0,recA:0,envT:0,recT:0,nT:0,n:0,last:"",items:[]});
    const ap=t.m.cat==="Apostas",tr=BAL_CATS.includes(t.m.cat);if(tr)x.nT++;
    if(t.m.valor>0){x.env+=t.m.valor;if(ap)x.envA+=t.m.valor;if(tr)x.envT+=t.m.valor}else{x.rec+=-t.m.valor;if(ap)x.recA+=-t.m.valor;if(tr)x.recT+=-t.m.valor}x.n++;if((t.m.data||"")>x.last)x.last=t.m.data||"";x.items.push(t.m)}
  const arr=Object.values(g).sort((a,b)=>(b.env+b.rec)-(a.env+a.rec));
  arr.forEach(x=>{x.bal=Math.round((x.recT-x.envT)*100)/100;x.apo=Math.round((x.recA-x.envA)*100)/100;x.temA=x.envA>0||x.recA>0;x.temT=x.nT>0;x.fora=x.items.filter(m=>!BAL_CATS.includes(m.cat)&&m.cat!=="Apostas").length});
  const T={env:arr.reduce((s,x)=>s+x.env,0),rec:arr.reduce((s,x)=>s+x.rec,0),deves:arr.reduce((s,x)=>s+Math.max(0,x.bal),0),devem:arr.reduce((s,x)=>s+Math.max(0,-x.bal),0),apo:arr.reduce((s,x)=>s+x.apo,0),temA:arr.some(x=>x.temA)};
  // balanço: só a categoria Transferências conta (recebeste mais do que enviaste = estás a dever); apostas = ganho/perda
  const nDev=arr.filter(x=>x.bal>0.004).length,nDevem=arr.filter(x=>x.bal<-0.004).length,nApo=arr.filter(x=>x.temA).length;
  const lst=arr.filter(x=>f.bal==="deves"?x.bal>0.004:f.bal==="devem"?x.bal<-0.004:true);
  if(!lst.some(x=>x.k===f.sel))f.sel=lst[0]?lst[0].k:null;
  const hue=k=>{let h=0;for(const ch of k)h=(h*31+ch.charCodeAt(0))%360;return h};
  const pill=x=>{const out=[];if(x.temT)out.push(x.bal>0.004?`<span class="tp-p owe">Deves ${eur(x.bal)}</span>`:x.bal<-0.004?`<span class="tp-p owed">Devem-te ${eur(-x.bal)}</span>`:`<span class="tp-p ok">Acertado ✓</span>`);
    if(x.temA)out.push(`<span class="tp-p ${x.apo>=0?"owed":"owe"}">${ico("dice")} ${x.apo>=0?"+ ":"− "}${eur(Math.abs(x.apo))}</span>`);
    if(!out.length)out.push(`<span class="tp-p ok" title="Só os movimentos com as categorias Transferências ou Entradas contam para o balanço">fora do balanço</span>`);return out.join("")};
  const balTxt=x=>x.temT?(x.bal>0.004?`<span class="owe">Deves ${eur(x.bal)}</span>`:x.bal<-0.004?`<span class="owed">Devem-te ${eur(-x.bal)}</span>`:`<span class="muted">Acertado ✓</span>`):`<span class="muted">—</span>`;
  const UP='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg>',DN='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5.5 12.5L12 19l6.5-6.5"/></svg>';
  const sel=lst.find(x=>x.k===f.sel);
  const det=sel?(()=>{const asc=sel.items.slice().sort((a,b)=>(a.data||"").localeCompare(b.data||"")||String(a.id).localeCompare(String(b.id)));
    let b=0;const run={};asc.forEach(m=>{if(BAL_CATS.includes(m.cat)){b=Math.round((b-m.valor)*100)/100}run[m.id]=BAL_CATS.includes(m.cat)?b:null});
    const its=asc.slice().reverse();
    const yv=f.ano==="todos"?null:+f.ano;
    const mm=yv?MES3.map((n,i)=>{const k=perKey(yv,i+1);const v=its.filter(m=>periodOf(m)===k);return{n,e:v.reduce((s,m)=>s+(m.valor>0?m.valor:0),0),r:v.reduce((s,m)=>s+(m.valor<0?-m.valor:0),0)}}):null;
    const mx=mm?Math.max(1,...mm.map(x=>Math.max(x.e,x.r))):1;
    const grp=[];its.forEach(m=>{const d=m.data||"";const k=d.slice(0,7);const g=grp[grp.length-1];if(g&&g.k===k)g.it.push(m);else grp.push({k,it:[m]})});
    const runTxt=v=>v==null?"":v>0.004?`deves ${eur(v)}`:v<-0.004?`devem-te ${eur(-v)}`:"acertado";
    return `<div class="panel trf-det"><h2><button type="button" class="tp-fotob" data-act="fotomenu" data-k="${esc(sel.k)}" data-n="${esc(sel.p)}" data-h="${hue(sel.k)}" title="Fotografia">${pAv(sel.k,sel.p,hue(sel.k))}<span class="tp-cam">${ico("edit")}</span></button>${esc(sel.p)}<span class="count">${sel.n} ${sel.n===1?"transferência":"transferências"}</span></h2>
      <div class="tp-stats"><div><span>Enviaste</span><b>${eur(sel.env)}</b></div><div><span>Recebeste</span><b style="color:var(--green)">${eur(sel.rec)}</b></div>${sel.temT?`<div><span>Balanço</span><b>${balTxt(sel)}</b></div>`:""}${sel.temA?`<div><span>${ico("dice")} Apostas</span><b class="${sel.apo>=0?"owed":"owe"}">${sel.apo>=0?"ganho ":"perda "}${eur(Math.abs(sel.apo))}</b></div>`:""}</div>
      ${mm?`<div class="trf-mes">${mm.map(x=>`<div title="${x.n}: enviado ${eur(x.e)} · recebido ${eur(x.r)}"><div class="bars"><i class="e" style="height:${(x.e/mx*100).toFixed(1)}%"></i><i class="r" style="height:${(x.r/mx*100).toFixed(1)}%"></i></div><span>${x.n}</span></div>`).join("")}</div>
        <div class="trf-leg"><span><i class="e"></i>Enviado</span><span><i class="r"></i>Recebido</span></div>`:""}
      ${sel.fora?`<div class="trf-note">${sel.fora} ${sel.fora===1?"movimento não está":"movimentos não estão"} em Transferências ou Entradas e não ${sel.fora===1?"conta":"contam"} para o balanço. <button class="btn small" data-act="trfcat" data-k="${esc(sel.k)}">Passar para Transferências</button></div>`:""}
      <div class="tp-its">${grp.map(g=>`<div class="tp-mh">${g.k?MESES[+g.k.slice(5,7)-1]+" "+g.k.slice(0,4):"Sem data"}</div>${g.it.map(m=>{const out=m.valor>0;return `<div class="tp-it" data-edit="${m.id}"><span class="tp-ar ${out?"o":"i"}">${out?UP:DN}</span>
        <div class="tp-d"><b>${m.data?fmtDs(m.data):"sem data"}</b><small>${out?"enviaste":"recebeste"}${m.cat&&!BAL_CATS.includes(m.cat)?" · "+esc(m.cat):""}</small></div>
        <div class="tp-v">${run[m.id]!=null?`<small title="Balanço com esta pessoa depois desta transferência">${runTxt(run[m.id])}</small>`:""}<b class="${out?"":"in"}">${out?"− ":"+ "}${eur(Math.abs(m.valor))}</b></div></div>`}).join("")}`).join("")}</div></div>`})():`<div class="panel"><div class="empty">Sem transferências TFI com estes filtros. Aparecem aqui os movimentos importados do extrato que começam por “TFI”.</div></div>`;
  const QB=[["","Todas",arr.length],["deves","Deves",nDev],["devem","Devem-te",nDevem]];
  const pc=(a,b)=>a+b>0?(a/(a+b)*100).toFixed(1):50,liq=Math.round((T.deves-T.devem)*100)/100;
  const head=`<div class="tp-top"><div><h1>Transferências</h1><div class="sub">As transferências TFI do extrato, por pessoa.</div></div>
  <div class="toolbar"><select id="trAnoSel"><option value="todos" ${f.ano==="todos"?"selected":""}>Todos os anos</option>${ys.map(a=>`<option ${a===+f.ano?"selected":""}>${a}</option>`).join("")}</select>
    <div class="seg" id="trDir"><button data-d="" class="${!f.dir?"on":""}">Todas</button><button data-d="env" class="${f.dir==="env"?"on":""}">Enviadas</button><button data-d="rec" class="${f.dir==="rec"?"on":""}">Recebidas</button></div>
    <input type="search" id="trQ" placeholder="Procurar pessoa…" value="${esc(f.q)}"></div></div>
  `;
  const heroT=`<div class="tp-hero">
    <div class="tp-hb ${liq>0.004?"owe":liq<-0.004?"owed":""}"><span>${liq>0.004?"No total, deves":liq<-0.004?"No total, devem-te":"Contas acertadas"}</span><b>${liq?eur(Math.abs(liq)):"✓"}</b><small>${arr.length} ${arr.length===1?"pessoa":"pessoas"} · ${all.length} transferências</small></div>
    <div class="tp-bars">
      <div class="tp-bl"><div class="tp-lv"><span>Estás a dever <b class="owe">${eur(T.deves)}</b></span><span>Devem-te <b class="owed">${eur(T.devem)}</b></span></div><div class="tp-bar"><i class="owe" style="width:${pc(T.deves,T.devem)}%"></i><i class="owed"></i></div></div>
      <div class="tp-bl"><div class="tp-lv"><span>Enviado <b>${eur(T.env)}</b></span><span>Recebido <b class="owed">${eur(T.rec)}</b></span></div><div class="tp-bar"><i class="env" style="width:${pc(T.env,T.rec)}%"></i><i class="rec"></i></div></div>
    </div></div>`;
  return head+`<div class="trf-wrap"><div class="panel tp-l">${heroT}<div class="qf tp-qf">${QB.map(([k,t,n])=>`<button type="button" data-act="trbal" data-b="${k}" class="${(f.bal||"")===k?"on":""}">${t} <small>${n}</small></button>`).join("")}</div>
    <div class="tp-list">${lst.map(x=>`<button type="button" class="tp-r ${x.k===f.sel?"on":""}" data-trsel="${esc(x.k)}">${pAv(x.k,x.p,hue(x.k))}
      <span class="tp-n"><b>${esc(x.p)}</b><small>${x.n} ${x.n===1?"transferência":"transferências"}${x.last?" · última "+fmtDs(x.last):""}</small></span><span class="tp-ps">${pill(x)}</span></button>`).join("")||`<div class="empty">Ninguém com estes filtros.</div>`}</div></div>${det}</div><input type="file" id="fotoF" accept="image/*" hidden>`}

function altTxt(u){if(!u)return"sem registo de alteração";const d=new Date(u);return "alterado a "+d.toLocaleDateString("pt-PT",{day:"2-digit",month:"2-digit"})+" às "+d.toLocaleTimeString("pt-PT",{hour:"2-digit",minute:"2-digit"})}
function depPassa(p,f){if(f.conta&&f.conta!==GER)return false;const [y,mm]=perParts(p.per);
  if(f.anos.length&&!f.anos.includes(y))return false;if(f.meses.length&&!f.meses.includes(mm))return false;
  if(f.tipo||f.cats.length||f.sit.length||f.dir||f.prest)return false;
  const a=Math.abs(+p.valor||0);if(f.min!==""&&a<+f.min)return false;if(f.max!==""&&a>+f.max)return false;
  if(f.q){const q=N0(f.q);if(!N0(depDesc(p)).includes(q)&&!N0("poupança").includes(q))return false}return true}
// rendimento (Plano) dos meses abrangidos: só quando o filtro é por ano/mês/pesquisa vazia; sem ano/mês escolhido, só até ao mês atual
function rendFiltrado(f){if(f.conta&&f.conta!==GER)return null;if(f.q||f.tipo||f.cats.length||f.sit.length||f.dir||f.prest||f.min!==""||f.max!=="")return null;
  const cur=curPeriod(),livre=!f.anos.length&&!f.meses.length;
  return DB.plano.filter(p=>{const [y,m]=perParts(p.per);return (!f.anos.length||f.anos.includes(y))&&(!f.meses.length||f.meses.includes(m))&&(!livre||p.per<=cur)})
    .reduce((t,p)=>t+rendOf(p.per),0)}
function trfsFiltrados(){const f=UI.filtro;if(f.tipo||f.cats.length||f.sit.length||f.prest)return[];
  return (DB.config.bancosTrf||[]).map(t=>trfVirt(t,f.conta||"")).filter(x=>{if(!x)return false;const p=periodOfDate(parseISO(x.data)),[y,mm]=perParts(p);
    if(f.anos.length&&!f.anos.includes(y))return false;if(f.meses.length&&!f.meses.includes(mm))return false;
    if(f.dir==="g"&&x.lado!=="out")return false;if(f.dir==="r"&&x.lado!=="in")return false;
    const a=Math.abs(x.valor);if(f.min!==""&&a<+f.min)return false;if(f.max!==""&&a>+f.max)return false;
    if(f.q&&!N0(x.desc+" transferência").includes(N0(f.q)))return false;return true})}
function trfLinha(x,comData){const meta=[comData?fmtDs(x.data):"","entre contas"].filter(Boolean).join(" · ");if(window.innerWidth<=700)return trfRowHTML(x,meta);
  return `<div class="mrow trfv" data-gotrf="${esc(x.outra)}" title="Abrir a conta ${esc(trfNome(x.outra))}"><div class="av ci" style="--ch:${x.lado==="in"?145:x.lado==="out"?222:262};--cl:48%">${ico("swap")}</div>
    <div class="mr-d"><div class="d">${esc(x.desc)}</div><div class="m">${meta}</div></div><span class="mr-s"></span><b class="mr-v ${x.lado==="in"?"in":x.lado==="neu"?"dep":""}">${x.lado==="in"?"+ "+eur(-x.valor):eur(x.valor)}</b></div>`}
function depsFiltrados(){const f=UI.filtro;return DB.poupancas.filter(p=>depPassa(p,f)).map(p=>({...p,dep:true,desc:depDesc(p),data:iso(periodRange(p.per)[0])}))}
function movsFiltrados(){const f=UI.filtro,ord=f.ord||"data";return DB.movimentos.filter(m=>passa(m,f)).sort(ord==="alt"?(a,b)=>(b.u||0)-(a.u||0):ord==="antigos"?(a,b)=>(a.data||"9999").localeCompare(b.data||"9999"):ord==="valor"?(a,b)=>Math.abs(+b.valor||0)-Math.abs(+a.valor||0):ord==="nome"?(a,b)=>N0(a.desc).localeCompare(N0(b.desc)):(a,b)=>(b.data||"0000").localeCompare(a.data||"0000"))}
const DIA3=["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"];
function diaTit(d){if(!d)return"Sem data";const t=today0(),x=parseISO(d),df=Math.round((x-t)/864e5);if(df===0)return"Hoje";if(df===-1)return"Ontem";if(df===1)return"Amanhã";return `${DIA3[x.getDay()]}, ${x.getDate()} ${MES3[x.getMonth()]}${x.getFullYear()!==t.getFullYear()?" "+x.getFullYear():""}`}
/* filtros rápidos (uma linha) */
const QF=[["","Todos"],["g","Gastos"],["r","Recebidos"],["pend","Por pagar"],["Fixa","Fixas"],["Variável","Variáveis"]];
function qfAtivo(f){const n=(f.dir?1:0)+(f.tipo?1:0)+(f.sit.length?1:0);if(!n)return"";if(n>1)return null;if(f.dir)return f.dir;if(f.tipo)return f.tipo;return f.sit.length===1&&f.sit[0]==="pend"?"pend":null}
/* linha de um movimento na lista dos Movimentos (PC: colunas; telemóvel: rowHTML) */
function movLinha(m,comData,ord){const p=periodOf(m),[y,mm]=p?perParts(p):[0,0];
  const ajus=p&&m.data&&periodOfDate(parseISO(m.data))!==p?`conta em ${MES3[mm-1]}`:"";
  const catDif=m.cat&&N0(m.cat)!==N0(m.desc)?m.cat:"";
  const meta=[comData?fmtDs(m.data):"",catDif?esc(catDif):"",m.tipo==="Fixa"?"fixa":"",ajus,ord==="alt"?altTxt(m.u):""].filter(Boolean).join(" · ");
  if(window.innerWidth<=700)return rowHTML(m,meta);
  const s=status(m);
  return `<div class="mrow ${m.pausado?"paus":""}" data-edit="${m.id}">${avMov(m)}
    <div class="mr-d"><div class="d">${esc(m.desc)}${m.banco?` <span class="bkbadge">${ico("bank")} ${esc(bancoNome(m.banco))}</span>`:""}${m.prest?` <span class="pbadge">${ico("card")} ${m.prest.n}/${m.prest.total}</span>`:""}</div>${meta?`<div class="m">${meta}</div>`:""}</div>
    <span class="mr-s" title="${s.txt}">${stIcon(s)}</span>
    <b class="mr-v ${m.valor<0?"in":""}">${m.valor==null?"—":m.valor<0?"+ "+eur(-m.valor):eur(m.valor)}</b></div>`}
function depLinha(x,comData){const meta=[comData?fmtDs(x.data):"","conta "+esc(x.destino)].filter(Boolean).join(" · ");
  if(window.innerWidth<=700)return depRowHTML(x,meta);
  return `<div class="mrow dep" data-godep="${esc(x.destino)}" title="Abrir a conta ${esc(x.destino)}"><div class="av ci" style="--ch:222;--cl:50%">${ico("bank")}</div>
    <div class="mr-d"><div class="d">${esc(x.desc)}</div><div class="m">${meta}</div></div><span class="mr-s" title="Depositado"></span><b class="mr-v dep">${eur(+x.valor||0)}</b></div>`}
function vMovimentos(){
  const f=UI.filtro,ord=f.ord||"data";const movs=movsFiltrados(),trfs=trfsFiltrados(),deps=[...depsFiltrados(),...trfs];
  const tg=movs.reduce((s,m)=>s+gasto(m),0)+trfs.reduce((s,x)=>s+(x.lado==="out"?x.valor:0),0),tr=movs.reduce((s,m)=>s+recebido(m),0)+trfs.reduce((s,x)=>s+(x.lado==="in"?-x.valor:0),0),td=deps.filter(x=>x.dep).reduce((s,p)=>s+(+p.valor||0),0);const rd=rendFiltrado(f);
  const arr=deps.length?[...movs,...deps].sort(ord==="alt"?(a,b)=>(b.u||0)-(a.u||0):ord==="antigos"?(a,b)=>(a.data||"9999").localeCompare(b.data||"9999"):ord==="valor"?(a,b)=>Math.abs(+b.valor||0)-Math.abs(+a.valor||0):ord==="nome"?(a,b)=>N0(a.desc).localeCompare(N0(b.desc)):(a,b)=>(b.data||"0000").localeCompare(a.data||"0000")):movs;
  const lim=UI.movLim||(UI.movLim=60),vis=arr.slice(0,lim);
  const more=arr.length>lim?`<div class="empty"><button class="btn small" data-act="movmore">Mostrar mais (${Math.min(arr.length-lim,120)} de ${arr.length-lim})</button></div>`:"";
  // navegação por mês
  const um=f.anos.length===1&&f.meses.length===1,ua=f.anos.length===1&&!f.meses.length,nada=!f.anos.length&&!f.meses.length;
  const navTxt=um?`${MESES[f.meses[0]-1]} ${f.anos[0]}`:ua?`Ano ${f.anos[0]}`:nada?"Todos os movimentos":"Vários meses";
  const navSub=um?(()=>{const [a,b]=periodRange(perKey(f.anos[0],f.meses[0]));return `${fmtDs(iso(a))} a ${fmtDs(iso(b))}`})():"";
  const curK=curPeriod(),eMes=um&&perKey(f.anos[0],f.meses[0])===curK;
  // etiquetas: sem as que já estão na navegação e nos filtros rápidos
  const qa=qfAtivo(f);const act=filtroAtivo(f).filter(([k])=>!((um||ua)&&(k==="anos"||k==="meses"))&&!(qa&&(k==="dir"||k==="tipo"||k==="sit")));
  const nFilt=filtroAtivo(f).length;
  // gasto por categoria (top 5 + outras)
  const cg={};movs.forEach(m=>{const v=gasto(m);if(v)cg[m.cat||"Sem categoria"]=(cg[m.cat||"Sem categoria"]||0)+v});
  const ce=Object.entries(cg).sort((a,b)=>b[1]-a[1]),top=ce.slice(0,5),outras=ce.slice(5).reduce((t,x)=>t+x[1],0);
  const catH=c=>{const h=catHue(c);return h==null?"hsl(220 10% 60%)":`hsl(${h} 62% 52%)`};
  const barra=tg>0&&ce.length>1?`<div class="mcat"><div class="mcat-b">${top.map(([c,v])=>`<i style="width:${(v/tg*100).toFixed(2)}%;background:${catH(c)}" title="${esc(c)}: ${eur(v)}"></i>`).join("")}${outras?`<i style="width:${(outras/tg*100).toFixed(2)}%;background:var(--line)" title="Outras: ${eur(outras)}"></i>`:""}</div>
    <div class="mcat-l">${top.map(([c,v])=>`<button type="button" data-act="movcat" data-c="${esc(c)}" class="${f.cats.length===1&&f.cats[0]===c?"on":""}"><i style="background:${catH(c)}"></i>${esc(c)} <b>${eur(v).replace(/,00(?=\s*€)/,"")}</b></button>`).join("")}${outras?`<span class="muted"><i style="background:var(--line)"></i>Outras <b>${eur(outras).replace(/,00(?=\s*€)/,"")}</b></span>`:""}</div></div>`:"";
  const saldo=(rd||0)+tr-tg-td;
  // lista por dia (só nas ordens por data)
  const porDia=ord==="data"||ord==="antigos";
  let lista="";
  if(porDia){const g=[];for(const x of vis){const d=x.data||"";const last=g[g.length-1];if(last&&last.d===d)last.it.push(x);else g.push({d,it:[x]})}
    lista=g.map(({d,it})=>{const gs=it.reduce((t,x)=>t+(x.dep||x.lado==="neu"?0:gasto(x)),0),rs=it.reduce((t,x)=>t+(x.dep||x.lado==="neu"?0:recebido(x)),0);
      return `<div class="mday"><div class="mday-h"><span>${it.every(x=>x.dep)?"Depósitos do mês":diaTit(d)}</span><span class="mday-t">${rs?`<b class="in">+ ${eur(rs)}</b>`:""}${gs?`<b>− ${eur(gs)}</b>`:""}</span></div>${it.map(x=>x.dep?depLinha(x,false):x.trfv?trfLinha(x,false):movLinha(x,false,ord)).join("")}</div>`}).join("")}
  else lista=vis.map(x=>x.dep?depLinha(x,true):x.trfv?trfLinha(x,true):movLinha(x,true,ord)).join("");
  return `<h1>Movimentos</h1>
  <div class="mhead"><div class="mnav"><button class="iconbtn" data-act="movprev" aria-label="Anterior">‹</button><div class="mnav-t"><b>${navTxt}</b>${navSub?`<small>${navSub}</small>`:""}</div><button class="iconbtn" data-act="movnext" aria-label="Seguinte">›</button>
    ${eMes?`<button class="btn small" data-act="movall">Ver tudo</button>`:`<button class="btn small" data-act="movhoje">Este mês</button>`}</div>
  <div class="mtool">
    <input type="search" id="fq" placeholder="Pesquisar…" title="Pesquisa na descrição, categoria e notas" value="${esc(f.q)}">
    <button class="btn ${nFilt>(um?2:ua?1:0)?"primary":""}" data-act="openfilt">${FILT_ICON}<span class="hide-s"> Filtros</span>${nFilt>(um?2:ua?1:0)?` <b class="fcount">${nFilt-(um?2:ua?1:0)}</b>`:""}</button>
    <select id="ford" title="Ordenar"><option value="data" ${ord==="data"?"selected":""}>Mais recentes</option><option value="antigos" ${ord==="antigos"?"selected":""}>Mais antigos</option><option value="valor" ${ord==="valor"?"selected":""}>Maior valor</option><option value="nome" ${ord==="nome"?"selected":""}>Nome A–Z</option><option value="alt" ${ord==="alt"?"selected":""}>Alterados recentemente</option></select>
    <button class="btn small" data-act="expextrato" ${movs.length?"":"disabled"} title="Exporta para Excel só os movimentos que estão filtrados (sem os depósitos em contas)">${ico("export")}<span class="hide-s"> Exportar</span></button>
  </div></div>
  <div class="qf">${QF.map(([k,t])=>`<button type="button" data-act="qf" data-q="${k}" class="${qa===k?"on":""}">${t}</button>`).join("")}</div>
  ${(()=>{const usadas=new Set([...DB.movimentos.filter(m=>m.banco).map(m=>m.banco),...(DB.config.bancosTrf||[]).flatMap(t=>[t.de,t.para]).filter(x=>x&&x!==GER)]);const bs=(DB.config.bancos||[]).filter(b=>usadas.has(b.id)||f.conta===b.id);if(!bs.length&&!f.conta)return"";
    const op=[["","Todas as contas"],[GER,gerNome()],...bs.map(b=>[b.id,b.nome||"Sem nome"])];
    return `<div class="qf qf-c">${ico("bank")}${op.map(([k,t])=>`<button type="button" data-act="qconta" data-c="${esc(k)}" class="${(f.conta||"")===k?"on":""}">${esc(t)}</button>`).join("")}</div>`})()}
  ${act.length?`<div class="fchips">${act.map(([k,v,t])=>`<button class="fchip" data-rmf="${k}" data-rmv="${esc(String(v))}">${esc(t)} <span>✕</span></button>`).join("")}<button class="fchip clear" data-act="clearfilt">Limpar tudo</button></div>`:""}
  <div class="panel msum2">
    <div class="ms-c">${rd!=null?`<div><span>Rendimento</span><b style="color:var(--green)">${eur(rd)}</b></div>`:""}<div><span>Gasto</span><b>${eur(tg)}</b></div><div><span>Recebido</span><b style="color:var(--green)">${eur(tr)}</b></div>${deps.length?`<div><span>Depositado</span><b style="color:var(--blue)">${eur(td)}</b></div>`:""}<div class="ms-s" title="${rd!=null?"Rendimento + Recebido − Gasto − Depositado":"Recebido − Gasto − Depositado (sem rendimento, porque há filtros de categoria, tipo, situação, valor ou pesquisa)"}"><span>Saldo · ${f.conta?esc(f.conta===GER?gerNome():bancoNome(f.conta)):((DB.config.bancos||[]).length&&DB.movimentos.some(m=>m.banco)?"todas as contas":"")}${f.conta||((DB.config.bancos||[]).length&&DB.movimentos.some(m=>m.banco))?" · ":""}${arr.length} ${arr.length===1?"registo":"registos"}</span><b class="${saldo<0?"neg":""}">${eur(saldo)}</b></div></div>
    ${barra}</div>
  <div class="panel mlist">${porDia&&lista?`<div class="mdays">${lista}</div>`:lista||`<div class="empty">Nada encontrado.</div>`}${more}</div>`}

/* ---------- Plano ---------- */
/* ---------- Objetivos de poupança ---------- */
/* linha do objetivo de um destino na Poupança do Plano */
function goalLine(d){const r=goalInfo(d);const ed=`<button type="button" class="pg-e" data-act="goaledit" data-d="${esc(d)}">${r.obj||r.fim?"Editar objetivo":"+ Objetivo"}</button>`;
  if(!r.obj&&!r.fim)return `<div class="pg pg-0">${ed}</div>`;
  const est={ok:["pago","Atingido"],plan:["pago","No bom caminho"],short:["pend","Falta planear"],late:["sem","Prazo ultrapassado"],open:["paus","Sem data final"]}[r.estado]||["paus",""];
  return `<div class="pg"><div class="pg-t"><span>${r.obj?`<b>${eur(r.guardado)}</b> guardados de <b>${eur(r.obj)}</b> · ${Math.round(r.pct*100)}%`:`<b>${eur(r.guardado)}</b> guardados`}</span><span class="chip ${est[0]}">${est[1]}</span></div>
    ${r.obj?`<div class="gbar"><i class="plan" style="width:${(r.pctPlan*100).toFixed(1)}%"></i><i style="width:${(r.pct*100).toFixed(1)}%"></i></div>`:""}
    <div class="pg-m"><span>${r.fim?`${ico("calendar")} ${fimTxt(r)}`:""}${r.obj&&r.prazo&&r.falta>0?`${r.fim?" · ":""}guarda ≈ <b>${eur(r.porMes)}/mês</b>`:""}${r.obj&&!r.prazo&&r.falta>0?`faltam ${eur(r.falta)}`:""}${r.planeado>r.guardado?` · com o planeado: ${eur(r.planeado)}`:""}</span>${ed}</div></div>`}
function metaOf(d){return DB.config.metas[d]||{}}
function monthsBetween(a,b){const [y1,m1]=perParts(a),[y2,m2]=perParts(b);return (y2-y1)*12+(m2-m1)}
function goalInfo(d){
  const g=metaOf(d),cur=curPeriod();
  const all=DB.poupancas.filter(p=>p.destino===d);
  const guardado=all.filter(p=>p.per<=cur).reduce((s,p)=>s+(+p.valor||0),0);
  const planeado=all.reduce((s,p)=>s+(+p.valor||0),0);
  const r={d,g,guardado,planeado,obj:+g.objetivo||0,prazo:g.fim?periodOfDate(parseISO(g.fim)):(g.prazo||null),fim:g.fim||null};
  if(r.fim)r.dias=Math.round((parseISO(r.fim)-today0())/864e5);
  if(r.obj)r.pct=Math.min(1,guardado/r.obj),r.pctPlan=Math.min(1,planeado/r.obj);
  if(r.prazo){
    r.mesesRest=Math.max(0,monthsBetween(cur,r.prazo));
    r.atePrazo=all.filter(p=>p.per<=r.prazo).reduce((s,p)=>s+(+p.valor||0),0);
    if(r.obj){const falta=Math.max(0,r.obj-guardado);r.falta=falta;r.porMes=r.mesesRest>0?falta/r.mesesRest:falta;
      r.estado=guardado>=r.obj?"ok":r.atePrazo>=r.obj?"plan":r.prazo<cur?"late":"short"}
  }else if(r.obj){r.falta=Math.max(0,r.obj-guardado);r.estado=guardado>=r.obj?"ok":"open"}
  else r.estado="open";
  // média mensal dos últimos 6 meses com depósitos
  const meses=[...new Set(all.filter(p=>p.per<=cur).map(p=>p.per))].sort().slice(-6);
  r.media=meses.length?all.filter(p=>meses.includes(p.per)).reduce((s,p)=>s+(+p.valor||0),0)/meses.length:0;
  return r}
const TRASH='<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const fmtPer=k=>{const [y,m]=perParts(k);return `${MESES[m-1]} ${y}`};
function goalCard(i){
  const r=goalInfo(i);const chipTxt={ok:["pago","Objetivo atingido 🎉"],plan:["pago","No bom caminho"],short:["pend","Falta planear"],late:["sem","Prazo ultrapassado"],open:["paus","Sem data final"]}[r.estado];
  const prazoTxt=fimTxt(r);
  return `<div class="goal" data-goal="${esc(i)}">
    <div class="goal-h"><div class="goal-n">${esc(i)}</div><span class="chip ${chipTxt[0]}">${chipTxt[1]}</span></div>
    <div class="goal-v">${eur(r.guardado)}${r.obj?` <span class="muted">de ${eur(r.obj)}</span>`:""}</div>
    ${r.obj?`<div class="gbar"><i class="plan" style="width:${(r.pctPlan*100).toFixed(1)}%"></i><i style="width:${(r.pct*100).toFixed(1)}%"></i></div>`:""}
    ${r.prazo?`<div class="goal-m">${ico("calendar")} ${prazoTxt}</div>`:""}
    ${r.obj&&r.prazo&&r.falta>0?`<div class="goal-m">💡 Para chegares lá: <b>${eur(r.porMes)}/mês</b></div>`:""}
    ${r.planeado>r.guardado?`<div class="goal-m muted">Com o que já está planeado: ${eur(r.planeado)}</div>`:""}
    ${!r.obj?`<div class="goal-m muted">${r.media?`Média recente: ${eur(r.media)}/mês`:"Ainda sem depósitos"}</div>`:""}
  </div>`}
function openGoal(name,ctx){const pl=!!(ctx&&ctx.plano);
  const isNew=name==null;const g=isNew?{}:metaOf(name);const cur=curPeriod();const [cy]=perParts(cur);
  const fimV=g.fim||(g.prazo?iso(new Date(perParts(g.prazo)[0],perParts(g.prazo)[1],0)):"");
  editing={goal:true,orig:name,plano:pl};
  $("#modal").innerHTML=`<header>${pl?(isNew?"Novo objetivo":"Objetivo · "+esc(name)):isNew?"Nova conta":"Editar conta"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="goalForm" autocomplete="off">
    <div class="field"><label>Nome</label><input type="text" id="gNome" value="${esc(name||"")}" placeholder="Ex.: Itália, Fundo de emergência, Carro…"></div>${pl?`<div class="muted" style="font-size:12px;margin-top:-6px">É o destino dos depósitos da Poupança: os depósitos para este nome contam para o objetivo.</div>`:""}
    <div class="field"><label>Objetivo (opcional)</label><label class="amount" style="padding:4px 16px"><input type="number" inputmode="decimal" step="0.01" min="0" id="gObj" value="${g.objetivo||""}" placeholder="Sem valor definido" style="font-size:26px !important;min-height:44px"><span style="font-size:20px">€</span></label></div>
    <div class="field"><label>Fim</label><div class="seg full" id="gTipo"><button type="button" data-p="sem" class="${fimV?"":"on"}">Sem data final</button><button type="button" data-p="ate" class="${fimV?"on":""}">Até um dia</button></div></div>
    <div class="field" id="gData" style="${fimV?"":"display:none"}"><input type="date" id="gFim" value="${fimV}"></div>
    <label class="toggle"><input type="checkbox" id="gGuardar" ${g.guardar?"checked":""}> ${ico("lock")} Só para guardar (o dinheiro fica depositado, não se gasta daqui)</label>
    <div class="muted" id="gInfo" style="font-size:12.5px"></div>
  </form>
  <div class="actions">${isNew?"":pl?(g.objetivo||g.fim?`<button class="btn danger left" data-act="goalclear">Tirar objetivo</button>`:""):`<button class="btn danger left" data-act="delgoal">Apagar</button>`}<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="savegoal">Guardar</button></div>`;
  $("#modalBg").classList.add("open");
  const info=()=>{const ate=$("#gTipo .on").dataset.p==="ate";$("#gData").style.display=ate?"":"none";
    const obj=+$("#gObj").value||0;const nm=$("#gNome").value.trim()||name;let t="";
    const fimI=$("#gFim").value;
    if(ate&&obj&&fimI){const prazo=periodOfDate(parseISO(fimI));const meses=Math.max(0,monthsBetween(cur,prazo));
      const guard=nm?DB.poupancas.filter(p=>p.destino===nm&&p.per<=cur).reduce((s,p)=>s+(+p.valor||0),0):0;const falta=Math.max(0,obj-guard);
      t=meses>0?`Faltam ${eur(falta)} em ${meses} ${meses===1?"mês":"meses"}: cerca de <b>${eur(falta/meses)}/mês</b>.`:`O prazo é este mês: faltam ${eur(falta)}.`}
    else if(ate&&fimI){const dd=Math.round((parseISO(fimI)-today0())/864e5);t=dd>=0?`Termina a ${fmtD(fimI)}: faltam ${dd} ${dd===1?"dia":"dias"}.`:`Terminou a ${fmtD(fimI)}.`}
    else if(obj)t="Sem data final: a app mostra o progresso até chegares ao objetivo.";
    else t="Sem objetivo nem data: serve só para ires juntando (ex.: fundo de emergência).";
    $("#gInfo").innerHTML=t};
  $("#gTipo").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;$("#gTipo").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));info()});
  ["gObj","gFim","gNome"].forEach(id=>$("#"+id).addEventListener("input",info));info();
  $("#goalForm").addEventListener("submit",e=>{e.preventDefault();saveGoal()});
  setTimeout(()=>$(isNew?"#gNome":"#gObj").focus(),30)}
function saveGoal(){
  const nome=$("#gNome").value.trim();const orig=editing.orig;
  if(!nome){toast("Falta o nome");return}
  if(nome!==orig&&DB.config.destinos.includes(nome)){toast(editing.plano?"Já existe um destino com esse nome: escolhe-o na lista e carrega em “+ Objetivo”":"Já existe uma conta com esse nome");return}
  const obj=parseFloat($("#gObj").value);const ate=$("#gTipo .on").dataset.p==="ate";
  const fim=ate?$("#gFim").value:"";if(ate&&!fim){toast("Escolhe o dia do fim");return}
  const meta={objetivo:obj>0?Math.round(obj*100)/100:null,fim:fim||null,prazo:fim?periodOfDate(parseISO(fim)):null,guardar:$("#gGuardar").checked};
  if(orig==null)DB.config.destinos.push(nome);
  else if(nome!==orig){DB.config.destinos=DB.config.destinos.map(d=>d===orig?nome:d);DB.poupancas.forEach(p=>{if(p.destino===orig)p.destino=nome});DB.contaMovs.forEach(c=>{if(c.conta===orig)c.conta=nome});delete DB.config.metas[orig];if(UI.conta===orig)UI.conta=nome}
  DB.config.metas[nome]={...(DB.config.metas[nome]||{}),...meta};if(orig==null&&!editing.plano)UI.conta=nome;const pl=editing.plano;closeModal();changed();toast(pl?"Objetivo guardado ✔":"Conta guardada ✔")}

/* ---------- Contas (contas secundárias) ---------- */
function contasList(){return DB.config.destinos||[]}
function contasGasto(){return contasList().filter(c=>!metaOf(c).guardar)}
function contaInfo(c){const r=goalInfo(c);const ms=DB.contaMovs.filter(x=>x.conta===c);
  r.gasto=ms.reduce((s,x)=>s+(x.valor>0?x.valor:0),0);r.reemb=ms.reduce((s,x)=>s+(x.valor<0?-x.valor:0),0);
  r.entrou=r.guardado+r.reemb;r.saldo=Math.round((r.entrou-r.gasto)*100)/100;r.movs=ms;
  r.uso=r.entrou>0?Math.min(1,r.gasto/r.entrou):0;
  r.ativa=!r.fim||r.dias>=0;return r}
function fimTxt(r){if(r.fim){const d=r.dias;return `até ${fmtD(r.fim)} · ${d>1?`faltam ${d} dias`:d===1?"falta 1 dia":d===0?"termina hoje":`terminou há ${-d} ${d===-1?"dia":"dias"}`}`}
  return r.prazo?`até ${fmtPer(r.prazo)}${r.mesesRest>0?` · faltam ${r.mesesRest} ${r.mesesRest===1?"mês":"meses"}`:""}`:"Sem data final"}
const CONTA_HUE=c=>{let h=0;for(const ch of c)h=(h*31+ch.charCodeAt(0))%360;return h};
function contaCard(c){const r=contaInfo(c),on=UI.conta===c;
  return `<div class="conta ${on?"on":""} ${r.ativa?"":"done"}" data-conta="${esc(c)}" style="--h:${CONTA_HUE(c)}">
    <div class="conta-h"><span class="conta-ic">${esc(c.trim().charAt(0).toUpperCase())}</span><div class="conta-n">${esc(c)}</div>${r.g.guardar?`<span class="lock" title="Só para guardar">${ico("lock")}</span>`:""}${r.fim&&r.dias>=0&&r.dias<=14?`<span class="chip pend">${r.dias===0?"hoje":r.dias+" d"}</span>`:""}</div>
    <div class="conta-v ${r.saldo<0?"neg":""}">${eur(r.saldo)}</div>
    <div class="conta-m">${r.g.guardar?"guardado · não se mexe":r.gasto?`gasto ${eur(r.gasto)} de ${eur(r.entrou)}`:r.obj?`objetivo ${eur(r.obj)}`:"disponível"}</div>
    <div class="gbar">${r.gasto?`<i class="use" style="width:${(r.uso*100).toFixed(1)}%"></i>`:r.obj?`<i style="width:${((r.pct||0)*100).toFixed(1)}%"></i>`:""}</div>
    <div class="conta-m muted">${ico("calendar")} ${fimTxt(r)}</div></div>`}
function vContas(){const L=DB.config.bancos||[];const sum=t=>L.filter(b=>t==="prazo"?b.tipo==="prazo":b.tipo!=="prazo").reduce((s,b)=>s+bSaldo(b),0);
  const tO=sum("ordem")+gerSaldo(),tP=sum("prazo"),nO=L.filter(b=>b.tipo!=="prazo").length+1,nP=L.length-nO+1;const ult=L.map(b=>b.data||"").sort().pop();
  return `<h1>Contas</h1><div class="sub">O dinheiro que tens em cada banco: contas à ordem e contas de investimento. Toca numa conta para ver o detalhe.</div>
  <div class="cards c3"><div class="card hero"><div class="lbl">Total nas contas</div><div class="val">${eur(tO+tP)}</div><div class="hint">${ult?"última atualização "+fmtDs(ult):"junta as tuas contas"}</div></div>
    <div class="card"><div class="lbl">À ordem</div><div class="val">${eur(tO)}</div><div class="hint">${nO} ${nO===1?"conta":"contas"}</div></div>
    <div class="card"><div class="lbl">Investimento</div><div class="val" style="color:var(--blue)">${eur(tP)}</div><div class="hint">${nP} ${nP===1?"conta":"contas"}</div></div></div>
  <div class="bq-w">${bancoQuadro("ordem")}${bancoQuadro("prazo")}</div>
  ${bancoDet()}
  ${trfLista()}
  ${fundoPanel()}`}
/* ícone de uma conta: logótipo do banco (do programa ou teu) ou a inicial */
function bancoIc(nome){const n=(nome||"?").trim();return marcaDe(n)?`<span class="conta-ic lg">${avMov({desc:n,cat:""})}</span>`:`<span class="conta-ic">${esc(n.charAt(0).toUpperCase())}</span>`}
function bancoQuadro(tipo){const L=(DB.config.bancos||[]).filter(b=>tipo==="prazo"?b.tipo==="prazo":b.tipo!=="prazo").map(b=>({...b,saldo:bSaldo(b)}));if(tipo!=="prazo")L.unshift({id:GER,nome:gerNome(),saldo:gerSaldo(),tipo:"ordem",ger:1});const tot=L.reduce((s,b)=>s+(+b.saldo||0),0);
  const card=b=>{const h=CONTA_HUE(b.nome||"?"),pc=tot>0?Math.max(0,(+b.saldo||0)/tot*100):0;
    return `<div class="conta ${b.ger?"ger":""} ${UI.bancoSel===b.id?"sel":""}" data-banco="${b.id}" style="--h:${h}"><div class="conta-h">${bancoIc(b.nome)}<div class="conta-n">${esc(b.nome||"Sem nome")}</div>${b.ger?`<span class="chip ger-chip" title="O saldo vem dos movimentos registados na app">gerida</span>`:""}${b.remunerada?`<span class="chip ref-chip jur-chip" title="Conta à ordem que rende juros">${ico("trend")} juros</span>`:""}${b.refeicao?`<span class="chip ref-chip" title="Cartão refeição: recebe o subsídio no dia do ordenado e só serve para gastar">${ico("food")} refeição</span>`:""}</div>
      <div class="conta-v ${(+b.saldo||0)<0?"neg":""}">${eur(+b.saldo||0)}</div><div class="conta-m">${tot>0?Math.round(pc)+"% do quadro":(tipo==="prazo"?"investimento":"conta à ordem")}</div>
      <div class="gbar"><i style="width:${pc.toFixed(1)}%"></i></div><div class="conta-m muted">${b.ger?"saldo dos teus movimentos":b.refeicao&&refProx(b).valor?`+ ${eur(refProx(b).valor)} a ${fmtDs(refProx(b).data)}`:b.data?"atualizado "+fmtDs(b.data):"sem data"}</div>${(tipo==="prazo"||b.remunerada)&&+b.taxa?`<div class="conta-m jur">${ico("trend")} ${fmtPct(b.taxa)} · ≈ ${eur(jurosInfo(b.id).liq)}/ano</div>`:""}</div>`};
  const podeTrf=(DB.config.bancos||[]).length>=1;
  return `<div class="panel bq"><h2>${ico(tipo==="prazo"?"trend":"bank")} ${tipo==="prazo"?"Contas investimento":"Contas à ordem"}<span class="tot">${eur(tot)}</span>${tipo!=="prazo"&&podeTrf?`<button type="button" class="btn small" data-act="trfnova">${ico("swap")} Transferir</button>`:""}</h2>
    <div class="contas">${L.map(card).join("")}<button type="button" class="conta conta-add" data-act="bancoadd" data-tipo="${tipo}"><span>+</span>Nova conta</button></div></div>`}
/* contas investimento: juros (taxa anual bruta, pagamento, retenção de IRS 28%) */
const JPER={dia:["Diário",0],mes:["Mensal",1],tri:["Trimestral",3],sem:["Semestral",6],ano:["Anual",12],fim:["No fim do prazo",0]};
function jurosInfo(id){const b=(DB.config.bancos||[]).find(x=>x.id===id);if(!b)return null;const ano=new Date().getFullYear()+"";
  const rec=(DB.config.bancosJuros||[]).filter(j=>j.banco===id),recAno=rec.filter(j=>(j.data||"").startsWith(ano)).reduce((t,j)=>t+(+j.valor||0),0);
  const taxa=+b.taxa||0,s=bSaldo(b),f=b.retencao===false?1:0.72,per=b.jurosPer||"ano",hoje=iso(today0());
  let m=JPER[per]?JPER[per][1]:12,prox=null;
  if(per==="dia"){const r2d=v=>Math.round(v*100)/100,last=rec.map(j=>j.data).filter(Boolean).sort().pop(),desde=last||b.inicio||b.data||hoje;
    const dias=Math.max(0,Math.round((new Date(hoje)-new Date(desde))/864e5)),dd=s*taxa/100/365;
    const anoB=s*(Math.pow(1+taxa/100/365,365)-1),amanha=new Date(today0());amanha.setDate(amanha.getDate()+1);
    return {taxa,per,ret:f<1,bruto:r2d(anoB),liq:r2d(anoB*f),porDia:r2d(dd*f),porMes:r2d(dd*f*30.4),dias,desde,porPag:r2d(dd*dias*f),prox:iso(amanha),recAno:r2d(recAno),rec,fim:b.fim||null}}
  if(per==="fim"){m=b.inicio&&b.fim?Math.max(1,mesesEntre(b.inicio.slice(0,7),b.fim.slice(0,7))):12;prox=b.fim&&b.fim>=hoje?b.fim:null}
  else if(b.inicio){let k=1,d=addMonthsDate(b.inicio,m);while(d<hoje&&k<1200){k++;d=addMonthsDate(b.inicio,m*k)}prox=(!b.fim||d<=b.fim)?d:null}
  const r2=v=>Math.round(v*100)/100;
  return {taxa,per,ret:f<1,bruto:r2(s*taxa/100),liq:r2(s*taxa/100*f),porPag:r2(s*taxa/100*m/12*f),prox,recAno:r2(recAno),rec,fim:b.fim||null}}
function openJuros(id){const b=(DB.config.bancos||[]).find(x=>x.id===id);if(!b)return;const J=jurosInfo(id);editing={juros:id};
  $("#modal").innerHTML=`<header>Juros · ${esc(b.nome||"Conta")}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="jurForm" autocomplete="off">
    <label class="amount"><input type="number" inputmode="decimal" step="0.01" min="0" id="jurVal" value="${J.porPag>0?J.porPag.toFixed(2):""}" placeholder="0,00" aria-label="Valor"><span>€</span></label>
    <div class="field"><label>Data</label><input type="date" id="jurData" value="${iso(today0())}"></div>
    <div class="muted" style="font-size:12px">${J.taxa?`Proposta: ${J.per==="dia"?`os juros de ${J.dias} dia${J.dias===1?"":"s"} desde ${fmtDs(J.desde)} (≈ ${eur(J.porDia)}/dia)`:`os juros de um pagamento ${JPER[J.per]?JPER[J.per][0].toLowerCase():""}`} a ${fmtPct(J.taxa)}${J.ret?", já sem os 28% de IRS":""}. Escreve o valor que o banco pagou.`:"Escreve o valor que o banco pagou (líquido)."} Soma ao saldo da conta.</div></form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="jurok">Registar</button></div>`;
  $("#modalBg").classList.add("open");$("#jurForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=jurok]").click()});setTimeout(()=>$("#jurVal").select(),40)}
const fmtPct=v=>(+v||0).toLocaleString("pt-PT",{maximumFractionDigits:3})+"%";
/* detalhe da conta escolhida (UI.bancoSel) */
function bancoDet(){const id=UI.bancoSel;if(!id)return"";const L=DB.config.bancos||[];
  const trfs=(DB.config.bancosTrf||[]).filter(t=>t.de===id||t.para===id).sort((a,b)=>(b.data+b.id).localeCompare(a.data+a.id)).slice(0,5);
  const trfH=trfs.length?`<div class="bd-sec"><h3>Transferências</h3>${trfs.map(t=>{const out=t.de===id,o=out?t.para:t.de;return `<div class="trf-r"><span class="muted">${fmtDs(t.data)}</span><span class="trf-n">${out?"para":"de"} ${esc(o===GER?gerNome():bancoNome(o))}</span><b style="color:${out?"var(--red)":"var(--green)"}">${out?"− ":"+ "}${eur(t.valor)}</b></div>`}).join("")}</div>`:"";
  const fechar=`<button type="button" class="iconbtn" data-act="bancofecha" title="Fechar" aria-label="Fechar">✕</button>`;
  if(id===GER){const k=curPeriod(),S=sums(k),[y,m]=perParts(k);
    const lin=(n,v,c)=>`<div class="bd-l"><span>${n}</span><b ${c?`style="color:${c}"`:""}>${v}</b></div>`;
    return `<div class="panel bdet" id="bancoDet"><h2>${ico("bank")} ${esc(gerNome())} <span class="chip ger-chip">gerida</span>${fechar}</h2>
      <div class="bd-top"><div><div class="lbl muted">Saldo (balanço de ${MESES[m-1].toLowerCase()})</div><div class="bd-v ${gerSaldo()<0?"neg":""}">${eur(gerSaldo())}</div></div>
        <div class="bd-act"><button type="button" class="btn small" data-act="gernome">Nome</button><button type="button" class="btn small primary" data-act="gomensal">Abrir o mês</button></div></div>
      <div class="bd-grid"><div class="bd-sec"><h3>Este mês</h3>${lin("Rendimento",eur(S.rend),"var(--green)")}${S.trans?lin("Saldo transitado",eur(S.trans)):""}${lin("Recebido",eur(S.rec),"var(--green)")}${lin("Pago",eur(S.pago))}${lin("Poupança e transferências",eur(S.poup))}${lin("Por pagar",eur(S.pend))}</div>${trfH}</div>
      <div class="muted bd-nota">Só esta conta conta no plafond. Os gastos pagos com outras contas descem o saldo dessa conta e não mexem no mês.</div></div>`}
  const b=L.find(x=>x.id===id);if(!b){UI.bancoSel=null;return""}
  const ms=ordSort(DB.movimentos.filter(x=>x.banco===id).sort((a,c)=>(c.data||"").localeCompare(a.data||"")),false);
  const k=curPeriod(),mk=ms.filter(x=>periodOf(x)===k),g=mk.reduce((t,x)=>t+gasto(x),0),r=mk.reduce((t,x)=>t+recebido(x),0);
  const cats={};mk.forEach(x=>{const v=gasto(x);if(v)cats[x.cat||"Sem categoria"]=(cats[x.cat||"Sem categoria"]||0)+v});const ce=Object.entries(cats).sort((a,c)=>c[1]-a[1]),cmax=ce.length?ce[0][1]:1;
  const [y,m]=perParts(k);
  if(b.tipo==="prazo"){const J=jurosInfo(id),lin=(n,v,c)=>`<div class="bd-l"><span>${n}</span><b ${c?`style="color:${c}"`:""}>${v}</b></div>`;
    const jl=J.rec.slice().sort((a,c)=>(c.data+c.id).localeCompare(a.data+a.id)).slice(0,8);
    return `<div class="panel bdet" id="bancoDet"><h2>${ico("trend")} ${esc(b.nome||"Sem nome")}${fechar}</h2>
    <div class="bd-top"><div><div class="lbl muted">Saldo${b.data?` · atualizado a ${fmtDs(b.data)}`:""}</div><div class="bd-v">${eur(bSaldo(b))}</div></div>
      <div class="bd-act"><button type="button" class="btn small" data-act="bancoedit" data-id="${id}">Editar</button><button type="button" class="btn small" data-act="jurnovo" data-id="${id}">+ Juros</button><button type="button" class="btn small" data-act="trfpara" data-id="${id}">Reforçar</button><button type="button" class="btn small primary" data-act="levantar" data-id="${id}">Levantar</button></div></div>
    <div class="bd-grid"><div class="bd-sec"><h3>Juros</h3>${J.taxa?`${lin("Taxa anual (bruta)",fmtPct(J.taxa))}${lin("Pagamento",JPER[J.per]?JPER[J.per][0]:"Anual")}${lin("Por ano"+(J.ret?" (líquido de IRS)":""),"≈ "+eur(J.liq),"var(--green)")}${J.ret?lin("Por ano (bruto)","≈ "+eur(J.bruto)):""}${J.per==="dia"?lin("Por dia"+(J.ret?" (líquido)":""),"≈ "+eur(J.porDia),"var(--green)")+lin("Por mês","≈ "+eur(J.porMes),"var(--green)")+lin(`Acumulado desde ${fmtDs(J.desde)} (${J.dias} dia${J.dias===1?"":"s"})`,"≈ "+eur(J.porPag),"var(--green)"):lin("Próximo pagamento",(J.prox?fmtDs(J.prox)+" · ":"")+"≈ "+eur(J.porPag),"var(--green)")}`:`<div class="muted" style="font-size:13px">Sem taxa definida. Carrega em <b>Editar</b> e escreve a taxa de juro anual para veres quanto rende.</div>`}
      ${lin("Recebidos em "+new Date().getFullYear(),eur(J.recAno),"var(--green)")}${J.fim?lin("Fim do prazo",fmtD(J.fim)):""}</div>${trfH}</div>
    ${jl.length?`<div class="bd-sec"><h3>Juros registados</h3>${jl.map(j=>`<div class="trf-r j"><span class="muted">${fmtDs(j.data)}</span><span class="trf-n">Juros</span><b style="color:var(--green)">+ ${eur(j.valor)}</b><button type="button" class="iconbtn" data-act="jurdel" data-id="${j.id}" title="Anular (tira do saldo)" aria-label="Anular">✕</button></div>`).join("")}</div>`:""}
    <div class="muted bd-nota">Conta investimento: não tem gastos. O dinheiro só sai para uma conta à ordem (Levantar) e entra por reforços ou juros.</div></div>`}
  const rc=b.refeicao?refCreds(b).slice(-6).reverse():[],rp=b.refeicao?refProx(b):null;
  const refH=b.refeicao?`<div class="bd-sec"><h3>${ico("food")} Cartão refeição</h3><div class="bd-l"><span>Próximo carregamento</span><b style="color:var(--green)">${rp.valor?`${eur(rp.valor)} · ${fmtDs(rp.data)}`:`<span class="muted" style="font-weight:500">sem valor no Plano</span>`}</b></div>
    ${rc.map(x=>`<div class="trf-r"><span class="muted">${fmtDs(x.data)}</span><span class="trf-n">Subsídio de ${MESES[perParts(x.k)[1]-1].toLowerCase()}</span><b style="color:var(--green)">+ ${eur(x.valor)}</b></div>`).join("")}
    <div class="muted" style="font-size:12px;margin-top:6px">O valor vem do “Recebe cartão refeição” no rendimento de cada mês, no Plano.</div></div>`:"";
  let jurH="";if(b.remunerada){const J=jurosInfo(id),lin=(n,v,c)=>`<div class="bd-l"><span>${n}</span><b ${c?`style="color:${c}"`:""}>${v}</b></div>`,jl=J.rec.slice().sort((a,c)=>(c.data+c.id).localeCompare(a.data+a.id)).slice(0,5);
    jurH=`<div class="bd-sec"><h3>${ico("trend")} Juros</h3>${J.taxa?`${lin("Taxa anual (bruta)",fmtPct(J.taxa))}${lin("Pagamento",JPER[J.per]?JPER[J.per][0]:"Anual")}${lin("Por ano"+(J.ret?" (líquido)":""),"≈ "+eur(J.liq),"var(--green)")}${J.per==="dia"?lin("Por dia"+(J.ret?" (líquido)":""),"≈ "+eur(J.porDia),"var(--green)")+lin("Por mês","≈ "+eur(J.porMes),"var(--green)")+lin(`Acumulado desde ${fmtDs(J.desde)} (${J.dias} dia${J.dias===1?"":"s"})`,"≈ "+eur(J.porPag),"var(--green)"):lin("Próximo pagamento",(J.prox?fmtDs(J.prox)+" · ":"")+"≈ "+eur(J.porPag),"var(--green)")}`:`<div class="muted" style="font-size:13px">Sem taxa definida. Carrega em <b>Editar</b> e escreve a taxa.</div>`}${lin("Recebidos em "+new Date().getFullYear(),eur(J.recAno),"var(--green)")}
      ${jl.map(j=>`<div class="trf-r j"><span class="muted">${fmtDs(j.data)}</span><span class="trf-n">Juros</span><b style="color:var(--green)">+ ${eur(j.valor)}</b><button type="button" class="iconbtn" data-act="jurdel" data-id="${j.id}" title="Anular (tira do saldo)" aria-label="Anular">✕</button></div>`).join("")}</div>`}
  return `<div class="panel bdet" id="bancoDet"><h2>${ico(b.tipo==="prazo"?"trend":b.refeicao?"food":"bank")} ${esc(b.nome||"Sem nome")}${fechar}</h2>
    <div class="bd-top"><div><div class="lbl muted">Saldo${b.data?` · acertado a ${fmtDs(b.data)}`:""}</div><div class="bd-v ${bSaldo(b)<0?"neg":""}">${eur(bSaldo(b))}</div></div>
      <div class="bd-act"><button type="button" class="btn small" data-act="bancoedit" data-id="${id}">${b.remunerada?"Editar":"Acertar saldo"}</button>${b.remunerada?`<button type="button" class="btn small" data-act="jurnovo" data-id="${id}">+ Juros</button>`:""}<button type="button" class="btn small primary" data-act="bancogasto" data-id="${id}">+ Gasto com esta conta</button></div></div>
    <div class="bd-grid"><div class="bd-sec"><h3>${MESES[m-1]}</h3><div class="bd-l"><span>Gasto</span><b>${eur(g)}</b></div><div class="bd-l"><span>Recebido</span><b style="color:var(--green)">${eur(r)}</b></div>
      ${ce.map(([c,v])=>`<div class="bd-c"><span>${catIcon(c)} ${esc(c)}</span><b>${eur(v)}</b><div class="gbar"><i style="width:${(v/cmax*100).toFixed(1)}%"></i></div></div>`).join("")}</div>${refH||jurH||trfH}</div>${jurH&&trfH?`<div class="bd-grid">${trfH}</div>`:""}
    <div class="bd-sec"><h3>Movimentos${ms.length>15&&UI.org!=="conta:"+id?` <span class="muted">(15 de ${ms.length})</span>`:""}${ms.length>1?orgBtn("conta:"+id):""}</h3><div class="list ${UI.org==="conta:"+id?"org":""}" data-org="conta:${id}">${ms.slice(0,UI.org==="conta:"+id?999:15).map(x=>rowHTML({...x,banco:undefined},fmtDs(x.data))).join("")||`<div class="empty">Ainda nada pago com esta conta. Ao adicionar um movimento, escolhe esta conta em “Pago com”.</div>`}</div></div></div>`}
/* janela de uma conta (nome, saldo, tipo, apagar) */
function openGerida(){editing={ger:1};const S=sums(curPeriod());
  $("#modal").innerHTML=`<header>${esc(gerNome())}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="gerForm" autocomplete="off">
    <div class="field"><label>Nome da conta</label><input type="text" id="gerNome" maxlength="30" value="${esc((DB.config.contaGerida||{}).nome||"")}" placeholder="Ex.: CGD"></div>
    <div class="banner info" style="margin:0;font-size:13px;display:block">É a conta onde registas os movimentos (salário, despesas, recebidos). O saldo não se escreve à mão: é o <b>balanço atual</b> do mês, <b>${eur(gerSaldo())}</b>. As transferências de e para esta conta entram nas contas do mês (como poupança ou como recebido).</div></form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="gersave">Guardar</button></div>`;
  $("#modalBg").classList.add("open");$("#gerForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=gersave]").click()});setTimeout(()=>$("#gerNome").focus(),40)}
/* tipos de conta: à ordem, à ordem com juros (remunerada), poupança/prazo (investimento) e cartão refeição */
const TIPOS_CONTA=[["ordem","À ordem","Para o dia a dia: pagas com ela, sem juros","bank"],["rem","À ordem com juros","Pagas com ela e o saldo rende juros (ex.: Revolut, Banco CTT, Bankinter)","trend"],["prazo","Poupança / a prazo","Só guarda e rende juros; o dinheiro sai para uma conta à ordem","lock"],["ref","Cartão refeição","Recebe o subsídio no dia do ordenado e só serve para gastar","food"]];
const bTipo=b=>b.tipo==="prazo"?"prazo":b.refeicao?"ref":b.remunerada?"rem":"ordem";
function openBanco(id,tipo){if(id===GER)return openGerida();const b=(DB.config.bancos||[]).find(x=>x.id===id)||{nome:"",saldo:"",tipo:tipo==="prazo"?"prazo":"ordem"};editing={banco:id||null};
  $("#modal").innerHTML=`<header>${id?esc(b.nome||"Conta"):"Nova conta"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="bkForm" autocomplete="off">
    <div class="field"><label>Nome</label><input type="text" id="bkNome" maxlength="30" value="${esc(b.nome)}" placeholder="${b.tipo==="prazo"?"Ex.: Certificados de Aforro":"Ex.: CGD"}"></div>
    <div class="field"><label>Saldo (€)</label><input type="number" inputmode="decimal" step="0.01" id="bkSaldo" value="${b.saldo===""?"":bSaldo(b).toFixed(2)}" placeholder="0,00"></div>
    <div class="field"><label>Tipo de conta</label><div class="tc-g" id="bkTipo">${TIPOS_CONTA.map(([k,t,d,ic])=>`<button type="button" class="tc ${bTipo(b)===k?"on":""}" data-t="${k}">${ico(ic)}<b>${t}</b><small>${d}</small></button>`).join("")}</div></div>
    <div id="bkInv" style="display:${["prazo","rem"].includes(bTipo(b))?"grid":"none"};gap:12px">
      <div class="two"><div class="field"><label>Taxa de juro anual (%)</label><input type="number" inputmode="decimal" step="0.001" min="0" id="bkTaxa" value="${b.taxa!=null&&b.taxa!==""?b.taxa:""}" placeholder="Ex.: 2,5"></div>
        <div class="field"><label>Pagamento dos juros</label><select id="bkJPer">${Object.entries(JPER).map(([k,v])=>`<option value="${k}" ${(b.jurosPer||"ano")===k?"selected":""}>${v[0]}</option>`).join("")}</select></div></div>
      <div class="two"><div class="field"><label>Início <span class="muted" style="font-weight:500">(opcional)</span></label><input type="date" id="bkIni" value="${b.inicio||""}"></div><div class="field" id="bkFimW" style="display:${bTipo(b)==="prazo"?"":"none"}"><label>Fim do prazo <span class="muted" style="font-weight:500">(opcional)</span></label><input type="date" id="bkFim" value="${b.fim||""}"></div></div>
      <label class="toggle"><input type="checkbox" id="bkRet" ${b.retencao===false?"":"checked"}> Descontar IRS (28%) nos juros</label></div>
    ${id&&b.tipo==="prazo"?`<div class="muted" style="font-size:12px">${b.data?`Última atualização: ${fmtD(b.data)}. `:""}Se o saldo não bater certo com o banco, escreve aqui o valor real.</div>`:""}
    ${id&&b.tipo!=="prazo"?`<div class="muted" style="font-size:12px">${b.data?`Última atualização: ${fmtD(b.data)}. `:""}O saldo desce sozinho com o que pagas com esta conta${bancoEf(b.id)?` (${eur(bancoEf(b.id))} em movimentos)`:""}${b.refeicao?" e sobe com o cartão refeição do Plano em cada dia de ordenado":""}. Se não bater certo com o banco, escreve aqui o saldo real: fica acertado com a data de hoje.</div>`:""}</form>
  <div class="actions">${id?`<button class="btn danger" data-act="bancodel" data-id="${b.id}" style="margin-right:auto">Apagar</button>`:""}<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="bancosave">Guardar</button></div>`;
  $("#modalBg").classList.add("open");$("#bkTipo").querySelectorAll("button").forEach(x=>x.addEventListener("click",()=>{$("#bkTipo").querySelectorAll("button").forEach(y=>y.classList.toggle("on",y===x));const t=x.dataset.t;$("#bkInv").style.display=["prazo","rem"].includes(t)?"grid":"none";$("#bkFimW").style.display=t==="prazo"?"":"none"}));
  $("#bkForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=bancosave]").click()});setTimeout(()=>$(id?"#bkSaldo":"#bkNome").focus(),40)}
/* transferências entre contas (DB.config.bancosTrf) */
function openTrf(pre={}){const L=(DB.config.bancos||[]).filter(b=>!b.refeicao);const O=[{id:GER,nome:gerNome()+" (gerida)",saldo:gerSaldo()},...L.filter(b=>b.tipo!=="prazo").map(b=>({...b,saldo:bSaldo(b)}))],P=L.filter(b=>b.tipo==="prazo").map(b=>({...b,saldo:bSaldo(b)}));editing={trf:1};
  const op=(b,sel)=>`<option value="${b.id}" ${b.id===sel?"selected":""}>${esc(b.nome||"Sem nome")} · ${eur(+b.saldo||0)}</option>`;
  const opts=(sel,soO)=>`<optgroup label="Contas à ordem">${O.map(b=>op(b,sel)).join("")}</optgroup>${P.length&&!soO?`<optgroup label="Contas investimento">${P.map(b=>op(b,sel)).join("")}</optgroup>`:""}`;
  const lev=pre.de&&P.some(b=>b.id===pre.de),ref=pre.para&&P.some(b=>b.id===pre.para);
  const deSel=lev?`<option value="${pre.de}">${esc(P.find(b=>b.id===pre.de).nome||"Sem nome")} · ${eur(P.find(b=>b.id===pre.de).saldo)}</option>`:opts(O[0]&&O[0].id,ref);
  const paraSel=ref?`<option value="${pre.para}">${esc(P.find(b=>b.id===pre.para).nome||"Sem nome")} · ${eur(P.find(b=>b.id===pre.para).saldo)}</option>`:opts(lev?GER:(O[1]&&O[1].id),lev);
  $("#modal").innerHTML=`<header>${lev?"Levantar para uma conta à ordem":ref?"Reforçar a conta investimento":"Transferir entre contas"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="trfForm" autocomplete="off">
    <div class="two"><div class="field"><label>De</label><select id="trfDe">${deSel}</select></div><div class="field"><label>Para</label><select id="trfPara">${paraSel}</select></div></div>
    <div class="two"><div class="field"><label>Valor (€)</label><input type="number" inputmode="decimal" step="0.01" min="0" id="trfVal" placeholder="0,00"></div><div class="field"><label>Data</label><input type="date" id="trfData" value="${iso(today0())}"></div></div>
    <div class="muted" style="font-size:12px">Tira o valor de uma conta e junta-o à outra. Não conta como gasto nem como rendimento${lev||ref?"":". Das contas investimento só se levanta para uma conta à ordem"}.</div></form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="trfok">${lev?"Levantar":ref?"Reforçar":"Transferir"}</button></div>`;
  $("#modalBg").classList.add("open");$("#trfForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=trfok]").click()});setTimeout(()=>$("#trfVal").focus(),40)}
function trfLista(){const T=(DB.config.bancosTrf||[]).slice().sort((a,b)=>(b.data+b.id).localeCompare(a.data+a.id)).slice(0,5);if(!T.length)return"";const nm=id=>{if(id===GER)return esc(gerNome());const b=(DB.config.bancos||[]).find(x=>x.id===id);return b?esc(b.nome||"Sem nome"):"(conta apagada)"};
  return `<div class="panel trf-l"><h2>${ico("swap")} Últimas transferências</h2>${T.map(t=>`<div class="trf-r"><span class="muted">${fmtDs(t.data)}</span><span class="trf-n">${nm(t.de)} → ${nm(t.para)}</span><b>${eur(t.valor)}</b><button type="button" class="iconbtn" data-act="trfdel" data-id="${t.id}" title="Anular (devolve o valor)" aria-label="Anular">✕</button></div>`).join("")}</div>`}
function contaDetail(c){const r=contaInfo(c);
  const per=c2=>{const [s]=periodRange(c2.per);return iso(s)};
  const ent=DB.poupancas.filter(p=>p.destino===c).map(p=>({k:"dep",data:per(p),valor:p.valor,per:p.per,fut:p.per>curPeriod()}));
  const list=[...r.movs.map(x=>({k:"mov",x,data:x.data})),...ent].sort((a,b)=>(b.data||"").localeCompare(a.data||""));
  const cats={};r.movs.forEach(x=>{if(x.valor>0){const k=x.cat||"Sem categoria";cats[k]=(cats[k]||0)+x.valor}});
  const catArr=Object.entries(cats).sort((a,b)=>b[1]-a[1]);
  const porDia=!r.g.guardar&&r.fim&&r.dias>=0&&r.saldo>0?r.saldo/(r.dias+1):null;
  const rows=list.map(it=>it.k==="mov"?`<div class="row" data-cedit="${it.x.id}">${avatar(it.x.cat)}<div class="txt"><div class="d">${esc(it.x.desc)}</div><div class="m">${fmtD(it.x.data)} · ${esc(it.x.cat||"Sem categoria")}${it.x.nota?" · "+esc(it.x.nota):""}</div></div>
      <div class="rt"><div class="v ${it.x.valor<0?"in":""}">${it.x.valor<0?"+ "+eur(-it.x.valor):"− "+eur(it.x.valor)}</div></div></div>`
    :`<div class="row dep"><div class="av ci" style="--ch:222;--cl:50%">${ico("bank")}</div><div class="txt"><div class="d">Depósito</div><div class="m">${fmtPer(it.per)} · ${it.fut?"planeado":"no Plano"}</div></div>
      <div class="rt"><div class="v in" style="color:var(--blue)">+ ${eur(it.valor)}</div>${it.fut?`<span class="chip paus">Planeado</span>`:""}</div></div>`).join("");
  return `<div class="panel conta-det" id="contaDet"><h2>${ico("wallet")} ${esc(c)} <button class="btn small" data-act="editconta" data-c="${esc(c)}" style="margin-left:auto">Editar</button></h2>
    <div class="body"><div class="cd-top"><div><div class="muted" style="font-size:12.5px;font-weight:600">${r.g.guardar?ico("lock")+" Guardado":"Saldo disponível"}</div><div class="cd-saldo ${r.saldo<0?"neg":""}">${eur(r.saldo)}</div>
      <div class="muted" style="font-size:12.5px">${ico("calendar")} ${fimTxt(r)}${r.obj?` · objetivo ${eur(r.obj)}`:""}</div></div>
      ${porDia!=null?`<div class="cd-dia"><b>${eur(porDia)}</b><span>por dia até ao fim</span></div>`:""}</div>
    <div class="cd-stats"><div><span>Entrou</span><b style="color:var(--blue)">${eur(r.entrou)}</b></div><div><span>Gasto</span><b>${eur(r.gasto)}</b></div><div><span>${r.g.guardar?"Objetivo":"Usado"}</span><b>${r.g.guardar?(r.obj?eur(r.obj):"–"):(r.uso*100).toFixed(0)+"%"}</b></div></div>
    <div class="gbar big" ${r.g.guardar?'style="display:none"':""}><i class="use" style="width:${(r.uso*100).toFixed(1)}%"></i></div>
    ${r.planeado>r.guardado?`<div class="muted" style="font-size:12.5px">Ainda tens ${eur(r.planeado-r.guardado)} planeados para meses seguintes.</div>`:""}
    ${r.g.guardar?`<div class="banner info" style="margin:0">${ico("lock")} Conta só para guardar: o dinheiro fica depositado. Podes mudar isto em Editar.</div><div class="cd-act"><button class="btn primary" data-act="depconta" data-c="${esc(c)}">${ico("bank")} Depositar</button></div>`
    :`<div class="cd-act"><button class="btn primary" data-act="addcmov" data-c="${esc(c)}">− Registar gasto</button><button class="btn" data-act="addcmov" data-k="r" data-c="${esc(c)}">+ Reembolso</button><button class="btn" data-act="depconta" data-c="${esc(c)}">${ico("bank")} Depositar</button></div>`}
    ${catArr.length?`<div class="cd-cats">${catArr.map(([k,v])=>`<span class="cdc">${catIcon(k)} ${esc(k)} <b>${eur(v)}</b></span>`).join("")}</div>`:""}</div>
    <div class="list">${rows||`<div class="empty">Ainda sem movimentos nesta conta.</div>`}</div></div>`}
function openContaMov(cm,preset={}){
  const isNew=!cm;const cs=contasGasto();if(cm&&!cs.includes(cm.conta))cs.push(cm.conta);if(!cs.length){toast("Todas as contas são só para guardar");return}
  editing=cm?{...cm,cmov:true}:{id:uid(),cmov:true,conta:cs.includes(preset.conta)?preset.conta:cs[0],data:iso(today0()),desc:"",valor:null,cat:"",nota:""};
  const rec=cm?cm.valor<0:preset._k==="r";
  const descs=[...new Set(DB.contaMovs.map(m=>m.desc))].sort();
  $("#modal").innerHTML=`<header>${isNew?"Movimento da conta":"Editar movimento da conta"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="cmForm" autocomplete="off">
    <div class="seg full kind" id="kind"><button type="button" data-k="g" class="${rec?"":"on"}">− Gasto</button><button type="button" data-k="r" class="${rec?"on":""}">+ Reembolso</button></div>
    <label class="amount"><input type="number" inputmode="decimal" step="0.01" min="0" id="cVal" value="${editing.valor==null?"":Math.abs(editing.valor)}" placeholder="0,00" aria-label="Valor"><span>€</span></label>
    <div class="field"><label>Conta</label><select id="cConta">${cs.map(c=>`<option value="${esc(c)}" ${c===editing.conta?"selected":""}>${esc(c)} · saldo ${eur(contaInfo(c).saldo)}</option>`).join("")}</select></div>
    <div class="field"><label>Descrição</label><input type="text" id="cDesc" placeholder="Ex.: Jantar em Roma, Bilhetes…" list="cDescList" value="${esc(editing.desc)}" enterkeyhint="done"><datalist id="cDescList">${descs.map(d=>`<option value="${esc(d)}">`).join("")}</datalist></div>
    <div class="field"><label>Data</label><input type="date" id="cData" value="${editing.data||""}"></div>
    <div class="field"><label>Categoria</label><div class="catchips" id="catChips">${DB.config.categorias.map(c=>`<button type="button" data-c="${esc(c.nome)}" class="${c.nome===editing.cat?"on":""}">${catIcon(c.nome)} ${esc(c.nome)}</button>`).join("")}</div></div>
    <div class="field"><label>Notas</label><input type="text" id="cNota" value="${esc(editing.nota||"")}"></div>
    <div class="muted" style="font-size:12px">Não conta no plafond do mês: sai só do saldo da conta.</div>
  </form>
  <div class="actions">${isNew?"":`<button class="btn danger left" data-act="delcmov">Apagar</button>`}<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="savecmov">Guardar</button></div>`;
  $("#modalBg").classList.add("open");
  $("#kind").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;$("#kind").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b))});
  $("#catChips").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;const on=!b.classList.contains("on");$("#catChips").querySelectorAll("button").forEach(x=>x.classList.remove("on"));b.classList.toggle("on",on)});
  $("#cDesc").addEventListener("change",()=>{const last=[...DB.contaMovs].reverse().find(m=>m.desc===$("#cDesc").value);if(last&&isNew){$("#catChips").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x.dataset.c===last.cat))}});
  $("#cmForm").addEventListener("submit",e=>{e.preventDefault();saveContaMov()});
  setTimeout(()=>(isNew?$("#cVal"):$("#cDesc")).focus(),30)}
function saveContaMov(){
  const v=parseFloat($("#cVal").value);if(!(v>0)){$("#cVal").focus();toast("Indica o valor");return}
  const desc=$("#cDesc").value.trim()||($("#kind .on").dataset.k==="r"?"Reembolso":"");if(!desc){$("#cDesc").focus();toast("Falta a descrição");return}
  const data=$("#cData").value;if(!data){toast("Indica a data");return}
  const cb=$("#catChips .on");const {cmov,...base}=editing;
  const m={...base,conta:$("#cConta").value,desc,data,valor:Math.round(v*100)/100*($("#kind .on").dataset.k==="r"?-1:1),cat:cb?cb.dataset.c:"",nota:$("#cNota").value.trim()};
  const i=DB.contaMovs.findIndex(x=>x.id===m.id);if(i>=0)DB.contaMovs[i]=m;else DB.contaMovs.push(m);
  UI.conta=m.conta;closeModal();changed();const sl=contaInfo(m.conta).saldo;toast(`Guardado ✔ Saldo de ${m.conta}: ${eur(sl)}`)}
function openDeposit(c,perSel){const cs=contasList();if(!cs.length){toast("Ainda não tens contas");return}
  const escolher=!c||!cs.includes(c);editing={dep:true,conta:escolher?null:c};const cur=curPeriod();const sel=perSel||cur;
  const opts=[-1,0,1,2,3,4,5,6].map(i=>addMonths(cur,i));if(!opts.includes(sel)){opts.push(sel);opts.sort()}
  $("#modal").innerHTML=`<header>${escolher?"Depositar numa conta":"Depositar em "+esc(c)}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="dForm" autocomplete="off"><label class="amount"><input type="number" inputmode="decimal" step="0.01" min="0" id="dVal" placeholder="0,00"><span>€</span></label>
    ${escolher?`<div class="field"><label>Conta</label><select id="dConta">${cs.map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join("")}</select></div>`:""}
    <div class="field"><label>Mês</label><select id="dPer">${opts.map(k=>`<option value="${k}" ${k===sel?"selected":""}>${fmtPer(k)}</option>`).join("")}</select></div>
    <div class="muted" style="font-size:12.5px">Fica registado como poupança desse mês (no Plano) e sai do plafond desse mês.</div></form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="savedep">Depositar</button></div>`;
  $("#modalBg").classList.add("open");$("#dForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=savedep]").click()});setTimeout(()=>$("#dVal").focus(),30)}

/* dia em que cada origem recebe (DB.config.fontesDia; "__eu" = o próprio utilizador) */
const diaDe=key=>{const v=(DB.config.fontesDia||{})[key||"__eu"];return v?+v:null};
function recDate(k,dia){const [s,e]=periodRange(k);for(let d=new Date(s);d<=e;d.setDate(d.getDate()+1)){const last=new Date(d.getFullYear(),d.getMonth()+1,0).getDate();if(d.getDate()===Math.min(dia,last))return new Date(d)}return null}
function rendEstado(k){if(!modOn("fontes"))return[];const p=planOf(k);if(!p)return[];const out=[],hoje=today0();
  const add=(key,nome,v)=>{const dia=diaDe(key);if(!v||!dia)return;const d=recDate(k,dia);if(d)out.push({nome,v,d,entrou:d<=hoje})};
  for(const n of (DB.config.fontes||[])){const dt=(p.fontesDet||{})[n];add(n,n,dt?(+dt.salario||0)+(+dt.outros||0):(+(p.fontes||{})[n]||0))}
  add("",(DB.config.nome||"").trim()||"Tu",(+p.salario||0)+(+p.outros||0));return out.sort((a,b)=>a.d-b.d)}
/* calculadora do líquido (função pública, Continente): bruto → CGA/SS 11% + ADSE 3,5% + retenção de IRS (tabela I) → líquido; subsídio de refeição por dia.
   Fontes: Despacho n.º 233-A/2026 (tabelas de retenção 2026, Continente), Portaria n.º 51-B/2026/1 (subsídio de refeição 6,15 €), ADSE 3,5% (art. 46.º DL 118/83). Atualizar todos os anos. */
const IRS_TAB={2026:{I:{dep:21.43,rows:[[920,0,0],[1042,.125,["k",2.6,1273.85]],[1108,.157,["k",1.35,1554.83]],[1154,.157,94.71],[1212,.212,158.18],[1819,.241,193.33],[2119,.311,320.66],[2499,.349,401.19],[3305,.3836,487.66],[5547,.3969,531.62],[20221,.4495,823.40],[Infinity,.4717,1272.31]]}}};
const REF_DIA={2026:6.15};
const anoTab=(T,y)=>{const ks=Object.keys(T).map(Number).sort((a,b)=>a-b);let r=ks[0];for(const k of ks)if(k<=y)r=k;return r};
function irsRet(R,y,dep){const ay=anoTab(IRS_TAB,y),t=IRS_TAB[ay].I;if(R<=0)return{v:0,ano:ay};const row=t.rows.find(r=>R<=r[0]);const tx=row[1];
  const pa=Array.isArray(row[2])?tx*row[2][1]*(row[2][2]-R):row[2];const v=Math.max(0,R*tx-pa-(tx>0?t.dep*(+dep||0):0));return{v:Math.round(v*100)/100,ano:ay,tx}}
function calcLiq(c,y){const base=+c.base||0;let bruto=c.modo==="dia"?base*(+c.dias||0):base-(base/30)*(+c.faltas||0);bruto=Math.max(0,Math.round(bruto*100)/100);
  const ss=c.ss===false?0:Math.round(bruto*.11*100)/100,adse=c.adse?Math.round(bruto*.035*100)/100:0;
  const irs=c.irsModo==="manual"?{v:Math.round(bruto*(+c.irsTaxa||0)/100*100)/100,ano:null}:irsRet(bruto,y,c.dep);
  const ref=Math.round((+c.refDia||0)*(+c.refDias||0)*100)/100;
  return{bruto,ss,adse,irs:irs.v,ano:irs.ano,liq:Math.round((bruto-ss-adse-irs.v)*100)/100,ref}}
function openPlanMes(k){const p=planOf(k)||{};const [y,m]=perParts(k);editing={plan:k};const f2=v=>v?(+v).toFixed(2):"";
  const fon=modOn("fontes")?(DB.config.fontes||[]):[],det=p.fontesDet||{};
  const dOf=n=>det[n]||{salario:(p.fontes||{})[n]||0,outros:0,cartao:0};
  const carF=fon.reduce((s,n)=>s+(+dOf(n).cartao||0),0),carG=Math.max(0,Math.round(((+p.cartao||0)-carF)*100)/100);
  const diaBox=key=>{if(!fon.length)return"";const dia=diaDe(key),d=dia&&recDate(k,dia);return `${dia?`<span class="plb-dia">recebe a dia ${dia}</span>`:""}${d?`<span class="plb-st ${d<=today0()?"ok":""}">${d<=today0()?"✓ entrou a ":"entra a "}${fmtDs(iso(d))}</span>`:""}`};
  const bloco=(key,tit,v)=>`<div class="plb" data-plb="${esc(key)}">${tit?`<div class="plb-t"><span class="plb-n">${tit}</span>${diaBox(key)}</div>`:""}
    <div class="two"><div class="field"><label>Salário</label><input type="number" inputmode="decimal" step="0.01" data-pl="sal" value="${f2(v.salario)}" placeholder="0,00"></div>
      <div class="field"><label>Outros (subsídios, extras)</label><input type="number" inputmode="decimal" step="0.01" data-pl="out" value="${f2(v.outros)}" placeholder="0,00"></div></div>
    <label class="toggle plb-c"><input type="checkbox" data-pl="tem" ${+v.cartao?"checked":""}> Recebe cartão refeição</label>
    <div class="field plb-car" ${+v.cartao?"":"hidden"}><label>Cartão refeição</label><input type="number" inputmode="decimal" step="0.01" data-pl="car" value="${f2(v.cartao)}" placeholder="0,00"></div>
    <button type="button" class="btn small plb-calcb">${ico("scale")} Calcular o líquido pelo bruto</button><div class="plb-calc" hidden></div></div>`;
  const eu=(DB.config.nome||"").trim(),euFonte=fon.some(n=>n.toLowerCase()===eu.toLowerCase()),geral=!fon.length||+p.salario||+p.outros||carG||(eu&&!euFonte);
  $("#modal").innerHTML=`<header>Rendimento · ${MESES[m-1]} ${y}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="planForm" autocomplete="off">
    ${fon.map(n=>bloco(n,`${ico("users")} ${esc(n)}`,dOf(n))).join("")}
    ${geral?bloco("",fon.length?(eu&&!euFonte?`${ico("users")} ${esc(eu)}`:"Sem origem"):"",{salario:p.salario,outros:p.outros,cartao:carG}):""}
    <div class="field"><label>Notas</label><input type="text" id="plNot" value="${esc(p.notas||"")}"></div>
    <div class="muted" style="font-size:12px">O rendimento do mês é a soma dos salários e dos outros${fon.length?" de cada origem":""}. O cartão refeição fica só registado.</div></form>
  <div class="actions"><button type="button" class="btn danger" id="plLimpar" style="margin-right:auto" title="Apaga todos os valores deste mês (só fica gravado ao carregar em Guardar)">Limpar</button><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="plansave">Guardar</button></div>`;
  $("#modalBg").classList.add("open");const F=$("#planForm");F.addEventListener("submit",e=>{e.preventDefault();$("[data-act=plansave]").click()});
  $("#plLimpar").addEventListener("click",()=>{F.querySelectorAll("input").forEach(x=>{if(x.type==="checkbox")x.checked=false;else x.value=""});F.querySelectorAll(".plb-car").forEach(f=>f.hidden=true);toast("Valores limpos. Carrega em Guardar para confirmar.");const x=F.querySelector("[data-pl=sal]");x&&x.focus()});
  /* calculadora por bloco */
  const diasUteis=()=>{const [a,b]=periodRange(k);let n=0;for(let d=new Date(a);d<=b;d.setDate(d.getDate()+1)){const w=d.getDay();if(w&&w<6&&!ferSet.has(iso(d)))n++}return n};
  F.querySelectorAll(".plb-calcb").forEach(btn=>btn.addEventListener("click",()=>{const B=btn.closest(".plb"),key=B.dataset.plb,box=B.querySelector(".plb-calc");if(!box.hidden){box.hidden=true;return}
    const du=diasUteis(),cs=(DB.config.calcSal||{})[key]||{},md=((p.calcDet||{})[key])||{};
    const c={modo:cs.modo||"mensal",base:md.base??cs.base??"",dias:md.dias??du,faltas:md.faltas??0,ss:cs.ss!==false,adse:cs.adse!==false,irsModo:cs.irsModo||"tab",irsTaxa:cs.irsTaxa??"",dep:cs.dep??0,refDia:cs.refDia??REF_DIA[anoTab(REF_DIA,y)],refDias:md.refDias??du,refCartao:cs.refCartao===true};
    box.innerHTML=`<div class="cl-g">
      <div class="field"><label>Como recebe</label><select data-c="modo"><option value="mensal" ${c.modo==="mensal"?"selected":""}>Ordenado mensal</option><option value="dia" ${c.modo==="dia"?"selected":""}>Por dia trabalhado</option></select></div>
      <div class="field"><label data-c-lb="base">${c.modo==="dia"?"Valor por dia (bruto)":"Ordenado base (bruto)"}</label><input type="number" inputmode="decimal" step="0.01" data-c="base" value="${c.base}" placeholder="0,00"></div>
      <div class="field" data-c-w="dias" ${c.modo==="dia"?"":"hidden"}><label>Dias trabalhados</label><input type="number" inputmode="numeric" min="0" max="31" data-c="dias" value="${c.dias}"></div>
      <div class="field" data-c-w="faltas" ${c.modo==="dia"?"hidden":""}><label>Dias de falta descontados</label><input type="number" inputmode="numeric" min="0" max="30" data-c="faltas" value="${c.faltas}"></div>
      <div class="field"><label>Dias com subsídio de refeição</label><input type="number" inputmode="numeric" min="0" max="31" data-c="refDias" value="${c.refDias}"></div>
      <div class="field"><label>Subsídio de refeição por dia</label><input type="number" inputmode="decimal" step="0.01" data-c="refDia" value="${c.refDia}"></div>
      <div class="field"><label>IRS (retenção)</label><select data-c="irsModo"><option value="tab" ${c.irsModo!=="manual"?"selected":""}>Tabela I (casados, 2 titulares)</option><option value="manual" ${c.irsModo==="manual"?"selected":""}>Taxa do recibo (%)</option></select></div>
      <div class="field" data-c-w="dep" ${c.irsModo==="manual"?"hidden":""}><label>Dependentes</label><input type="number" inputmode="numeric" min="0" max="9" data-c="dep" value="${c.dep}"></div>
      <div class="field" data-c-w="irsTaxa" ${c.irsModo==="manual"?"":"hidden"}><label>Taxa de IRS (%)</label><input type="number" inputmode="decimal" step="0.1" data-c="irsTaxa" value="${c.irsTaxa}"></div></div>
      <div class="cl-ck"><label class="toggle"><input type="checkbox" data-c="ss" ${c.ss?"checked":""}> CGA / Segurança Social (11%)</label><label class="toggle"><input type="checkbox" data-c="adse" ${c.adse?"checked":""}> ADSE (3,5%)</label><label class="toggle"><input type="checkbox" data-c="refCartao" ${c.refCartao?"checked":""}> Refeição em cartão</label></div>
      <div class="cl-r"></div>
      <div class="cl-a"><span class="muted cl-n"></span><button type="button" class="btn small primary cl-usar">Usar estes valores</button></div>`;
    box.hidden=false;
    const ler=()=>{const o={...c};box.querySelectorAll("[data-c]").forEach(i=>{o[i.dataset.c]=i.type==="checkbox"?i.checked:i.value});return o};
    const pinta=()=>{const o=ler();box.querySelector("[data-c-lb=base]").textContent=o.modo==="dia"?"Valor por dia (bruto)":"Ordenado base (bruto)";
      box.querySelector("[data-c-w=dias]").hidden=o.modo!=="dia";box.querySelector("[data-c-w=faltas]").hidden=o.modo==="dia";box.querySelector("[data-c-w=dep]").hidden=o.irsModo==="manual";box.querySelector("[data-c-w=irsTaxa]").hidden=o.irsModo!=="manual";
      const r=calcLiq(o,y);const ln=(t,v,c2)=>`<div><span>${t}</span><b ${c2?`class="${c2}"`:""}>${v}</b></div>`;
      box.querySelector(".cl-r").innerHTML=ln("Bruto",eur(r.bruto))+(o.ss?ln("CGA / SS (11%)","− "+eur(r.ss)):"")+(o.adse?ln("ADSE (3,5%)","− "+eur(r.adse)):"")+ln("IRS"+(r.ano&&r.ano!==y?` (tabela ${r.ano})`:""),"− "+eur(r.irs))+ln("Líquido",eur(r.liq),"cl-liq")+ln("Subsídio de refeição"+(o.refCartao?" (cartão)":" (no ordenado)"),"+ "+eur(r.ref));
      box.querySelector(".cl-n").textContent=r.ano&&r.ano!==y?`Ainda não há tabelas de ${y}: usa as de ${r.ano}.`:"Estimativa: confirma com o recibo.";return{o,r}};
    let refMexeu=md.refDias!=null;box.querySelector("[data-c=refDias]").addEventListener("input",()=>{refMexeu=true});
    box.addEventListener("input",e=>{const t2=e.target.dataset.c;if(!refMexeu&&(t2==="faltas"||t2==="dias"||t2==="modo")){const o=ler();box.querySelector("[data-c=refDias]").value=Math.max(0,o.modo==="dia"?(+o.dias||0):du-(+o.faltas||0))}});
    box.addEventListener("input",pinta);box.addEventListener("change",pinta);pinta();
    box.querySelector(".cl-usar").addEventListener("click",()=>{const {o,r}=pinta();
      B.querySelector("[data-pl=sal]").value=(r.liq+(o.refCartao?0:r.ref)).toFixed(2);
      const tem=B.querySelector("[data-pl=tem]"),car=B.querySelector("[data-pl=car]");if(o.refCartao&&r.ref){tem.checked=true;B.querySelector(".plb-car").hidden=false;car.value=r.ref.toFixed(2)}else if(!o.refCartao){tem.checked=false;B.querySelector(".plb-car").hidden=true;car.value=""}
      DB.config.calcSal={...(DB.config.calcSal||{}),[key]:{modo:o.modo,base:+o.base||0,ss:!!o.ss,adse:!!o.adse,irsModo:o.irsModo,irsTaxa:+o.irsTaxa||0,dep:+o.dep||0,refDia:+o.refDia||0,refCartao:!!o.refCartao}};
      editing.calcDet={...(editing.calcDet||{}),[key]:{base:+o.base||0,dias:+o.dias||0,faltas:+o.faltas||0,refDias:+o.refDias||0,bruto:r.bruto,liq:r.liq}};
      box.hidden=true;toast("Valores postos. Carrega em Guardar.")})}));
  F.querySelectorAll("[data-pl=tem]").forEach(c=>c.addEventListener("change",()=>{const b=c.closest(".plb"),f=b.querySelector(".plb-car");f.hidden=!c.checked;if(c.checked)f.querySelector("input").focus();else f.querySelector("input").value=""}));
  setTimeout(()=>{const x=F.querySelector("[data-pl=sal]");x&&x.focus()},30)}
function prestPanel(){if(!modOn("prest"))return"";
  const gs=prestGroups(),ativos=gs.filter(g=>g.falta>0.004),feitos=gs.length-ativos.length;
  const divida=ativos.reduce((s,g)=>s+g.falta,0);const cur=curPeriod();
  const prox=[0,1,2,3].map(i=>{const k=addMonths(cur,i);return{k,v:DB.movimentos.filter(m=>m.prest&&periodOf(m)===k&&status(m).k==="pend").reduce((s,m)=>s+gasto(m),0)}});
  if(!UI.prestOpen){const pr=ativos.map(g=>g.prox).filter(Boolean).sort((a,b)=>(a.data||"").localeCompare(b.data||""))[0];
    return `<button class="pline" id="prestPanel" data-act="presttoggle"><span>${ico("card")} ${ativos.length?`Prestações em curso: <b>${ativos.length}</b> · ${eur(divida)} em dívida${pr?` · próxima ${fmtDs(pr.data)}`:""}`:"Sem prestações em curso"}</span><span class="muted" style="margin-left:auto">ver ›</span></button>`}
  return `<div class="panel" id="prestPanel" style="margin-bottom:16px"><h2>${ico("card")} Prestações em curso <span class="tot">${ativos.length?eur(divida)+" <span class=\"muted\" style=\"font-weight:500;font-size:12px\">em dívida</span>":""}</span><button class="btn small" data-act="presttoggle">Fechar</button></h2>
    ${ativos.length?`<div class="pnext">${prox.map(p=>`<div><span class="muted">${MES3[perParts(p.k)[1]-1]}</span><b>${p.v?eur(p.v):"–"}</b></div>`).join("")}</div>
    <div class="goals">${ativos.map(g=>`<div class="goal" data-edit="${g.prox?g.prox.id:g.items[0].id}">
      <div class="goal-h"><div class="goal-n">${catIcon(g.cat)} ${esc(g.nome)}</div><span class="chip pend">${g.feitas}/${g.n} pagas</span></div>
      <div class="goal-v">${eur(g.falta)} <span class="muted">por pagar de ${eur(g.total)}</span></div>
      <div class="gbar"><i style="width:${(g.total?g.pago/g.total*100:0).toFixed(1)}%"></i></div>
      <div class="goal-m">${g.prox?`Próxima: <b>${eur(gasto(g.prox))}</b> a ${fmtD(g.prox.data)}`:""}</div>
      <div class="goal-m muted">Termina a ${fmtD(g.fim)}</div></div>`).join("")}</div>`
    :`<div class="empty">Sem prestações em curso. Para criar, usa <b>Adicionar</b> → “Pagar em prestações”.</div>`}
    ${feitos?`<div class="muted" style="font-size:12.5px;padding:0 18px 14px">✔ ${feitos} ${feitos===1?"compra já paga":"compras já pagas"} na totalidade.</div>`:""}</div>`}
const FILT_ICON='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18M6 12h12M10 19h4"/></svg>';
function openFilters(){
  const f=JSON.parse(JSON.stringify(UI.filtro));f.ord=f.ord||"data";editing={filt:f};
  const ys=yearsAvail();
  const chips=(key,list,multi=true)=>`<div class="catchips" data-fkey="${key}" data-multi="${multi?1:0}">${list.map(([v,t])=>{const on=multi?f[key].includes(v):f[key]===v;return `<button type="button" data-fv="${esc(String(v))}" class="${on?"on":""}">${t}</button>`}).join("")}</div>`;
  $("#modal").innerHTML=`<header>Filtros<button class="iconbtn x" data-act="close">✕</button></header>
  <div class="body filt-grid" id="filtBody"><div class="fcol">
    <div class="field"><label>Ano</label>${chips("anos",ys.map(a=>[a,String(a)]))}</div>
    <div class="field"><label>Mês</label>${chips("meses",MES3.map((n,i)=>[i+1,n]))}</div>
    <div class="field f-ord"><label>Ordenar</label>${chips("ord",[["data","Mais recentes"],["antigos","Mais antigos"],["valor","Maior valor"],["nome","Nome A–Z"],["alt","Alterados"]],false)}</div>
    <div class="frow"><div class="field"><label>Movimento</label>${chips("dir",[["","Todos"],["g","Gastos"],["r","Recebidos"]],false)}</div>
    <div class="field"><label>Tipo</label>${chips("tipo",[["","Todos"],["Fixa","Fixas"],["Variável","Variáveis"]],false)}</div></div>
    <div class="field"><label>Situação</label>${chips("sit",SIT)}</div>
    <div class="field"><label>Valor</label><div class="two"><label class="money"><input type="number" inputmode="decimal" id="fMin" placeholder="mínimo" value="${f.min}"><span>€</span></label><label class="money"><input type="number" inputmode="decimal" id="fMax" placeholder="máximo" value="${f.max}"><span>€</span></label></div></div>
    <label class="toggle"><input type="checkbox" id="fPrestF" ${f.prest?"checked":""}> ${ico("card")} Só prestações</label>
    <div class="muted" id="filtCount" style="font-size:13px"></div></div>
    <div class="fcol"><div class="field"><label>Categorias</label>${chips("cats",DB.config.categorias.map(c=>[c.nome,catIcon(c.nome)+" "+esc(c.nome)]))}</div></div>
  </div>
  <div class="actions"><button class="btn left" data-act="resetfilt">Limpar</button><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="applyfilt">Ver resultados</button></div>`;
  $("#modal").classList.add("wide");$("#modalBg").classList.add("open");
  const read=()=>{f.min=$("#fMin").value;f.max=$("#fMax").value;f.prest=$("#fPrestF").checked;
    const n=DB.movimentos.filter(m=>passa(m,f)).length;$("#filtCount").textContent=`${n} movimentos com estes filtros`;$("[data-act=applyfilt]").textContent=`Ver ${n} resultados`};
  $("#filtBody").addEventListener("click",e=>{const b=e.target.closest("[data-fv]");if(!b)return;const box=b.closest("[data-fkey]"),key=box.dataset.fkey,multi=box.dataset.multi==="1";
    let v=b.dataset.fv;if(key==="anos"||key==="meses")v=+v;
    if(multi){const i=f[key].indexOf(v);i>=0?f[key].splice(i,1):f[key].push(v);b.classList.toggle("on")}
    else{f[key]=v;box.querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b))}read()});
  $("#filtBody").addEventListener("input",read);read()}
function vPlano(){
  const y=UI.ano;const ys=yearsAvail();const cur=curPeriod(),[cy,cm]=perParts(cur);const c0=x=>eur(x).replace(/,00(?=\s*€)/,"");
  const ks=MESES.map((_,i)=>perKey(y,i+1)),rs=ks.map(rendOf),totR=rs.reduce((a,b)=>a+b,0),nR=rs.filter(Boolean).length,maxR=Math.max(1,...rs);
  const extras=ks.reduce((t,k)=>t+(+(planOf(k)||{}).outros||0),0),cartao=ks.reduce((t,k)=>t+(+(planOf(k)||{}).cartao||0),0);
  const ps=DB.poupancas.filter(p=>perParts(p.per)[0]===y),totP=ps.reduce((s,p)=>s+(+p.valor||0),0);
  const mesDef=y===cy?cm:1;
  return `<h1>Plano</h1><div class="sub">Rendimento e poupança de cada mês de ${y}.</div>
  <div class="toolbar"><button class="iconbtn" data-act="yprev">‹</button><select id="selAnoA">${ys.map(a=>`<option ${a===y?"selected":""}>${a}</option>`).join("")}</select><button class="iconbtn" data-act="ynext">›</button>
    <button class="btn small" data-act="copysal">Repetir salário de janeiro</button></div>
  <div class="cards c3"><div class="card hero"><div class="lbl">Rendimento em ${y}</div><div class="val">${eur(totR)}</div><div class="hint">${nR?`média ${c0(totR/nR)}/mês · ${nR} ${nR===1?"mês":"meses"}`:"ainda sem rendimentos"}</div></div>
    <div class="card"><div class="lbl">Poupado em ${y}</div><div class="val" style="color:var(--blue)">${eur(totP)}</div><div class="hint">${totR>0?`${(totP/totR*100).toLocaleString("pt-PT",{maximumFractionDigits:1})}% do rendimento`:"—"}</div></div>
    <div class="card"><div class="lbl">Extras e subsídios</div><div class="val" style="color:var(--green)">${eur(extras)}</div><div class="hint">${cartao?`cartão refeição ${c0(cartao)}`:"outros rendimentos do ano"}</div></div></div>
  ${prestPanel()}
  ${credPanel()}
  <div class="panel" style="margin-bottom:16px"><h2>${ico("cash")} Rendimentos <span class="tot">${eur(totR)}</span></h2>
    ${(()=>{if(perParts(cur)[0]!==y)return"";const est=rendEstado(cur);if(!est.length)return"";const ja=est.filter(x=>x.entrou),fa=est.filter(x=>!x.entrou);
      return `<div class="rend-est">${ico("calendar")}<span>${MESES[cm-1]}: já entrou <b>${eur(ja.reduce((t,x)=>t+x.v,0))}</b>${fa.length?` · falta entrar <b>${eur(fa.reduce((t,x)=>t+x.v,0))}</b> (${fa.map(x=>`${esc(x.nome)} a ${fmtDs(iso(x.d))}`).join(", ")})`:" · tudo recebido"}</span></div>`})()}
    <div class="rend-wrap"><div class="rend-g">${MESES.map((n,i)=>{const k=ks[i],r=rs[i];const p=planOf(k)||{};const est=rendEstado(k),falta=est.filter(x=>!x.entrou).reduce((t,x)=>t+x.v,0);
      const pills=[falta&&est.some(x=>x.entrou)?`<span class="rp fa">falta ${c0(falta)}</span>`:"",+p.outros>0?`<span class="rp ex">+ ${c0(+p.outros)}</span>`:"",+p.cartao>0?`<span class="rp ct" title="Cartão refeição">${ico("food")} ${c0(+p.cartao)}</span>`:"",p.notas?`<span class="rp nt" title="${esc(p.notas)}">${ico("book")}</span>`:""].join("");
      return `<button type="button" class="rend-m ${k===cur?"cur":""} ${k>cur?"fut":""} ${r?"":"vazio"}" data-planedit="${k}" title="${esc(p.notas||"Editar "+n)}"><span class="rm-h"><small>${MES3[i]}</small>${k===cur?`<em>este mês</em>`:""}</span><b>${r?c0(r):"–"}</b><span class="rm-bar"><i style="width:${(r/maxR*100).toFixed(1)}%"></i></span>${pills?`<span class="rend-x">${pills}</span>`:""}</button>`}).join("")}</div>
    <div class="muted" style="font-size:12px">Toca num mês para mudar o salário, outros rendimentos (subsídios, extras), o cartão refeição ou notas.</div></div></div>
  <div class="panel"><h2>${ico("wallet")} Poupança e objetivos <span class="tot">${eur(totP)}</span><button type="button" class="btn small pg-new" data-act="goalnew">+ Objetivo</button></h2>
    <div class="poup-l">${(()=>{const temMeta=d=>{const g=metaOf(d);return +g.objetivo>0||!!g.fim};const ds=[...new Set([...ps.map(p=>p.destino),...(DB.config.destinos||[]).filter(temMeta)])];
      if(!ds.length)return `<div class="empty">Sem poupanças neste ano. Junta a primeira em baixo, ou cria um objetivo (ex.: viagem, carro) para veres quanto falta.</div>`;
      return ds.map(d=>{const it=ps.filter(p=>p.destino===d).sort((a,b)=>a.per.localeCompare(b.per));const tot=it.reduce((s,p)=>s+(+p.valor||0),0);
        const vals=[...new Set(it.map(p=>+p.valor))];const pm=Array(12).fill(0);it.forEach(p=>pm[perParts(p.per)[1]-1]+=(+p.valor||0));const mx=Math.max(1,...pm);const open=UI.poupOpen===d;
        return `<div class="poup-d ${open?"open":""}"><button type="button" class="poup-h" data-act="poupopen" data-d="${esc(d)}"><span class="poup-n"><span class="poup-ic" style="--h:${CONTA_HUE(d)}">${esc(d.trim().charAt(0).toUpperCase())}</span>${esc(d)} <span class="muted">· ${!it.length?"sem depósitos em "+y:vals.length===1&&it.length>1?c0(vals[0])+"/mês × "+it.length:it.length+(it.length===1?" depósito":" depósitos")}</span></span><b>${eur(tot)}</b>
          ${it.length?`<span class="poup-ms">${MES3.map((n,i)=>`<span class="pm ${pm[i]?"on":""} ${perKey(y,i+1)===cur?"cur":""}" title="${MESES[i]}${pm[i]?": "+eur(pm[i]):""}"><span class="pm-b"><i style="height:${pm[i]?Math.max(14,pm[i]/mx*100).toFixed(0):0}%"></i></span><small>${n.charAt(0)}</small></span>`).join("")}</span>`:""}</button>
          ${goalLine(d)}
          ${open?`<div class="poup-it">${it.map(p=>`<div><span>${MESES[perParts(p.per)[1]-1]}</span><span>${eur(p.valor)}</span><button class="delbtn" title="Remover" aria-label="Remover" data-delpoup="${p.id}">${TRASH}</button></div>`).join("")}</div>`:""}</div>`}).join("")})()}</div>
  <div class="np-form"><div class="np-t">Novo depósito</div>
    <label class="np-f"><span>Mês</span><select id="npMes">${MESES.map((n,i)=>`<option value="${i+1}" ${i+1===mesDef?"selected":""}>${n}</option>`).join("")}</select></label>
    <label class="np-f"><span>Destino</span><select id="npDest">${DB.config.destinos.map(d=>`<option>${esc(d)}</option>`).join("")}</select></label>
    <label class="np-f"><span>Valor</span><input type="number" inputmode="decimal" step="0.01" id="npVal" placeholder="0,00 €"></label>
    <button class="btn primary" data-act="addpoup">+ Adicionar</button></div></div>`}

/* ---------- Definições ---------- */
function vDefinicoes(){
  const fs=SYNC?`<div><span class="dot" style="background:var(--green)"></span>Sincronizado com o repositório privado <b>${esc(SYNC.repo)}</b>, encriptado com a tua palavra-passe.</div>
      <div class="toolbar" style="margin:0"><button class="btn small" data-act="syncnow">Sincronizar agora</button><button class="btn small" data-act="syncsetup">Rever configuração</button>${KEY?`<button class="btn small" data-act="passmudar">${ico("lock")} Mudar palavra-passe</button>`:""}</div>`
    :`<div>Os dados estão só neste dispositivo. Configura a sincronização para teres os mesmos dados no telemóvel e no PC.</div>
      <div class="toolbar" style="margin:0"><button class="btn small primary" data-act="syncsetup">Configurar sincronização</button></div>`;
  return `<div class="h1row"><h1>Definições</h1><button class="themebtn rfbtn sm-rf" data-act="refreshapp" title="Atualizar (sincroniza e procura versão nova)" aria-label="Atualizar"><svg class="rf" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 3.5V8h4.5"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20.5V16h-4.5"/></svg></button></div><div class="sub">Dados, regras e listas.</div><div class="settings">
  <div class="panel sec ${secOn("ajuda")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="ajuda">${ico("help")} Ajuda<span class="sec-s">${ajudaOn()?"Dicas ligadas":"Dicas desligadas"}</span><span class="sec-c">›</span></h2><div class="body">
    <label class="toggle"><input type="checkbox" id="cfgAjuda" ${ajudaOn()?"checked":""}> Mostrar ajuda (dicas em cada separador e botão <b>?</b> no topo)</label>
    <div class="toolbar" style="margin:0"><button class="btn small primary" data-act="tutopen" data-p="0">Ver o tutorial</button>${(DB.config.dicas||[]).length?`<button class="btn small" data-act="dicasrepor">Mostrar outra vez as dicas</button>`:""}</div>
    <div class="muted" style="font-size:12px">Desligada, deixam de aparecer as dicas e o tutorial. Fica guardado com os teus dados, em todos os dispositivos.</div></div></div>
  <div class="panel sec ${secOn("nome")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="nome">${ico("users")} O teu nome<span class="sec-s">${DB.config.nome?esc(DB.config.nome):"Sem nome"}</span><span class="sec-c">›</span></h2><div class="body">
    <div class="field" style="max-width:320px"><label>Como te devemos tratar?</label><input type="text" id="cfgNome" maxlength="24" value="${esc(DB.config.nome||"")}" placeholder="Ex.: Paulo"></div>
    <div class="muted" style="font-size:12px">Aparece na saudação ao lado do logótipo ("Boa tarde, Paulo"). Fica guardado com os teus dados, por isso cada pessoa vê o seu nome em todos os dispositivos.</div></div></div>
  <div class="panel sec ${secOn("perfil")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="perfil">${ico("star")} O teu perfil<span class="sec-s">${MODS.filter(m=>modOn(m[0])).length} de ${MODS.length} partes ligadas</span><span class="sec-c">›</span></h2><div class="body">
    <div class="muted" style="font-size:12px">Escolhe as partes da app que usas. O que desligares deixa de aparecer só para ti; fica guardado com os teus dados.</div>
    <div class="mods">${MODS.map(([k,n,d])=>`<label class="toggle mod"><input type="checkbox" data-mod="${k}" ${modOn(k)?"checked":""}><span><b>${n}</b><small>${d}</small></span></label>`).join("")}</div>
    ${perfilCfg()}</div></div>
  <div class="panel sec ${secOn("dados")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="dados">${ico("lock")} Os teus dados<span class="sec-s">${SYNC?"Sincronizado · "+esc(SYNC.repo):"Só neste dispositivo"}</span><span class="sec-c">›</span></h2><div class="body">${fs}
    ${modOn("importar")?`<div class="toolbar" style="margin:0"><button class="btn small primary" data-act="impextrato">${ico("bank")} Importar extrato do banco (CSV)</button></div>`:""}
    <div class="toolbar" style="margin:0"><button class="btn small" data-act="exportxlsx">📊 Exportar para Excel</button><button class="btn small" data-act="exportcsv">CSV simples</button><button class="btn small" data-act="exportjson">Exportar cópia de segurança</button><button class="btn small" data-act="importjson">Importar cópia…</button></div>
    <div class="muted" style="font-size:12px">Os dados são encriptados neste dispositivo antes de saírem. No GitHub só fica um ficheiro ilegível sem a tua palavra-passe. A cópia de segurança exportada não é encriptada: guarda-a em local seguro.</div></div></div>
  <div class="panel sec ${secOn("aspeto")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="aspeto">${ico("palette")} Aspeto<span class="sec-s">${[ESTILOS.find(e=>e[0]===getEstilo())[1],CORES.find(c=>c[0]===getCor())[1],{auto:"Automático",light:"Claro",dark:"Escuro"}[getTheme()]].join(" · ")}</span><span class="sec-c">›</span></h2><div class="body">
    <div class="seg full" id="themeSeg">${[["auto","Automático"],["light","☀️ Claro"],["dark","🌙 Escuro"]].map(([k,n])=>`<button type="button" data-theme-set="${k}" class="${getTheme()===k?"on":""}">${n}</button>`).join("")}</div>
    <div class="muted" style="font-size:12px">"Automático" segue o modo do sistema (claro de dia, escuro à noite, conforme o telemóvel ou o PC).</div>
    <div class="lbl" style="font-weight:650;font-size:13px;margin-top:6px">Estilo</div>
    <div class="estilos">${ESTILOS.map(([k,n,d,b1,b2,b3])=>`<button type="button" class="estilo ${getEstilo()===k?"on":""}" data-estilo-set="${k}"><span class="est-pv" style="--b1:${b1};--b2:${b2};--b3:${b3}"><i></i><i></i><i></i></span><b>${n}</b><small>${d}</small></button>`).join("")}</div>
    ${["neon","retro"].includes(getEstilo())?`<div class="muted" style="font-size:12px">O estilo ${getEstilo()==="neon"?"Futurista é sempre escuro":"Retro é sempre claro"}: o modo claro/escuro não se aplica.</div>`:""}
    <div class="lbl" style="font-weight:650;font-size:13px;margin-top:6px">Cor</div>
    <div class="cores">${CORES.map(([k,n,c1,c2])=>`<button type="button" class="cor ${getCor()===k?"on":""} ${k==="estilo"?"cor-est":""}" data-cor-set="${k}" ${c1?`style="--c1:${c1};--c2:${c2}"`:""} title="${k==="estilo"?"A cor própria de cada estilo":n}"><i></i>${n}</button>`).join("")}</div>
    <label class="toggle" style="margin-top:6px"><input type="checkbox" id="marcasOn" ${marcasOn()?"checked":""}> Mostrar os logótipos das marcas (Netflix, Spotify, Lidl…) em vez do ícone da categoria</label>
    <div class="meus-l"><div class="lbl" style="font-weight:650;font-size:13px">Os teus logótipos <span class="muted" style="font-weight:400">· ${meusLogos().length||"nenhum"}</span></div>
    ${meusLogos().length>6&&!UI.logosAll?`<div class="ml-g">${meusLogos().map(l=>`<div class="av ci marca img" title="${esc(l.k)}"><img src="${l.img}" alt="${esc(l.k)}"></div>`).join("")}</div><button type="button" class="btn small" data-act="logosall" style="align-self:flex-start">Ver e editar os ${meusLogos().length}</button>`:""}
    ${(meusLogos().length<=6||UI.logosAll)?meusLogos().map(l=>`<div class="ml-r"><div class="av ci marca img"><img src="${l.img}" alt=""></div><input type="text" class="ml-k" data-logo="${l.id}" maxlength="30" value="${esc(l.k)}" aria-label="Palavra"><button type="button" class="iconbtn" data-act="logotroca" data-id="${l.id}" title="Trocar imagem">${ico("edit")}</button><button type="button" class="iconbtn" data-act="logodel" data-id="${l.id}" title="Tirar">✕</button></div>`).join("")+(meusLogos().length>6?`<div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn small" data-act="logosall">Mostrar menos</button><button type="button" class="btn small danger" data-act="logostodos">Tirar todos</button></div>`:""):""}
    <div class="ml-n"><input type="text" id="mlNovoK" maxlength="30" placeholder="Palavra (ex.: galp)"><button type="button" class="btn small" data-act="logonovo">+ Imagem…</button></div>
    <input type="file" id="mlF" accept="image/*" hidden>
    <button type="button" class="btn small" data-act="logoimp" style="align-self:flex-start">${ico("export")} Importar vários (zip ou imagens)…</button><input type="file" id="mlZ" accept="image/*,.zip,application/zip" multiple hidden>
    <div class="muted" style="font-size:12px">Para marcas sem logótipo (Galp, Pingo Doce, MEO…): escolhe uma imagem tua e a palavra a procurar na descrição. Também se escolhe ao tocar no ícone ao lado da Descrição de um movimento. Ficam nos teus dados encriptados, em todos os teus dispositivos. Para pôr muitos de uma vez, "Importar vários" aceita um zip ou várias imagens: o nome de cada ficheiro é a palavra (ex.: <b>pingo doce.png</b>).</div></div>
    <div class="tam-box"><label class="lbl2" style="margin-top:4px">Tamanho no ecrã (PC)</label>
    <div class="seg full tam-seg" id="tamSeg">${[["auto","Automático"],["0.9","90%"],["1","100%"],["1.1","110%"],["1.25","125%"],["1.5","150%"]].map(([k,n])=>`<button type="button" data-zoom-set="${k}" class="${(localStorage.getItem("eciclo.zoom")||"auto")===k?"on":""}">${n}</button>`).join("")}</div>
    <div class="muted" style="font-size:12px">Automático ajusta tudo ao tamanho do ecrã de cada PC (letra, botões, espaços). No telemóvel fica sempre igual. Guardado só neste dispositivo.</div></div>
    <div class="muted" style="font-size:12px">Cada estilo tem a sua cor; se escolheres uma aqui, substitui a do estilo. O modo, o estilo e a cor ficam guardados neste dispositivo.</div></div></div>
  ${(()=>{const c=trCfg();return `<div class="panel sec ${secOn("saldo")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="saldo">${ico("carry")} Saldo do mês anterior<span class="sec-s">${c.ativo?"Ligado"+(c.negativo?" · desconta negativo":"")+(c.ano?"":" · cada ano à parte")+(Object.values(c.anos).includes(false)?" · "+Object.keys(c.anos).filter(a=>c.anos[a]===false).join(", ")+" sem saldo":""):"Desligado"}</span><span class="sec-c">›</span></h2><div class="body">
    <label class="toggle"><input type="checkbox" id="trOn" ${c.ativo?"checked":""}> Passar o que sobra para o mês seguinte</label>
    ${c.ativo?`<div class="tr-anos"><span class="lbl2">Em que anos</span><div class="tr-al">${yearsAvail().map(a=>`<label class="toggle"><input type="checkbox" data-tr-ano="${a}" ${c.anos[a]===false?"":"checked"}> ${a}</label>`).join("")}</div></div>`:""}
    <label class="toggle"><input type="checkbox" id="trNeg" ${c.negativo?"checked":""} ${c.ativo?"":"disabled"}> Se fechar em negativo, descontar no seguinte</label>
    <label class="toggle"><input type="checkbox" id="trAno" ${c.ano?"checked":""} ${c.ativo?"":"disabled"}> Passar o saldo de dezembro para janeiro do ano seguinte</label>
    <div class="muted" style="font-size:12px">Aparece no Mensal como “Saldo de …”. Num ano desmarcado, nenhum mês desse ano recebe o saldo do anterior. Sem a última caixa, cada ano começa do zero em janeiro. Grava logo ao marcar.</div></div></div>`})()}
  <div class="panel sec ${secOn("mes")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="mes">${ico("calendar")} Mês e ordenado<span class="sec-s">${(DB.config.mesCalendario?"Mês de calendário":"Dia "+DB.config.diaOrdenado)+" · "+DB.config.feriados.filter(f=>+f.slice(0,4)===new Date().getFullYear()).length+" feriados este ano"}</span><span class="sec-c">›</span></h2><div class="body">
    <label class="toggle"><input type="checkbox" id="cfgCal" ${DB.config.mesCalendario?"checked":""}> Usar o mês de calendário (do dia 1 ao último dia do mês)</label>
    ${DB.config.mesCalendario?`<div class="muted" style="font-size:12px">Cada mês vai de 1 a 31 (ou 28, 29, 30), como numa folha de Excel. Desliga para contar de ordenado a ordenado.</div>`:`<div class="field" style="max-width:260px"><label>Dia do ordenado</label><input type="number" min="1" max="31" id="cfgDia" value="${DB.config.diaOrdenado}"></div>
    <div class="muted" style="font-size:12px">Se calhar ao fim de semana ou feriado, conta o dia útil seguinte. O mês vai desse dia até à véspera do ordenado seguinte.</div>
    <div><button class="btn small primary" data-act="savecfg">Guardar dia</button></div>`}
    ${ferPanel()}</div></div>
  ${catPanel()}
  <div class="panel sec ${secOn("disp")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="disp">${ico("door")} Este dispositivo<span class="sec-s">${"Terminar sessão"}</span><span class="sec-c">›</span></h2><div class="body"><div class="muted">Termina a sessão: apaga deste dispositivo os dados, o token e a chave. Os dados sincronizados continuam no repositório.</div><div><button class="btn small danger" data-act="wipe">Terminar sessão neste dispositivo</button></div></div></div>
  </div>`}

/* ================= Modal de movimento ================= */
let editing=null;
function openEditor(mv,preset={}){
  const isNew=!mv;
  editing=mv?{...mv}:{id:uid(),data:iso(today0()),desc:"",valor:null,cat:"",tipo:"Variável",pausado:false,ajuste:null,nota:"",...preset};
  if(isNew&&UI.view==="mensal"&&UI.per!==curPeriod()&&!preset.data){const [s]=periodRange(UI.per);editing.data=iso(s)}
  const rec=editing.valor!=null&&editing.valor<0;
  const descs=[...new Set(DB.movimentos.map(m=>m.desc))].sort();
  const ys=yearsAvail();
  $("#modal").innerHTML=`<header>${isNew?"Novo movimento":"Editar movimento"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="mvForm" autocomplete="off">
    <div class="seg full kind" id="kind"><button type="button" data-k="g" class="${rec?"":"on"}">− Gasto</button><button type="button" data-k="r" class="${rec?"on":""}">+ Recebido</button></div>
    <label class="amount"><input type="number" inputmode="decimal" step="0.01" min="0" id="fVal" value="${editing.valor==null?"":Math.abs(editing.valor)}" placeholder="0,00" aria-label="Valor"><span>€</span></label>
    <div class="field"><label>Descrição</label><div class="desc-w"><button type="button" id="fDescAv" title="Escolher o logótipo">${avMov({desc:editing.desc||"",cat:editing.cat||""})}</button><input type="text" id="fDesc" placeholder="Ex.: Supermercado, Gasolina, Apple…" enterkeyhint="done" list="descList" value="${esc(editing.desc)}" required></div><datalist id="descList">${descs.map(d=>`<option value="${esc(d)}">`).join("")}</datalist></div><input type="file" id="fLogoF" accept="image/*" hidden><div class="logo-box" id="logoBox" hidden></div>
    <div class="two"><div class="field"><label>Data</label><input type="date" id="fData" value="${editing.data||""}"></div>
      <div class="field"><label>Tipo</label><div class="seg full" id="tipoSeg"><button type="button" data-t="Fixa">Fixa</button><button type="button" data-t="Variável">Variável</button></div><input type="hidden" id="fTipo" value="${editing.tipo==="Fixa"?"Fixa":"Variável"}"></div></div>
    <div class="field"><label>Categoria</label><div class="catchips" id="catChips">${DB.config.categorias.map(c=>`<button type="button" data-c="${esc(c.nome)}">${catIcon(c.nome)} ${esc(c.nome)}</button>`).join("")}</div><input type="hidden" id="fCat" value="${esc(editing.cat||"")}"></div>
    ${isNew&&modOn("prest")?`<div class="prestwrap"><label class="toggle"><input type="checkbox" id="fPrest"> ${ico("card")} Pagar em prestações</label>
      <div id="prestBox" style="display:none;margin-top:10px"><div class="field"><label>Número de prestações</label><div class="seg full" id="prestN">${[2,3,4,6,12].map(n=>`<button type="button" data-n="${n}" class="${n===3?"on":""}">${n}x</button>`).join("")}</div></div>
      <div class="muted" id="prestInfo" style="font-size:12.5px;margin-top:8px"></div></div></div>`:(editing.prest?`<div class="prestwrap"><b>${ico("card")} Prestação ${editing.prest.n}/${editing.prest.total}</b> <span class="muted">de “${esc(editing.prest.nome)}” (${eur(editing.prest.compra)})</span>
      <div style="margin-top:8px"><button type="button" class="btn small danger" data-act="delprest">Apagar todas as prestações desta compra</button></div></div>`:"")}
    ${(DB.config.bancos||[]).length?`<div class="field"><label>Pago com</label><select id="fBanco"><option value="">${esc(gerNome())}${/principal/i.test(gerNome())?"":" (principal)"}</option>${(()=>{const L=DB.config.bancos||[],sb=editing.banco||preset.banco||"",o=t=>L.filter(b=>t==="prazo"?b.tipo==="prazo":b.tipo!=="prazo").map(b=>`<option value="${b.id}" ${b.id===sb?"selected":""}>${esc(b.nome||"Sem nome")} · ${eur(bSaldo(b))}</option>`).join("");const a=o("ordem"),z=L.filter(b=>b.tipo==="prazo"&&b.id===sb).map(b=>`<option value="${b.id}" selected>${esc(b.nome||"Sem nome")} · ${eur(bSaldo(b))}</option>`).join("");return (a?`<optgroup label="Contas à ordem">${a}</optgroup>`:"")+(z?`<optgroup label="Contas investimento">${z}</optgroup>`:"")})()}</select></div>`:""}
    <label class="toggle"><input type="checkbox" id="fPaus" ${editing.pausado?"checked":""}> Pausado (não conta nos gastos)</label>
    <details ${editing.ajuste||editing.nota?"open":""}><summary>Mais opções</summary><div style="display:grid;gap:12px;margin-top:10px">
      <div class="field"><label>Contar noutro mês (opcional)</label><div class="two"><select id="fAjM"><option value="">Automático (pela data)</option>${MESES.map((n,i)=>`<option value="${i+1}" ${editing.ajuste&&perParts(editing.ajuste)[1]===i+1?"selected":""}>${n}</option>`).join("")}</select>
        <select id="fAjY">${ys.map(a=>`<option ${editing.ajuste?(perParts(editing.ajuste)[0]===a?"selected":""):(a===(UI.per?perParts(UI.per)[0]:new Date().getFullYear())?"selected":"")}>${a}</option>`).join("")}</select></div></div>
      <div class="field"><label>Pessoa / destinatário <span class="muted" style="font-weight:500">(para Transferências)</span></label><input type="text" id="fPessoa" list="pessoaList" value="${esc(editing.pessoa||"")}" placeholder="${esc(pessoaAuto(editing)||"Automático pela descrição")}"><datalist id="pessoaList">${[...new Set(transfMovs().map(x=>x.p))].sort().map(n=>`<option value="${esc(n)}">`).join("")}</datalist></div>
      <div class="field"><label>Notas</label><input type="text" id="fNota" value="${esc(editing.nota||"")}"></div></div></details>
    <div class="muted" id="fInfo" style="font-size:12px"></div>
  </form>
  <div class="actions">${isNew?"":`<button class="btn danger left" data-act="del">Apagar</button><button class="btn left" data-act="dup">Duplicar</button>`}
    <button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="savemv">Guardar</button></div>`;
  $("#modalBg").classList.add("open");
  const info=()=>{const d=$("#fData").value;const am=$("#fAjM").value;let k=null;
    if(am)k=perKey(+$("#fAjY").value,+am);else if(d)k=periodOfDate(parseISO(d));
    const bk=$("#fBanco")&&$("#fBanco").value;
    $("#fInfo").textContent=bk?`Pago com ${bancoNome(bk)}: não conta no plafond do mês, só desce o saldo dessa conta.`:k?`Conta para ${MESES[perParts(k)[1]-1]} de ${perParts(k)[0]}.`:"Sem data: escolhe o mês em “Mais opções”."};
  ["fData","fAjM","fAjY","fBanco"].forEach(id=>$("#"+id)&&$("#"+id).addEventListener("change",info));info();
  if(isNew&&$("#fPrest")){const pinfo=()=>{const on=$("#fPrest").checked;$("#prestBox").style.display=on?"":"none";if(!on)return;
      const n=+$("#prestN .on").dataset.n,v=parseFloat($("#fVal").value)||0,d=$("#fData").value;
      const parts=splitAmount(v,n);let txt=v?`O valor acima é o <b>total da compra</b>: ${n} prestações de <b>${eur(parts[0])}</b>${parts[n-1]!==parts[0]?` (a última de ${eur(parts[n-1])})`:""}.`:"Escreve em cima o valor total da compra.";
      if(d){const last=addMonthsDate(d,n-1);txt+=` Da 1.ª a ${fmtD(d)} até à última a ${fmtD(last)}.`}else txt+=" Escolhe a data da 1.ª prestação.";
      $("#prestInfo").innerHTML=txt};
    $("#fPrest").addEventListener("change",()=>{if($("#fPrest").checked&&$("#kind .on").dataset.k==="r"){$("#fPrest").checked=false;toast("As prestações são só para gastos");return}pinfo()});
    $("#prestN").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;$("#prestN").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));pinfo()});
    ["fVal","fData"].forEach(id=>$("#"+id).addEventListener("input",pinfo));}
  const sync=()=>{$("#tipoSeg").querySelectorAll("button").forEach(b=>b.classList.toggle("on",b.dataset.t===$("#fTipo").value));
    $("#catChips").querySelectorAll("button").forEach(b=>b.classList.toggle("on",b.dataset.c===$("#fCat").value))};sync();
  $("#tipoSeg").addEventListener("click",e=>{const b=e.target.closest("button");if(b){$("#fTipo").value=b.dataset.t;sync()}});
  $("#catChips").addEventListener("click",e=>{const b=e.target.closest("button");if(b){$("#fCat").value=$("#fCat").value===b.dataset.c?"":b.dataset.c;sync()}});
  const descAv=()=>{if(logoImg)return;const a=$("#fDescAv");if(a)a.innerHTML=avMov({desc:$("#fDesc").value,cat:$("#fCat")?$("#fCat").value:""})};
  let logoImg=null;
  const logoBox=()=>{const bx=$("#logoBox"),d=$("#fDesc").value,b=marcaDe(d),meu=b&&b.meu?meusLogos().find(l=>l.id===b.meu):null;
    if(!logoImg&&!meu){bx.hidden=true;return}const img=logoImg||meu.img;bx.hidden=false;
    bx.innerHTML=`<div class="av ci marca img"><img src="${img}" alt=""></div><div class="lb-f"><label>Usar nas descrições com a palavra</label><input type="text" id="logoK" maxlength="30" value="${esc(meu&&!logoImg?meu.k:logoPalavra(d))}" placeholder="Ex.: galp"></div>
    <div class="lb-a"><button type="button" class="btn small" id="logoTrocar">Trocar</button>${meu&&!logoImg?`<button type="button" class="btn small danger" id="logoTirar">Tirar</button>`:`<button type="button" class="btn small" id="logoCanc">Cancelar</button><button type="button" class="btn small primary" id="logoOk">Guardar</button>`}</div>`;
    $("#logoTrocar").onclick=()=>$("#fLogoF").click();
    if($("#logoTirar"))$("#logoTirar").onclick=()=>{logoApagar(meu.id);changedQuiet();logoImg=null;descAv();logoBox();toast("Logótipo tirado")};
    if($("#logoCanc"))$("#logoCanc").onclick=()=>{logoImg=null;descAv();logoBox()};
    if($("#logoOk"))$("#logoOk").onclick=()=>{if(logoGuardar($("#logoK").value,logoImg,meu&&meu.id)){changedQuiet();logoImg=null;descAv();logoBox();toast("Logótipo guardado")}};
    if(meu&&!logoImg)$("#logoK").onchange=()=>{if(logoGuardar($("#logoK").value,null,meu.id)){changedQuiet();descAv()}}};
  $("#fDescAv").addEventListener("click",()=>{const b=marcaDe($("#fDesc").value);if(b&&b.meu&&$("#logoBox").hidden&&!logoImg){logoBox();return}$("#fLogoF").click()});
  $("#fLogoF").addEventListener("change",async e=>{const f=e.target.files[0];e.target.value="";if(!f)return;
    try{logoImg=await logoLer(f);$("#fDescAv").innerHTML=`<div class="av ci marca img"><img src="${logoImg}" alt=""></div>`;logoBox();setTimeout(()=>{const k=$("#logoK");if(k&&!k.value)k.focus()},30)}catch(err){toast(err.message)}});
  $("#fDesc").addEventListener("input",()=>{if(!logoImg)descAv()});
  $("#catChips").addEventListener("click",()=>setTimeout(descAv,0));
  $("#fDesc").addEventListener("change",()=>{setTimeout(descAv,0);const last=sortedMovs().reverse().find(m=>m.desc===$("#fDesc").value);
    if(last&&isNew){$("#fCat").value=last.cat||"";$("#fTipo").value=last.tipo;sync();if(!$("#fVal").value&&last.valor!=null)$("#fVal").value=Math.abs(last.valor)}});
  $("#kind").addEventListener("click",e=>{const b=e.target.closest("button");if(!b)return;$("#kind").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b))});
  $("#mvForm").addEventListener("submit",e=>{e.preventDefault();saveEditor()});
  setTimeout(()=>(isNew?$("#fVal"):$("#fDesc")).focus(),30)}
function closeModal(){const wasTut=editing&&editing.tut;$("#modal").classList.remove("wide");$("#modalBg").classList.remove("open");editing=null;if(wasTut&&!DB.config.tutVisto){DB.config.tutVisto=true;changed()}if(reloadPending){const m=reloadPending;reloadPending=null;setTimeout(()=>reloadApp(m),300)}}
function saveEditor(){
  const desc=$("#fDesc").value.trim();if(!desc){$("#fDesc").focus();toast("Falta a descrição");return}
  const vs=$("#fVal").value;let v=vs===""?null:Math.abs(parseFloat(vs));
  if(v!=null&&$("#kind .on").dataset.k==="r")v=-v;
  const am=$("#fAjM").value;
  const m={...editing,desc,valor:v==null?null:Math.round(v*100)/100,data:$("#fData").value||null,tipo:$("#fTipo").value,cat:$("#fCat").value,
    pausado:$("#fPaus").checked,ajuste:am?perKey(+$("#fAjY").value,+am):null,nota:$("#fNota").value.trim(),pessoa:$("#fPessoa").value.trim()||undefined};
  if(!m.pessoa)delete m.pessoa;
  const fb=$("#fBanco");if(fb){if(fb.value)m.banco=fb.value;else delete m.banco}
  if(m.banco){if(!m.data){toast("Indica a data");return}if($("#fPrest")&&$("#fPrest").checked){toast("As prestações são só para a conta principal");return}}
  if(!m.data&&!m.ajuste){toast("Indica a data ou o mês");return}
  // se o mês automático for igual ao ajuste, limpa o ajuste
  if(m.ajuste&&m.data&&periodOfDate(parseISO(m.data))===m.ajuste)m.ajuste=null;
  const pr=$("#fPrest");
  if(pr&&pr.checked){
    if(!m.data){toast("Indica a data da 1.ª prestação");return}
    if(!(m.valor>0)){toast("Indica o valor total da compra");return}
    const n=+$("#prestN .on").dataset.n,parts=splitAmount(m.valor,n),grupo=uid();
    for(let k=0;k<n;k++){const d=addMonthsDate(m.data,k);
      DB.movimentos.push({...m,id:uid(),valor:parts[k],data:d,ajuste:null,prest:{grupo,n:k+1,total:n,nome:desc,compra:m.valor}})}
    closeModal();changed();toast(`${n} prestações criadas ✔`);return}
  const i=DB.movimentos.findIndex(x=>x.id===m.id);
  if(i>=0){const o=DB.movimentos[i],seg=fixaSeg(o);const dia=d=>d?+d.slice(8,10):null;
    const mud=o.tipo==="Fixa"&&m.tipo==="Fixa"&&seg.length&&(o.valor!==m.valor||dia(o.data)!==dia(m.data)||o.desc!==m.desc||o.cat!==m.cat);
    if(mud){fixaPergunta(o,m,seg);return}}
  if(i<0&&m.tipo==="Fixa"&&!m.prest&&periodOf(m)){fixaNova(m);return}
  if(i>=0)DB.movimentos[i]=m;else DB.movimentos.push(m);
  closeModal();changed();toast("Guardado ✔")}
/* fixa nova: só neste mês ou também nos meses seguintes (até dezembro ou mais um ano) */
function fixaNovaMeses(m,ate){const p=periodOf(m),d=N0(m.desc),out=[];let k=addMonths(p,1);
  while(k<=ate){if(!DB.movimentos.some(x=>x.tipo==="Fixa"&&!x.prest&&N0(x.desc)===d&&(x.cat||"")===(m.cat||"")&&periodOf(x)===k))out.push(k);k=addMonths(k,1)}return out}
function fixaNova(m){const p=periodOf(m),[y,mm]=perParts(p);editing={...editing,_fn:m};
  const opts=[];if(mm<12)opts.push([perKey(y,12),"até dezembro de "+y]);opts.push([perKey(y+1,12),"até dezembro de "+(y+1)]);
  const nome=k=>{const [a,b]=perParts(k);return MES3[b-1]+" "+a};
  $("#modal").innerHTML=`<header>Nova despesa fixa<button class="iconbtn x" data-act="close">✕</button></header>
  <div class="body"><div style="font-size:14.5px"><b>${esc(m.desc)}</b>${m.valor!=null?" · "+eur(Math.abs(m.valor)):""} em ${nome(p)}</div>
    <div class="field"><label>Pôr também nos meses seguintes</label><select id="fnAte">${opts.map(([k,t])=>`<option value="${k}">${t}</option>`).join("")}</select></div>
    <div class="muted" style="font-size:13px" id="fnInfo"></div></div>
  <div class="actions fx-act"><button class="btn" data-act="fnso">Só este mês</button><button class="btn primary" data-act="fnseg">Este e os seguintes</button></div>`;
  const inf=()=>{const ks=fixaNovaMeses(m,$("#fnAte").value);$("#fnInfo").textContent=ks.length?`Fica em mais ${ks.length} ${ks.length===1?"mês":"meses"} (${nome(ks[0])}${ks.length>1?" a "+nome(ks[ks.length-1]):""}), no mesmo dia. Os meses que já a têm não mudam.`:"Já está em todos esses meses."};
  $("#fnAte").addEventListener("change",inf);inf()}
function fixaNovaAplica(todos){const m=editing._fn;DB.movimentos.push(m);let n=0;
  if(todos){const dd=m.data?+m.data.slice(8,10):null;
    for(const k of fixaNovaMeses(m,$("#fnAte").value)){const nm={...m,id:uid()};delete nm.u;
      if(dd){nm.data=diaNoPeriodo(k,dd,null);nm.ajuste=null;if(!nm.data){nm.data=null;nm.ajuste=k}}else nm.ajuste=k;
      DB.movimentos.push(nm);n++}}
  closeModal();changed();toast(todos&&n?`Guardado neste mês e em mais ${n} ✔`:"Guardado ✔")}
/* fixas: a mesma despesa nos meses seguintes (mesma descrição e categoria, tipo Fixa, sem prestações) */
function fixaSeg(o){if(!o||o.tipo!=="Fixa"||o.prest)return[];const p=periodOf(o);if(!p)return[];const d=N0(o.desc);
  return DB.movimentos.filter(x=>x.id!==o.id&&x.tipo==="Fixa"&&!x.prest&&N0(x.desc)===d&&(x.cat||"")===(o.cat||"")&&(periodOf(x)||"")>p)}
function fixaPergunta(o,m,seg){editing={...editing,_fx:{o,m,ids:seg.map(x=>x.id)}};const ms=[...new Set(seg.map(x=>periodOf(x)))].sort();
  const lst=ms.slice(0,4).map(k=>{const [y,mm]=perParts(k);return MES3[mm-1]+(y!==perParts(periodOf(o))[0]?" "+y:"")}).join(", ")+(ms.length>4?"…":"");
  const dia=d=>d?+d.slice(8,10):null,ch=[];if(o.valor!==m.valor)ch.push(`valor ${o.valor==null?"—":eur(Math.abs(o.valor))} → <b>${m.valor==null?"—":eur(Math.abs(m.valor))}</b>`);
  if(dia(o.data)!==dia(m.data)&&m.data)ch.push(`dia ${dia(o.data)||"—"} → <b>${dia(m.data)}</b>`);if(o.desc!==m.desc)ch.push(`nome → <b>${esc(m.desc)}</b>`);if(o.cat!==m.cat)ch.push(`categoria → <b>${esc(m.cat)}</b>`);
  $("#modal").innerHTML=`<header>Mudar a despesa fixa<button class="iconbtn x" data-act="close">✕</button></header>
  <div class="body"><div style="font-size:14.5px"><b>${esc(o.desc)}</b>: ${ch.join(" · ")}</div>
    <div class="muted" style="font-size:13px">Esta fixa também está em ${ms.length} ${ms.length===1?"mês seguinte":"meses seguintes"} (${lst}). Os meses anteriores não mudam, e o que já está pago continua pago.</div></div>
  <div class="actions fx-act"><button class="btn" data-act="fxeste">Só este mês</button><button class="btn primary" data-act="fxseg">Este e os seguintes</button></div>`}
/* data com o dia d dentro do período k (o período atravessa dois meses de calendário) */
function diaNoPeriodo(k,d,fallback){const [a,b]=periodRange(k);if(!a||!b)return fallback;let best=null,dist=Infinity;
  for(const base of [a,b]){const y=base.getFullYear(),m=base.getMonth(),last=new Date(y,m+1,0).getDate();const t=new Date(y,m,Math.min(d,last));if(t>=a&&t<=b)return iso(t);
    /* o dia cai fora do período (ex.: o ordenado passou para o dia útil seguinte): usa o dia do período mais próximo */
    const c=t<a?a:b,dd=Math.abs(t-c);if(dd<dist){dist=dd;best=c}}
  return best?iso(best):fallback}
function fixaAplica(todos){const {o,m,ids}=editing._fx;const i=DB.movimentos.findIndex(x=>x.id===o.id);if(i>=0)DB.movimentos[i]=m;
  let n=0;if(todos){const dia=d=>d?+d.slice(8,10):null,dNovo=dia(m.data),mudaDia=m.data&&dia(o.data)!==dNovo;
    for(const x of DB.movimentos){if(!ids.includes(x.id))continue;
      if(o.valor!==m.valor)x.valor=m.valor;if(o.desc!==m.desc)x.desc=m.desc;if(o.cat!==m.cat)x.cat=m.cat;
      if(mudaDia&&x.data)x.data=diaNoPeriodo(periodOf(x),dNovo,x.data);n++}}
  closeModal();changed();toast(todos?`Mudado neste mês e em ${n} ${n===1?"seguinte":"seguintes"} ✔`:"Mudado só neste mês ✔")}
function splitAmount(v,n){const c=Math.round(v*100),base=Math.floor(c/n),out=Array(n).fill(base);out[n-1]=c-base*(n-1);return out.map(x=>x/100)}
function addMonthsDate(isoD,k){const d=parseISO(isoD);const t=new Date(d.getFullYear(),d.getMonth()+k,1);const last=new Date(t.getFullYear(),t.getMonth()+1,0).getDate();t.setDate(Math.min(d.getDate(),last));return iso(t)}
function prestGroups(){const g={};for(const m of DB.movimentos){if(!m.prest)continue;(g[m.prest.grupo]=g[m.prest.grupo]||[]).push(m)}
  return Object.values(g).map(items=>{items.sort((a,b)=>a.prest.n-b.prest.n);const p=items[0].prest;
    const pago=items.filter(x=>status(x).k==="pago").reduce((s,x)=>s+gasto(x),0),total=items.reduce((s,x)=>s+gasto(x),0);
    const prox=items.find(x=>status(x).k==="pend");
    return{grupo:p.grupo,nome:p.nome,compra:p.compra,total,pago,falta:Math.max(0,total-pago),n:items.length,feitas:items.filter(x=>status(x).k==="pago").length,
      fim:items[items.length-1].data,prox,cat:items[0].cat,items}}).sort((a,b)=>(a.prox?.data||"9999").localeCompare(b.prox?.data||"9999"))}

/* ================= Ações ================= */
function copyFixas(){
  const k=UI.per,prev=addMonths(k,-1);const src=movsOf(prev).filter(m=>m.tipo==="Fixa");
  const existing=new Set(movsOf(k).filter(m=>m.tipo==="Fixa").map(m=>m.desc));let n=0;
  for(const m of src){if(existing.has(m.desc))continue;
    let data=null;if(m.data){const d=parseISO(m.data);const nd=new Date(d.getFullYear(),d.getMonth()+1,1);nd.setDate(Math.min(d.getDate(),new Date(nd.getFullYear(),nd.getMonth()+1,0).getDate()));data=iso(nd)}
    const nm={...m,id:uid(),data,ajuste:m.ajuste?addMonths(m.ajuste,1):null};delete nm.prest;DB.movimentos.push(nm);n++}
  if(n){changed();toast(`${n} despesas fixas copiadas`)}else toast("Não há fixas novas para copiar")}
function bindView(){
  const on=(sel,ev,fn)=>{const e=$(sel);if(e)e.addEventListener(ev,fn)};
  on("#selAno","change",e=>{UI.per=perKey(+e.target.value,perParts(UI.per)[1]);render()});
  on("#segMes","click",e=>{const b=e.target.closest("button");if(b){UI.per=perKey(perParts(UI.per)[0],+b.dataset.m);render()}});
  {const sm=$("#segMes .on");if(sm&&sm.scrollIntoView&&window.innerWidth<700)sm.parentElement.scrollLeft=sm.offsetLeft-sm.parentElement.clientWidth/2+sm.clientWidth/2}
  on("#selAnoA","change",e=>{UI.ano=+e.target.value;render()});
  const ff=(id,key)=>on(id,id==="#fq"?"input":"change",e=>{UI.filtro[key]=e.target.value;UI.movLim=60;const pos=e.target.selectionStart;render();if(id==="#fq"){const q=$("#fq");q.focus();q.setSelectionRange(pos,pos)}});
  ff("#fq","q");ff("#ford","ord");
  if(!window.__rsz){window.__rsz=1;let wasSmall=window.innerWidth<=700,tm;window.addEventListener("resize",()=>{clearTimeout(tm);tm=setTimeout(()=>{const sm=window.innerWidth<=700;if(sm!==wasSmall){wasSmall=sm;if(!editing)render()}},150)})}
  document.querySelectorAll(".ch-hit").forEach(h=>{const i=+h.dataset.i;
    h.addEventListener("pointerenter",e=>{if(e.pointerType==="mouse")chTip(i)});h.addEventListener("pointerleave",e=>{if(e.pointerType==="mouse")chTip(null)});
    h.addEventListener("pointerdown",e=>{h._pt=e.pointerType});
    h.addEventListener("click",()=>{if(h._pt==="mouse"||UI.chSel===i){UI.per=perKey(UI.ano,i+1);setView("mensal")}else chTip(i)})});
  document.querySelectorAll("[data-mod]").forEach(x=>x.addEventListener("change",()=>{DB.config.modulos={...(DB.config.modulos||{}),[x.dataset.mod]:x.checked};changed();toast((x.checked?"Ligado: ":"Desligado: ")+MODS.find(m=>m[0]===x.dataset.mod)[1])}));
  document.querySelectorAll("[data-fon]").forEach(x=>x.addEventListener("change",()=>{const L=DB.config.fontes=DB.config.fontes||[],i=+x.dataset.fon,old=L[i],nv=x.value.trim().slice(0,24);
    if(!nv||L.some((n,j)=>j!==i&&n.toLowerCase()===nv.toLowerCase())){x.value=old||"";if(nv)toast("Já existe essa origem");return}
    L[i]=nv;if(old&&old!==nv){const FD=DB.config.fontesDia||{};if(old in FD){FD[nv]=FD[old];delete FD[old]}for(const p of DB.plano){if(p.fontes&&old in p.fontes){p.fontes[nv]=p.fontes[old];delete p.fontes[old]}if(p.fontesDet&&old in p.fontesDet){p.fontesDet[nv]=p.fontesDet[old];delete p.fontesDet[old]}}}changed()}));
  document.querySelectorAll("[data-fdia]").forEach(x=>x.addEventListener("change",()=>{const FD=DB.config.fontesDia=DB.config.fontesDia||{},k=x.dataset.fdia||"__eu",d=Math.round(+x.value);if(d>=1&&d<=31)FD[k]=d;else delete FD[k];changed()}));
  document.querySelectorAll("[data-pn],[data-pp]").forEach(x=>x.addEventListener("change",()=>{const P=DB.config.partilha,i=+(x.dataset.pn??x.dataset.pp);if(x.dataset.pn!==undefined){const old=P.pessoas[i].nome,nv=x.value.trim().slice(0,24);P.pessoas[i].nome=nv;if(old&&old!==nv)for(const o of Object.values(P.pctCat||{}))if(old in o){o[nv]=o[old];delete o[old]}}else P.pessoas[i].pct=Math.max(0,Math.min(100,+x.value||0));changed()}));
  document.querySelectorAll("[data-pcc]").forEach(x=>x.addEventListener("change",()=>{const P=DB.config.partilha;P.pctCat=P.pctCat||{};const c=x.dataset.pcc,n=x.dataset.pcp,o=P.pctCat[c]=P.pctCat[c]||{};
    if(x.value==="")delete o[n];else o[n]=Math.max(0,Math.min(100,+x.value||0));if(!Object.keys(o).length)delete P.pctCat[c];changed()}));
  on("#cfgFundoM","change",e=>{const F=DB.config.fundo=DB.config.fundo||{meses:6,cats:[]};F.meses=Math.max(1,Math.min(24,Math.round(+e.target.value)||6));changed()});
  document.querySelectorAll("[data-bn],[data-bs],[data-bt]").forEach(x=>x.addEventListener("change",()=>{const b=(DB.config.bancos||[]).find(z=>z.id===(x.dataset.bn||x.dataset.bs||x.dataset.bt));if(!b)return;
    if(x.dataset.bn)b.nome=x.value.trim().slice(0,30);else if(x.dataset.bt)b.tipo=x.value;else{b.saldo=Math.round(+x.value*100)/100||0;b.data=iso(today0())}changedQuiet()}));
  on("#cfgCal","change",e=>{DB.config.mesCalendario=e.target.checked;UI.per=curPeriod();UI.ano=perParts(UI.per)[0];changed();toast(e.target.checked?"Meses de 1 ao fim do mês":"Meses de ordenado a ordenado")});
  on("#cfgAjuda","change",e=>{DB.config.ajuda=e.target.checked;changed();toast(e.target.checked?"Ajuda ligada":"Ajuda desligada")});
  on("#cfgNome","change",e=>{DB.config.nome=e.target.value.trim().slice(0,24);changed();toast(DB.config.nome?"Olá, "+DB.config.nome+"!":"Nome apagado")});
  on("#trOn","change",()=>{DB.config.transitar={...(DB.config.transitar||{}),ativo:$("#trOn").checked,desde:trCfg().desde,negativo:$("#trNeg").checked,ano:$("#trAno")?$("#trAno").checked:trCfg().ano};changed();toast($("#trOn")&&DB.config.transitar.ativo?"Saldo transitado ligado":"Saldo transitado desligado")});
  document.querySelectorAll("[data-tr-ano]").forEach(x=>x.addEventListener("change",()=>{const t=DB.config.transitar={...(DB.config.transitar||{})};t.anos={...(t.anos||{}),[x.dataset.trAno]:x.checked};changed();toast(x.checked?`Em ${x.dataset.trAno} o saldo passa de mês para mês ✔`:`Em ${x.dataset.trAno} o saldo não passa ✔`)}));
  document.querySelectorAll(".ml-k").forEach(i=>i.addEventListener("change",()=>{if(logoGuardar(i.value,null,i.dataset.logo)){changedQuiet();toast("Palavra mudada")}}));
  on("#mlZ","change",async e=>{const fs=[...e.target.files];e.target.value="";if(!fs.length)return;toast("A importar…");
    try{const r=await logosImportar(fs);changed();toast(r.ok?`${r.ok} logótipo${r.ok>1?"s":""} importado${r.ok>1?"s":""}${r.mal?` · ${r.mal} ignorado${r.mal>1?"s":""}`:""}`:"Nenhuma imagem encontrada")}catch(err){toast(err.message)}});
  on("#mlF","change",async e=>{const f=e.target.files[0];e.target.value="";if(!f)return;const t=$("#mlF").dataset.id||"";
    try{const img=await logoLer(f);if(t){const l=meusLogos().find(x=>x.id===t);if(l&&logoGuardar(l.k,img,t)){changed();toast("Imagem trocada")}}
      else if(logoGuardar($("#mlNovoK").value,img)){changed();toast("Logótipo guardado")}}catch(err){toast(err.message)}});
  on("#marcasOn","change",()=>{try{localStorage.setItem("eciclo.marcas",$("#marcasOn").checked?"1":"0")}catch(e){}MARCA_C.clear();render();toast($("#marcasOn").checked?"Logótipos das marcas ligados":"Logótipos das marcas desligados")});
  on("#trAno","change",()=>{DB.config.transitar={...(DB.config.transitar||{}),ano:$("#trAno").checked};changed();toast($("#trAno").checked?"O saldo de dezembro passa para janeiro ✔":"Cada ano começa do zero em janeiro ✔")});
  on("#trNeg","change",()=>{DB.config.transitar={...(DB.config.transitar||{}),ativo:$("#trOn").checked,desde:trCfg().desde,negativo:$("#trNeg").checked,ano:$("#trAno")?$("#trAno").checked:trCfg().ano};changed();toast("Guardado ✔")});
  on("#trAnoSel","change",e=>{UI.trf.ano=e.target.value==="todos"?"todos":+e.target.value;render()});
  on("#trDir","click",e=>{const b=e.target.closest("button");if(b){UI.trf.dir=b.dataset.d;render()}});
  on("#trQ","input",e=>{UI.trf.q=e.target.value;const pos=e.target.selectionStart;render();const q=$("#trQ");q.focus();q.setSelectionRange(pos,pos)});
  document.querySelectorAll("[data-plan]").forEach(inp=>inp.addEventListener("change",e=>{
    const k=e.target.dataset.plan,f=e.target.dataset.f;let p=planOf(k);if(!p){p={per:k,salario:0,outros:0,cartao:0,notas:""};DB.plano.push(p)}
    p[f]=f==="notas"?e.target.value:(e.target.value===""?0:+e.target.value);changed()}));
}
document.addEventListener("click",async e=>{
  const rf=e.target.closest("[data-rmf]");if(rf){const k=rf.dataset.rmf,v=rf.dataset.rmv,f=UI.filtro;
    if(Array.isArray(f[k])){f[k]=f[k].filter(x=>String(x)!==v)}else if(k==="prest")f.prest=false;else f[k]="";render();return}
  const zs=e.target.closest("[data-zoom-set]");if(zs){try{zs.dataset.zoomSet==="auto"?localStorage.removeItem("eciclo.zoom"):localStorage.setItem("eciclo.zoom",zs.dataset.zoomSet)}catch(_){}window.__aplZoom&&window.__aplZoom();render();return}
  const th=e.target.closest("[data-theme-set]");if(th){setTheme(th.dataset.themeSet);return}
  const pe=e.target.closest("[data-planedit]");if(pe){openPlanMes(pe.dataset.planedit);return}
  const fc=e.target.closest("[data-fcell]");if(fc){openFolhaCell(fc.dataset.fcell,fc.dataset.fcat);return}
  const bk=e.target.closest("[data-banco]");if(bk){const id=bk.dataset.banco;UI.bancoSel=UI.bancoSel===id?null:id;render();if(UI.bancoSel)setTimeout(()=>{const d=$("#bancoDet");d&&d.scrollIntoView({behavior:"smooth",block:"start"})},40);return}
  const crd=e.target.closest("[data-cred]");if(crd){openCred(crd.dataset.cred);return}
  const tg=e.target.closest("[data-pc],[data-fc]");if(tg){const isP=!!tg.dataset.pc,o=isP?(DB.config.partilha=DB.config.partilha||{pessoas:[],cats:[]}):(DB.config.fundo=DB.config.fundo||{meses:6,cats:[]});o.cats=o.cats||[];const c=isP?tg.dataset.pc:tg.dataset.fc;o.cats=o.cats.includes(c)?o.cats.filter(x=>x!==c):[...o.cats,c];changed();return}
  const ce2=e.target.closest("[data-catedit]");if(ce2){openCat(+ce2.dataset.catedit);return}
  const fd=e.target.closest("[data-fer]");if(fd){UI.ferSel=UI.ferSel===fd.dataset.fer?null:fd.dataset.fer;render();return}
  const es=e.target.closest("[data-estilo-set]");if(es){setEstilo(es.dataset.estiloSet);return}
  const co=e.target.closest("[data-cor-set]");if(co){setCor(co.dataset.corSet);return}
  const gl=e.target.closest("[data-goal]");if(gl&&!e.target.closest("[data-act]")){openGoal(gl.dataset.goal);return}
  if(e.target.closest("[data-gogoal]")){setView("plano");return}
  const gc=e.target.closest("[data-gocat]");if(gc){UI.filtro={...UI.filtro,q:"",anos:[UI.ano],meses:[],tipo:"",cats:[gc.dataset.gocat],sit:[],dir:"",min:"",max:"",prest:false};setView("movimentos");return}
  const ts=e.target.closest("[data-trsel]");if(ts){UI.trf.sel=ts.dataset.trsel;render();return}
  const cs=e.target.closest("[data-conta]");if(cs&&!e.target.closest("[data-act]")){UI.conta=cs.dataset.conta;render();if(true){const el=$("#contaDet");if(el)el.scrollIntoView({behavior:"smooth",block:"start"})}return}
  const gd=e.target.closest("[data-godep]");if(gd){UI.conta=gd.dataset.godep;setView("contas");return}
  const gt=e.target.closest("[data-gotrf]");if(gt){UI.bancoSel=gt.dataset.gotrf;setView("contas");setTimeout(()=>{const d=$("#bancoDet");d&&d.scrollIntoView({behavior:"smooth",block:"start"})},60);return}
  const ce=e.target.closest("[data-cedit]");if(ce){openContaMov(DB.contaMovs.find(c=>c.id===ce.dataset.cedit));return}
  const t=e.target.closest("[data-act],[data-edit],[data-gomes],[data-delpoup],[data-delcat],[data-deldest],nav.side button");if(!t)return;
  if(t.matches("nav.side button")){setView(t.dataset.view);return}
  if(t.dataset.edit){openEditor(DB.movimentos.find(m=>m.id===t.dataset.edit));return}
  if(t.dataset.gomes){UI.per=t.dataset.gomes;setView("mensal");return}
  if(t.dataset.delpoup){DB.poupancas=DB.poupancas.filter(p=>p.id!==t.dataset.delpoup);changed();return}
  if(t.dataset.delcat){const c=DB.config.categorias[+t.dataset.delcat];if(DB.movimentos.some(m=>m.cat===c.nome)){toast("Há movimentos com esta categoria");return}DB.config.categorias.splice(+t.dataset.delcat,1);changed();return}
  if(t.dataset.deldest){e.preventDefault();const d=DB.config.destinos[+t.dataset.deldest];if(DB.poupancas.some(p=>p.destino===d)){toast("Há poupanças com este destino");return}DB.config.destinos.splice(+t.dataset.deldest,1);changed();return}
  const a=t.dataset.act;
  switch(a){
    case"close":closeModal();break;
    case"savemv":saveEditor();break;
    case"newgoal":openGoal(null);break;
    case"openfilt":openFilters();break;
    case"applyfilt":{const f=editing.filt;f.min=$("#fMin").value;f.max=$("#fMax").value;f.prest=$("#fPrestF").checked;UI.filtro={...f,q:UI.filtro.q,ord:f.ord||"data"};closeModal();render();break}
    case"resetfilt":{UI.filtro={q:UI.filtro.q,anos:[],meses:[],tipo:"",cats:[],sit:[],dir:"",min:"",max:"",prest:false,ord:UI.filtro.ord};closeModal();render();toast("Filtros limpos");break}
    case"orgtoggle":UI.org=UI.org===t.dataset.k?null:t.dataset.k;render();if(UI.org)toast("Arrasta as linhas para mudar a ordem");break;
    case"qconta":UI.filtro.conta=t.dataset.c;UI.movLim=60;render();break;
    case"qf":{const q=t.dataset.q,f=UI.filtro;f.dir="";f.tipo="";f.sit=[];if(q==="g"||q==="r")f.dir=q;else if(q==="pend")f.sit=["pend"];else if(q)f.tipo=q;UI.movLim=60;render();break}
    case"movcat":{const f=UI.filtro,c=t.dataset.c;f.cats=f.cats.length===1&&f.cats[0]===c?[]:[c];UI.movLim=60;render();break}
    case"movprev":case"movnext":{const f=UI.filtro,d=t.dataset.act==="movnext"?1:-1;
      if(f.anos.length===1&&f.meses.length===1){const k=addMonths(perKey(f.anos[0],f.meses[0]),d);const [y,m]=perParts(k);f.anos=[y];f.meses=[m]}
      else if(f.anos.length===1&&!f.meses.length)f.anos=[f.anos[0]+d];
      else{const [y,m]=perParts(curPeriod());f.anos=[y];f.meses=[m]}UI.movLim=60;render();break}
    case"movall":UI.filtro.anos=[];UI.filtro.meses=[];UI.movLim=60;render();break;
    case"movhoje":{const [y,m]=perParts(curPeriod());UI.filtro.anos=[y];UI.filtro.meses=[m];UI.movLim=60;render();break}
    case"trbal":UI.trf.bal=t.dataset.b;UI.trf.sel=null;render();break;
    case"clearfilt":UI.filtro={q:"",anos:[],meses:[],tipo:"",cats:[],sit:[],dir:"",min:"",max:"",prest:false,ord:UI.filtro.ord};render();break;
    case"transinfo":{const S=sums(UI.per);toast(S.trans>0?`Sobraram ${eur(S.trans)} no mês anterior: entram aqui como receita.`:`O mês anterior fechou em negativo: ${eur(-S.trans)} descontados aqui.`);break}
    case"savetrans":{DB.config.transitar={...(DB.config.transitar||{}),ativo:$("#trOn").checked,desde:trCfg().desde,negativo:$("#trNeg").checked,ano:$("#trAno")?$("#trAno").checked:trCfg().ano};changed();toast("Guardado ✔");break}
    case"delprest":{if(t.dataset.confirm){const g=editing.prest.grupo;const n=DB.movimentos.filter(x=>x.prest&&x.prest.grupo===g).length;DB.movimentos=DB.movimentos.filter(x=>!(x.prest&&x.prest.grupo===g));closeModal();changed();toast(`${n} prestações apagadas`)}else{t.dataset.confirm="1";t.textContent="Confirmar: apagar todas"}break}
    case"plansave":{const k=editing.plan;let p=planOf(k);if(!p){p={per:k,salario:0,outros:0,cartao:0,notas:""};DB.plano.push(p)}
      const r2=v=>v===""||v==null?0:Math.round(+v*100)/100,val=(b,k)=>{const x=b.querySelector(`[data-pl=${k}]`);return x?r2(x.value):0};let carT=0;const fo={},fd={...(p.fontesDet||{})};
      document.querySelectorAll("#planForm .plb").forEach(b=>{const key=b.dataset.plb,v={salario:val(b,"sal"),outros:val(b,"out"),cartao:b.querySelector("[data-pl=tem]").checked?val(b,"car"):0};carT+=v.cartao;
        if(key===""){p.salario=v.salario;p.outros=v.outros}else{if(v.salario||v.outros||v.cartao)fd[key]=v;else delete fd[key];if(v.salario+v.outros)fo[key]=Math.round((v.salario+v.outros)*100)/100}});
      if(!document.querySelector('#planForm .plb[data-plb=""]')){p.salario=0;p.outros=0}
      for(const n in p.fontes||{})if(!(n in fd)&&!document.querySelector(`#planForm .plb[data-plb="${CSS.escape(n)}"]`))fo[n]=p.fontes[n];
      if(Object.keys(fo).length)p.fontes=fo;else delete p.fontes;if(Object.keys(fd).length)p.fontesDet=fd;else delete p.fontesDet;
      if(editing.calcDet)p.calcDet={...(p.calcDet||{}),...editing.calcDet};
      p.cartao=Math.round(carT*100)/100;p.notas=$("#plNot").value.trim();
      closeModal();changed();toast("Rendimento guardado");break}
    case"goalnew":openGoal(null,{plano:1});break;
    case"goaledit":openGoal(t.dataset.d,{plano:1});break;
    case"logonovo":{if(!N0($("#mlNovoK").value).trim()){toast("Escreve primeiro a palavra (ex.: galp)");$("#mlNovoK").focus();break}$("#mlF").dataset.id="";$("#mlF").click();break}
    case"logostodos":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent=`Tirar os ${meusLogos().length}?`;break}DB.config.logos=[];logosMudou();UI.logosAll=false;changed();toast("Logótipos tirados");break}
    case"fotoset":{const i=$("#fotoF");if(!i)break;const k=t.dataset.k,nome=t.dataset.n||"";if(editing&&editing.fotomenu)closeModal();i.onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)fotoEscolher(k,nome,f)};i.click();break}
    case"fotomenu":{const k=t.dataset.k,n=t.dataset.n||"",tem=!!fotoDe(k),orig=!!(DB.config.fotosOrig||{})[k];editing={fotomenu:1};
      $("#modal").innerHTML=`<header>Fotografia · ${esc(n)}<button class="iconbtn x" data-act="close">✕</button></header>
      <div class="body fm-b"><div class="fm-pv">${pAv(k,n,+t.dataset.h||0)}</div>${tem?"":`<div class="muted" style="text-align:center;font-size:13px">${esc(n)} ainda não tem fotografia.</div>`}</div>
      <div class="actions fm-a">${tem?`${orig?`<button class="btn" data-act="fotoaj" data-k="${esc(k)}" data-n="${esc(n)}">${ico("edit")} Adaptar</button>`:""}<button class="btn" data-act="fotoset" data-k="${esc(k)}" data-n="${esc(n)}">Trocar</button><button class="btn danger" data-act="fotodel" data-k="${esc(k)}">Tirar</button>`:`<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="fotoset" data-k="${esc(k)}" data-n="${esc(n)}">Importar foto</button>`}</div>`;
      $("#modalBg").classList.add("open");break}
    case"fotoaj":{if(editing&&editing.fotomenu)closeModal();fotoEscolher(t.dataset.k,t.dataset.n||"",null);break}
    case"fotodel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Tirar?";break}const k=t.dataset.k;for(const c of ["fotos","fotosOrig","fotosAj"]){const F={...(DB.config[c]||{})};delete F[k];DB.config[c]=F}if(editing&&editing.fotomenu)closeModal();changed();toast("Fotografia tirada");break}
    case"logosall":{UI.logosAll=!UI.logosAll;render();break}
    case"logoimp":{$("#mlZ").click();break}
    case"logotroca":{$("#mlF").dataset.id=t.dataset.id;$("#mlF").click();break}
    case"logodel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Tirar?";break}logoApagar(t.dataset.id);changed();toast("Logótipo tirado");break}
    case"goalclear":{const n=editing.orig;if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Tirar? (os depósitos ficam)";break}const g=DB.config.metas[n]||{};DB.config.metas[n]={...g,objetivo:null,fim:null,prazo:null};closeModal();changed();toast("Objetivo tirado");break}
    case"poupopen":UI.poupOpen=UI.poupOpen===t.dataset.d?null:t.dataset.d;render();break;
    case"agrupar":UI.agrupar=!UI.agrupar;UI.grpOpen=null;try{localStorage.setItem("eciclo.agrupar",UI.agrupar?"1":"")}catch(_){}render();break;
    case"grpopen":UI.grpOpen=UI.grpOpen===t.dataset.c?null:t.dataset.c;render();break;
    case"depopen":UI.depOpen=!UI.depOpen;render();break;
    case"refreshapp":refreshApp();break;
    case"credadd":openCred(null);break;
    case"credsave":{const nome=$("#crNome").value.trim(),pre=Math.round(+$("#crPre").value*100)/100,ini=$("#crIni").value,fim=$("#crFim").value,ok=v=>/^\d{4}-\d{2}$/.test(v);
      if(!nome||!(pre>0)||!ok(ini)||!ok(fim)){toast("Preenche o nome, a prestação e os dois meses");break}
      if(fim<ini){toast("A última prestação tem de ser depois da primeira");break}
      const L=DB.config.creditos=DB.config.creditos||[];let c=L.find(x=>x.id===editing.cred);if(!c){c={id:uid()};L.push(c)}const dv=$("#crDiv").value;Object.assign(c,{nome,prestacao:pre,inicio:ini,fim,divida:dv===""?null:Math.round(+dv*100)/100,dividaData:dv===""?null:($("#crDivD").value||iso(new Date()))});closeModal();changed();toast("Crédito guardado");break}
    case"creddel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Confirmar: apagar";break}DB.config.creditos=(DB.config.creditos||[]).filter(x=>x.id!==editing.cred);closeModal();changed();toast("Crédito apagado");break}
    case"partadd":{const P=DB.config.partilha=DB.config.partilha||{pessoas:[],cats:[]};P.pessoas=P.pessoas||[];P.pessoas.push({nome:"",pct:0});changed();break}
    case"partdel":{const P=DB.config.partilha;P.pessoas.splice(+t.dataset.i,1);changed();break}
    case"partver":{const [y,m]=perParts(UI.per);UI.filtro={...UI.filtro,q:"",anos:[y],meses:[m],tipo:"",cats:[...((DB.config.partilha||{}).cats||[])],sit:[],dir:"",min:"",max:"",prest:false};setView("movimentos");break}
    case"folhaon":case"folhaoff":UI.folha=t.dataset.act==="folhaon";try{localStorage.setItem("eciclo.folha",UI.folha?"1":"")}catch(_){}render();break;
    case"bancoadd":openBanco(null,t.dataset.tipo);break;
    case"trfnova":openTrf();break;
    case"levantar":openTrf({de:t.dataset.id});break;
    case"trfpara":openTrf({para:t.dataset.id});break;
    case"jurnovo":openJuros(t.dataset.id);break;
    case"jurok":{const v=Math.round(+$("#jurVal").value*100)/100,dt=$("#jurData").value||iso(today0());if(!(v>0)){toast("Escreve o valor dos juros");break}
      const b=(DB.config.bancos||[]).find(x=>x.id===editing.juros);if(!b)break;b.saldo=Math.round(((+b.saldo||0)+v)*100)/100;b.data=iso(today0());
      (DB.config.bancosJuros=DB.config.bancosJuros||[]).push({id:uid(),banco:b.id,data:dt,valor:v});if(DB.config.bancosJuros.length>300)DB.config.bancosJuros.shift();
      closeModal();changed();toast(`Juros de ${eur(v)} somados a ${b.nome} ✔`);break}
    case"jurdel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Anular?";break}const J=DB.config.bancosJuros||[],i=J.findIndex(x=>x.id===t.dataset.id);if(i<0)break;const j=J[i],b=(DB.config.bancos||[]).find(x=>x.id===j.banco);
      if(b)b.saldo=Math.round(((+b.saldo||0)-j.valor)*100)/100;J.splice(i,1);changed();toast("Juros anulados");break}
    case"bancofecha":UI.bancoSel=null;render();break;
    case"bancoedit":openBanco(t.dataset.id);break;
    case"bancogasto":openEditor(null,{banco:t.dataset.id});break;
    case"gernome":openGerida();break;
    case"gomensal":UI.per=curPeriod();setView("mensal");break;
    case"trfok":{const de=$("#trfDe").value,para=$("#trfPara").value,v=Math.round(+$("#trfVal").value*100)/100,dt=$("#trfData").value||iso(today0());
      if(!(v>0)){toast("Escreve o valor");break}if(de===para){toast("Escolhe duas contas diferentes");break}
      const L=DB.config.bancos||[],G={id:GER,nome:gerNome()},A=de===GER?G:L.find(b=>b.id===de),B=para===GER?G:L.find(b=>b.id===para);if(!A||!B)break;
      if(A.refeicao||B.refeicao){toast("A conta do cartão refeição não recebe nem envia transferências: só serve para gastar");break}
      if(A.tipo==="prazo"&&B.tipo==="prazo"){toast("Das contas investimento só podes levantar para uma conta à ordem");break}
      if(de!==GER){A.saldo=Math.round(((+A.saldo||0)-v)*100)/100;A.data=iso(today0())}if(para!==GER){B.saldo=Math.round(((+B.saldo||0)+v)*100)/100;B.data=iso(today0())}
      (DB.config.bancosTrf=DB.config.bancosTrf||[]).push({id:uid(),data:dt,de,para,valor:v});if(DB.config.bancosTrf.length>300)DB.config.bancosTrf.shift();
      closeModal();changed();toast(`${eur(v)}: ${A.nome} → ${B.nome} ✔`);break}
    case"trfdel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Anular?";break}const T=DB.config.bancosTrf||[],i=T.findIndex(x=>x.id===t.dataset.id);if(i<0)break;const x=T[i],L=DB.config.bancos||[],A=L.find(b=>b.id===x.de),B=L.find(b=>b.id===x.para);
      if(A)A.saldo=Math.round(((+A.saldo||0)+x.valor)*100)/100;if(B)B.saldo=Math.round(((+B.saldo||0)-x.valor)*100)/100;T.splice(i,1);changed();toast("Transferência anulada");break}
    case"gersave":{DB.config.contaGerida={...(DB.config.contaGerida||{}),nome:$("#gerNome").value.trim().slice(0,30)};closeModal();changed();toast("Nome guardado");break}
    case"bancosave":{const nome=$("#bkNome").value.trim().slice(0,30),sv=$("#bkSaldo").value,tc=($("#bkTipo .on")||{}).dataset?.t||"ordem",tp=tc==="prazo"?"prazo":"ordem";if(!nome){toast("Escreve o nome da conta");break}
      if(tp==="prazo"&&editing.banco){const n=DB.movimentos.filter(m=>m.banco===editing.banco&&gasto(m)>0).length;if(n){toast(`Esta conta tem ${n} ${n===1?"gasto":"gastos"}: as contas investimento não podem ter gastos. Muda-os para outra conta primeiro`);break}}
      const L=DB.config.bancos=DB.config.bancos||[];let b=L.find(x=>x.id===editing.banco);const novoSaldo=sv===""?0:Math.round(+sv*100)/100;
      const refN=tc==="ref";
      if(!b){b={id:uid(),nome,saldo:novoSaldo,tipo:tp,data:iso(today0())};L.push(b)}else{if(novoSaldo!==bSaldo(b)){b.data=iso(today0());b.saldo=Math.round((novoSaldo-bancoEf(b.id)-refTot(b))*100)/100}Object.assign(b,{nome,tipo:tp})}
      if(refN&&!b.refeicao){b.refeicao=true;b.refDesde=curPeriod()}else if(!refN&&b.refeicao){b.saldo=Math.round(((+b.saldo||0)+refTot(b))*100)/100;b.refeicao=false;b.refDesde=null}
      b.remunerada=tc==="rem";
      if(tc==="prazo"||tc==="rem"){if(tc==="rem")$("#bkFim").value="";const tx=$("#bkTaxa").value;b.taxa=tx===""?null:Math.max(0,Math.round(+tx*1000)/1000);b.jurosPer=$("#bkJPer").value;b.inicio=$("#bkIni").value||null;b.fim=$("#bkFim").value||null;b.retencao=$("#bkRet").checked}
      closeModal();changed();toast("Conta guardada");break}
    case"bancomover":{const b=(DB.config.bancos||[]).find(z=>z.id===t.dataset.id);if(b){b.tipo=b.tipo==="prazo"?"ordem":"prazo";b.remunerada=b.tipo==="ordem"&&!!+b.taxa;changed();toast(`${b.nome||"Conta"} passou para ${b.tipo==="prazo"?"Contas investimento":"Contas à ordem"}`)}break}
    case"bancodel":{{const n=DB.movimentos.filter(m=>m.banco===t.dataset.id).length;if(n){toast(`Há ${n} ${n===1?"movimento pago":"movimentos pagos"} com esta conta: muda-os para outra conta primeiro`);break}}if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Confirmar: apagar";break}DB.config.bancos=(DB.config.bancos||[]).filter(b=>b.id!==t.dataset.id);if(UI.bancoSel===t.dataset.id)UI.bancoSel=null;closeModal();changed();toast("Conta apagada");break}
    case"fcadd":folhaAdd();break;
    case"fonadd":{const L=DB.config.fontes=DB.config.fontes||[];let n="Nova origem",c=2;while(L.includes(n))n="Nova origem "+c++;L.push(n);changed();setTimeout(()=>{const x=document.querySelector(`[data-fon="${L.length-1}"]`);x&&(x.focus(),x.select())},50);break}
    case"fondel":{if(!t.dataset.confirm){t.dataset.confirm=1;t.textContent="Tirar?";break}const L=DB.config.fontes||[];const n=L.splice(+t.dataset.i,1)[0];if(DB.config.fontesDia)delete DB.config.fontesDia[n];changed();toast(`Tirada a origem ${n} (os valores já guardados mantêm-se)`);break}
    case"passmudar":openPassMudar();break;
    case"passok":passMudar();break;
    case"tutopen":openTutorial(+t.dataset.p||0);break;
    case"tutgo":UI.tut=Math.max(0,Math.min(TUT.length-1,+t.dataset.p));drawTut();break;
    case"tutfim":tutFim();break;
    case"dicasrepor":DB.config.dicas=[];changed();toast("As dicas voltam a aparecer");break;
    case"dicaok":{const d=DB.config.dicas=DB.config.dicas||[];if(!d.includes(t.dataset.v))d.push(t.dataset.v);changed();break}
    case"secopen":{const id=t.dataset.sec;UI.defOpen=UI.defOpen||new Set();UI.defOpen.has(id)?UI.defOpen.delete(id):UI.defOpen.add(id);render();break}
    case"chmodo":UI.chModo=t.dataset.m;UI.chSel=null;render();break;
    case"chmed":UI.chMed=UI.chMed===false;render();break;
    case"chant":UI.chAnt=!UI.chAnt;render();break;
    case"vervar":{const [vy,vm]=perParts(t.dataset.per);UI.filtro={...UI.filtro,q:"",anos:[vy],meses:[vm],tipo:"Variável",cats:[],sit:[],dir:"",min:"",max:"",prest:false,ord:"data"};UI.movLim=60;setView("movimentos");break}
    case"navrail":setRail(!document.documentElement.classList.contains("nav-rail"));break;
    case"gohoje":UI.per=curPeriod();setView("mensal");break;
    case"presttoggle":UI.prestOpen=!UI.prestOpen;render();break;
    case"goprest":UI.prestOpen=true;UI.ano=perParts(curPeriod())[0];setView("plano");setTimeout(()=>{const el=$("#prestPanel");if(el)el.scrollIntoView({behavior:"smooth",block:"start"})},50);break;
    case"savegoal":saveGoal();break;
    case"gocontas":setView("contas");break;
    case"movmore":{const y=(document.querySelector("main")||document.documentElement).scrollTop;UI.movLim+=120;render();const mm=document.querySelector("main");if(mm&&window.innerWidth<=900)mm.scrollTop=y;else window.scrollTo(0,window.scrollY);break}
    case"trfcat":{const k=t.dataset.k;let n=0;if(!DB.config.categorias.some(c=>c.nome==="Transferências"))DB.config.categorias.push({nome:"Transferências",orcamento:null});
      transfMovs().filter(x=>x.k===k&&!BAL_CATS.includes(x.m.cat)&&x.m.cat!=="Apostas").forEach(x=>{x.m.cat="Transferências";n++});changed();toast(`${n} ${n===1?"movimento passou":"movimentos passaram"} para Transferências`);break}
    case"editconta":openGoal(t.dataset.c);break;
    case"addcmov":openContaMov(null,{conta:t.dataset.c||UI.conta,valor:t.dataset.k==="r"?-0:null,_k:t.dataset.k||"g"});break;
    case"savecmov":saveContaMov();break;
    case"delcmov":if(t.dataset.confirm){DB.contaMovs=DB.contaMovs.filter(c=>c.id!==editing.id);closeModal();changed();toast("Apagado")}else{t.dataset.confirm="1";t.textContent="Confirmar apagar"}break;
    case"depconta":openDeposit(t.dataset.per?t.dataset.c:(t.dataset.c||UI.conta),t.dataset.per);break;
    case"savedep":{const v=parseFloat($("#dVal").value);if(!(v>0)){toast("Indica o valor");break}
      const dc=editing.conta||($("#dConta")&&$("#dConta").value);if(!dc){toast("Escolhe a conta");break}
      DB.poupancas.push({id:uid(),per:$("#dPer").value,destino:dc,valor:Math.round(v*100)/100});closeModal();changed();toast("Depósito registado ✔");break}
    case"delgoal":{const n=editing.orig;if(DB.poupancas.some(p=>p.destino===n)){toast("Há depósitos nesta conta: remove-os primeiro no Plano");break}
      if(DB.contaMovs.some(c=>c.conta===n)){toast("Há gastos registados nesta conta: apaga-os primeiro");break}
      if(t.dataset.confirm){DB.config.destinos=DB.config.destinos.filter(d=>d!==n);delete DB.config.metas[n];closeModal();changed();toast("Conta apagada")}else{t.dataset.confirm="1";t.textContent="Confirmar apagar"}break}
    case"fnso":fixaNovaAplica(false);break;
    case"fnseg":fixaNovaAplica(true);break;
    case"fxeste":fixaAplica(false);break;
    case"fxseg":fixaAplica(true);break;
    case"delseg":{const o=DB.movimentos.find(x=>x.id===editing.id);const seg=fixaSeg(o);
      const ids=new Set([editing.id,...seg.map(x=>x.id)]);DB.movimentos=DB.movimentos.filter(x=>!ids.has(x.id));closeModal();changed();toast(`Apagada neste mês e em ${seg.length} ${seg.length===1?"seguinte":"seguintes"}`);break}
    case"del1":DB.movimentos=DB.movimentos.filter(m=>m.id!==editing.id);closeModal();changed();toast("Apagado só neste mês");break;
    case"del":{const o=DB.movimentos.find(x=>x.id===editing.id),seg=fixaSeg(o);if(seg.length){const ms=[...new Set(seg.map(x=>periodOf(x)))].sort();
      const lst=ms.slice(0,4).map(k=>{const [y,mm]=perParts(k);return MES3[mm-1]+(y!==perParts(periodOf(o))[0]?" "+y:"")}).join(", ")+(ms.length>4?"…":"");
      $("#modal").innerHTML=`<header>Apagar a despesa fixa<button class="iconbtn x" data-act="close">✕</button></header>
      <div class="body"><div style="font-size:14.5px"><b>${esc(o.desc)}</b> · ${o.valor==null?"—":eur(Math.abs(o.valor))}</div>
        <div class="muted" style="font-size:13px">Esta fixa também está em ${ms.length} ${ms.length===1?"mês seguinte":"meses seguintes"} (${lst}). Os meses anteriores não são apagados.</div></div>
      <div class="actions fx-act"><button class="btn" data-act="del1">Só este mês</button><button class="btn danger" data-act="delseg">Este e os seguintes</button></div>`;break}}
    if(t.dataset.act==="del")if(t.dataset.confirm){DB.movimentos=DB.movimentos.filter(m=>m.id!==editing.id);closeModal();changed();toast("Apagado")}else{t.dataset.confirm="1";t.textContent="Confirmar apagar"}break;
    case"dup":{const c={...editing,id:uid()};delete c.prest;closeModal();openEditor(null,{...c,id:uid()});break}
    case"prev":UI.per=addMonths(UI.per,-1);render();break;
    case"next":UI.per=addMonths(UI.per,1);render();break;
    case"hoje":UI.per=curPeriod();render();break;
    case"yprev":UI.ano--;render();break;
    case"ynext":UI.ano++;render();break;
    case"goplano":UI.ano=perParts(UI.per)[0];setView("plano");break;
    case"addfixa":openEditor(null,{tipo:"Fixa"});break;
    case"addvar":openEditor(null,{tipo:"Variável"});break;
    case"addrec":openEditor(null,{tipo:"Variável",valor:-0.0001});setTimeout(()=>{$("#fVal").value=""},0);break;
    case"copyfix":copyFixas();break;
    case"copysal":{const j=planOf(perKey(UI.ano,1));if(!j||!(j.salario||fontesSum(j))){toast("Define primeiro o rendimento de janeiro");break}
      for(let m=2;m<=12;m++){const k=perKey(UI.ano,m);let p=planOf(k);if(!p){p={per:k,salario:j.salario||0,outros:0,cartao:j.cartao||0,notas:""};DB.plano.push(p)}else if(!p.salario)p.salario=j.salario||0;if(j.fontes&&!fontesSum(p)){p.fontes={...j.fontes};if(j.fontesDet)p.fontesDet=JSON.parse(JSON.stringify(j.fontesDet))}}changed();break}
    case"addpoup":{const v=parseFloat($("#npVal").value);if(!v){toast("Indica o valor");break}
      DB.poupancas.push({id:uid(),per:perKey(UI.ano,+$("#npMes").value),destino:$("#npDest").value,valor:Math.round(v*100)/100});changed();break}
    case"syncsetup":openSyncSetup();break;
    case"syncnow":await syncNow();break;
    case"syncgo":await doSyncSetup(t);break;
    case"exportcsv":exportCSV();break;
    case"exportjson":exportJSON();break;
    case"importjson":$("#importInput").click();break;
    case"savecfg":{const d=parseInt($("#cfgDia").value,10);if(!(d>=1&&d<=31)){toast("Dia inválido");break}
      DB.config.diaOrdenado=d;changed();toast("Dia do ordenado guardado");break}
    case"catall":UI.catAll=!UI.catAll;render();break;
    case"catnova":openCat(null);break;
    case"catsave":{const i=editing.i,nome=$("#catNome").value.trim(),ov=$("#catOrc").value,orc=ov===""||+ov<=0?null:Math.round(+ov*100)/100;
      if(!nome){toast("Indica o nome");break}
      if(DB.config.categorias.some((c,j)=>j!==i&&N0(c.nome)===N0(nome))){toast("Já existe uma categoria com esse nome");break}
      const icone=editing.icone&&editing.icone!==(catKey(nome)?CAT_ICO[catKey(nome)]:"tag")?editing.icone:null;
      if(i==null)DB.config.categorias.push({nome,orcamento:orc,...(icone?{icone}:{})});
      else{const old=DB.config.categorias[i].nome,hue=catHue(old);DB.config.categorias[i]={...DB.config.categorias[i],nome,orcamento:orc,icone:icone||(old!==nome&&catKey(old)?CAT_ICO[catKey(old)]:null),...(old!==nome?{hue}:{})};
        if(old!==nome){DB.movimentos.forEach(m=>{if(m.cat===old)m.cat=nome});DB.contaMovs.forEach(m=>{if(m.cat===old)m.cat=nome})}}
      closeModal();changed();toast("Categoria guardada");break}
    case"catdel":{const c=DB.config.categorias[editing.i];if(DB.movimentos.some(m=>m.cat===c.nome)||DB.contaMovs.some(m=>m.cat===c.nome)){toast("Há movimentos com esta categoria: muda-os primeiro");break}
      if(t.dataset.confirm){DB.config.categorias.splice(editing.i,1);closeModal();changed();toast("Categoria apagada")}else{t.dataset.confirm="1";t.textContent="Confirmar apagar"}break}
    case"ferprev":case"fernext":UI.ferAno=(UI.ferAno||new Date().getFullYear())+(t.dataset.act==="ferprev"?-1:1);UI.ferSel=null;render();break;
    case"ferdel":if(UI.ferSel){DB.config.feriados=DB.config.feriados.filter(f=>f!==UI.ferSel);UI.ferSel=null;refreshFer();changed();toast("Feriado removido")}break;
    case"feradd":{const v=$("#ferNovo").value;if(!/^\d{4}-\d{2}-\d{2}$/.test(v)){toast("Escolhe a data");break}
      if(DB.config.feriados.includes(v)){toast("Esse dia já é feriado");break}
      DB.config.feriados=[...DB.config.feriados,v].sort();UI.ferAno=+v.slice(0,4);UI.ferSel=v;refreshFer();changed();toast("Feriado acrescentado");break}
    case"ferrepor":{const ya=UI.ferAno;const falta=feriadosPT(ya,1).filter(f=>!DB.config.feriados.includes(f));
      DB.config.feriados=[...DB.config.feriados,...falta].sort();refreshFer();changed();toast(`${falta.length} ${falta.length===1?"feriado reposto":"feriados repostos"}`);break}
    case"addcat":{const n=$("#newCat").value.trim();if(n&&!DB.config.categorias.some(c=>c.nome===n)){DB.config.categorias.push({nome:n,orcamento:null});changed()}break}
    case"adddest":{const n=$("#newDest").value.trim();if(n&&!DB.config.destinos.includes(n)){DB.config.destinos.push(n);changed()}break}
    case"wipe":if(t.dataset.confirm){await logoutDevice()}else{t.dataset.confirm="1";t.textContent="Clica outra vez para confirmar"}break;
  }
});
$("#fab").addEventListener("click",()=>{if(UI.view==="contas"&&UI.bancoSel&&UI.bancoSel!==GER&&(DB.config.bancos||[]).some(b=>b.id===UI.bancoSel))openEditor(null,{banco:UI.bancoSel});else openEditor(null)});
$("#modalBg").addEventListener("mousedown",e=>{if(e.target.id==="modalBg")closeModal()});
document.addEventListener("keydown",e=>{
  if(e.key==="Escape"&&editing)closeModal();
  if(e.key==="Enter"&&editing&&editing.id&&(e.ctrlKey||e.metaKey))(editing.cmov?saveContaMov():saveEditor());
  if(!editing&&(e.key==="n"||e.key==="N")&&!/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)){e.preventDefault();openEditor(null)}});
$("#importInput").addEventListener("change",async e=>{const f=e.target.files[0];if(!f)return;
  try{const d=JSON.parse(await f.text());if(!validData(d))throw 0;const imp=normalize(d);
    // junta a cópia aos dados atuais (não apaga nada); itens importados ficam como alterados agora
    const now=Date.now();[...imp.movimentos,...imp.poupancas,...imp.plano].forEach(x=>x.u=now);imp.config.u=now;
    DB=mergeDB(DB,imp);SNAP=snapOf(DB);refreshFer();DB.alterado=new Date().toISOString();lsSet();scheduleSync(200);render();toast(`Cópia importada ✔ (${imp.movimentos.length} movimentos)`)}catch(_){toast("Ficheiro inválido")}e.target.value=""});
window.addEventListener("beforeunload",e=>{if(pending&&SYNC&&KEY&&navigator.onLine){e.preventDefault();e.returnValue=""}});
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible"&&SYNC&&KEY)syncNow();else if(pending&&SYNC&&KEY)syncNow()});
window.addEventListener("online",()=>{if(SYNC&&KEY)syncNow()});
$("#syncMini").addEventListener("click",()=>{if(SYNC&&KEY)syncNow();else openSyncSetup()});
setInterval(()=>{if(document.visibilityState==="visible"&&SYNC&&KEY&&!syncing)syncNow()},120000);

/* ================= Configuração da sincronização ================= */
function openSyncSetup(){
  const repo=SYNC?.repo||CFG.dataRepo||"";
  $("#modal").innerHTML=`<header>Sincronização ${ico("cloud")}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="syncForm" autocomplete="off">
    <div class="muted" style="font-size:13px">Os dados ficam num <b>repositório privado</b> do teu GitHub, <b>encriptados</b> com uma palavra-passe que só tu sabes. Faz isto uma vez em cada dispositivo (PC e telemóvel).</div>
    <details><summary>Primeira vez? Como criar o repositório e o token</summary><ol class="muted" style="font-size:13px;margin:8px 0 0;padding-left:20px;display:grid;gap:6px">
      <li>No GitHub, cria um repositório <b>privado</b> vazio (por exemplo <b>ciclo-dados</b>). Cada pessoa usa o seu, nunca o de outra.</li>
      <li>Em <b>Settings › Developer settings › Fine-grained tokens</b>, gera um token com acesso <b>só a esse repositório</b> e permissão <b>Contents: Read and write</b>.</li>
      <li>Escreve aqui <b>utilizador/nome-do-repositório</b>, cola o token e escolhe uma palavra-passe só tua. Os dados são criados no repositório na primeira ligação.</li>
      <li>Nos outros dispositivos, usa o mesmo repositório, um token e a mesma palavra-passe.</li></ol></details>
    <div class="field"><label>Repositório de dados (privado)</label><input type="text" id="sRepo" value="${esc(repo)}" placeholder="utilizador/ciclo-dados"></div>
    <div class="field"><label>Token do GitHub (só para esse repositório)</label><input type="password" id="sTok" value="${esc(SYNC?.token||"")}" placeholder="github_pat_…" autocomplete="off"></div>
    <div class="field"><label>Palavra-passe de encriptação</label><input type="password" id="sPass" autocomplete="new-password"></div>
    <div class="field" id="sPass2Wrap" style="display:none"><label>Repete a palavra-passe (primeira vez)</label><input type="password" id="sPass2" autocomplete="new-password"></div>
    <div class="muted" id="sInfo" style="font-size:12px">⚠️ Se perderes a palavra-passe, os dados sincronizados não podem ser recuperados (por isso, exporta cópias de vez em quando).</div>
  </form>
  <div class="actions"><button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="syncgo">Ligar</button></div>`;
  $("#modalBg").classList.add("open");editing={sync:true};
  $("#syncForm").addEventListener("submit",e=>{e.preventDefault();doSyncSetup($("[data-act=syncgo]"))});
  setTimeout(()=>($("#sTok").value?$("#sPass"):$("#sTok")).focus(),30)}
async function doSyncSetup(btn){
  const repo=$("#sRepo").value.trim(),tok=$("#sTok").value.trim(),p=$("#sPass").value,p2=$("#sPass2").value;
  if(!/^[\w.-]+\/[\w.-]+$/.test(repo)){toast("Repositório no formato utilizador/nome");return}
  if(!tok){toast("Falta o token");return}if(!p){toast("Falta a palavra-passe");return}
  btn.textContent="A verificar…";btn.style.pointerEvents="none";
  const pr=await probeRepo(repo,tok);
  if(pr.error){$("#sInfo").textContent="❌ "+pr.error;btn.textContent="Ligar";btn.style.pointerEvents="";return}
  if(!pr.exists&&$("#sPass2Wrap").style.display==="none"){
    $("#sPass2Wrap").style.display="";$("#sInfo").innerHTML=`Ainda não há dados no repositório. Vão ser criados com os dados atuais deste dispositivo (<b>${DB.movimentos.length} movimentos</b>). Se queres trazer os dados da app local, cancela, importa primeiro a cópia em Definições e volta aqui. Repete a palavra-passe para confirmar.`;
    btn.textContent="Criar e ligar";btn.style.pointerEvents="";$("#sPass2").focus();return}
  const err=await connectSync(repo,tok,p,p2);
  btn.style.pointerEvents="";
  if(err){$("#sInfo").textContent="❌ "+err;btn.textContent=pr.exists?"Ligar":"Criar e ligar";return}
  closeModal();render();toast("Sincronização ativa ✔")}

/* ================= Tema ================= */
const ESTILOS=[["moderno","Moderno","O atual","#f4f3f0","#ffffff","#e8642c"],["rustico","Rústico","Papel e madeira","#ece2cc","#faf4e4","#9c4a24"],
  ["minimal","Minimalista","Plano e limpo","#ffffff","#e7e7e7","#111111"],["neon","Futurista","Escuro e brilhante","#06070d","#141a2e","#00e5ff"],
  ["pastel","Suave","Pastel e redondo","#fbf5fb","#ffffff","#b07cf0"],["elegante","Elegante","Marfim e dourado","#f6f1e6","#14120e","#a8842f"],
  ["vidro","Vidro","Degradê translúcido","#7f6bff","#41b8ff","#ff86c8"],["retro","Retro","Janelas dos anos 90","#008080","#c0c0c0","#000080"],
  ["jornal","Jornal","Papel de jornal","#f1ede3","#141414","#9e1b1b"],["brutal","Brutalista","Bordas grossas","#f3eee1","#000000","#ffd400"]];
/* --- Categorias e orçamento (Definições): só as com orçamento, com o gasto do mês atual; as outras em etiquetas --- */
function secOn(id){return UI.defOpen&&UI.defOpen.has(id)}
function catGastoMes(n){return movsOf(curPeriod()).filter(m=>m.cat===n).reduce((t,m)=>t+gasto(m),0)}
function catPanel(){const cs=DB.config.categorias,com=cs.map((c,i)=>({c,i})).filter(x=>+x.c.orcamento>0),sem=cs.length-com.length;const k=curPeriod();const [y,m]=perParts(k);
  const aberto=UI.catAll||!com.length;
  const rows=com.map(({c,i})=>{const g=catGastoMes(c.nome),o=+c.orcamento,p=g/o;const cl=p>1?"red":p>=.8?"amber":"green";
    return `<button type="button" class="cat-r" data-catedit="${i}" title="Editar ${esc(c.nome)}">${avatarMini(c.nome)}<span class="cat-n">${esc(c.nome)}</span>
      <span class="cat-bar"><i style="width:${Math.min(100,p*100).toFixed(0)}%;background:var(--${cl})"></i></span><span class="cat-v ${p>1?"over":""}">${eur(g).replace(/,00(?=\s*€)/,"")} / ${eur(o).replace(/,00(?=\s*€)/,"")}</span></button>`}).join("");
  return `<div class="panel sec ${secOn("cat")?"open":""}"><h2 class="sec-h" data-act="secopen" data-sec="cat">${ico("tag")} Categorias e orçamento <span class="sec-s">${cs.length} categorias · ${com.length} com orçamento</span><span class="sec-c">›</span></h2><div class="body">
    ${rows?`<div class="cat-list">${rows}</div>`:`<div class="muted" style="font-size:12.5px">Ainda nenhuma categoria tem orçamento. Toca numa para definir quanto queres gastar por mês.</div>`}
    ${com.length?`<button type="button" class="btn small ghostlink" data-act="catall">${aberto?"Esconder":"Ver todas"} · ${sem} sem orçamento</button>`:""}
    ${aberto?`<div class="cat-chips">${cs.map((c,i)=>`<button type="button" class="cat-chip" data-catedit="${i}">${avatarMini(c.nome)}${esc(c.nome)}${+c.orcamento>0?` <b>${eur(+c.orcamento).replace(/,00(?=\s*€)/,"")}</b>`:""}</button>`).join("")}<button type="button" class="cat-chip nova" data-act="catnova">+ Nova</button></div>`:""}
  </div></div>`}
function openCat(i){const isNew=i==null;const c=isNew?{nome:"",orcamento:null}:DB.config.categorias[i];editing={cat:true,i,icone:isNew?"tag":catIco(c.nome)};
  const usos=isNew?0:DB.movimentos.filter(m=>m.cat===c.nome).length;
  $("#modal").innerHTML=`<header>${isNew?"Nova categoria":"Editar categoria"}<button class="iconbtn x" data-act="close">✕</button></header>
  <form class="body" id="catForm" autocomplete="off">
    <div class="field"><label>Nome</label><input type="text" id="catNome" value="${esc(c.nome)}" placeholder="Ex.: Animais"></div>
    <div class="field"><label>Orçamento por mês (opcional)</label><input type="number" inputmode="decimal" step="0.01" min="0" id="catOrc" value="${c.orcamento??""}" placeholder="Sem orçamento"></div>
    <div class="field"><label>Ícone</label><div class="icpick" id="icPick" style="--ch:${catHue(c.nome||"Nova")??220};--cl:${catL(catHue(c.nome||"Nova"))}%">${ICO_PICK.map(n=>`<button type="button" class="icb ${n===editing.icone?"on":""}" data-icpick="${n}" aria-label="${n}">${ico(n)}</button>`).join("")}</div></div>
    ${isNew?"":`<div class="muted" style="font-size:12px">${usos} ${usos===1?"movimento usa":"movimentos usam"} esta categoria${usos?"; se mudares o nome, eles acompanham":""}.</div>`}</form>
  <div class="actions">${isNew?"":`<button class="btn danger" data-act="catdel" style="margin-right:auto">Apagar</button>`}<button class="btn" data-act="close">Cancelar</button><button class="btn primary" data-act="catsave">Guardar</button></div>`;
  $("#modalBg").classList.add("open");
  $("#icPick").addEventListener("click",e=>{const b=e.target.closest("[data-icpick]");if(!b)return;editing.icone=b.dataset.icpick;$("#icPick").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b))});
  $("#catNome").addEventListener("input",e=>{const h=catHue(e.target.value||"Nova");$("#icPick").style.setProperty("--ch",h??220);$("#icPick").style.setProperty("--cl",catL(h)+"%")});
  $("#catForm").addEventListener("submit",e=>{e.preventDefault();$("[data-act=catsave]").click()});setTimeout(()=>$("#catNome").focus(),30)}
/* --- Feriados: mini calendário do ano nas Definições --- */
const FER_FIX={"01-01":"Ano Novo","04-25":"Dia da Liberdade","05-01":"Dia do Trabalhador","06-10":"Dia de Portugal","08-15":"Assunção de Nossa Senhora","10-05":"Implantação da República","11-01":"Dia de Todos os Santos","12-01":"Restauração da Independência","12-08":"Imaculada Conceição","12-25":"Natal"};
const DOW=["domingo","segunda","terça","quarta","quinta","sexta","sábado"];
function ferNome(s){const off=Math.round((parseISO(s)-easter(+s.slice(0,4)))/864e5);
  return FER_FIX[s.slice(5)]||{"-2":"Sexta-feira Santa","0":"Páscoa","60":"Corpo de Deus","-47":"Carnaval"}[off]||"Feriado municipal / outro"}
function ferPanel(){const ya=UI.ferAno||(UI.ferAno=new Date().getFullYear());const doAno=DB.config.feriados.filter(f=>+f.slice(0,4)===ya);const sel=UI.ferSel;
  const hoje=iso(today0());const prox=DB.config.feriados.find(f=>f>=hoje);
  return `<div class="field"><label>Feriados</label>
    <div class="fer-head"><button type="button" class="iconbtn" data-act="ferprev" aria-label="Ano anterior">‹</button><b>${ya}</b><button type="button" class="iconbtn" data-act="fernext" aria-label="Ano seguinte">›</button>
      <span class="muted">${doAno.length} ${doAno.length===1?"feriado":"feriados"}${prox&&+prox.slice(0,4)===ya?` · próximo: ${+prox.slice(8)} ${MES3[+prox.slice(5,7)-1]} (${esc(ferNome(prox))})`:""}</span></div>
    <div class="fer-cal">${MES3.map((n,i)=>{const ds=doAno.filter(f=>+f.slice(5,7)===i+1);
      return `<div class="fer-m"><b>${n}</b>${ds.map(f=>`<button type="button" class="fer-d ${f===sel?"on":""} ${f<hoje?"past":""}" data-fer="${f}" title="${esc(ferNome(f))} · ${DOW[parseISO(f).getDay()]}">${+f.slice(8)}</button>`).join("")||`<span class="muted">–</span>`}</div>`}).join("")}</div>
    ${sel?`<div class="fer-sel">${ico("calendar")} <b>${+sel.slice(8)} ${MESES[+sel.slice(5,7)-1].toLowerCase()} ${sel.slice(0,4)}</b> · ${esc(ferNome(sel))} (${DOW[parseISO(sel).getDay()]})<button type="button" class="btn small danger" data-act="ferdel">Remover</button></div>`:""}
    <div class="fer-add"><input type="date" id="ferNovo" value="${ya}-01-01" aria-label="Data do feriado"><button type="button" class="btn small" data-act="feradd">+ Adicionar feriado</button>${feriadosPT(ya,1).some(f=>!DB.config.feriados.includes(f))?`<button type="button" class="btn small" data-act="ferrepor">Repor nacionais de ${ya}</button>`:""}</div>
    <div class="muted" style="font-size:12px">Toca num dia para ver o nome ou removê-lo. Acrescenta aqui o feriado municipal da tua terra.</div></div>`}
function getEstilo(){try{return localStorage.getItem("eciclo.estilo")||"moderno"}catch(e){return"moderno"}}
function setEstilo(v){try{v==="moderno"?localStorage.removeItem("eciclo.estilo"):localStorage.setItem("eciclo.estilo",v)}catch(e){}
  v==="moderno"?document.documentElement.removeAttribute("data-estilo"):document.documentElement.setAttribute("data-estilo",v);if(UI.view==="definicoes")render()}
const CORES=[["estilo","Do estilo","",""],["laranja","Laranja","#e8642c","#d24a17"],["amarelo","Amarelo","#f2c230","#c99400"],["azul","Azul","#2563eb","#1d4ed8"],["verde","Verde","#16a34a","#15803d"],["roxo","Roxo","#7c3aed","#6d28d9"],["rosa","Rosa","#db2777","#be185d"],["grafite","Grafite","#3f3f46","#27272a"]];
function getCor(){try{return localStorage.getItem("eciclo.cor")||"estilo"}catch(e){return"estilo"}}
function setCor(c){try{c==="estilo"?localStorage.removeItem("eciclo.cor"):localStorage.setItem("eciclo.cor",c)}catch(e){}
  c==="estilo"?document.documentElement.removeAttribute("data-cor"):document.documentElement.setAttribute("data-cor",c);if(UI.view==="definicoes")render()}
function getTheme(){try{return localStorage.getItem("eciclo.tema")||"auto"}catch(e){return"auto"}}
function isDark(){const t=getTheme();return t==="dark"||(t==="auto"&&matchMedia("(prefers-color-scheme: dark)").matches)}
function setTheme(t){try{t==="auto"?localStorage.removeItem("eciclo.tema"):localStorage.setItem("eciclo.tema",t)}catch(e){}
  t==="auto"?document.documentElement.removeAttribute("data-theme"):document.documentElement.setAttribute("data-theme",t);
  document.querySelectorAll('meta[name="theme-color"]').forEach(m=>m.setAttribute("content",isDark()?"#0f0f10":"#f4f3f0"));
  if(UI.view==="definicoes")render()}
/* ---------- Atualizar ---------- */
let SWREG=null,reloadPending=null,reloading=false;
function reloadApp(msg){if(reloading)return;
  if(editing||$("#modalBg").classList.contains("open")){reloadPending=msg;return} // espera que feches a janela aberta
  reloading=true;const mm=document.querySelector("main");
  try{sessionStorage.setItem("eciclo.ui",JSON.stringify({view:UI.view,per:UI.per,ano:UI.ano,filtro:UI.filtro,conta:UI.conta,trf:UI.trf,movLim:UI.movLim,y:mm&&window.innerWidth<=900?mm.scrollTop:window.scrollY,msg}))}catch(_){}
  location.reload()}
async function refreshApp(){const bs=[...document.querySelectorAll(".rfbtn")];if(bs.some(b=>b.classList.contains("spin")))return;bs.forEach(b=>b.classList.add("spin"));
  try{
    if(SWREG){await SWREG.update().catch(()=>{});
      if(SWREG.installing||SWREG.waiting){toast("Versão nova encontrada: a atualizar…");setTimeout(()=>reloadApp("Atualizada para a versão nova ✔"),6000);return} // recarrega quando estiver pronta (ou ao fim de 6 s)
    }else if(location.protocol!=="https:"){reloadApp("Atualizado ✔");return}
    if(SYNC&&KEY){await syncNow()}
    render();toast(!(SYNC&&KEY)?"Atualizado ✔":syncState==="idle"?"Atualizado ✔ Dados sincronizados":syncState==="offline"?"Sem ligação: estás a ver os dados deste dispositivo":"Não foi possível sincronizar: "+syncErr)
  }finally{setTimeout(()=>document.querySelectorAll(".rfbtn").forEach(b=>b.classList.remove("spin")),400)}}
$("#refreshBtn").addEventListener("click",refreshApp);
$("#setBtn").addEventListener("click",()=>setView("definicoes"));
$("#helpBtn").addEventListener("click",()=>openTutorial(TUT_VIEW[UI.view]||0));
$("#themeBtn").addEventListener("click",()=>{setTheme(isDark()?"light":"dark");toast(isDark()?"Modo escuro":"Modo claro")});
setTimeout(()=>setTheme(getTheme()),0);

/* ================= Arranque ================= */
(async function init(){
  DB=lsGet();DB=validData(DB)?normalize(DB):emptyDB();SNAP=snapOf(DB);lsSet();refreshFer();
  SYNC=syncGet();if(SYNC){const k=await kvGet("key");if(k&&k.key){KEY=k;syncState="idle"}else syncState="locked"}
  UI.per=curPeriod();UI.ano=perParts(UI.per)[0];try{UI.agrupar=!!localStorage.getItem("eciclo.agrupar");UI.folha=!!localStorage.getItem("eciclo.folha")}catch(_){}
  {const [cy,cm]=perParts(UI.per);UI.filtro.anos=[cy];UI.filtro.meses=[cm]} // Movimentos abre no mês atual (pelo ordenado)
  try{const v=localStorage.getItem(LS_KEY+".view");if(v)UI.view=v}catch(_){}
  // depois de uma atualização, volta exatamente ao sítio onde estavas
  try{const st=JSON.parse(sessionStorage.getItem("eciclo.ui")||"null");sessionStorage.removeItem("eciclo.ui");
    if(st){for(const k of ["per","ano","filtro","conta","trf","movLim"])if(st[k]!=null)UI[k]=st[k];if(st.view)UI.view=st.view;
      setTimeout(()=>{const mm=document.querySelector("main");if(mm&&window.innerWidth<=900)mm.scrollTop=st.y||0;else window.scrollTo(0,st.y||0);if(st.msg)toast(st.msg)},60)}}catch(_){}
  render();
  if(SYNC&&KEY)syncNow().finally(()=>setTimeout(maybeTut,500));else setTimeout(maybeTut,600);
  if("serviceWorker" in navigator&&location.protocol==="https:"){
    const had=!!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange",()=>{if(had)reloadApp("Atualizada para a versão nova ✔")});
    navigator.serviceWorker.register("sw.js",{updateViaCache:"none"}).then(r=>{SWREG=r;
      // recarrega quando uma versão nova fica ativa, mesmo que esta página não esteja a ser controlada (ex.: depois de Ctrl+Shift+R)
      const watch=w=>{if(w)w.addEventListener("statechange",()=>{if(w.state==="activated")reloadApp("Atualizada para a versão nova ✔")})};
      r.addEventListener("updatefound",()=>{if(r.active)watch(r.installing)});if(r.active)watch(r.installing||r.waiting);
      r.update().catch(()=>{});
      document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")r.update().catch(()=>{})});
      setInterval(()=>{if(document.visibilityState==="visible")r.update().catch(()=>{})},5*60e3)}).catch(()=>{})}
})();

/* Barra do topo: fundo só depois de descer a página (PC) */
(()=>{let on=false;const f=()=>{const s=window.scrollY>4;if(s!==on){on=s;document.documentElement.classList.toggle("scrolled",s)}};window.addEventListener("scroll",f,{passive:true});f()})();

/* ---------- Gestos no telemóvel (≤900 px, ecrã tátil) ---------- */
function toastDesfazer(t,fn){const e=$("#toast");e.innerHTML=`<span>${esc(t)}</span><button type="button" class="tu-b">Desfazer</button>`;e.classList.add("show","undo");clearTimeout(e._t);
  e.querySelector(".tu-b").onclick=ev=>{ev.stopPropagation();fn();e.classList.remove("show","undo");toast("Desfeito")};
  e._t=setTimeout(()=>e.classList.remove("show","undo"),5000)}
const vibra=(ms=12)=>{try{navigator.vibrate&&navigator.vibrate(ms)}catch(e){}};
(function gestos(){
  const tactil=()=>window.matchMedia("(max-width:900px)").matches&&("ontouchstart" in window||navigator.maxTouchPoints>0);
  /* 1) deslizar uma linha: → marcar pago (ou pausar/retomar), ← apagar (com Desfazer) */
  let sw=null;const LIM=84;
  const acaoDir=m=>{const s=status(m).k;return s==="pend"?{t:"Pago",c:"ok",i:"pago"}:m.pausado?{t:"Retomar",c:"am",i:"paus"}:{t:"Pausar",c:"am",i:"paus"}};
  document.addEventListener("touchstart",e=>{if(!tactil()||e.touches.length!==1)return;const row=e.target.closest("#main .row[data-edit]");if(!row||row.closest(".list.org"))return;
    const m=DB.movimentos.find(x=>x.id===row.dataset.edit);if(!m)return;const t=e.touches[0];sw={row,m,x0:t.clientX,y0:t.clientY,dx:0,mode:null}},{passive:true});
  document.addEventListener("touchmove",e=>{if(!sw)return;const t=e.touches[0],dx=t.clientX-sw.x0,dy=t.clientY-sw.y0;
    if(!sw.mode){if(Math.abs(dx)<10&&Math.abs(dy)<10)return;sw.mode=Math.abs(dx)>Math.abs(dy)*1.4?"h":"v";
      if(sw.mode==="h"){const r=sw.row,par=r.parentNode;sw.par=par;sw.pp=par.style.position;if(getComputedStyle(par).position==="static")par.style.position="relative";
        const bg=document.createElement("div");bg.className="sw-bg";bg.style.top=r.offsetTop+"px";bg.style.height=r.offsetHeight+"px";const a=acaoDir(sw.m);
        bg.innerHTML=`<span class="sw-l ${a.c}">${stIcon({k:a.i,txt:a.t})} ${a.t}</span><span class="sw-r">${TRASH} Apagar</span>`;par.insertBefore(bg,r);sw.bg=bg;r.classList.add("swiping")}}
    if(sw.mode!=="h")return;e.preventDefault();sw.dx=dx;const v=Math.max(-160,Math.min(160,dx));sw.row.style.transform=`translateX(${v}px)`;
    sw.bg.classList.toggle("dir",dx>0);sw.bg.classList.toggle("esq",dx<0);const pr0=Math.abs(dx)>LIM;if(pr0!==!!sw.pr){sw.pr=pr0;if(pr0)vibra()}sw.bg.classList.toggle("pronto",pr0)},{passive:false});
  const fim=()=>{if(!sw)return;const s=sw;sw=null;if(s.mode!=="h")return;
    const limpa=()=>{s.row.style.transition="transform .18s";s.row.style.transform="";setTimeout(()=>{s.bg&&s.bg.remove();s.row.classList.remove("swiping");s.row.style.transition="";if(s.par)s.par.style.position=s.pp||""},190)};
    if(Math.abs(s.dx)<=LIM){limpa();return}
    const m=s.m,antes=JSON.parse(JSON.stringify(m));
    if(s.dx<0){const i=DB.movimentos.findIndex(x=>x.id===m.id);s.row.style.transition="transform .18s";s.row.style.transform="translateX(-110%)";
      setTimeout(()=>{if(i<0)return;DB.movimentos.splice(i,1);changed();toastDesfazer(`Apagado: ${m.desc}`,()=>{if(DB.apagados)delete DB.apagados[m.id];DB.movimentos.splice(Math.min(i,DB.movimentos.length),0,antes);changed()})},170);return}
    const a=acaoDir(m);limpa();
    setTimeout(()=>{const x=DB.movimentos.find(z=>z.id===m.id);if(!x)return;
      if(a.t==="Pago"){const p=periodOf(x),hoje=iso(today0());x.data=hoje;if(periodOf(x)!==p)x.ajuste=p}else x.pausado=!x.pausado;
      changed();toastDesfazer(a.t==="Pago"?`${x.desc}: pago hoje`:x.pausado?`${x.desc}: pausado`:`${x.desc}: retomado`,()=>{const k=DB.movimentos.findIndex(z=>z.id===m.id);if(k>=0){DB.movimentos[k]=antes;changed()}})},190)};
  document.addEventListener("touchend",fim);document.addEventListener("touchcancel",()=>{if(sw&&sw.mode==="h"){sw.dx=0}fim()});
  /* 2) puxar para baixo no topo da página: atualizar */
  let pr=null;const ptr=document.createElement("div");ptr.className="ptr";ptr.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 3.5V8h4.5"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20.5V16h-4.5"/></svg>`;document.body.appendChild(ptr);
  const sc=()=>document.querySelector("main");
  document.addEventListener("touchstart",e=>{if(!tactil()||e.touches.length!==1||$("#modalBg").classList.contains("open"))return;const m=sc();if(!m||!m.contains(e.target)||m.scrollTop>0||e.target.closest(".row[data-edit],.qf,.mcat-l,.tbl-wrap,input,select,textarea"))return;pr={y0:e.touches[0].clientY,x0:e.touches[0].clientX,d:0}},{passive:true});
  document.addEventListener("touchmove",e=>{if(!pr)return;const t=e.touches[0],d=t.clientY-pr.y0;if(sc().scrollTop>0||d<0||Math.abs(t.clientX-pr.x0)>Math.abs(d)){if(!pr.on){pr=null;return}}
    if(d>8){pr.on=true;e.preventDefault()}pr.d=d;const v=Math.min(110,d*.55);ptr.style.transform=`translate(-50%,${v}px) rotate(${d*2}deg)`;ptr.style.opacity=Math.min(1,d/70);if((v>=64)!==ptr.classList.contains("pronto")&&v>=64)vibra();ptr.classList.toggle("pronto",v>=64)},{passive:false});
  document.addEventListener("touchend",()=>{if(!pr)return;const ok=pr.on&&pr.d*.55>=64;pr=null;ptr.style.transition="transform .25s,opacity .25s";
    if(ok){ptr.classList.add("gira");ptr.style.transform="translate(-50%,64px)";refreshApp();setTimeout(()=>{ptr.classList.remove("gira","pronto");ptr.style.transform="";ptr.style.opacity=0},1200)}
    else{ptr.style.transform="";ptr.style.opacity=0;ptr.classList.remove("pronto")}setTimeout(()=>ptr.style.transition="",260)});
  /* 3) arrastar a janela para baixo: fechar */
  let sh=null;
  document.addEventListener("touchstart",e=>{if(!tactil())return;const md=e.target.closest("#modal");if(!md||!$("#modalBg").classList.contains("open"))return;const r=md.getBoundingClientRect(),y=e.touches[0].clientY;
    if(md.scrollTop>0&&y-r.top>60)return;if(e.target.closest("input,select,textarea,.catchips"))return;sh={md,y0:y,d:0,top:md.scrollTop<=0}},{passive:true});
  document.addEventListener("touchmove",e=>{if(!sh)return;const d=e.touches[0].clientY-sh.y0;if(d<=0){if(sh.on){sh.md.style.transform=""}if(!sh.on)sh=null;return}
    if(!sh.top&&!sh.on)return;sh.on=true;e.preventDefault();sh.d=d;sh.md.style.transition="none";sh.md.style.transform=`translateY(${d}px)`},{passive:false});
  document.addEventListener("touchend",()=>{if(!sh)return;const s=sh;sh=null;if(!s.on)return;s.md.style.transition="transform .2s";
    if(s.d>110){s.md.style.transform="translateY(100%)";setTimeout(()=>{closeModal();s.md.style.transform="";s.md.style.transition=""},190)}else{s.md.style.transform="";setTimeout(()=>s.md.style.transition="",210)}});
})();
/* ampliar com dois dedos: ao largar volta ao tamanho normal */
(function zoomVolta(){const vv=window.visualViewport,meta=document.getElementById("vpMeta");if(!vv||!meta)return;const base=meta.getAttribute("content");let t=null;
  const repor=()=>{if(vv.scale<=1.01)return;meta.setAttribute("content",base+", maximum-scale=1");clearTimeout(t);t=setTimeout(()=>meta.setAttribute("content",base),350)};
  document.addEventListener("touchend",e=>{if(e.touches.length===0)setTimeout(repor,60)},{passive:true});
  document.addEventListener("gestureend",()=>setTimeout(repor,60));
})();

/* deslizar para o lado (fora das linhas): mês/ano anterior ou seguinte; toque longo numa linha: menu rápido */
(function gestos2(){
  const tactil=()=>window.matchMedia("(max-width:900px)").matches&&("ontouchstart" in window||navigator.maxTouchPoints>0);
  const NAO=".row,.qf,.mcat-l,.tbl-wrap,.chart,.anual-chart,input,select,textarea,.seg,.catchips,.folha,.quadro,.tr-al,.rend-g,.poup-ms,.mrow,.tp-r,.tp-it,.contas";
  let mv=null;
  document.addEventListener("touchstart",e=>{if(!tactil()||e.touches.length!==1||$("#modalBg").classList.contains("open"))return;const main=document.querySelector("#main");if(!main||!main.contains(e.target)||e.target.closest(NAO))return;
    const t=e.touches[0];mv={x0:t.clientX,y0:t.clientY,t0:Date.now(),dx:0,dy:0}},{passive:true});
  document.addEventListener("touchmove",e=>{if(!mv)return;const t=e.touches[0];mv.dx=t.clientX-mv.x0;mv.dy=t.clientY-mv.y0},{passive:true});
  document.addEventListener("touchend",()=>{if(!mv)return;const m=mv;mv=null;if(Math.abs(m.dx)<70||Math.abs(m.dx)<Math.abs(m.dy)*2||Date.now()-m.t0>700)return;
    const ac=m.dx<0?["next","movnext","ynext"]:["prev","movprev","yprev"];const b=[...document.querySelectorAll("#main [data-act]")].find(x=>ac.includes(x.dataset.act));if(!b)return;
    vibra(8);const main=document.querySelector("#main");main.classList.remove("slide-l","slide-r");void main.offsetWidth;b.click();const nm=document.querySelector("#main");nm&&nm.classList.add(m.dx<0?"slide-l":"slide-r");setTimeout(()=>{const z=document.querySelector("#main");z&&z.classList.remove("slide-l","slide-r")},300)});
  /* toque longo */
  let lp=null,lpFeito=0;
  document.addEventListener("touchstart",e=>{if(!tactil()||e.touches.length!==1)return;const row=e.target.closest("#main .row[data-edit]");if(!row||row.closest(".list.org"))return;const t=e.touches[0];
    lp={row,x0:t.clientX,y0:t.clientY,tm:setTimeout(()=>{const id=row.dataset.edit;lp=null;lpFeito=Date.now();vibra(18);row.classList.add("lp");setTimeout(()=>row.classList.remove("lp"),250);menuRapido(id)},480)}},{passive:true});
  const cancela=()=>{if(lp){clearTimeout(lp.tm);lp=null}};
  document.addEventListener("touchmove",e=>{if(!lp)return;const t=e.touches[0];if(Math.abs(t.clientX-lp.x0)>8||Math.abs(t.clientY-lp.y0)>8)cancela()},{passive:true});
  document.addEventListener("touchend",cancela);document.addEventListener("touchcancel",cancela);
  document.addEventListener("click",e=>{if(Date.now()-lpFeito<700){e.stopImmediatePropagation();e.preventDefault()}},true);
  document.addEventListener("contextmenu",e=>{if(tactil()&&e.target.closest("#main .row[data-edit]"))e.preventDefault()});
})();
function menuRapido(id){const m=DB.movimentos.find(x=>x.id===id);if(!m)return;const s=status(m).k,L=(DB.config.bancos||[]).filter(b=>b.tipo!=="prazo");editing={rapido:id};
  const pagar=s==="pend"?`<button class="mr-o" data-act="rpago">${stIcon({k:"pago",txt:""})}<span>Marcar como pago hoje</span></button>`:"";
  $("#modal").innerHTML=`<header><span class="mr-h">${avMov(m)}<span><b>${esc(m.desc)}</b><small>${m.valor==null?"—":m.valor<0?"+ "+eur(-m.valor):eur(m.valor)} · ${m.data?fmtDs(m.data):"sem data"}${m.banco?" · "+esc(bancoNome(m.banco)):""}</small></span></span><button class="iconbtn x" data-act="close">✕</button></header>
  <div class="body mr-b">
    ${pagar}
    <button class="mr-o" data-act="rpaus">${stIcon({k:"paus",txt:""})}<span>${m.pausado?"Retomar (voltar a contar)":"Pausar (não conta nos gastos)"}</span></button>
    <button class="mr-o" data-act="rdup">${ico("copy")}<span>Duplicar</span></button>
    <details class="mr-d"><summary class="mr-o">${catIcon(m.cat||"Outros")}<span>Mudar categoria <small>${esc(m.cat||"Sem categoria")}</small></span></summary>
      <div class="catchips">${DB.config.categorias.map(c=>c.nome).map(c=>`<button type="button" class="${c===m.cat?"on":""}" data-act="rcat" data-c="${esc(c)}">${catIcon(c)} ${esc(c)}</button>`).join("")}</div></details>
    ${L.length?`<details class="mr-d"><summary class="mr-o">${ico("bank")}<span>Pago com <small>${esc(m.banco?bancoNome(m.banco):gerNome())}</small></span></summary>
      <div class="catchips"><button type="button" class="${!m.banco?"on":""}" data-act="rbanco" data-b="">${esc(gerNome())}</button>${L.map(b=>`<button type="button" class="${m.banco===b.id?"on":""}" data-act="rbanco" data-b="${b.id}">${esc(b.nome||"Sem nome")}</button>`).join("")}</div></details>`:""}
    <button class="mr-o" data-act="redit">${ico("edit")}<span>Abrir para editar</span></button>
    <button class="mr-o dang" data-act="rdel">${TRASH}<span>Apagar</span></button>
  </div>`;
  $("#modalBg").classList.add("open")}
document.addEventListener("click",e=>{const t=e.target.closest("[data-act^=r]");if(!t||!editing||!editing.rapido)return;const id=editing.rapido,m=DB.movimentos.find(x=>x.id===id);if(!m)return;const antes=JSON.parse(JSON.stringify(m));
  const undo=()=>{const k=DB.movimentos.findIndex(z=>z.id===id);if(k>=0){DB.movimentos[k]=antes;changed()}};
  switch(t.dataset.act){
    case"rpago":{const p=periodOf(m);m.data=iso(today0());if(periodOf(m)!==p)m.ajuste=p;closeModal();changed();toastDesfazer(`${m.desc}: pago hoje`,undo);break}
    case"rpaus":m.pausado=!m.pausado;closeModal();changed();toastDesfazer(`${m.desc}: ${m.pausado?"pausado":"retomado"}`,undo);break;
    case"rdup":{const c={...m};delete c.prest;closeModal();openEditor(null,{...c,id:uid()});break}
    case"rcat":m.cat=t.dataset.c;closeModal();changed();toastDesfazer(`${m.desc}: ${m.cat}`,undo);break;
    case"rbanco":if(t.dataset.b)m.banco=t.dataset.b;else delete m.banco;closeModal();changed();toastDesfazer(`${m.desc}: pago com ${m.banco?bancoNome(m.banco):gerNome()}`,undo);break;
    case"redit":closeModal();openEditor(m);break;
    case"rdel":{if(fixaSeg(m).length){closeModal();openEditor(m);setTimeout(()=>{const b=$("#modal [data-act=del]");b&&b.click()},30);break}
      const i=DB.movimentos.findIndex(x=>x.id===id);DB.movimentos.splice(i,1);closeModal();changed();toastDesfazer(`Apagado: ${m.desc}`,()=>{if(DB.apagados)delete DB.apagados[id];DB.movimentos.splice(Math.min(i,DB.movimentos.length),0,antes);changed()});break}
    default:return}
  e.stopPropagation()},true);

/* organizar: arrastar linhas (rato e toque) numa lista em modo .org */
(function organizar(){let dg=null;
  document.addEventListener("click",e=>{if(e.target.closest(".list.org .row")){e.stopImmediatePropagation();e.preventDefault()}},true);
  document.addEventListener("pointerdown",e=>{const row=e.target.closest(".list.org .row[data-edit]");if(!row||e.button>0)return;const list=row.parentNode;e.preventDefault();
    const r=row.getBoundingClientRect();dg={row,list,y0:e.clientY,off:0,id:e.pointerId,h:r.height};row.classList.add("drag");try{row.setPointerCapture(e.pointerId)}catch(_){}vibra(10)});
  document.addEventListener("pointermove",e=>{if(!dg||e.pointerId!==dg.id)return;e.preventDefault();const dy=e.clientY-dg.y0;dg.row.style.transform=`translateY(${dy-dg.off}px)`;
    const sibs=[...dg.list.querySelectorAll(".row[data-edit]")];const i=sibs.indexOf(dg.row);
    const nx=sibs[i+1],pv=sibs[i-1];
    if(nx&&dy-dg.off>nx.offsetHeight/2){dg.list.insertBefore(nx,dg.row);dg.off+=nx.offsetHeight;dg.row.style.transform=`translateY(${dy-dg.off}px)`;vibra(5)}
    else if(pv&&dy-dg.off<-pv.offsetHeight/2){dg.list.insertBefore(dg.row,pv);dg.off-=pv.offsetHeight;dg.row.style.transform=`translateY(${dy-dg.off}px)`;vibra(5)}
    const main=document.querySelector("main"),sc=window.matchMedia("(max-width:900px)").matches?main:document.scrollingElement;if(sc){if(e.clientY<90)sc.scrollTop-=10;else if(e.clientY>window.innerHeight-90)sc.scrollTop+=10}},{passive:false});
  const fim=e=>{if(!dg||(e&&e.pointerId!==dg.id))return;const d=dg;dg=null;d.row.classList.remove("drag");d.row.style.transform="";
    const ids=[...d.list.querySelectorAll(".row[data-edit]")].map(x=>x.dataset.edit);let mud=false;
    ids.forEach((id,i)=>{const m=DB.movimentos.find(x=>x.id===id);if(m&&m.ord!==i*10){m.ord=i*10;mud=true}});if(mud)changedQuiet()};
  document.addEventListener("pointerup",fim);document.addEventListener("pointercancel",fim);
  document.addEventListener("touchmove",e=>{if(dg)e.preventDefault()},{passive:false});
})();
