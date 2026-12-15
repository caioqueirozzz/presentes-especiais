# Vetorização automática no Módulo Design

Data: 01/12/2026 · Branch: `claude/vetorizacao-design-8f997c` (sai da `modulo-design-v2`, `3f217dd`) · Task do ClickUp: Módulo Design (`wdp7exb7q7`) · Demo local: quinta, 03/12.

## 1. Intenção

O cliente manda peças pelo WhatsApp: a identidade visual dele, uma referência ou um design feito por IA. Hoje o designer recebe só a imagem e redesenha a logo do zero. A task do Dudu pede que a ferramenta de vetorização dele (`benchmark-vetorizacao/`) extraia os elementos principais em SVG, sozinha e em segundo plano, e que o CRM mostre esses vetores ao designer no job de design, com a nota de qualidade e o download.

O ganho é tempo do designer: um elemento com nota A já sai pronto para a arte, um com nota B precisa só de retoque.

## 2. Metas, não-metas e antimetas

**Metas**
- Toda imagem de referência que entra num job de design é vetorizada automaticamente, sem ninguém pedir.
- O designer vê, no detalhe do job, cada elemento em SVG com a nota (0 a 100) e a classe (A, B ou C), e baixa o SVG.
- Roda local, em CPU, no PC da demo. O caminho para o Modal (GPU serverless) fica pronto para a troca de uma função.

**Não-metas (agora)**
- Deploy no Modal. Depende da conta do Dudu ou da loja; vem depois da demo.
- Editar o SVG no CRM, juntar elementos ou exportar em PDF/AI.
- Mandar os vetores ao cliente. Isso é da prévia por modelo de imagem, outra sessão.
- Treinar ou trocar os modelos da v2. Usamos o `extrair.py` como o Dudu deixou, com o mínimo de ajuste.
- Botão para vetorizar de novo por conta própria. "Reprocessar IA", que já existe, vetoriza de novo junto com a ficha.

**Antimetas (falha mesmo funcionando)**
- A vetorização atrasar a Lia ou o designer. Ela nunca roda no turno da conversa nem segura o job: o job vai para a fila do designer assim que a ficha fica pronta, e os vetores chegam depois.
- Uma falha da vetorização travar o job ou derrubar o worker da ficha.
- A tela encher de pedaço inútil (botão, etiqueta da gola, ruído) e esconder o que presta.
- O PC da demo ficar sem memória: o modelo não fica carregado o tempo todo.

## 3. O que foi medido (01/12, PC do João, CPU, 4 threads)

v2 (`extrair.py` + `qualificar.py`) em 3 artes reais do quadro e numa logo sintética em fundo branco:

| Etapa | Tempo |
|---|---|
| Imports (torch, transformers) | ~12 s |
| Carregar o Florence-2-base | ~8 s |
| Por imagem: detecção | ~0,5 s |
| Por imagem: leitura de texto (Florence) | ~7 s |
| Por imagem: ampliação (Real-ESRGAN), soma dos elementos | 1 a 5,5 s |
| **Por imagem, total** | **10 a 14 s** |

Pico de memória do processo: **1,5 GB**. Notas: polo "SEU LOGO AQUI" 79 (A); polo Agronomia, logo 66 e texto 67 (B); polo HUGO, 6 elementos, de 46 a 73, os pequenos (botões, etiqueta) com C.

Achados que entram no desenho:
1. **Logo solta em fundo branco falha.** A detecção procura o que destoa do tecido. Quando a imagem é a própria logo, as cores da logo viram "tecido": o símbolo some e o texto sai picado. É o caso mais comum de "identidade visual".
2. **`qualificar.py` quebra no Windows** ao gravar o HTML (`write_text` sem `encoding`). Não afeta o núcleo novo, que não grava HTML.
3. O SVG do Agronomia leva a malha escura da camisa como fundo cinza. Fica B; não mexemos na limpeza agora.
4. O ambiente está pronto no checkout principal: `.venv` (Python 3.13, torch 2.8 CPU) e `modelos/` (Florence-2-base e Real-ESRGAN anime 6B) dentro de `benchmark-vetorizacao/`, ignorados pelo git.

