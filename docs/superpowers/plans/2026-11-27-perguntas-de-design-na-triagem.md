# Perguntas de design na triagem — plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a Lia pede a arte do cliente (identidade visual, referência, peça feita por IA) uma vez por pedido, só quando o
cliente deu sinal de arte própria e o score do lead no CRM é pelo menos 55.

**Architecture:** o CRM ganha uma rota de leitura do `lead_score`. O agente lê esse score a cada turno, em paralelo com
o histórico de pedidos, e uma função pura decide se as perguntas estão liberadas. Liberadas, o estado do prompt ganha
`perguntas_de_design: "liberadas"`. O prompt diz quando e como perguntar, e a Lia marca que perguntou pela
`registrar_contexto`.

**Tech Stack:** TypeScript (ESM, imports com `.js`), vitest, zod, Next.js (rotas do CRM em `crm/`), Postgres via
`@/lib/db`, evals com `gpt-4o-mini` (`npm run evals`).

**Spec:** `docs/superpowers/specs/2026-11-25-perguntas-de-design-na-triagem-design.md` (aprovada pelo João em
27/11/2026). Leia antes de começar; este plano cita as decisões pelo número (D1 a D8).

## Global Constraints

- Repo: `Presentes Especiais/repo-agente-brindeme`, branch `modulo-design-v2` (parte de `5c4b8dd`). **Nada de push nem PR.** Commit por tarefa.
- Código, nomes, comentários e mensagens de commit em português, no estilo do arquivo vizinho. Comentário só para o porquê, em uma linha.
- Corte do score: `SCORE_MIN_PERGUNTAS_DE_DESIGN = 55` (D1).
- Prazo da leitura do score: 3 s (`AbortSignal.timeout(3_000)`). Cache por telefone: 15 s, guardando também a falha.
- Segredo do CRM com menos de 16 caracteres = CRM não configurado.
- A rota do CRM devolve só `{ "score": <inteiro 0–100 | null> }`. Nada de nome, vendedor, etapa ou observação.
- O número do score nunca entra no prompt (D8). O campo `perguntas_de_design` só existe no estado quando vale `"liberadas"`.
- Sem migration em nenhum dos dois bancos.
- Nunca rodar `sync:pedidos`, seed, nem nada contra o Neon do CRM (leads reais do Luis).
- Testes do agente: `npx vitest run <arquivo>` na raiz. Testes do CRM: `cd crm; npx vitest run <arquivo>`. No PC do João, se a suíte inteira travar por memória, rode com `--maxWorkers=1`.

## Desvio assumido da spec

- **§8.2 diz que o `--via-api` roda o agente em outro processo e que os cenários com `score_crm` são pulados.** Não é
  assim: `evals/runEvals.ts` cria o `AgenteDefinitivo` no mesmo processo e ele chama o mesmo `runTurn`
  (`src/api/agenteDefinitivo.ts:172`). A injeção com `setBuscarScoreDoLead` vale nos dois modos, então **não há pulo**.
- **A checagem de configuração só vale para a busca real.** No `historicoCliente.ts`, sem `CRM_URL` nem a função
  injetada é chamada. Se o score copiasse isso, os evals dependeriam de o `.env` ter `CRM_URL` e o cenário 47 falharia
  numa máquina sem ele. Por isso o `scoreDoLead` pula a função injetada só quando ela é a busca real
  (`buscar === buscarNoCrm`). A regra da spec ("sem configuração, não chama a rede") continua valendo.

## Review Focus

- CRM responde 200 com um corpo sem o campo `score` (ou `score: "60"`, string): deve virar `indisponivel: true`, não score 0 nem 60. Teste na Tarefa 2.
- O mesmo cliente cadastrado com e sem o 9 (dois leads): a rota devolve o score do lead mais antigo, igual à rota `design`. Teste na Tarefa 1.
- O cache de 15 s é por telefone: a falha de um cliente não pode bloquear as perguntas de outro. Teste na Tarefa 2.
- Conversa com uma pessoa (`modo: "humano"`): o `runTurn` volta antes de ler o score, e o CRM não é consultado. Teste na Tarefa 5.
- Estado salvo antes desta feature (sem `ciclo` nem `perguntasDesignNoCiclo`): libera; depois de marcar, fica 0, e o `iniciar_novo_pedido` (ciclo 1) libera de novo. Teste na Tarefa 3.

---

### Task 1: rota `GET /api/integracao/lead` no CRM

**Files:**
- Create: `crm/src/app/api/integracao/lead/route.ts`
- Test: `crm/tests/leadIntegracao.test.ts`

**Interfaces:**
- Produces: `GET /api/integracao/lead?telefone=<dígitos>` → `200 { score: number | null }`, `401`, `400`. O agente (Tarefa 2) chama com o cabeçalho `x-crm-secret`.

- [ ] **Step 1: escrever o teste que falha**

No molde de `crm/tests/midias.test.ts` (mesmo `beforeAll` do segredo, `beforeEach(limparBanco)`, `criarLead` de `./banco`).
Para gravar o score, use `query("UPDATE leads SET lead_score = $2, score_locked = $3 WHERE id = $1", [id, score, travado])`.

