// €iclo — service worker mínimo, sem cache: serve só para a app detetar versões novas.
// Sobe este número sempre que sobes o ?v=N em index.html (o browser compara este ficheiro byte a byte).
const VERSAO = 100;
self.addEventListener("install", () => self.skipWaiting());          // a versão nova não fica à espera
self.addEventListener("activate", e => e.waitUntil(self.clients.claim())); // e passa logo a controlar a app (a app recarrega sozinha)