Vetorizar a **imagem inteira** pelo caminho da v1 (`limitar` + `limpar` + `tracar`) com a mesma nota, nas mesmas imagens mais uma foto qualquer do quadro (uma selfie):

| Imagem | Nota | Caminhos | Tamanho | Leitura |
|---|---|---|---|---|
| logo solta | 95 A | 12 | 20 KB | é a logo, pronta |
| polo "SEU LOGO AQUI" | 90 A | 77 | 140 KB | a camisa inteira desenhada |
| polo Agronomia | 78 A | 121 | 329 KB | a camisa inteira desenhada |
| polo HUGO | 73 B | 58 | 28 KB | a camisa inteira desenhada |
| selfie | 68 B | 1242 | 1,4 MB | lixo, mas a nota não pega |

A nota não separa "a imagem é a arte" de "a imagem é uma foto": a fidelidade é alta nos dois casos. Daí as regras da 7.1 e da 7.5 para a imagem inteira.

Observação: o briefing dizia que a v2 usa SAM 2. O código não usa; é contraste + Florence-2 + Real-ESRGAN + vtracer.

## 4. Abordagens consideradas

| | Como roda | Custo | Escolha |
|---|---|---|---|
| **A. Script por job** | O worker do CRM chama `python vetorizar_job.py` num processo filho, um por job. O processo carrega os modelos, processa e sai. | ~20 s de carga + ~12 s por imagem. A RAM volta ao normal ao fim de cada job. | **Escolhida (João, 01/12)** |
| B. Serviço Python local ligado | Um servidor HTTP local com os modelos carregados; o worker chama por HTTP. | ~12 s por imagem, mas 1,5 GB de RAM presos o tempo todo e mais um processo para subir. | Não |
| C. Modal já | Endpoint GPU no Modal. | Rápido, mas depende da conta do Dudu e de deploy; arriscado para quinta. | Depois da demo |

Por que A: o job roda em segundo plano, então 35 s não pesam para ninguém; a memória do PC (7,8 GB com Docker, agente e CRM) é o recurso escasso.

**O cenário da nuvem (decidido como destino):** uma classe Modal carrega os modelos uma vez por container (`@modal.enter`), com os pesos embutidos na imagem; um `POST` recebe as imagens e devolve o mesmo JSON da seção 6; GPU T4 ou L4; o container desliga parado. Para a troca custar uma função, ficam fixos desde já dois limites:
1. **Python:** um núcleo `vetorizar(imagens) -> resultado` em módulo próprio. A CLI de agora e a classe Modal de depois chamam o mesmo núcleo. O `extrair.py` passa a escolher `cuda` quando houver.
2. **TS:** uma função `vetorizarArte(imagens)` que devolve o JSON da seção 6. Hoje roda o processo filho; na nuvem, o corpo vira um `fetch`. Worker, banco e tela não mudam.

## 5. Fluxo

```
imagem chega (Lia, vendedor, pedido) ──► job em PROCESSANDO_IA
                                            │
                          worker da ficha (já existe, OpenAI)
                                            │  termina: ficha OK ou FALHOU
                                            ▼
                     job vai para NA_FILA  +  vetor_status = PENDENTE   (mesma transação)
                                            │
                          worker da vetorização (novo, processo próprio)
                                            │  pega 1 job PENDENTE por vez
                                            ▼
             lê até 4 ORIGINAIS do armazém → pasta temporária → python vetorizar_job.py
                                            │
                       JSON com elementos ──► grava SVGs como design_assets (tipo SVG)
                                            │
                     vetor_status = OK | SEM_ELEMENTOS | FALHOU  (+ evento no histórico)
```

