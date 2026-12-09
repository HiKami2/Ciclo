# €iclo — contexto para o Claude

App pessoal de controlo de despesas, **de ordenado a ordenado** (mensal e anual), para PC e telemóvel.
**Dois utilizadores**: o dono e o pai, com a mesma app e dados separados (ver "Dados e sincronização").
Publicada no GitHub Pages: `https://hikami2.github.io/ciclo/`. Este repositório tem só o programa, **nunca dados pessoais**.

## Regras de trabalho
- Fala e escreve sempre em **português de Portugal** (interface, mensagens de commit, respostas).
- Commits curtos, no estilo "Área: o que mudou" (ex.: `Movimentos: ordenar pelos mais antigos`).
- Sem build nem dependências: HTML/CSS/JS puros, ficheiros servidos tal como estão.
- Ao alterar ficheiros, **sobe o número de versão `?v=N`** de todos os `<script>`/`<link>` em `index.html` (atualmente `v=73`) **e a constante `VERSAO` em `sw.js` para o mesmo número** — é assim que o botão Atualizar e a atualização automática detetam a versão nova.
- Respeitar a CSP de `index.html`: só `connect-src https://api.github.com`, sem scripts externos nem inline.
- Testar sempre no telemóvel (≤900px) e no PC, tema claro e escuro.

## Ficheiros
- `index.html` — estrutura, CSP, navegação (Mensal, Anual, Movimentos, Transferências [só PC], Contas, Plano, Definições).
- `app.js` — toda a lógica: dados, encriptação, sincronização, períodos, vistas.
- `importer.js` — importação de extratos bancários CSV (regras `RULES` de categorização automática por descrição).
- `xlsx.js` — exportação para Excel (.xlsx) feita à mão, com fórmulas e gráfico.
- `app.css` — estilos (tokens claro/escuro; cores do tema com `data-cor` no `<html>`: sem atributo = "Do estilo" (laranja no Moderno), laranja, amarelo, azul, verde, roxo, rosa, grafite — usar sempre `var(--accent…)`/`rgba(var(--accent-rgb),a)`, nunca o laranja fixo). **Estilos completos** com `data-estilo` no `<html>` (moderno = sem atributo, rustico, minimal, neon [sempre escuro], pastel, elegante, vidro [sem backdrop-filter, por desempenho], retro [sempre claro], jornal, brutal): cada um redefine tokens (fundo, painel, letra, raios, sombras, `--btn-*`) e regras próprias no fim de `app.css`; a sua cor por omissão só vale sem `data-cor`. Ao mexer em componentes, verificar os 10 estilos. **Ícones**: desenhados à mão em `ICO` (`app.js`, traço 24×24, sem dependências) e usados com `ico(nome)`; categorias via `catIco`/`catHue` (ícone e cor por omissão em `CAT_ICO`/`CAT_HUE`; categorias novas com cor por hash do nome; `categorias[].icone` e `.hue` opcionais). Avatares `.av.ci`/`.avm.ci`: cada estilo adapta cor, traço (`--icw`) e contentor no fim de `app.css`. `theme.js` — aplica modo, estilo e cor antes de desenhar.
- `config.js` — ficheiro de dados (`dados.enc.json`); `dataRepo` vazio: cada pessoa indica o seu repositório privado ao ligar (o do dono é `HiKami2/ciclo-dados`; o do pai é `ciclo-dados-second`).
- `sw.js` — service worker mínimo **sem cache** (só `VERSAO`, `skipWaiting` e `clients.claim`), para a app detetar versões novas e recarregar sozinha. Esteve vazio desde o commit "Botão Atualizar" até à v36, o que impedia o Atualizar de encontrar versões novas. A versão antiga fazia cache offline (`eciclo-v29`). Confirmar com o utilizador antes de lhe acrescentar cache.

## Dados e sincronização
- Guardados em `localStorage` (`minhasDespesas.web.v1`) e IndexedDB, sincronizados para o repositório **privado** `ciclo-dados` como um ficheiro encriptado no dispositivo (AES-256-GCM, chave PBKDF2-SHA256 com 310 000 iterações). Cada sincronização é um commit.
- Cada dispositivo liga-se com um token fine-grained (só o seu repositório de dados, Contents read/write) e a palavra-passe de encriptação.
- **Dois repositórios de dados**: `ciclo-dados` (dono) e `ciclo-dados-second` (pai), cada um com o seu token e palavra-passe. Qualquer alteração publicada chega aos dois ao mesmo tempo: mudanças à estrutura de `DB` têm de ser compatíveis com dados antigos (migrar ao carregar, nunca apagar campos) e não podem assumir dados de um utilizador concreto.
- `mergeDB` junta versões: vence a alteração mais recente de cada item (`u`); apagados ficam em `DB.apagados`.
- Estrutura: `DB.config`, `DB.movimentos`, `DB.plano` (salário/outros por período), `DB.poupancas`, `DB.conta`.

