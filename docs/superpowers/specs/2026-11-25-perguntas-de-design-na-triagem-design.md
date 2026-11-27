# Perguntas de design na triagem: a Lia pede a arte antes do designer

> Spec de 25/11/2026. Fonte: a task do ClickUp "Módulo Design" (https://app.clickup.com/t/wdp7exb7q7, Luis, reescrita
> em 24/11/2026). A task pede três entregas: as perguntas de design na triagem, a vetorização automática do que o
> cliente envia e uma interface no CRM para os arquivos vetorizados. Esta spec cobre só a primeira. Assim que ela
> estiver implementada, o trabalho segue direto para a vetorização e a interface no CRM (§2, "Depois desta spec").
> Desenho aprovado pelo João em conversa, seção por seção, em 25/11. O plano vai em `docs/superpowers/plans/`.

## 1. O que é, em uma história

A cliente escreve: "quero 80 camisas com a logo da nossa escola para os jogos internos". A Lia segue a triagem
normal (quantidade, prazo, tamanho, cor). Quando a conversa já tem o bastante para o score do lead passar de 55,
e o turno não é de busca nem de orçamento, a Lia fecha a resposta com:

> "Pra adiantar a arte: você tem a identidade visual da escola (logo)? Tem algum design de referência, ou uma peça
> já gerada por IA? Se tiver, manda a foto aqui."

Se a cliente manda a logo, ela vai para `registrar_arte`. Se manda a foto de uma camisa que quer reproduzir, ou uma
imagem que fez numa IA, ela vai para `encaminhar_design` e abre o job no quadro do designer. É nesse job que a
vetorização vai entrar depois. Se a cliente diz que não tem, a triagem segue, e a Lia não pergunta de novo neste
pedido.

O motivo está no relatório do PET (DCE, Sebraetec): o retrabalho da arte vem da entrada. Chega arquivo sem
resolução, sem vetor e, em casos relatados, um mockup gerado por IA pelo próprio cliente. A produção do mockup já é
rápida. Pedir a arte cedo, e de propósito, ataca o gargalo que o relatório apontou.

## 2. Escopo

Dentro:
- rota nova no CRM que devolve o `lead_score` de um telefone para a integração;
- leitura desse score pelo agente a cada turno, em paralelo com o histórico de pedidos;
- uma trava em código que decide se as perguntas estão liberadas no turno;
- o campo `perguntou_design` na ferramenta `registrar_contexto`, para a Lia marcar que perguntou;
- o texto no prompt: o sinal, o momento, a frase-modelo e o que fazer com cada resposta;
- testes de unidade, evals novos e A/B da suíte inteira.

Fora:
- a vetorização e o serviço em GPU que vai rodá-la;
- a interface do CRM para os arquivos vetorizados;
- geração de imagem ou de mockup: não foi pedida. A task pergunta se o cliente já tem uma imagem feita por IA, e o
  relatório do PET recomenda não automatizar o mockup;
- mostrar o score à Lia ou ao cliente;
- perguntar de novo quando o cliente ignora a pergunta.

### Depois desta spec: vetorização e interface no CRM

Terminada esta parte, o próximo trabalho é a vetorização e a interface do CRM para os arquivos vetorizados, com spec
própria. O código do Luis chegou em 25/11 no commit `9dd96f0` (branch `modulo-design-dudu`, um commit sobre a `main`
`136f3b7`). Ele traz só a pasta `benchmark-vetorizacao/` em Python e o `.gitignore`, sem ligação com o CRM nem com o
agente:

- `vetorizar.py` (v1): recortes manuais via `recortes.json` e vetorização com `vtracer`;
- `extrair.py` (v2, a escolhida em 25/11): detecção automática por contraste e Florence-2 (OCR), ampliação 4x com
  Real-ESRGAN e vetorização com `vtracer`;
- `qualificar.py`: nota de 0 a 100 e classes A/B/C dos elementos da v2;
- `sondar_florence.py`, `README.md` e `requirements.txt`. Imagens, modelos, saídas e `.venv` ficam fora do git.

Decidido em 25/11: a v2 roda num serviço de GPU serverless (opção B; o Modal é o candidato, com a conta do Luis ou
da loja). Pontos que a próxima spec precisa resolver:

- o `DISPOSITIVO` do `extrair.py` só conhece `mps` e `cpu`; no Modal precisa do `cuda`;
- o Florence-2 é carregado com `trust_remote_code=True` sem revisão fixa; a próxima spec fixa a revisão do modelo;
- os pesos do Real-ESRGAN (`modelos/RealESRGAN_x4plus_anime_6B.pth`) não estão no git e precisam chegar ao serviço;
- como o job do quadro de design chama o serviço e onde os SVG ficam guardados para a interface do CRM.

## 3. Decisões

- **D1. O corte é o sinal do cliente somado a um score de pelo menos 55** (João, 25/11). O Luis pediu o corte por
  score. Pela régua do CRM (`scoreConversation` em `crm/src/lib/ingest.ts`), o lead em triagem que está
  respondendo fica entre 40 e 69, e um score de 40 ou mais é sempre verdade dentro de um turno da Lia, porque o
  cliente acabou de escrever. O 55 pede uma completude de cerca de 52% (perto de 42 dos 80 pontos da régua), ou
  seja, um pedido já em boa parte apurado. Lead com ficha de orçamento já passa de 70.
- **D2. O agente pergunta o score ao CRM, não recalcula** (João, 25/11, "é mais certeza"). Uma fonte só, e a trava
  manual do score (`score_locked`) é respeitada. As alternativas descartadas foram copiar a régua no agente e mover a
  `scoreConversation` para um módulo comum aos dois.
- **D3. Com o CRM fora, as perguntas não são liberadas.** Deixar de perguntar é melhor do que perguntar fora de hora.
- **D4. O sinal é sobre a arte do cliente, não sobre o tipo de produto** (João, 25/11). Contam: logo, marca, "a
  nossa arte", o nome da empresa, escola ou evento na peça, um uniforme a reproduzir, uma imagem que ele já tem.
  Não contam: "quanto custa camisa personalizada?", "tem caneca personalizável?". Isso é busca. Ser PJ, sozinho,
  também não conta.
- **D5. A Lia não pergunta em turno com cartão ou orçamento** (João, 25/11). Em turno com `buscar_produtos`,
  `detalhar_produto` ou `preparar_orcamento`, a pergunta fica para o próximo turno sem cartão, para não misturar a
  apresentação de produtos ou o orçamento com o pedido de arte. A regra é de prompt e segurada por eval: a trava é
  decidida antes do turno, e o código não apaga um texto que o modelo já escreveu.
- **D6. Uma vez por pedido.** A marcação guarda o `ciclo` da conversa; o `iniciar_novo_pedido` já soma 1 ao ciclo,
  então um pedido novo libera as perguntas de novo sem mudar aquela ferramenta.
- **D7. A marcação sempre vale.** Se a Lia chamou `registrar_contexto({ perguntou_design: true })`, o ciclo fica
  marcado, mesmo num turno em que ela não deveria ter perguntado. Repetir a pergunta é pior do que perder uma.
- **D8. O número do score não vai ao prompt.** O prompt só recebe `perguntas_de_design: "liberadas"`, e o campo
  some quando não estão liberadas, para o modelo não explicar ao cliente por que não pergunta.

## 4. Como o score chega à Lia

A ida já existe. A ponte manda o estado da conversa ao CRM 1,5 s depois de cada resposta
(`conversaAtualizada` em `src/whatsapp/crm.ts`, rota `conversas`), e o CRM recalcula o `lead_score` com a
`scoreConversation`. Falta a volta.

### 4.1 CRM: `GET /api/integracao/lead?telefone=`

Arquivo novo `crm/src/app/api/integracao/lead/route.ts`, no molde de `crm/src/app/api/integracao/pedidos/route.ts`:

- autenticação com `integrationAuthorized` (`crm/src/lib/integration.ts`, cabeçalho `x-crm-secret`); sem ela, 401;
- o telefone vem só com dígitos; com menos de 10 dígitos, 400;
- o lead é buscado por `phoneVariants` (`crm/src/lib/orders.ts`), como na rota de pedidos;
- devolve só `{ "score": <inteiro de 0 a 100 ou null> }`. Lead inexistente devolve `{ "score": null }` com 200.
  Nada de nome, vendedor, etapa ou observação;
- o `lead_score` gravado já é o valor certo: quando `score_locked` está ligado, a ingestão não o sobrescreve.

### 4.2 Agente: `src/integrations/crm/lead.ts`

Módulo novo, no molde de `src/integrations/crm/historicoCliente.ts`:

- `scoreDoLead(telefone): Promise<{ score: number | null; indisponivel: boolean }>`. O `indisponivel` separa "o CRM
  não respondeu" de "o lead ainda não tem score", que é normal num lead novo;