- A vetorização entra quando a ficha termina, **com ou sem sucesso**. Ela não depende da OpenAI: se a chave estiver sem crédito, os vetores saem do mesmo jeito.
- Job sem imagem (`SEM_IMAGEM`) não entra na fila da vetorização.
- Imagem nova no job ou "Reprocessar IA" passam de novo pela ficha, que põe a vetorização de novo em `PENDENTE`. Uma vetorização em andamento para aquele job é descartada pela guarda (seção 7.3).
- O worker da vetorização é um processo separado do worker da ficha (`npm run design:vetor`), para que 35 a 80 s de vetorização não atrasem a ficha de outro job.

## 6. Contrato do núcleo (o mesmo para CLI e Modal)

**Entrada:** lista de imagens, cada uma com um `id` (o id do asset ORIGINAL) e o arquivo (caminho na CLI; bytes em base64 no Modal).

**Saída (JSON):**

```json
{
  "ferramenta": "v2",
  "dispositivo": "cpu",
  "ms": 41230,
  "imagens": [
    {
      "id": "<asset ORIGINAL>",
      "erro": null,
      "elementos": [
        {
          "origem": "elemento",
          "texto": "AGRONOMIA",
          "tipo": "logo com texto",
          "ocorrencias": 1,
          "recorte_px": [237, 58],
          "cores": ["#ffffff"],
          "caminhos": 5,
          "nota": 67,
          "classe": "B",
          "svg": "<?xml ...><svg ...>...</svg>"
        }
      ]
    }
  ]
}
```

- `origem`: `"elemento"` (achado pela v2) ou `"imagem_inteira"` (ver 7.1).
- `tipo`: `"logo com texto"`, `"grafismo"` ou `"imagem inteira"`.
- `svg` vai dentro do JSON. Os SVGs da v2 têm de poucos KB a algumas centenas de KB; assim o contrato não depende de pasta compartilhada e serve igual para a resposta HTTP do Modal.
- `erro` por imagem: uma imagem que quebra (arquivo corrompido) não derruba as outras do mesmo job.
- Na CLI, o JSON vai para um arquivo (`--saida <arquivo>`), não para o stdout, porque o `extrair.py` imprime progresso no stdout.

## 7. Desenho detalhado

### 7.1 Python: `benchmark-vetorizacao/vetorizar_job.py` (arquivo novo)

- `vetorizar(imagens: list[tuple[id, Path]], pasta: Path) -> dict`: o núcleo. Para cada imagem:
  1. roda o `extrair.processar` com a saída na pasta temporária do job;
  2. dá a nota de cada elemento com as funções do `qualificar.py` (`desenhar_svg`, `fidelidade`, `nota_resolucao`, `nota_limpeza`, `classe`), com a mesma fórmula do `qualificar.main` (50% fidelidade, 30% resolução, 20% limpeza);
  3. **vetoriza também a imagem inteira** (o caminho da v1: `limitar` + `limpar` + `tracar`), com a nota calculada do mesmo jeito, como um item a mais com `origem: "imagem_inteira"`. É a resposta ao achado 1: na logo solta, esse item é a logo (95 A). Numa foto de camisa, é a camisa inteira; a tela o mostra à parte (7.5), não no meio dos elementos. **Corte:** acima de 400 caminhos o item é descartado, porque a imagem é foto e não arte (selfie: 1242; a pior camisa medida: 121). **Minha escolha** em vez de tentar adivinhar quando a imagem "é a própria arte": a regra de detecção erraria calada, e esta deixa o designer ver as duas coisas.
  4. `try/except` por imagem: erro vira `{"id", "erro": "<mensagem curta>", "elementos": []}`.
- CLI: `python -I -X utf8 vetorizar_job.py --saida resultado.json <id>=<caminho> ...`. Código de saída 0 quando gravou o JSON (mesmo com erro numa imagem); diferente de 0 só quando nada pôde rodar (modelo ausente, import quebrado).
- `extrair.py`: uma linha, `DISPOSITIVO` passa a preferir `cuda`, depois `mps`, depois `cpu`. Nada mais muda no código do Dudu.
- Sem dependência nova.