## Conceitos do domínio
- **Período** = do dia do ordenado (`config.diaOrdenado`, por omissão 22; se não for dia útil, o dia útil seguinte, com feriados PT) até à véspera do próximo. Chave `AAAA-MM`.
- **Saldo transitado**: o saldo do período anterior passa como receita (configurável em `config.transitar`, desde `2026-11`).
- Movimentos: tipo Fixa/Variável, situação (pago, pendente, pausado, recebido, sem valor), categoria (ícones e cores em `CAT_ICON`/`CAT_HUE`).
- **Prestações**: compras em 2x–12x com etiqueta n/N, quadro no Plano e resumo no Mensal.
- **Contas**: contas secundárias com saldo e data de fim; contas só para guardar (Poupança Mensal, Mealheiro); gastos e reembolsos fora do plafond; "Pago com" ao adicionar.
- **Transferências por pessoa** (só PC): balanço "deves / devem-te"; só contam movimentos TFI do extrato e as categorias Transferências e Entradas; apostas contam como ganho ou perda.
- **Objetivos de poupança** com valor e prazo opcionais.

## Funcionalidades já feitas (por ordem)
1. App web com sincronização encriptada; nome €iclo; mensagem de erro clara para token sem escrita.
2. Adaptação ao telemóvel: navegação inferior fixa, folha deslizante, nada cortado; ecrãs largos usam toda a largura.
3. Novo visual: ícones, avatares por categoria, botões com relevo, temas automático/claro/escuro, mês atual destacado.
4. Botão "Adicionar movimento" no topo (sem botão flutuante).
5. Rendimentos com €, duas casas, total do ano.
6. Prestações; saldo do mês anterior transitado.
7. Importar extrato CSV: pré-visualização, categorias automáticas, duplicados, transferências entre contas; TFI → Transferências.
8. Movimentos: filtros (ano, mês, tipo, categorias, situação, valor, prestações), ordenação (data, mais antigos, alterados recentemente com data/hora), paginação, resumo.
9. Exportar Excel completo (Resumo com gráfico, Movimentos, Categorias, Plano, Poupança, Definições, com fórmulas); nos Movimentos exporta só os filtrados; importar fica nas Definições.
10. Contas secundárias, contas de poupança, separador Transferências.
11. Desempenho: abre da cópia guardada, sem desfoques, sem redesenhar após sincronizar sem alterações.
12. Botão Atualizar: sincroniza e procura versão nova; atualizações automáticas mantêm o sítio onde se estava.
13. Depósitos em contas aparecem como linhas (só leitura, a partir de `DB.poupancas`): painel "Depósitos em contas" no Mensal e linhas "Depósito em X" nos Movimentos (só sem filtros de tipo/categoria/situação/sentido/prestações; não vão no Exportar extrato). Clicar abre a conta.
14. Movimentos abrem filtrados pelo ano e mês atuais (período do ordenado, `curPeriod()`); "Limpar tudo" mostra tudo.
15. Resumo dos Movimentos inclui o Rendimento do Plano dos meses filtrados (sem ano/mês: só até ao mês atual; escondido com filtros de categoria/tipo/situação/sentido/valor/prestações ou pesquisa). Saldo = Rendimento + Recebido − Gasto − Depositado.
16. `sw.js` com `VERSAO`: o botão Atualizar e a atualização automática passam a apanhar versões novas.
17. Cores do tema em Definições → Aspeto (laranja, azul, verde, roxo, rosa, grafite), guardadas no dispositivo (`eciclo.cor`), aplicadas em `theme.js` antes de desenhar.
18. Atualizar recarrega quando a versão nova do `sw.js` fica ativa (evento `updatefound`/`statechange`), mesmo que a página não esteja controlada pelo service worker (ex.: depois de Ctrl+Shift+R); segurança: recarrega ao fim de 6 s.
19. Estilos completos em Definições → Aspeto → Estilo (10: Moderno, Rústico, Minimalista, Futurista, Suave, Elegante, Vidro, Retro, Jornal, Brutalista), guardados no dispositivo (`eciclo.estilo`).
20. Feriados nas Definições como mini calendário do ano (‹ ano ›, 12 meses com os dias marcados, nome calculado em `ferNome`, tocar para ver/remover, adicionar data, repor nacionais); alterações aos feriados gravam logo, "Guardar dia" só para o dia do ordenado.
21. Saldo do mês anterior nas Definições só com 2 caixas (ligar; descontar se negativo), gravam ao marcar; `transitar.desde` mantém-se mas já não se mostra.
22. Categorias nas Definições: só as com orçamento aparecem, com barra do gasto do mês atual (verde/âmbar ≥80%/vermelho >100%); as restantes em etiquetas ("Ver todas"); tocar abre janela para nome/orçamento/apagar; mudar o nome atualiza os movimentos.
23. Espaço: Mensal com cartões em faixa (`.cards.strip`: 7 numa linha ≥1200px, 4 colunas 901–1199, plafond + 3 colunas no telemóvel); linhas compactas em todas as listas `.row` (uma linha, data curta `fmtDs`, estado em ícone `stIcon`, etiquetas `.chip` escondidas nas linhas).
24. Plano: rendimentos em grelha de 12 meses (tocar abre `openPlanMes`); poupança do ano agrupada por destino com meses marcados (tocar mostra/apaga depósitos); sem o aviso "Objetivos… agora em Contas"; prestações numa linha que abre o quadro (`UI.prestOpen`).
25. Anual: "Por categoria" em largura total, barras em 2 colunas com total e média/mês (vermelho se passar o orçamento); tocar abre Movimentos filtrados pela categoria e ano.
26. Mensal: botão "Agrupar" nas variáveis (uma linha por categoria ×n, tocar abre; guardado em `eciclo.agrupar`); depósitos em contas numa linha que abre o painel (`UI.depOpen`).
27. Anual: gráfico mais baixo (H=150); poupança por destino em cartões (com barra do objetivo e total do ano).
28. Definições em secções que abrem e fecham (`.panel.sec`, `UI.defOpen`), cada uma com resumo; tirado "Destinos de poupança" (as contas gerem-se em Contas).
29. Contas empilhadas: 3 cartões no topo, "As tuas contas" a toda a largura, detalhe da conta selecionada por baixo (desce até ele ao escolher).
30. Ícones próprios em vez de emojis (categorias, prestações, depósitos, títulos das Definições, cadeado, calendário); cada estilo adapta cor/traço/forma; escolha do ícone ao criar ou editar uma categoria (`categorias[].icone`); mudar o nome de uma categoria base mantém ícone e cor.
31. Anual: gráfico interativo (`anualChart`) no mesmo espaço — vistas Gastos/Saldo/Categorias (top 4 + Outros, cores das categorias) no cabeçalho; Média e ano anterior como botões na legenda; detalhe flutuante ao passar o rato (toque no telemóvel), clique (ou 2.º toque) abre o mês; no telemóvel o gráfico usa um viewBox mais alto (400×210).
32. Filtros dos Movimentos em janela larga no PC (>900px): duas colunas (ano, mês, movimento, tipo, situação, valor, prestações | categorias); no telemóvel continua numa coluna.
33. Mensal, despesas variáveis: mostra só as 15 mais recentes (mais recente em cima; no modo Agrupar mostra todas), sem os botões "+ Variável"/"+ Recebido"; ligação "Ver as N variáveis em Movimentos" abre os Movimentos filtrados por esse mês e tipo Variável.
34. Mensal: os botões das fixas (+ Fixa, Copiar fixas) ficam no fundo do painel quando este estica até à altura das variáveis.
35. Mensal, fixas: resumo no fundo do painel (pagas n de N com barra, próxima por pagar com atalho para editar, restantes por pagar) e botões centrados por baixo.
36. Menu lateral (PC): grupos (Ver / Dinheiro / App), contadores ("N por pagar" no Mensal, "N a terminar" nas Contas — `renderNav`), resumo do plafond do mês atual no espaço vazio (clicar abre o mês), logótipo leva ao mês atual, e modo recolhido só com ícones (`nav-rail` no `<html>`, guardado em `eciclo.rail`, aplicado em `theme.js`). No telemóvel a barra inferior não muda.
37. Logótipo: escudo preto e dourado com € e serrilha (SVG inline, sem fundo, classes `s-out`/`s-ser`/`s-in`/`s-eur`/`s-sh`), sem o texto "€iclo"; adaptado por estilo no fim de `app.css` (Minimalista/Jornal a preto e branco, Suave champanhe, Futurista contorno néon, Vidro centro translúcido).
38. Saudação ao lado do logótipo ("Boa tarde, Paulo" no menu, "Olá, Nuno" no telemóvel) com "Ordenado em N dias"; nome em `DB.config.nome` (opcional, por utilizador), definido em Definições → O teu nome.
39. Telemóvel: botão Adicionar redondo só com +.
40. Ícones da app e do separador com o escudo sobre fundo preto (`icons/`), `theme_color` #16130f no manifesto.
41. Barra do topo (PC): transparente no topo da página e com fundo só depois de descer (classe `scrolled` no `<html>`); no Vidro usa o mesmo gradiente fixo do fundo, sem faixa escura.
42. Ajuda: tutorial de 11 passos (`TUT`, `openTutorial`) que abre sozinho uma vez (`config.tutVisto`, marcado ao fechar), botão ? no topo (só PC) que abre o passo do separador atual (`TUT_VIEW`), dica no topo de cada separador (`DICAS`, "Percebi" guarda em `config.dicas`); Definições → Ajuda liga/desliga tudo (`config.ajuda`, por omissão ligada), revê o tutorial e repõe as dicas.
43. Telemóvel: Definições saem da barra de baixo (fica com 5: Mensal, Anual, Movimentos, Contas, Plano) e passam para o topo no lugar do Atualizar (`#setBtn`, destacado quando aberto); o Atualizar fica ao lado do título das Definições (`.sm-rf`, `data-act="refreshapp"`; todos os botões `.rfbtn` rodam juntos). No PC nada muda. Vidro: sem o círculo branco no separador ativo da barra de baixo.
44. Retro: textos sobre o fundo verde-azulado a branco (saudação no telemóvel, título das Definições, "Limpar tudo"), resumos e ícones das secções das Definições legíveis no cabeçalho azul, dicas em painel cinzento, botões redondos do topo passam a quadrados com relevo.
45. Perfil por pessoa (Definições → O teu perfil, `config.modulos`, `MODS`/`modOn`): liga/desliga Transferências, Prestações e Importar extrato (ligados por omissão) e os módulos novos (desligados por omissão): **Créditos** de longo prazo no Plano (`config.creditos` {id,nome,prestacao,inicio,fim AAAA-MM}; por pagar = prestações em falta × prestação), **Rendimento por origem** (`config.fontes` + `plano[].fontes`, somadas em `rendOf` e na coluna Outros do Excel), **Despesas partilhadas** (`config.partilha` {pessoas:[{nome,pct}],cats}; linha no Mensal que abre os Movimentos dessas categorias) e **Fundo de emergência** nas Contas (`config.fundo` {meses,cats}; média das despesas essenciais dos últimos 12 meses × meses vs saldo das contas só para guardar).
46. Partilhadas com percentagem por categoria (`config.partilha.pctCat` {categoria:{pessoa:%}}, `partPct`; vazio usa a geral; mudar o nome da pessoa migra as percentagens). Créditos com a dívida segundo o banco (`creditos[].divida` + `dividaData`, opcionais): quando existe, substitui o cálculo prestações em falta × prestação.
47. Mais perto do Excel do pai: **mês de calendário** opcional (`config.mesCalendario`: `payday` devolve sempre o dia 1; Definições → Mês e ordenado; saudação "Fim do mês em N dias"; título do mês "De 01/12 a 31/12 · 31 dias"); módulos novos no perfil: **Folha diária** no Mensal (Lista | Folha, `eciclo.folha`, `folhaHTML`: dias × categorias das variáveis, totais, média/dia; tocar numa casa abre `openFolhaCell` para registar com Enter ou ver/editar), **Quadro do ano** no Anual (`quadroAno`: receita, fixas, variáveis e globais com % da receita, média diária, balanço, total, média mensal e por trimestre; substitui a tabela do ano) e **Saldos dos bancos** nas Contas (`config.bancos` [{id,nome,saldo,tipo ordem|prazo,data}], editáveis na linha; os a prazo contam no fundo de emergência).
48. Rendimento do mês (`openPlanMes`): um bloco por origem com Salário, Outros e caixa "Recebe cartão refeição" que mostra o valor (`plano[].fontesDet` {origem:{salario,outros,cartao}}; `fontes[origem]` = salário + outros para `rendOf`; `cartao` = soma dos cartões); sem origens, um só bloco com a mesma caixa; o bloco geral tem o nome do utilizador (`config.nome`) e aparece sempre que esse nome não é uma das origens; senão chama-se "Sem origem" e só aparece com valores.
49. Dia em que cada origem recebe (`config.fontesDia` {origem|"__eu": dia}, para todos os meses): definido uma vez em Definições → O teu perfil → Rendimento por origem (uma linha por origem com nome, dia e ✕, "+ Origem"; o próprio utilizador aparece se não for uma origem; mudar o nome migra dias e valores do Plano); no bloco do mês só se mostra "recebe a dia N" e "✓ entrou a" / "entra a" (`recDate` procura esse dia dentro do período); no Plano, linha do mês atual "já entrou X · falta entrar Y (quem e quando)" e "falta X" na casa do mês (`rendEstado`). Só informativo: não muda plafond nem balanço.
50. Mudar a palavra-passe de encriptação (Definições → Os teus dados, só num dispositivo já desbloqueado, `openPassMudar`/`passMudar`): sincroniza, gera sal e chave novos, regrava `dados.enc.json` e guarda a chave nova; não pede a antiga. Os outros dispositivos ficam "locked" até lhes darem a nova.
51. Cores: "Laranja" passa a ser uma cor explícita (`data-cor=laranja`; antes era a ausência de `data-cor`, por isso em estilos como Futurista, Vidro ou Retro mostrava a cor do estilo); nova opção "Do estilo" (sem `data-cor`, por omissão; `eciclo.cor` vazio ou "estilo") e nova cor **Amarelo** (dourado no claro, amarelo vivo no escuro; letra escura onde o fundo é a cor: Moderno, Rústico, Suave, Minimalista, Retro).
52. Sincronização sem perder alterações: o que se muda enquanto uma sincronização espera pela rede já não é substituído pela versão que estava a ser enviada (`keepLocal` junta com `mergeDB` e volta a sincronizar); envio 500 ms depois da última alteração (antes 1200 ms); depois de sincronizar, a página não se redesenha enquanto se escreve numa caixa (`renderQuandoLivre`, espera pelo blur).
53. Caber em qualquer ecrã (verificado de 320 px a 2560 px, deitado e de pé, sem nada a sair do ecrã): resumo das fixas com `minmax(0,1fr)` (já não alarga o painel em telemóveis pequenos); botão Adicionar só com + até 900 px (tablets e telemóvel deitado); ≤380 px o botão do tema sai do topo para caber a saudação; telemóvel deitado/ecrãs baixos (≤500 px de altura) com barra de baixo e topo mais finos; dica do gráfico anual posicionada por proporção para funcionar com zoom.
54. Tamanho que se adapta de PC para PC (só >900 px): `theme.js` põe `zoom` no `<html>` e `--z` = min(largura/1440, altura/860) entre 0,9 e 2,4 (arredondado a 0,05; recalcula ao redimensionar, `window.__aplZoom`), para a app ter as mesmas proporções em qualquer ecrã; alturas em `vh` divididas por `var(--z,1)`. Definições → Aspeto → Tamanho no ecrã (PC): Automático, 90–150% (`eciclo.zoom`, por dispositivo; escondido no telemóvel). No telemóvel o zoom é sempre 1.
55. Ícones com `?v=2` no manifesto e nos `<link rel=icon/apple-touch-icon>`, para o Chrome/Edge detetarem o ícone novo nas apps já instaladas (sobe este número se os ícones voltarem a mudar).
56. Nome da app: "Gestão Financeira" (`<title>`, `name` e `short_name` do manifesto, `apple-mobile-web-app-title`, logótipo, tutorial e cabeçalho/propriedades do Excel). "€iclo" fica só no código (comentários, chaves `eciclo.*`, nomes dos ficheiros exportados).
57. Rendimento do mês: botão "Limpar" na janela (`#plLimpar`) que esvazia todos os campos de todas as origens, desmarca os cartões refeição e apaga as notas; só grava ao carregar em Guardar (Cancelar desfaz).