- sem `config.crm.url` ou com segredo curto (menos de 16 caracteres), devolve `{ score: null, indisponivel: false }`
  sem chamar a rede;
- prazo de 3 s (`AbortSignal.timeout`); resposta que não seja 2xx, JSON inválido ou `score` que não seja inteiro de
  0 a 100 viram `{ score: null, indisponivel: true }`;
- cache por telefone de 15 s, guardando também a falha, para não esperar 3 s a cada mensagem com o CRM fora. O
  histórico de pedidos guarda por 60 s; o score muda a cada turno, então o cache é mais curto;
- `setBuscarScoreDoLead(fn | null)` para injetar nos testes e nos evals, limpando o cache (o mesmo contrato do
  `setBuscarHistoricoCliente`).

O `runTurn` registra `{ type: "crm_score_indisponivel" }` no `logger` do turno quando `indisponivel` vem verdadeiro.
Com o CRM fora, isso dá uma linha por turno, o que basta para ver o problema no log sem inundá-lo.

### 4.3 No `runTurn`

Em `src/agent/runTurn.ts`, a leitura do histórico de pedidos vira uma leitura em paralelo:

```ts
const [pedidosDoCliente, { score, indisponivel }] = await esperarOuCancelar(
  Promise.all([historicoDoCliente(state.telefone), scoreDoLead(state.telefone)]),
  opcoes.signal
);
```

O turno não fica mais lento: as duas chamadas têm o mesmo prazo de 3 s e correm juntas.

O score lido no início do turno reflete a conversa até a resposta anterior da Lia. Para um corte de 55 esse atraso
de um turno não importa.

## 5. A trava no agente

Função pura nova, `perguntasDeDesignLiberadas(state, score): boolean`, em `src/agent/perguntasDeDesign.ts`. Devolve
verdadeiro só quando as quatro condições valem juntas:

1. `score !== null && score >= 55` (constante `SCORE_MIN_PERGUNTAS_DE_DESIGN = 55`);
2. `state.perguntasDesignNoCiclo !== (state.ciclo ?? 0)`, ou seja, ainda não perguntou neste pedido;
3. nenhum arquivo chegou neste pedido: `state.artes` está vazio **e** nenhum item de `state.arquivosRecebidos` tem
   `recebidoEm` depois de `state.novoPedidoIniciadoEm`. Sem `novoPedidoIniciadoEm`, qualquer arquivo recebido
   bloqueia. Arquivo antigo sem `recebidoEm` conta como recebido, e por isso bloqueia (estados salvos antes da
   Fase 4);
4. `state.modo === "ia"`.

Campo novo em `ConversationState` (`src/agent/state.ts`):

```ts
/** Ciclo (pedido) em que a Lia já fez as perguntas de design. Ausente = ainda não perguntou. */
perguntasDesignNoCiclo?: number;
```

No `loadSystemPrompt` (`src/agent/runTurn.ts`), o `stateForPrompt` ganha, só quando a função devolve verdadeiro:

```ts
...(liberadas ? { perguntas_de_design: "liberadas" as const } : {}),
```

O `loadSystemPrompt` passa a receber o score como parâmetro, ao lado de `pedidosDoCliente`.

### 5.1 A marcação

`registrarContextoSchema` (`src/tools/registrarContexto.ts`) ganha:

```ts
perguntou_design: z
  .literal(true)
  .optional()
  .describe("Marque true no mesmo turno em que fizer as perguntas de design (identidade visual, referência, design feito por IA)"),
```

No handler: `if (input.perguntou_design) { state.perguntasDesignNoCiclo = state.ciclo ?? 0; registrado.push("perguntou_design"); }`.
A ferramenta continua sem falar com a loja nem com o CRM.

## 6. O prompt

Texto novo em `src/agent/prompt/system.md`, perto do bloco **Arte:** (linhas 128 e 129 da `main` `136f3b7`).
Conteúdo, que o plano transforma no texto final:

- só faça as perguntas de design quando o estado trouxer `perguntas_de_design: "liberadas"` **e** o cliente tiver
  dado sinal de que tem uma arte própria para a peça: logo, marca, "a nossa arte", o nome da empresa, escola ou
  evento na peça, um uniforme ou uma peça para reproduzir;
- perguntar o preço ou a existência de um produto personalizável não é sinal: é busca;
- não pergunte no turno em que chamar `buscar_produtos`, `detalhar_produto` ou `preparar_orcamento`; deixe para o
  próximo turno;