### 7.2 Banco: `crm/db/migrations/009_vetorizacao.sql`

A 008 fica com a sessão da prévia.

```sql
ALTER TABLE design_jobs
  ADD COLUMN IF NOT EXISTS vetor_status TEXT
    CHECK (vetor_status IN ('PENDENTE', 'OK', 'SEM_ELEMENTOS', 'FALHOU')),  -- NULL = nunca pedida
  ADD COLUMN IF NOT EXISTS vetor_rodada INTEGER NOT NULL DEFAULT 0,      -- sobe a cada pedido; nunca volta
  ADD COLUMN IF NOT EXISTS vetor_tentativas INTEGER NOT NULL DEFAULT 0,  -- da rodada atual
  ADD COLUMN IF NOT EXISTS vetor_proxima_tentativa_em TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_design_jobs_vetor ON design_jobs(vetor_status) WHERE vetor_status = 'PENDENTE';
```

- Jobs que já existem ficam com `NULL`: não são vetorizados em massa ao subir. Para vetorizar um job antigo na fila, "Reprocessar IA".
- Os SVGs vão em `design_assets` com `tipo = 'SVG'` (já previsto na 006), `mime = 'image/svg+xml'`, e em `meta`: `origem`, `texto`, `tipo_elemento`, `nota`, `classe`, `ocorrencias`, `cores`, `caminhos`, `recorte_px`, `original` (id do asset ORIGINAL). `versao` = número da rodada de vetorização do job (1, 2, ...); a tela mostra só a maior. Rodadas antigas ficam no banco (sem apagar arquivo).

### 7.3 Worker: `crm/src/lib/designIa/vetorizacao.ts` (arquivo novo) e o gancho

**Gancho no worker da ficha (`worker.ts`, mudança pequena):** nos dois `comGuarda` que levam o job para `NA_FILA` depois de ler imagem (ficha OK e ficha FALHOU), o `SET` ganha `vetor_status = 'PENDENTE', vetor_rodada = vetor_rodada + 1, vetor_tentativas = 0, vetor_proxima_tentativa_em = NULL`. O caminho `SEM_IMAGEM` não muda.

**Quais imagens entram:** as mesmas da ficha, até 4 ORIGINAIS png/jpeg/webp, as mais recentes. PDF fica de fora (não há rasterização no CRM). SVG mandado pelo cliente também: já é vetor, e o designer baixa o original. Um job só com PDF/SVG cai em `SEM_IMAGEM` na ficha e não chega à vetorização.

