// Aplica o tema escolhido (claro, escuro ou automático) o estilo e a cor antes de a página aparecer
(function(){try{var t=localStorage.getItem("eciclo.tema");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}})();
(function(){try{var c=localStorage.getItem("eciclo.cor");if(c&&c!=="estilo")document.documentElement.setAttribute("data-cor",c)}catch(e){}})();
(function(){try{var s=localStorage.getItem("eciclo.estilo");if(s&&s!=="moderno")document.documentElement.setAttribute("data-estilo",s)}catch(e){}})();
(function(){try{if(localStorage.getItem("eciclo.rail"))document.documentElement.classList.add("nav-rail")}catch(e){}})();
// Tamanho no ecrã (só PC, >900 px): "auto" ajusta ao ecrã (referência 1440×860), ou um valor fixo escolhido nas Definições (eciclo.zoom)
(function(){function apl(){try{var d=document.documentElement,w=window.innerWidth,h=window.innerHeight,p=localStorage.getItem("eciclo.zoom")||"auto",z=1;
  if(w>900){if(p==="auto"){z=Math.min(w/1440,h/860);z=Math.max(0.9,Math.min(2.4,z));z=Math.round(z*20)/20}else z=+p||1}
  d.style.zoom=z===1?"":String(z);d.style.setProperty("--z",String(z))}catch(e){}}
 window.__aplZoom=apl;apl();var tm;window.addEventListener("resize",function(){clearTimeout(tm);tm=setTimeout(apl,120)})})();