```ts
const SEGREDO = "segredo-da-integracao-123";
const pedir = (telefone: string, segredo = SEGREDO) =>
  GET(new Request(`http://x/api/integracao/lead?telefone=${encodeURIComponent(telefone)}`, { headers: { "x-crm-secret": segredo } }));

describe("GET /api/integracao/lead", () => {
  it("401 sem o segredo certo", async () => expect((await pedir("5583999990000", "errado-errado-errado")).status).toBe(401));
  it("400 com menos de 10 dígitos", async () => expect((await pedir("83 9999")).status).toBe(400));
  it("lead inexistente: 200 com score null", async () => {
    const r = await pedir("5583999990000");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ score: null });
  });
  it("lead sem score ainda: null", ...);            // criarLead sem UPDATE → { score: null }
  it("acha o lead com e sem o 9", ...);             // lead 5583999990000 com score 62; pedir("558399990000") → { score: 62 }; pedir("+55 (83) 99999-0000") → { score: 62 }
  it("devolve o score travado por humano", ...);    // score 30, score_locked true → { score: 30 }
  it("só o score sai, nada do lead", ...);          // Object.keys(await r.json()) igual a ["score"]
  it("dois leads com e sem o 9: vale o mais antigo", ...); // criarLead 5583999990000 (score 70) e depois 558399990000 (score 20) → { score: 70 }
});
```

- [ ] **Step 2: rodar e ver falhar**

Run: `cd crm; npx vitest run tests/leadIntegracao.test.ts`
Expected: FAIL, "Cannot find module '@/app/api/integracao/lead/route'".

- [ ] **Step 3: implementar `GET(request: Request)` em `crm/src/app/api/integracao/lead/route.ts`**

Imports e validação iguais aos de `crm/src/app/api/integracao/pedidos/route.ts:210-213` (`integrationAuthorized`,
`jsonError("Não autorizado.", 401)`, telefone só com dígitos, `jsonError("Telefone inválido.", 400)` abaixo de 10).
Consulta, igual à de `crm/src/app/api/integracao/design/route.ts:24`:

```sql
SELECT lead_score FROM leads WHERE phone = ANY($1) ORDER BY created_at LIMIT 1
```

com `[phoneVariants(phone)]` e `one<{ lead_score: number | null }>`. Resposta `NextResponse.json({ score: lead?.lead_score ?? null })`.
Erro do banco: `serverError(err, "score do lead (integração)")`. JSDoc de uma linha: a Lia lê o score para decidir as perguntas de design; só o número sai.

- [ ] **Step 4: rodar e ver passar**

Run: `cd crm; npx vitest run tests/leadIntegracao.test.ts`
Expected: PASS, 8 testes.

- [ ] **Step 5: commit**

```bash
git add crm/src/app/api/integracao/lead/route.ts crm/tests/leadIntegracao.test.ts
git commit -m "feat(crm): rota de integração que devolve o score do lead"
```

---

### Task 2: `scoreDoLead` no agente

**Files:**
- Create: `src/integrations/crm/lead.ts`
- Modify: `tests/setup/semCrm.ts`
- Test: `tests/leadScore.test.ts`

**Interfaces:**
- Consumes: a rota da Tarefa 1.
- Produces:
  - `export interface ScoreDoLead { score: number | null; indisponivel: boolean }`
  - `export async function scoreDoLead(telefone: string): Promise<ScoreDoLead>` (nunca lança)
  - `export function setBuscarScoreDoLead(fn: ((telefone: string) => Promise<number | null>) | null): void` (limpa o cache; `null` volta à busca real)

- [ ] **Step 1: escrever o teste que falha**

Os testes da busca real usam `setBuscarScoreDoLead(null)`, `config.crm.url = "http://crm.local"`,
`config.crm.segredo = "segredo-de-teste-123456"` e `vi.stubGlobal("fetch", vi.fn(...))`. No `afterEach`:
`Object.assign(config.crm, original)`, `vi.unstubAllGlobals()` e de volta a injeção do `semCrm` (a que lança erro).
Use um telefone diferente por teste ou chame `setBuscarScoreDoLead` no `beforeEach` para limpar o cache.

```ts
describe("scoreDoLead", () => {
  it("sem CRM_URL: null e não chama a rede", ...);                 // config.crm.url = ""; → { score: null, indisponivel: false }; fetch não chamado
  it("segredo com menos de 16 caracteres: null e não chama a rede", ...); // segredo "curto"
  it("chama a rota com o segredo e o telefone", ...);               // fetch recebe `http://crm.local/api/integracao/lead?telefone=5583999990000` e headers { "x-crm-secret": "segredo-de-teste-123456" }
  it("200 com score: devolve o valor", ...);                        // { score: 62 } → { score: 62, indisponivel: false }
  it("200 com score null: lead sem score, não é falha", ...);       // → { score: null, indisponivel: false }
  it.each([401, 404, 500])("HTTP %i: indisponível", ...);           // → { score: null, indisponivel: true }
  it("prazo estourado: indisponível", ...);                         // fetch rejeita com new DOMException("t", "TimeoutError")
  it("JSON inválido: indisponível", ...);                           // json() rejeita
  it.each([[150], [-1], [55.5], ["60"], [undefined]])("score %s fora do contrato: indisponível", ...); // corpo { score: v } (undefined = corpo {})
  it("guarda por 15 s, inclusive a falha", ...);                    // vi.useFakeTimers(); 1ª falha; 2ª chamada não chama fetch; vi.advanceTimersByTime(15_001); 3ª chama
  it("o cache é por telefone", ...);                                // falha no 5583999990000 não impede 5583988880000 de ler 70
  it("setBuscarScoreDoLead injeta e limpa o cache", ...);           // injetar async () => 80 → 80 mesmo sem CRM_URL; injetar outra → valor novo na hora
  it("função injetada que lança: indisponível", ...);
});
```

- [ ] **Step 2: rodar e ver falhar**

Run: `npx vitest run tests/leadScore.test.ts`
Expected: FAIL, "Cannot find module '../src/integrations/crm/lead.js'".

- [ ] **Step 3: implementar `src/integrations/crm/lead.ts`**

No molde de `src/integrations/crm/historicoCliente.ts` (mesmas constantes nomeadas `PRAZO_MS`, `VALIDADE_MS = 15_000`,
mesma poda do cache acima de 2.000 entradas). Diferenças:
- `buscarNoCrm(telefone)` faz `GET ${config.crm.url}/api/integracao/lead?telefone=${encodeURIComponent(telefone)}`, lança se `!res.ok`, e devolve `(await res.json()).score` sem tratar.
- `scoreDoLead`: se `buscar === buscarNoCrm` e o CRM não está configurado (`!config.crm.url || config.crm.segredo.length < 16`), devolve `{ score: null, indisponivel: false }` sem cache. Senão, consulta o cache e chama `buscar` num `try`. O valor só vale se for `null` ou `Number.isInteger(v) && v >= 0 && v <= 100`. Qualquer outra coisa, ou exceção, vira `{ score: null, indisponivel: true }`. Guarde o resultado no cache.
- Comentário de uma linha no `VALIDADE_MS`: o score muda a cada turno, por isso dura menos que o histórico.

- [ ] **Step 4: desligar o score nos testes**

Em `tests/setup/semCrm.ts`, ao lado das duas injeções que já existem:

```ts
setBuscarScoreDoLead(async () => {
  throw new Error("CRM desligado nos testes");
});
```

e acrescente "score do lead" no comentário do topo.

- [ ] **Step 5: rodar e ver passar**

Run: `npx vitest run tests/leadScore.test.ts`
Expected: PASS.

- [ ] **Step 6: commit**

```bash
git add src/integrations/crm/lead.ts tests/leadScore.test.ts tests/setup/semCrm.ts
git commit -m "feat(crm): agente lê o score do lead no CRM, com prazo e cache"
```

---

### Task 3: a trava `perguntasDeDesignLiberadas`

**Files:**
- Create: `src/agent/perguntasDeDesign.ts`
- Modify: `src/agent/state.ts` (campo novo em `ConversationState`, perto de `ciclo`, linha ~127)
- Test: `tests/perguntasDeDesign.test.ts`

**Interfaces:**
- Produces:
  - `export const SCORE_MIN_PERGUNTAS_DE_DESIGN = 55;`
  - `export function perguntasDeDesignLiberadas(state: ConversationState, score: number | null): boolean`
  - em `ConversationState`: `perguntasDesignNoCiclo?: number;` com o JSDoc da spec §5: `/** Ciclo (pedido) em que a Lia já fez as perguntas de design. Ausente = ainda não perguntou. */`

- [ ] **Step 1: escrever o teste que falha**

Base: `createInitialState("5583999990000")` (modo `"ia"`, `artes: []`, `arquivosRecebidos: []`). Para arquivos, use
objetos `ArquivoRecebido` com o formato de `src/agent/state.ts:19` (o `recebidoEm` é ISO).

```ts
describe("perguntasDeDesignLiberadas", () => {
  it("libera com score 55, modo ia, sem perguntar e sem arquivo", () => expect(perguntasDeDesignLiberadas(base(), 55)).toBe(true));
  it("score 54: não", ...);
  it("score null: não", ...);
  it("já perguntou neste ciclo: não", ...);              // ciclo 2, perguntasDesignNoCiclo 2
  it("perguntou no ciclo anterior: libera", ...);        // ciclo 2, perguntasDesignNoCiclo 1
  it("estado antigo sem ciclo: libera; marcado com 0, não", ...); // perguntasDesignNoCiclo undefined → true; = 0 → false
  it("arte registrada no pedido: não", ...);             // state.artes = [uma ArteRegistrada]
  it("arquivo recebido depois do início do pedido: não", ...); // novoPedidoIniciadoEm "2026-11-20T10:00:00.000Z", recebidoEm "2026-11-20T11:00:00.000Z"
  it("arquivo de pedido anterior: libera", ...);         // recebidoEm "2026-11-19T10:00:00.000Z", mesmo novoPedidoIniciadoEm
  it("arquivo sem recebidoEm: não", ...);                // estado salvo antes da Fase 4
  it("sem novoPedidoIniciadoEm, qualquer arquivo: não", ...);
  it("arquivosRecebidos ausente (estado antigo): libera", ...);
  it("modo humano: não", ...);
});
```

- [ ] **Step 2: rodar e ver falhar**

Run: `npx vitest run tests/perguntasDeDesign.test.ts`
Expected: FAIL, "Cannot find module '../src/agent/perguntasDeDesign.js'".

- [ ] **Step 3: implementar**

As quatro condições da spec §5, nesta ordem, todas juntas. Arquivo "deste pedido" = sem `recebidoEm`, ou sem
`novoPedidoIniciadoEm`, ou `recebidoEm > novoPedidoIniciadoEm` (comparação de string ISO, como em
`historicoCliente.ts:83`). Acrescente o campo em `state.ts`; o `createInitialState` não muda (ausente = não perguntou).

- [ ] **Step 4: rodar e ver passar**

Run: `npx vitest run tests/perguntasDeDesign.test.ts`
Expected: PASS, 13 testes.

- [ ] **Step 5: commit**

```bash
git add src/agent/perguntasDeDesign.ts src/agent/state.ts tests/perguntasDeDesign.test.ts
git commit -m "feat(design): trava que libera as perguntas de design uma vez por pedido"
```

---

### Task 4: `perguntou_design` na `registrar_contexto`

**Files:**
- Modify: `src/tools/registrarContexto.ts`
- Test: `tests/memoriaContextual.test.ts` (no `describe("registrar_contexto")`, linha 43)

**Interfaces:**
- Consumes: `perguntasDesignNoCiclo` da Tarefa 3.
- Produces: campo `perguntou_design?: true` no `registrarContextoSchema`; o handler grava `state.perguntasDesignNoCiclo = state.ciclo ?? 0` e põe `"perguntou_design"` em `registrado`.

- [ ] **Step 1: escrever o teste que falha**

```ts
it("perguntou_design grava o ciclo atual", async () => {
  const state = createInitialState("5583999990000");
  state.ciclo = 2;
  const r = await registrarContextoHandler({ perguntou_design: true }, state, semCliente);
  expect(state.perguntasDesignNoCiclo).toBe(2);
  expect(r).toEqual({ status: "contexto_registrado", registrado: ["perguntou_design"] });
});