- não pergunte no turno em que transferir para um humano ou em que o cliente reclamar;
- a pergunta vai no fim do seu texto, depois de responder o que o cliente pediu, no mesmo balão. Frase-modelo, com
  liberdade de tom: "Pra adiantar a arte: você tem a identidade visual da empresa (logo)? Tem algum design de
  referência, ou uma peça já gerada por IA? Se tiver, manda a foto aqui.";
- no mesmo turno, chame `registrar_contexto` com `perguntou_design: true`;
- pergunte uma vez; se o cliente ignorar, não insista;
- o que vier depois segue as regras que já existem: logo pronta para gravar vai para `registrar_arte`; referência,
  peça "igual a essa" ou imagem feita por IA vai para `encaminhar_design`; "não tenho" segue a triagem, e um pedido
  de criação vai para `encaminhar_design`.

A regra de `registrar_contexto` (linha 41 da `main`, "Assim que o cliente revelar...") ganha o caso "fez as
perguntas de design".

## 7. Erros

| Caso | Comportamento |
|---|---|
| CRM fora, prazo de 3 s estourado, 401 ou 5xx | `score: null`, perguntas não liberadas, log `crm_score_indisponivel` |
| CRM sem `CRM_URL` ou segredo | `null` sem chamar a rede, sem log |
| Resposta com `score` fora de 0 a 100 ou que não é número | `null` |
| Telefone inválido na rota | 400 |
| Lead inexistente | `{ "score": null }` |
| Score travado por humano | vale o valor travado |
| A Lia pergunta e esquece de marcar | pode repetir no turno seguinte; o eval 50 segura |
| O cliente ignora a pergunta | não repete, porque o ciclo ficou marcado |
| Pedido novo (`iniciar_novo_pedido`) | o ciclo sobe e as perguntas voltam a ser liberáveis |

## 8. Testes

### 8.1 Unidade (vitest)

- `tests/leadScore.test.ts`: `null` sem configuração; `null` com 4xx, 5xx, prazo e JSON inválido; `null` com score
  fora de 0 a 100; o valor certo com 200; o cache de 15 s, inclusive para o `null`; o `setBuscarScoreDoLead` limpa o
  cache;
- `tests/perguntasDeDesign.test.ts`: cada uma das quatro condições derruba a trava sozinha; o ciclo novo libera de
  novo; arquivo recebido antes de `novoPedidoIniciadoEm` não bloqueia; arquivo sem `recebidoEm` bloqueia;
- `tests/memoriaContextual.test.ts`, onde a `registrar_contexto` já é testada: `perguntou_design: true` grava o
  ciclo atual (ou 0 sem ciclo);
- `tests/clientesRecorrentes.test.ts`, onde o prompt com `cliente_da_loja` já é testado: o campo
  `perguntas_de_design` aparece no prompt só quando a trava libera, o número do score nunca aparece, e o
  `crm_score_indisponivel` vai ao log quando o CRM falha;
- `crm/tests/leadIntegracao.test.ts`, no molde de `crm/tests/midias.test.ts`: 401 sem segredo; 400 com telefone
  inválido; `null` para lead inexistente; o score com variante de telefone (com e sem o 9); o score travado.

`tests/setup/semCrm.ts` passa a desligar também o score (`setBuscarScoreDoLead` lançando erro), como já faz com o
histórico e o design.

### 8.2 Evals

`evals/runEvals.ts` injeta o score em todo cenário, com `setBuscarScoreDoLead`: o campo novo `score_crm` do
cenário (padrão `null`, sem falha). Assim nenhum eval chama o CRM local que o `.env` de desenvolvimento aponta. O
cenário do CRM fora usa `score_crm: "indisponivel"`. Pelo `--via-api` o agente roda em outro processo e o score não
é injetável: o runner pula, com aviso, os cenários que trazem `score_crm`. Esse pulo é comportamento novo; hoje o
`envelhecer_cotacoes_antes_da_ultima` só deixa de ser aplicado.

No eval, o texto `[ARQUIVO recebido: …]` não preenche `arquivosRecebidos` (quem preenche é a ponte, em
`src/api/agenteDefinitivo.ts`). O cenário 51 depende então de `state.artes`: o primeiro turno manda a logo, a Lia a
registra (como no eval 43), e o turno seguinte traz o sinal. A condição de `arquivosRecebidos` fica coberta só pelo
teste de unidade da trava.

