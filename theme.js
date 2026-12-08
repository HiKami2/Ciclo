// Aplica o tema escolhido (claro, escuro ou automático) o estilo e a cor antes de a página aparecer
(function(){try{var t=localStorage.getItem("eciclo.tema");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}})();
(function(){try{var c=localStorage.getItem("eciclo.cor");if(c&&c!=="laranja")document.documentElement.setAttribute("data-cor",c)}catch(e){}})();
(function(){try{var s=localStorage.getItem("eciclo.estilo");if(s&&s!=="moderno")document.documentElement.setAttribute("data-estilo",s)}catch(e){}})();
(function(){try{if(localStorage.getItem("eciclo.rail"))document.documentElement.classList.add("nav-rail")}catch(e){}})();