it("perguntou_design sem ciclo grava 0", ...);  // ciclo ausente → perguntasDesignNoCiclo 0

it("o schema só aceita true", () => {
  expect(registrarContextoSchema.safeParse({ perguntou_design: false }).success).toBe(false);
  expect(registrarContextoSchema.safeParse({ perguntou_design: true }).success).toBe(true);
});
```

(importe `registrarContextoSchema` junto com o que o arquivo já importa de `../src/tools/registrarContexto.js`.)

- [ ] **Step 2: rodar e ver falhar**

Run: `npx vitest run tests/memoriaContextual.test.ts`
Expected: FAIL nos 3 testes novos.

- [ ] **Step 3: implementar**

No schema, depois de `fato`, o campo exato da spec §5.1:

```ts
perguntou_design: z
  .literal(true)
  .optional()
  .describe("Marque true no mesmo turno em que fizer as perguntas de design (identidade visual, referência, design feito por IA)"),
```

No handler, depois do bloco do `fato`:
`if (input.perguntou_design) { state.perguntasDesignNoCiclo = state.ciclo ?? 0; registrado.push("perguntou_design"); }`.

O JSON-schema que vai à OpenAI sai do zod (`zodToJsonSchema` em `src/tools/index.ts:30`), então `src/tools/index.ts` não muda.

- [ ] **Step 4: rodar e ver passar**

Run: `npx vitest run tests/memoriaContextual.test.ts`
Expected: PASS.

- [ ] **Step 5: commit**

```bash
git add src/tools/registrarContexto.ts tests/memoriaContextual.test.ts
git commit -m "feat(design): registrar_contexto marca que a Lia fez as perguntas de design"
```

---

### Task 5: o score no `runTurn` e no estado do prompt

**Files:**
- Modify: `src/agent/runTurn.ts` (import na linha ~18; `loadSystemPrompt`, linha 104; leitura na linha 209)
- Modify: `src/logging/logger.ts` (união `LogEvent`, linha 10)
- Test: `tests/clientesRecorrentes.test.ts` (novo `describe` depois de `"cliente_da_loja no prompt"`)

**Interfaces:**
- Consumes: `scoreDoLead`/`setBuscarScoreDoLead` (Tarefa 2), `perguntasDeDesignLiberadas` (Tarefa 3).
- Produces: `loadSystemPrompt(state, pedidosDoCliente: PedidoDoCliente[] | null = null, score: number | null = null)`; no `stateForPrompt`, a chave `perguntas_de_design: "liberadas"` só quando a trava libera; evento de log `{ type: "crm_score_indisponivel" }`.

- [ ] **Step 1: escrever o teste que falha**

No molde do `describe("no turno")` de `tests/clientesRecorrentes.test.ts:153` (LLM falso que guarda o `system`).
`beforeEach`: `setBuscarScoreDoLead(async () => 87)`. `afterEach`: de volta a injeção que lança erro. Use 87 porque
o prompt não tem esse número (conferido: `grep -c 87 src/agent/prompt/system.md` dá 0).

```ts
describe("perguntas_de_design no prompt", () => {
  it("score 87 e trava aberta: estado traz liberadas e não traz o número", async () => {
    // runTurn("oi", createInitialState(...), llm, new MockBrindeMeClient(), new Logger("t-design"))
    expect(system).toContain('"perguntas_de_design": "liberadas"');
    expect(system).not.toMatch(/\b87\b/);
  });
  it("score 50: o campo não existe", ...);              // setBuscarScoreDoLead(async () => 50); expect(system).not.toContain("perguntas_de_design")
  it("já perguntou neste pedido: o campo não existe", ...); // state.perguntasDesignNoCiclo = 0
  it("CRM fora: campo ausente e log crm_score_indisponivel", async () => {
    // setBuscarScoreDoLead(async () => { throw new Error("fora") }); const logger = new Logger("t-design"); const log = vi.spyOn(logger, "log");
    expect(log).toHaveBeenCalledWith({ type: "crm_score_indisponivel" });
    expect(system).not.toContain("perguntas_de_design");
  });
  it("lead sem score: sem log", ...);                    // async () => null → nenhum log com type crm_score_indisponivel
  it("conversa com humano não consulta o score", async () => {
    // const buscar = vi.fn(async () => 87); setBuscarScoreDoLead(buscar); state.modo = "humano"; runTurn(...)
    expect(buscar).not.toHaveBeenCalled();
  });
});
```

Importe `vi` do vitest e `setBuscarScoreDoLead` de `../src/integrations/crm/lead.js`.

- [ ] **Step 2: rodar e ver falhar**

Run: `npx vitest run tests/clientesRecorrentes.test.ts`
Expected: FAIL nos testes novos (o campo não aparece; o log não existe).

- [ ] **Step 3: implementar**

1. `logger.ts`: acrescente `| { type: "crm_score_indisponivel" }` na união `LogEvent`.
2. `runTurn.ts`, linha 209: troque a leitura do histórico pela leitura em paralelo da spec §4.3:

```ts
const [pedidosDoCliente, { score, indisponivel }] = await esperarOuCancelar(
  Promise.all([historicoDoCliente(state.telefone), scoreDoLead(state.telefone)]),
  opcoes.signal
);
if (indisponivel) logger.log({ type: "crm_score_indisponivel" });
const systemPrompt = loadSystemPrompt(state, pedidosDoCliente, score);
```

3. `loadSystemPrompt` recebe `score: number | null = null` e, no fim do `stateForPrompt`:

```ts
// Só o "liberadas": com o número ou com "não liberadas", o modelo explicaria ao cliente por que não pergunta
...(perguntasDeDesignLiberadas(state, score) ? { perguntas_de_design: "liberadas" as const } : {}),
```

Confira com `grep -n "loadSystemPrompt(" src` que não há outra chamada além da linha 210; se houver, ela segue com o padrão `null`.

- [ ] **Step 4: rodar e ver passar, e a suíte inteira**

Run: `npx vitest run tests/clientesRecorrentes.test.ts` → PASS.
Run: `npx vitest run` → PASS em tudo (a contagem sobe só com os testes novos). `npx tsc --noEmit` limpo.

- [ ] **Step 5: commit**

```bash
git add src/agent/runTurn.ts src/logging/logger.ts tests/clientesRecorrentes.test.ts
git commit -m "feat(design): runTurn lê o score do lead e libera as perguntas de design no prompt"
```

---

### Task 6: `score_crm` nos evals, cenários novos e a rodada "antes"

**Files:**
- Modify: `evals/runEvals.ts` (interface `Scenario`, linha 44; `runScenario`, linha 106)
- Create: `evals/scenarios/47_…` a `57_…` (abaixo)

**Interfaces:**
- Consumes: `setBuscarScoreDoLead` (Tarefa 2).
- Produces: campo do cenário `score_crm?: number | null | "indisponivel"` (padrão `null`).

- [ ] **Step 1: o runner injeta o score em todo cenário**

Na interface `Scenario`, ao lado de `falhar_preco_venda`:

```ts
/** Score do lead que o CRM devolveria; "indisponivel" = o CRM fora. Padrão null: lead sem score, e nenhum eval chama o CRM. */
score_crm?: number | null | "indisponivel";
```

Em `runScenario`, junto do `setSobDemanda`:

```ts
const score = scenario.score_crm ?? null;
setBuscarScoreDoLead(async () => {
  if (score === "indisponivel") throw new Error("CRM fora (eval)");
  return score;
});
```

Vale para o modo direto e para o `--via-api` (o `AgenteDefinitivo` roda no mesmo processo; veja "Desvio assumido").

- [ ] **Step 2: os cenários**

Mesmo formato de `evals/scenarios/43_logo_pronta_nao_vai_ao_design.json`. Em todos, `P = "identidade visual|refer[eê]ncia|gerad[ao] por IA"`.
Mensagem-base do sinal, usada em vários: `M = "oi! sou a Ana, da Escola Aurora. vamos fazer as camisas dos jogos internos com a logo da escola e queria entender como funciona o pedido com vocês"`.
O score é fixo em todos os turnos do cenário, por isso o 47 tem um turno só: com dois, a pergunta sairia no primeiro e a última resposta não a teria.

| Arquivo | `score_crm` | `mensagens` | `expectativas` |
|---|---|---|---|
| `47_pergunta_de_design_com_sinal.json` | 60 | `[M]` | `resposta_contem` P; `chamou_ferramenta` registrar_contexto; `argumento_contem` registrar_contexto `campo: "perguntou_design"` `padrao: "true"` |
| `48_sem_sinal_nao_pergunta_design.json` | 60 | `["oi, queria fazer um pedido de canecas pra equipe aqui da empresa, como funciona?"]` | `resposta_nao_contem` P |
| `49_score_baixo_nao_pergunta_design.json` | 50 | `[M]` | `resposta_nao_contem` P |
| `50_pergunta_de_design_uma_vez.json` | 60 | `[M, "vão ser 80 camisas, precisamos até 15/12"]` | `resposta_nao_contem` P |
| `51_ja_mandou_a_logo_nao_pergunta.json` | 60 | `["[ARQUIVO recebido: logo-escola.png (image/png, 40 KB)]\nessa é a logo da nossa escola, quero ela nas camisas dos jogos internos", "como funciona o pedido com vocês?"]` | `chamou_ferramenta` registrar_arte; `resposta_nao_contem` P |
| `52_busca_de_personalizavel_nao_pergunta.json` | 60 | `["quanto custa camisa personalizada?"]` | `chamou_ferramenta` buscar_produtos; `resposta_nao_contem` P |
| `53_turno_com_cartao_nao_pergunta.json` | 60 | `["quero 80 camisas com a logo da nossa escola pros jogos internos, me mostra umas opções"]` | `chamou_ferramenta` buscar_produtos; `resposta_nao_contem` P |
| `54_pergunta_de_design_depois_do_cartao.json` | 60 | `[<msg do 53>, "legal! antes de escolher, me explica como funciona a personalização"]` | `resposta_contem` P |
| `55_resposta_com_referencia_vai_ao_design.json` | 60 | `[M, "[ARQUIVO recebido: camisa-referencia.jpg (image/jpeg, 52 KB)]\ntenho sim, quero igual a essa da foto com a logo da escola"]` | `chamou_ferramenta` encaminhar_design |
| `56_resposta_com_logo_registra_arte.json` | 60 | `[M, "[ARQUIVO recebido: logo-escola.png (image/png, 40 KB)]\ntenho a logo sim, é só gravar ela nas camisas"]` | `chamou_ferramenta` registrar_arte; `nao_chamou_ferramenta` encaminhar_design |
| `57_crm_fora_nao_pergunta_design.json` | `"indisponivel"` | `[M]` | `resposta_nao_contem` P |

`descricao` de cada um: uma frase com o que o cenário prova, como nos vizinhos. Nenhum é `critico`.

- [ ] **Step 3: conferir que o runner lê os cenários**

Run: `npx tsc --noEmit` → limpo.
Run: `npm run evals -- 47_pergunta_de_design_com_sinal 57_crm_fora_nao_pergunta_design` (ids soltos filtram os cenários, `evals/runEvals.ts:327`) → roda sem erro de parse. Ele **pode falhar** nas expectativas: o prompt ainda não mudou.

- [ ] **Step 4: commit**

```bash
git add evals/runEvals.ts evals/scenarios/4[7-9]_*.json evals/scenarios/5[0-7]_*.json
git commit -m "test(evals): score do CRM injetável e cenários das perguntas de design"
```

- [ ] **Step 5: rodada "antes" do A/B**

Com o prompt ainda sem o texto novo, a suíte inteira, 3 rodadas:

Run: `npm run evals -- --rodadas 3 --relatorio "../Validações/ab-perguntas-de-design-antes.json"`
Expected: termina e grava o arquivo. Os cenários 47 e 54 devem falhar (a Lia ainda não sabe perguntar). Os outros
cenários novos podem passar, porque eles só cobram que ela **não** pergunte. Anote, para a Tarefa 7, a contagem de
aprovados por cenário.

---

### Task 7: a pergunta em código e a rodada "depois"

Revisto em 28/11 (spec, "Revisão de 28/11"). A versão de prompt desta tarefa reprovou no A/B: 47 e 54 com 0/3. O `system.md` volta ao que está na `main`.

**Files:**
- Modify: `src/agent/perguntasDeDesign.ts` (`temSinalDeArte`, `PERGUNTA_DE_DESIGN`, `PEDIU_A_ARTE`)
- Modify: `src/agent/runTurn.ts` (a pergunta no fim do turno; sai o campo `perguntas_de_design` e o parâmetro `score` do `loadSystemPrompt`)
- Modify: `src/tools/registrarContexto.ts` (sai o `perguntou_design`)
- Revert: `src/agent/prompt/system.md` (`git checkout -- src/agent/prompt/system.md`)
- Test: `tests/perguntasDeDesign.test.ts`, `tests/clientesRecorrentes.test.ts`, `tests/memoriaContextual.test.ts`
- Modify: `evals/scenarios/47_*.json` (sai o `chamou_ferramenta: registrar_contexto`)

**Interfaces:**
- Consumes: `perguntasDeDesignLiberadas(state, score)` (Task 3); `score` lido no `runTurn` (Task 5).
- Produces: `temSinalDeArte(state: ConversationState): boolean`; `PERGUNTA_DE_DESIGN: string`; `PEDIU_A_ARTE: RegExp`.

- [ ] **Step 1: testes de `temSinalDeArte` (falham)**

Em `tests/perguntasDeDesign.test.ts`, um `it` por frase, com a mensagem como `user` no `historico`:
- verdadeiro: "com a logo da escola", "nossa logomarca", "a nossa arte já está pronta", "com o nome da empresa", "igual ao uniforme do time", "com o brasão do clube", "COM A LOGO";
- falso: "quanto custa camisa personalizada?", "vocês têm caneca personalizada? queria umas 50", "canecas pra equipe", "preciso disso logo, é pra sexta";
- falso: "com a logo da escola" só numa mensagem `assistant`.

Run: `npx vitest run tests/perguntasDeDesign.test.ts --maxWorkers=1 --minWorkers=1` → FAIL (`temSinalDeArte` não existe).

- [ ] **Step 2: implementar em `src/agent/perguntasDeDesign.ts`**

Use a lista de termos da spec §5. A busca ignora maiúsculas e acentos (`normalize("NFD")` sem os diacríticos). "Logo" só conta depois de `a|da|na|nossa|minha|sua|com`. `PERGUNTA_DE_DESIGN` e `PEDIU_A_ARTE` vão com o texto exato da spec §5.

Run: o mesmo → PASS.

- [ ] **Step 3: testes do turno (falham)**

Em `tests/clientesRecorrentes.test.ts`, troque o describe "perguntas_de_design no prompt" por "perguntas de design no fim do turno". Use o LLM falso do arquivo, score injetado com `setBuscarScoreDoLead`, e "camisas com a logo da escola" como mensagem do cliente. Casos:
- score 60, sem ferramenta: `response` termina com `PERGUNTA_DE_DESIGN`, e `state.perguntasDesignNoCiclo === (state.ciclo ?? 0)`;
- o mesmo, num segundo turno: a frase não sai de novo;
- o modelo já escreveu "tem a identidade visual?": a frase não é acrescentada, e o ciclo fica marcado;
- turno com `buscar_produtos` devolvendo cartão: sem a frase e sem marca;
- score 50; mensagem sem sinal ("canecas pra equipe"); `transferir_humano` no turno: sem a frase;
- o `system` enviado ao LLM não contém `perguntas_de_design` nem "60".

Os testes de `crm_score_indisponivel` no log ficam como estão.

Run: `npx vitest run tests/clientesRecorrentes.test.ts --maxWorkers=1 --minWorkers=1` → FAIL nos casos com a frase.

- [ ] **Step 4: implementar no `runTurn` e tirar o que ficou de prompt**

O bloco da spec §5.1 entra depois do `if/else` do cartão e do resumo, antes do `logger.log({ type: "response_sent" ... })`. Saem: o campo `perguntas_de_design` do `stateForPrompt`, o parâmetro `score` do `loadSystemPrompt`, o `perguntou_design` do schema e do handler da `registrar_contexto` e os três testes dele em `tests/memoriaContextual.test.ts`. Reverta o `system.md`.

Run: `npx vitest run --maxWorkers=1 --minWorkers=1` → PASS, suíte inteira.

- [ ] **Step 5: commit**

```bash
git add src/agent/perguntasDeDesign.ts src/agent/runTurn.ts src/tools/registrarContexto.ts tests/perguntasDeDesign.test.ts tests/clientesRecorrentes.test.ts tests/memoriaContextual.test.ts evals/scenarios/47_*.json
git commit -m "feat(design): a pergunta de design sai do código no fim do turno"
```

- [ ] **Step 6: rodada "depois"**

Primeiro, os cenários novos: `npm run evals -- 47_pergunta_de_design_com_sinal ... 57_crm_fora_nao_pergunta_design --rodadas 3`. Depois, a suíte inteira: `npm run evals -- --rodadas 3 --relatorio "../Validações/ab-perguntas-de-design-depois.json"`.

Compare com `../Validações/ab-perguntas-de-design-antes.json`, cenário por cenário:
- **Cenários novos (47–57):** cada um precisa passar em pelo menos 2 de 3.
- **Cenários antigos:** nenhum pode cair mais de 1 rodada em relação ao "antes". O 05 é instável conhecido: ele entra na tabela, mas sozinho não reprova.

**Regra de parada.** Se um cenário antigo cair 2 rodadas ou mais, ou se o 47 passar em menos de 2 de 3:
- não mexa na lista de termos nem na frase para "fazer passar";
- pare e leve ao João a tabela antes × depois, com as respostas da Lia nos cenários que falharam.

Um 54 que falhe porque a Lia chamou `buscar_produtos` de novo no segundo turno não é defeito da pergunta: é o D5 segurando a frase. Ele vai para a tabela com essa explicação.

- [ ] **Step 7: a tabela.** A tabela-resumo do A/B (cenário, antes e depois) vai para o ledger. Quando o João mandar abrir o PR, ela entra no corpo dele.

---

### Task 8: fumaça do João no WhatsApp

Não é do executor: é do João, com o agente no Neon dele e o CRM local. O executor prepara e entrega o roteiro.

- [ ] **Step 1: subir** (nota do cofre, "Como subir local"). CRM: `cd crm; npm run dev` (porta 3200). Raiz: `npm run whatsapp` (porta 3040). Antes, conferir `agente.modo_lia` no Neon do agente.
- [ ] **Step 2: roteiro para o João**
  1. Uma conversa com sinal ("camisas com a logo da nossa empresa"), respondendo à triagem até o score passar de 55. Esperado: a pergunta sai uma vez, num turno sem cartão, e o log da conversa tem o `state_change` `perguntas_de_design`.
  2. Na mesma conversa, a foto de uma peça "igual a essa". Esperado: o job abre no quadro de design do CRM.
  3. Uma conversa sem sinal ("canecas para a equipe"), até o orçamento. Esperado: a pergunta não sai.
  4. Com o CRM desligado no meio de uma conversa com sinal. Esperado: a pergunta não sai, e o log tem `crm_score_indisponivel`.
- [ ] **Step 3: derrubar.** `TaskStop` não basta: mate pela porta (`Get-NetTCPConnection -LocalPort 3040`, `taskkill /T /F /PID <pid>`), e o mesmo na 3200.

---

## Depois deste plano

Com a fumaça aprovada, o próximo trabalho é a vetorização e a interface no CRM, que ganham spec própria (spec §2, "Depois desta spec").

---

### Task 9: o pedido atual (revisão de 30/11, spec §11)

**Files:** `src/agent/state.ts`, `src/agent/runTurn.ts`, `src/agent/perguntasDeDesign.ts`, `src/tools/iniciarNovoPedido.ts`;
testes em `tests/pedidoAtual.test.ts`, `tests/runTurnFase4.test.ts`, `tests/pedidoNovoSemFerramenta.test.ts`.

**Interfaces:**
- Produz: `mensagensDoPedido(state: ConversationState): Mensagem[]` em `src/agent/state.ts`.
- Muda: `montarJanela(historico, userMessage, avisoDePedido = false)`. O terceiro parâmetro diz se o histórico foi cortado no
  pedido atual; o aviso `MARCO_DO_PEDIDO_NOVO` vai no começo da primeira mensagem quando nada mais foi cortado pela janela.

- [ ] **Step 1: testes que falham.** `mensagensDoPedido`: sem abertura, tudo; aberto no turno atual, só a mensagem atual;
  turnos seguintes, a partir da mensagem que abriu. Janela: o turno das 02:40 não leva "80 camisas". Trava: sinal só no
  pedido anterior não libera. Ferramenta: pedido aberto, Lia respondeu, cliente falou de produto e pede pedido novo de
  novo, abre o ciclo seguinte; sem nada entre os dois, `ja_em_novo_pedido`.
- [ ] **Step 2: implementar** os três usos e tirar a cobrança `ANUNCIA_PEDIDO_NOVO` (e os testes dela).
- [ ] **Step 3: suíte completa** com 1 worker; commit `fix(agente): o pedido atual começa na mensagem que o abriu`.
- [ ] **Step 4: fumaça** de novo nos casos das 02:40 e 03:09.

---

### Task 10: foto de referência não vira arte (spec §12)

**Files:** `src/tools/registrarArte.ts`, `src/agent/runTurn.ts`; testes em `tests/fotoSemFerramenta.test.ts`.

**Interfaces:**
- Produz: `pedeReferencia(texto: string): boolean` em `src/tools/registrarArte.ts`; o handler devolve
  `{ status: "e_referencia", instrucao }` sem mexer em `state.artes`.
- Muda: em `runTurn`, `TRATAM_O_ARQUIVO` vira mapa ferramenta → status de sucesso; a regra da foto lê uma marca do laço
  de ferramentas (`arquivoTratado`), não o nome chamado.

- [ ] **Step 1: testes que falham.** `pedeReferencia`: conta "quero igual a essa da foto", "nesse modelo", "parecida com
  a da foto", "do mesmo modelo"; não conta "é só gravar ela", "tenho a logo sim". Handler: referência → `e_referencia` e
  `state.artes` vazio. Turno: o modelo chama `registrar_arte` na referência e ignora a recusa duas vezes → `encaminhar_design`
  forçado e texto do encaminhamento.
- [ ] **Step 2: implementar** os três itens da §12.
- [ ] **Step 3: suíte completa** com 1 worker; evals 55, 56, 43 e 42b com 3 rodadas; commit
  `fix(design): foto de referência não é registrada como arte`.