**`vetorizacao.ts`:**
- `pegarProximoVetor()`: igual ao `pegarProximo` da ficha. `vetor_status = 'PENDENTE'`, job aberto (não APROVADO/CANCELADO), `vetor_proxima_tentativa_em` nula ou vencida, `FOR UPDATE SKIP LOCKED`, alta prioridade primeiro. Incrementa `vetor_tentativas`, lê `vetor_rodada` e marca `vetor_proxima_tentativa_em = NOW() + 10 min` como aluguel: se o processo morrer no meio, o job volta à fila sozinho depois de 10 min. Uma morte assim conta como uma das 2 tentativas (o contador sobe ao pegar). A falha normal sobrescreve o aluguel com `NOW() + 60 s`.
- `processarVetor(job, deps)`: lê até 4 ORIGINAIS de imagem (mesma consulta da ficha), grava numa pasta temporária (`mkdtemp`), chama `vetorizarArte`, valida o resultado, grava e apaga a pasta temporária (`finally`).
- `vetorizarArte(imagens, deps)`: o limite TS da seção 4. Hoje: `execFile` do Python com timeout de 5 min (mata o processo), lê o JSON de saída e valida com `zod`. Python e script vêm de `VETORIZACAO_PYTHON` (opcional) e do caminho fixo `../benchmark-vetorizacao/vetorizar_job.py` relativo ao `crm/`; sem a variável, usa o `.venv` padrão da pasta (`Scripts/python.exe` no Windows, `bin/python` fora dele). Os modelos ficam em `modelos/` ao lado do script (o `extrair.py` já resolve pelo próprio diretório). O `.venv` e os modelos só existem no checkout principal; num worktree, aponte `VETORIZACAO_PYTHON` para o `.venv` de lá ou rode só os testes, que não chamam o Python. Nos testes, `deps.executar` substitui o processo filho.
- **Validação do resultado (fronteira de confiança: na nuvem vem da rede).** Para cada elemento: `detectarTipo(svg) === 'svg'`, tamanho até `LIMITE_BYTES` e **lista branca** do que o vtracer gera: os únicos elementos aceitos são `svg` e `path` (mais a declaração `<?xml ...?>`); qualquer `<!` (DOCTYPE, ENTITY, CDATA), outra tag (`script`, `foreignObject`, `use`, `image`, `style`...) ou atributo com `href` ou `on...=` (sem diferenciar maiúsculas) descarta o elemento. O descarte é contado no log. A lista branca protege também quem abre o arquivo no Illustrator ou no Inkscape, onde o `<img>` não ajuda. `nota` entre 0 e 100, `classe` em A/B/C. JSON fora do formato conta como falha da rodada.
- **Gravação com guarda** (como o `comGuarda`): numa transação, `UPDATE design_jobs SET vetor_status = ..., vetor_proxima_tentativa_em = NULL WHERE id = $1 AND vetor_status = 'PENDENTE' AND vetor_rodada = $2 AND vetor_tentativas = $3`; se não atualizou (imagem nova ou reprocessamento no meio), descarta tudo. A `vetor_rodada` é o que fecha a corrida: as tentativas voltam a 0 a cada pedido e sozinhas deixariam um resultado velho passar. Se atualizou, salva os SVGs com `salvarAsset` (versão = maior versão SVG do job + 1) e registra o evento.
- **Resultados:** pelo menos um elemento válido → `OK`, evento `vetor_ok` `{ elementos, por_classe, ms, dispositivo }`. Rodou mas nenhum elemento válido → `SEM_ELEMENTOS`, evento `vetor_vazio`. Erro (processo morreu, timeout, JSON inválido, todas as imagens com `erro`) → nova tentativa depois de 60 s; na **2ª** falha → `FALHOU`, evento `vetor_falhou` `{ motivo }`. Python ou script ausente → `FALHOU` direto, com aviso destacado no console (como o da OpenAI sem chave).
- **Nunca mexe na etapa do job.** O designer pode assumir, começar e mandar mockup com a vetorização pendente.
- Log de uma linha JSON por job, como o worker da ficha: `{ job, etapa, ms, elementos }`.

**Processo:** `crm/scripts/vetorWorker.ts` (novo), o mesmo laço do `designWorker.ts` chamando `vetorizarUmaVez()`, e `"design:vetor"` no `package.json`. Um job por vez, então um Python por vez.

### 7.4 API

- `detalharJob` (em `lib/design.ts`): cada `AssetDetalhe` de tipo `SVG` passa a levar `vetor` (o `meta` do asset). Mudança aditiva; os outros tipos não mudam. O job já devolve `vetor_status` porque a consulta é `j.*`.
- Nenhuma rota nova. O download usa a URL assinada que já existe; a rota de arquivo já serve SVG como anexo com `Content-Security-Policy: sandbox`.

### 7.5 Tela: `crm/src/components/design/VetoresDoJob.tsx` (arquivo novo)

Um card de largura total abaixo da grade de três colunas do `DesignJobView.tsx`. No `DesignJobView`, só a linha que monta o componente com `job.vetor_status` e os assets `SVG`.