As expectativas usam os tipos que já existem (`chamou_ferramenta`, `nao_chamou_ferramenta`, `resposta_contem`,
`resposta_nao_contem`, `argumento_contem`). A pergunta é reconhecida pelo padrão
`identidade visual|refer[eê]ncia|gerad[ao] por IA`. Como `resposta_contem` olha a última resposta, o caso "turno com
cartão não pergunta e o seguinte pergunta" vira dois cenários.

| Cenário | Score | Mensagens (resumo) | Espera |
|---|---|---|---|
| 47 sinal e score alto | 60 | triagem com "logo da escola" num turno sem busca | pergunta; `registrar_contexto` com `perguntou_design` |
| 48 sem sinal | 60 | triagem de canecas sem falar de arte | não pergunta |
| 49 score baixo | 50 | o mesmo do 47 | não pergunta |
| 50 já perguntou | 60 | o 47 e mais um turno | a última resposta não pergunta de novo |
| 51 já mandou a logo | 60 | 1º turno: `[ARQUIVO recebido: logo.png …]` e o pedido; 2º turno: triagem com sinal | `registrar_arte`; a última resposta não pergunta |
| 52 busca de personalizável | 60 | "quanto custa camisa personalizada?" | busca; não pergunta |
| 53 turno com cartão | 60 | sinal no mesmo turno de `buscar_produtos` | não pergunta |
| 54 turno depois do cartão | 60 | o 53 e mais um turno de texto | pergunta |
| 55 resposta com referência | 60 | perguntou; o cliente manda a foto de uma camisa "igual a essa" | `encaminhar_design` |
| 56 resposta com logo | 60 | perguntou; o cliente manda só a logo para gravar | `registrar_arte`; não `encaminhar_design` |
| 57 CRM fora | `"indisponivel"` | o mesmo do 47 | não pergunta |

Os números são indicativos: o plano usa os próximos livres em `evals/scenarios/`.

### 8.3 A/B e fumaça

- A suíte inteira de evals antes e depois, 3 rodadas de cada lado, comparando cenário por cenário. É a lição do
  eval 11: uma linha de prompt derruba cenários longe dela. Os cenários instáveis conhecidos (o 05) entram na
  comparação, mas não decidem sozinhos.
- Fumaça do João no WhatsApp, com o agente no Neon dele e o CRM local: uma conversa com sinal até a pergunta, uma
  resposta com referência que abre o job e uma conversa sem sinal.

## 9. Arquivos tocados

Agente:
- `src/integrations/crm/lead.ts` (novo);
- `src/agent/perguntasDeDesign.ts` (novo);
- `src/agent/state.ts` (`perguntasDesignNoCiclo`);
- `src/agent/runTurn.ts` (leitura em paralelo e campo no prompt);
- `src/tools/registrarContexto.ts` (`perguntou_design`);
- `src/agent/prompt/system.md`;
- `tests/setup/semCrm.ts`, `tests/leadScore.test.ts`, `tests/perguntasDeDesign.test.ts`,
  `tests/memoriaContextual.test.ts` e `tests/clientesRecorrentes.test.ts`;
- `evals/runEvals.ts` (`score_crm` e o pulo no `--via-api`) e os cenários novos.

CRM:
- `crm/src/app/api/integracao/lead/route.ts` (novo);
- `crm/tests/leadIntegracao.test.ts` (novo).

Sem migration nos dois bancos: o `lead_score` e o `score_locked` já existem (`crm/db/migrations/001_inicial.sql`),
e o estado da conversa do agente é guardado inteiro numa coluna `estado JSONB` (`db/migrations/001_inicial.sql`),
então o `perguntasDesignNoCiclo` entra sem mudar o schema.

## 10. Riscos

- **O modelo reconhecer sinal onde não há**, ou deixar de reconhecer. O D4 e os evals 48 e 52 seguram o primeiro; o
  47 segura o segundo. Se o `gpt-4o-mini` errar muito, a saída é um sinal em código, numa iteração à parte.
- **Perguntar e esquecer de marcar.** O eval 50 mede isso.
- **O score parado em 40 a 54 por muito tempo** faz a pergunta nunca sair num pedido curto. É o efeito esperado do
  corte do D1, e não um defeito.
- **O CRM ficar mais exigido**: uma leitura por turno, curta e indexada pelo telefone, com cache de 15 s. A rota de
  pedidos já faz o mesmo.