```
┌ Vetores ─────────────────────────────────────────── 4 elementos · 2 A · 1 B ┐
│ ┌──────────┐ ┌──────────┐ ┌──────────┐                                        │
│ │ [xadrez] │ │ [xadrez] │ │ [xadrez] │                                        │
│ │  SVG     │ │  SVG     │ │  SVG     │                                        │
│ ├──────────┤ ├──────────┤ ├──────────┤                                        │
│ │AGRONOMIA │ │grafismo  │ │imagem    │                                        │
│ │ A · 79   │ │ B · 66   │ │inteira   │                                        │
│ │■ ■       │ │■ ■ ■     │ │ B · 58   │                                        │
│ │[Baixar]  │ │[Baixar]  │ │[Baixar]  │                                        │
│ └──────────┘ └──────────┘ └──────────┘                                        │
│ Mostrar 3 com nota baixa (C)                                                  │
└───────────────────────────────────────────────────────────────────────────────┘
```

- Elementos (`origem: "elemento"`) em nota decrescente. A contagem do cabeçalho ("N elementos · 2 A · 1 B") é só deles.
- **Imagem inteira** numa linha própria abaixo dos elementos ("Imagem inteira vetorizada", prévia pequena, nota e download), uma por referência. Quando não há nenhum elemento A ou B, ela sobe para o topo, porque aí costuma ser a logo solta. **Minha escolha**: a nota não separa logo de foto (seção 3).
- Classe C escondida atrás de "Mostrar N com nota baixa (C)". **Minha escolha**, pela antimeta da tela cheia de pedaço inútil; o designer abre se quiser.
- Selo da classe com o texto do Dudu: A "Pronto para uso", B "Precisa de retoque", C "Refazer / redesenhar" (no `title`).
- Prévia: `<img src={url do SVG}>` sobre fundo xadrez. Um SVG carregado por `<img>` não executa script, e a rota já manda `sandbox` e `attachment`; abrir o link direto baixa o arquivo. Botão "Baixar SVG" com `download` e nome `"<texto ou tipo>-<nota>.svg"`.
- Estados pelo `vetor_status`: `NULL` → "Sem vetores. Use Reprocessar IA para vetorizar."; `PENDENTE` sem SVG → "Vetorizando as referências…"; `PENDENTE` com SVG de rodada anterior → mostra a rodada anterior com o aviso "Atualizando os vetores…" no cabeçalho (a tela já recarrega o job; sem polling novo se ela não recarregar sozinha, conferir no plano); `SEM_ELEMENTOS` → "Não achei elementos para vetorizar."; `FALHOU` → "A vetorização falhou. Reprocessar IA tenta de novo."
- Só leitura. Qualquer papel que abre o job vê e baixa.

## 8. Testes

- **CRM (vitest, `--maxWorkers=1 --minWorkers=1`), `tests/vetorizacao.test.ts`**, com `deps.executar` simulando o Python:
  - ficha OK e ficha FALHOU deixam `vetor_status = PENDENTE`; `SEM_IMAGEM` não;
  - sucesso grava SVGs (tipo, mime, meta, versão), evento `vetor_ok` e `OK`; segunda rodada grava versão 2;
  - resultado sem elementos → `SEM_ELEMENTOS`;
  - SVG com `<script>` ou `onload=` é descartado; JSON fora do formato conta como falha;
  - 1ª falha agenda nova tentativa em ~60 s; 2ª → `FALHOU`; Python ausente → `FALHOU` direto;
  - guarda: imagem nova (ou reprocessar) no meio da rodada descarta o resultado, inclusive quando a rodada nova já foi pega e tem o mesmo número de tentativas;
  - lista branca: `<SCRIPT`, `foreignObject`, `xlink:href`, `<!DOCTYPE`/`<!ENTITY` descartam o elemento;
  - imagem inteira com mais de 400 caminhos não chega (corte no Python; no TS, só confere que o item vem marcado);
  - job cancelado não é pego; a etapa do job nunca muda;
  - aluguel: job com `vetor_proxima_tentativa_em` vencida volta a ser pego.
- **Tela:** a regra de ordem, filtro da classe C e escolha da maior versão em função pura testada (mesmo padrão do `botoesDaEtapa.test.ts`).
- **Python:** `benchmark-vetorizacao/teste_vetorizar_job.py`, rodado à mão (carrega os modelos, ~30 s): a logo sintética em fundo branco devolve um item `imagem_inteira` com classe A ou B e `svg` começando por `<?xml` ou `<svg`; arquivo corrompido devolve `erro` sem derrubar a outra imagem.
- `tsc` limpo e a suíte do CRM verde.

## 9. Demo (quinta, 03/12)

1. `npm run db:migrate` (009) e `npm run design:vetor` ao lado do worker da ficha.
2. No quadro de design, um job real em `NA_FILA` com a polo Agronomia: "Reprocessar IA". Em ~1 min aparecem os vetores, com nota e download.
3. Uma logo solta mandada pelo WhatsApp de teste: o item "imagem inteira" mostra a logo vetorizada.

Como o CRM e os workers rodam do checkout principal, a demo precisa desta branch lá. Juntar na `modulo-design-v2` ou rodar a partir do worktree é decisão do João na hora, não desta spec.

## 10. Riscos e limites conhecidos

- **Tempo:** 35 a 80 s por job em CPU (até 4 imagens). Aceitável em segundo plano; no Modal cai para segundos.
- **Memória:** 1,5 GB durante o job, liberados ao fim. Um job por vez.
- **Qualidade:** a v2 não remove a malha escura de fundo (Agronomia) e acha pedaços pequenos em fotos de produto (HUGO). A nota e o filtro de C contêm o problema na tela; melhorar a v2 é com o Dudu.
- **Python 3.13 no Windows:** testado só com os pacotes instalados em 01/12 (requirements do Dudu fixados para 3.9/Mac). O `requirements.txt` não muda agora.
- **Arquivos órfãos:** rodadas antigas e rollbacks raros deixam SVG no armazém (o mesmo atalho do `salvarAsset`).

## 11. Decisões

| # | Decisão | Quem |
|---|---|---|
| V1 | Baixar torch CPU e modelos (~1,2 GB) para medir no PC | João, 01/12 |
| V2 | Abordagem A (script por job) para a demo; Modal como destino, com os dois limites (núcleo Python e `vetorizarArte`) | João, 01/12 |
| V3 | Sempre vetorizar também a imagem inteira (descartada acima de 400 caminhos), mostrada à parte dos elementos e no topo quando não há elemento A/B | minha escolha |
| V10 | `vetor_rodada` na guarda; morte do processo conta como tentativa | minha escolha |
| V11 | Lista branca do SVG (`svg`/`path`, sem `<!`, `href`, `on...=`) | minha escolha |
| V12 | PDF e SVG do cliente não são vetorizados | minha escolha |
| V4 | Vetorização dispara quando a ficha termina, com ou sem sucesso; não muda a etapa do job | minha escolha |
| V5 | Worker da vetorização em processo próprio (`design:vetor`) | minha escolha |
| V6 | SVG dentro do JSON de resultado | minha escolha |
| V7 | Classe C escondida por padrão | minha escolha |
| V8 | Jobs antigos não são vetorizados em massa; "Reprocessar IA" vetoriza | minha escolha |
| V9 | 2 tentativas, 60 s entre elas, timeout de 5 min, aluguel de 10 min | minha escolha |

## 12. Fica para quem constrói

- Nome e forma exatos das funções internas, desde que os dois limites (núcleo Python e `vetorizarArte`) fiquem como na seção 4 e o contrato como na seção 6.
- Como a tela atualiza enquanto `PENDENTE`, se ela ainda não recarrega o job sozinha (seguir o padrão que o quadro já usa).
- Textos finais dos estados, dentro do tom do CRM.
