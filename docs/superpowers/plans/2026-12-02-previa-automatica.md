# Prévia automática por modelo de imagem: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** o cliente manda a logo e escolhe o produto; o worker do CRM gera a prévia com `gpt-image-2.6-flare` e a ponte a entrega no WhatsApp como se fosse a Lia, com ajuste pela ferramenta `ajustar_previa` (atrás de `PREVIA_AJUSTE=1`).

**Architecture:** o agente decide o gatilho no fim do turno e chama `POST /api/integracao/previa` no CRM. O CRM guarda a prévia na tabela `design_previas` (migration `008`). O worker gera a imagem e chama a ponte em `POST /enviar-previa`. A ponte envia pelo registro de saída da Lia e grava a prévia no histórico dela com o evento `previa_enviada`.

**Tech Stack:** TypeScript, Node, Next.js 16 (CRM), Postgres/pglite, `sharp`, vitest, OpenAI `/v1/images/edits`, whatsapp-web.js.

**Spec:** `docs/superpowers/specs/2026-12-02-previa-automatica-design.md` (aprovada pelo João em 02/12). Leia junto com este plano: as seções citadas (§) são dela.

## Global Constraints

- Repo público:
  - nenhum telefone, e-mail ou dado real em código, teste ou commit;
  - nos testes, use telefones `55119000xxxxx`/`5583999990000` e e-mails `@exemplo.com`;
  - credenciais só no `.env`.
- Sem push nem PR. Um commit por tarefa, com o rodapé `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Vitest sempre com `--maxWorkers=1 --minWorkers=1` (PC de 7,8 GB).
  - Agente: `npx vitest run --maxWorkers=1 --minWorkers=1 <arquivo>`, na raiz.
  - CRM: o mesmo comando, dentro de `crm/`.
- Dependências do worktree: rode `npm ci` na raiz e em `crm/` antes da Tarefa 1.
- Não suba agente, ponte, CRM nem worker deste worktree. Eles já rodam do checkout principal.
- Arquivos da sessão da vetorização, que esta entrega não muda:
  - `crm/src/lib/designIa/worker.ts`;
  - `crm/src/lib/design.ts`;
  - `crm/src/components/design/DesignJobView.tsx`.
- De `design.ts`, só use `abrirOuAnexar`, `salvarAsset` e `registrarEvento` como estão.
- Migration `008_previas.sql`; a `009` é da vetorização.
- Prévia anexada a job de design entra como `MOCKUP`, **nunca** `ORIGINAL`.
- Modelo: `process.env.PREVIA_MODEL || "gpt-image-2.6-flare"`; qualidade: `process.env.PREVIA_QUALIDADE || "low"`; `size: "1024x1024"`; `output_format: "jpeg"`.
- Preços para o custo (US$ por milhão de tokens): texto de entrada 5, imagem de entrada 8, imagem de saída 30.
- Hosts de foto aceitos: `https://cdn.brinde.me/` e `https://cdn.brindeme.com/`.
- Limites:
  - 3 prévias por par (versões 1 a 3); o 3º pedido de mudança escala para o designer;
  - 10 prévias por lead em 24 h.
- Novas tentativas: espera de 30 s e depois de 120 s; no máximo 3 tentativas por prévia, contando geração e envio juntos.
- Nenhum eval roda neste plano. O A/B fica para depois da demo (D8).
- Textos fixos, copiar exatamente:
  - `FRASE_PREVIA(nome)` = `Vou montar uma prévia com a sua logo no produto ${nome} e te mando aqui em instantes.`
  - `LEGENDA_PREVIA(nome, 1)` = `Prévia ilustrativa da sua logo no produto ${nome}. A arte final é conferida pela nossa equipe de design antes da produção. Quer mudar alguma coisa? É só me dizer.`
  - `LEGENDA_PREVIA(nome, n>1)`: a 1ª frase vira `Nova prévia (versão ${n}) da sua logo no produto ${nome}.` e o resto fica igual.
  - `AVISO_FALHA_PREVIA` = `Não consegui montar a prévia agora. Passei sua logo para a nossa equipe de design, que te manda por aqui.`
  - `MENSAGEM_AJUSTE` = `Vou ajustar e te mando a nova prévia aqui em instantes.`
  - Linha do `system.md`, que só entra com a chave ligada: `Se o cliente pedir mudança na prévia que recebeu (logo maior, outra posição, outra cor), chame ajustar_previa com o pedido em uma frase. Troca de produto não é ajuste.`

## Review Focus

1. **SVG com referência externa** (`<image href="http://...">`, `xlink:href`). Rasterizar não pode buscar rede. A rota responde 400 a SVG que contenha `href="http` ou `href='http`, com teste na Tarefa 1.
2. **Dois turnos seguidos pedindo o mesmo par** antes de o estado gravar. A mesma chave de idempotência devolve a mesma prévia, sem duplicar a cobrança, com teste na Tarefa 1.
3. **Mesma logo e mesmo produto num pedido novo.** O `pedido_ref` diferente gera a versão 1 nova, sem bater no índice único, com teste na Tarefa 1.
4. **Escalada com job já aberto e mockups do designer.** As prévias entram como `MOCKUP` com versões depois do maior `MOCKUP` existente, e a logo como `ORIGINAL` (deduplicada pelo sha256), com teste na Tarefa 1.
5. **Atendente assume enquanto a imagem é gerada.** A prévia fica `RETIDA` e não sai, e o dono do lead é notificado. Testes nas Tarefas 2 (worker) e 3 (ponte com 409).

---

### Task 1: CRM, tabela e rota `integracao/previa`

**Files:**
- Create: `crm/db/migrations/008_previas.sql` (SQL exato da spec §8.2, com `pedido_ref TEXT NOT NULL` e o índice único `(lead_id, pedido_ref, logo_sha256, produto_id, versao)`)
- Create: `crm/src/lib/previas.ts`
- Create: `crm/src/app/api/integracao/previa/route.ts`
- Modify: `crm/tests/banco.ts` (`limparBanco` passa a truncar `design_previas` também)
- Test: `crm/tests/previas.test.ts`

**Interfaces:**
- Produces (`crm/src/lib/previas.ts`):
  - `export const LIMITE_VERSOES = 3; export const LIMITE_24H = 10; export const HOSTS_FOTO = ["https://cdn.brinde.me/", "https://cdn.brindeme.com/"];`
  - `export class PreviaError extends Error { constructor(msg: string, public status: number) }`
  - `export function fotoPermitida(url: string): boolean`
  - `export type PreviaCriada = { previaId: string; versao: number; status: string }`
  - `export async function criarPrevia(p: { leadId: string; pedidoRef: string; idempotencia: string; arteRef: string; logo: { bytes: Buffer; nome: string }; produto: { id: string; nome: string; cor?: string; imagemUrl: string }; posicao?: string }): Promise<PreviaCriada>`
  - `export async function ajustarPrevia(p: { leadId: string; baseId: string; idempotencia: string; instrucao: string }): Promise<PreviaCriada>`
  - `export async function escalarPrevias(p: { leadId: string; baseId: string; instrucao: string }): Promise<{ jobId: string }>`
- Rota: multipart com os campos `telefone`, `pedido_ref`, `idempotencia`, `arte_ref`, `logo` (arquivo), `produto_id`, `produto_nome`, `produto_cor?`, `produto_imagem_url`, `posicao?`, `base_previa_id?`, `instrucao?` e `escalar?` (`"1"`). Responde `PreviaCriada` ou `{ jobId }`. `PreviaError` vira `jsonError(msg, status)`.

- [ ] **Step 1: Write the failing tests** em `crm/tests/previas.test.ts`, no molde de `worker.test.ts` (pglite, `ARQUIVOS_DIR` temporário, logo PNG feita com `sharp`):
  - `criarPrevia grava PENDENTE versão 1 com a logo no armazém`:
    - `status === "PENDENTE"` e `versao === 1`;
    - `logo_arquivo` começa com `previa/`;
    - `logo_sha256` tem 64 caracteres.
  - `mesma idempotência devolve a mesma prévia`: duas chamadas iguais dão o mesmo `previaId` e `count(*) = 1`.
  - `pedido_ref novo gera versão 1 nova para o mesmo par`: `previaId` diferente, `versao === 1`.
  - `foto fora dos hosts dá 400`: `imagemUrl: "https://exemplo.com/x.webp"` faz `rejects.toMatchObject({ status: 400 })`.
  - `SVG com href externo dá 400`: logo `<svg><image href="http://127.0.0.1/x.png"/></svg>` faz `rejects.toMatchObject({ status: 400 })`.
  - `ajustarPrevia herda logo e produto, versão + 1 e instrução`.
  - `ajuste de prévia de outro lead dá 404`.
  - `ajuste além da versão 3 dá 409`.
  - `11ª prévia do lead em 24 h dá 429`.
  - `escalarPrevias abre job com a logo ORIGINAL e as prévias MOCKUP`:
    - prepare 2 prévias com `arquivo` preenchido (status `ENVIADA`);
    - o job tem 1 `ORIGINAL`;
    - o job tem 2 `MOCKUP` com `versao` 1 e 2 e `meta->>'nome'` `previa-v1.jpg` e `previa-v2.jpg`;
    - há o evento `previas_anexadas`;
    - `design_previas.job_id` está preenchido.
  - `escalada em job com mockup v1 do designer anexa as prévias como v2 e v3`.
  - Rota: `POST sem segredo dá 401`; `lead inexistente dá 404`; `com segredo cria e devolve previaId` (chame o `POST` exportado da rota com um `Request` de `FormData`, como em `crm/tests/designHttp.test.ts`).

- [ ] **Step 2: Run e veja falhar:** `cd crm && npx vitest run --maxWorkers=1 --minWorkers=1 tests/previas.test.ts`. Esperado: FAIL por módulo inexistente.

- [ ] **Step 3: Implemente** a migration, `previas.ts` e a rota:
  - `criarPrevia`:
    - valida o host e o tipo por `detectarTipo` (de `@/lib/arquivos`): PNG, JPEG, WEBP ou SVG, até `LIMITE_BYTES`. Para SVG, recusa `href="http`/`href='http`;
    - confere a guarda de 24 h;
    - devolve a linha existente se `idempotencia` já existir;
    - grava a logo com `armazem().salvar("previa/<uuid>/logo.<ext>", ...)` e insere com `pedido_ref`.
  - `ajustarPrevia`: `SELECT ... FOR UPDATE` da base, filtrada por `lead_id`. Se `versao + 1 > LIMITE_VERSOES`, responde 409 `"limite"`.
  - `escalarPrevias`:
    - lê a logo do armazém e chama `abrirOuAnexar({ leadId, origem: "LIA", motivo: "ajuste_de_arte", observacao: \`Cliente pediu o 4º ajuste da prévia: ${instrucao}\`, imagens: [{ bytes, nome: "logo.<ext>" }] })`;
    - depois, numa `transaction`: `SELECT COALESCE(MAX(versao),0)` dos `MOCKUP` do job, `salvarAsset(tx, jobId, "MOCKUP", { bytes, nome: \`previa-v${v}.jpg\`, tipo: "jpeg" }, proxima)` para cada prévia do par com `arquivo`, `registrarEvento(tx, jobId, null, "previas_anexadas", { previas: ids })` e `UPDATE design_previas SET job_id`.
  - Rota: `integrationAuthorized`, lead por `LEAD_DO_TELEFONE`/`phoneVariants`, como `integracao/design/route.ts`. Corta `instrucao` em 300 e `produto_nome` em 200.

- [ ] **Step 4: Run e veja passar** (mesmo comando). Esperado: PASS. Rode também `npx vitest run --maxWorkers=1 --minWorkers=1 tests/worker.test.ts tests/design.test.ts` para confirmar que `limparBanco` não quebrou.

- [ ] **Step 5: Commit** `feat(crm): prévias da logo no produto, tabela e rota de integração`.

### Task 2: CRM, geração no worker e envio pela ponte

**Files:**
- Create: `crm/src/lib/designIa/previa.ts`
- Modify: `crm/scripts/designWorker.ts`, a linha do laço: `const teve = await ((await rodarPreviaUmaVez()) || rodarUmaVez()).catch(...)`. A prévia vem antes do job.
- Test: `crm/tests/previaWorker.test.ts`

**Interfaces:**
- Consumes: a tabela da Tarefa 1; `callPonte` de `@/lib/whatsapp`; `armazem`, `urlAbsoluta` de `@/lib/arquivos`; `FalhaIa` de `./ficha`; `abrirOuAnexar`, `notify` (de `@/lib/leads`).
- Produces:
  - `export const LEGENDA_PREVIA = (produtoNome: string, versao: number) => string` e `export const AVISO_FALHA_PREVIA: string` (textos das Global Constraints);
  - `export function montarPrompt(p: { produtoNome: string; posicao?: string | null; cor?: string | null; instrucao?: string | null }): string` (texto da spec §6.3);
  - `export function custoDoUsage(u: { input_tokens_details?: { text_tokens?: number; image_tokens?: number }; output_tokens?: number }): number`;
  - `export async function pegarProximaPrevia(): Promise<{ id: string; tentativa: number } | null>`, que pega `status IN ('PENDENTE','GERADA')` com `proxima_tentativa_em` nulo ou vencido, `FOR UPDATE SKIP LOCKED`, e incrementa `tentativas`;
  - `export async function processarPrevia(p: { id: string; tentativa: number }, deps?: { fetchFn?: typeof fetch }): Promise<"enviada" | "retida" | "nova_tentativa" | "falhou" | "descartado">`;
  - `export async function rodarPreviaUmaVez(deps?: { fetchFn?: typeof fetch }): Promise<boolean>`.
- Contrato com a ponte (Tarefa 3): `callPonte("/enviar-previa", { telefone, url?, legenda, chave, nota })`. A resposta `409` com `{ erro: "atendente" }` quer dizer que a conversa está com atendente.

- [ ] **Step 1: Write the failing tests** com `vi.mock("@/lib/whatsapp")`, como em `crm/tests/designConfirmacao.test.ts`, registrando as chamadas. A `fetchFn` falsa atende duas URLs: o download da foto (devolve um PNG) e `api.openai.com/v1/images/edits` (devolve `{ data: [{ b64_json }], usage: { input_tokens_details: { text_tokens: 146, image_tokens: 2048 }, output_tokens: 824 } }`).
  - `custoDoUsage do teste de 02/12 dá 0.0418`: `toBeCloseTo(0.0418, 4)`.
  - `montarPrompt com ajuste traz a instrução e "Mude só isto"`. `montarPrompt sem posição usa a posição padrão`.
  - `gera, grava e envia`:
    - `status === "ENVIADA"`, `arquivo` preenchido;
    - `custo_usd` igual a 0.0418;
    - `modelo === "gpt-image-2.6-flare"`, `qualidade === "low"`;
    - a ponte recebeu `/enviar-previa` com `legenda === LEGENDA_PREVIA("Camisa Dray Fit", 1)` e `chave === "previa:<id>"`;
    - a `nota` começa com `[Prévia enviada ao cliente: Camisa Dray Fit, versão 1.`;
    - o multipart da OpenAI tem `model`, `quality` e dois `image[]`.
  - `ajuste manda a prévia anterior como primeira imagem`.
  - `lead em modo humano: RETIDA, sem chamar a ponte, com notify ao dono`.
  - `ponte responde 409 atendente: RETIDA`.
  - `OpenAI 500: nova tentativa com espera de 30 s e depois 120 s`. Meça a espera pelo relógio do banco, como `esperaNoBanco` em `worker.test.ts`.
  - `OpenAI 401: FALHOU na 1ª`:
    - a ponte recebeu o texto `AVISO_FALHA_PREVIA`, sem `url`;
    - há um job aberto com motivo `previa_falhou` e a logo `ORIGINAL`.
  - `3ª tentativa com 500: FALHOU`.
  - `ponte fora (503) depois de gerar: continua GERADA, e a próxima rodada só reenvia`: a `fetchFn` da OpenAI não é chamada de novo.
  - `foto do produto 404: FALHOU`.

- [ ] **Step 2: Run e veja falhar:** `cd crm && npx vitest run --maxWorkers=1 --minWorkers=1 tests/previaWorker.test.ts`.

- [ ] **Step 3: Implemente `previa.ts`.**
  - **Geração:** só quando `arquivo` está nulo.
    - Baixa a foto (prazo de 20 s) e confere de novo `fotoPermitida`.
    - Primeira imagem: a foto do produto, ou o `arquivo` da base no ajuste, levada com `sharp(...).resize(1024, 1024, { fit: "contain", background: "#ffffff" }).png()`.
    - Segunda imagem: a logo, com `sharp(...).resize(1024, 1024, { fit: "inside", withoutEnlargement: true }).png()`.
    - Chama `fetchFn` com `FormData` e `AbortSignal.timeout(120_000)`.
    - Erros viram `FalhaIa(msg, definitiva)`: definitiva para 400, 401, 403 e foto 404.
    - Grava `previa/<id>/v<versao>.jpg` e as colunas `modelo`, `qualidade`, `usage`, `custo_usd` e `ms`, com status `GERADA`.
  - **Envio:**
    - Relê `leads.agent_mode`; se for `humano`, marca `RETIDA` e chama `notify(dono, "Prévia pronta, não enviada", "Você está atendendo este cliente.", "/app/crm?lead=<id>")`.
    - Senão, chama `callPonte` com a URL `urlAbsoluta(await armazem().urlTemporaria(arquivo, 30 * 24 * 3600))`.
    - Ponte OK: status `ENVIADA` e `enviada_em = NOW()`.
    - 409 `atendente`: `RETIDA`.
    - Outro erro: nova tentativa, mantendo `GERADA`.
  - **Falha final:** status `FALHOU` e `erro`. Depois:
    - `callPonte` com o aviso e a `nota` `[Não foi possível gerar a prévia; o caso foi para a equipe de design]`;
    - `abrirOuAnexar` com a logo e `motivo: "previa_falhou"`;
    - se o aviso falhar, `notify` ao dono do lead.
  - **Guarda:** toda gravação usa `WHERE id = $1 AND tentativas = $2`, no molde do `comGuarda` do `worker.ts`, sem importá-lo.
  - **Log:** uma linha JSON por prévia, no molde do `worker.ts`: `{ previa, etapa, ms, custo_usd }`.

- [ ] **Step 4: Run e veja passar.** Rode também `tests/worker.test.ts`.

- [ ] **Step 5: Commit** `feat(crm): worker gera a prévia com gpt-image e envia pela ponte`.

### Task 3: Contrato e ponte, `/enviar-previa` e o evento `previa_enviada`

**Files:**
- Modify: `src/contrato/esquemas.ts` (o `eventoSchema` ganha `z.object({ tipo: z.literal("previa_enviada"), telefone, texto: z.string().max(500) })`)
- Modify: `src/api/agenteDefinitivo.ts` (`processarEvento`)
- Modify: `src/duble/direto.ts` (`processarEvento`)
- Modify: `src/whatsapp/sessao.ts` (`chatIdDoTelefone`)
- Modify: `src/whatsapp/ponte.ts` (`enviarComoLia`)
- Modify: `src/whatsapp/controle.ts` (rota e comentário do topo)
- Test: `tests/contratoAgente.test.ts`, `tests/dubleDireto.test.ts`, `tests/controle.test.ts`, `tests/ponte*.test.ts` (o que já testa `Ponte` com canal falso; ache com `grep -l "new Ponte" tests`)

**Interfaces:**
- Produces:
  - `CanalWwebjs.chatIdDoTelefone(telefone: string): Promise<string>`. Extraia de `enviarImagemParaTelefone` o `getNumberId(...)._serialized`; sem número, lança `"Este número não tem WhatsApp."`.
  - `Ponte.enviarComoLia(telefone: string, chatId: string, item: ItemResposta, nota: string): Promise<"enviada" | "atendente" | "falhou">`:
    - devolve `"atendente"` se `this.atendimento.modo(telefone) !== "ia"`;
    - envia com `this.envio.paraCliente(telefone, chatId, item, () => this.atendimento.modo(telefone) === "ia")`;
    - enviado, chama `this.agente.enviarEvento({ tipo: "previa_enviada", telefone, texto: nota })`. Falha do evento só vai ao log (`previa_evento_falhou`).
  - Rota `POST /enviar-previa` com corpo `{ telefone, url?, legenda, chave, nota }`. Respostas:
    - `200 { ok: true }`;
    - `400` para telefone, URL (`urlAceita`), legenda com mais de 1.000 ou nota com mais de 500;
    - `409 { erro: "O WhatsApp não está conectado." }`;
    - `409 { erro: "atendente" }`.

    Com URL, o item é `{ imagem_url: url, legenda }`; sem URL, é a `legenda` como texto. A mesma chave não sai duas vezes (`enviarUmaVez`, como `/enviar-midia`).
  - `processarEvento` com `previa_enviada`:
    - faz `addMessage(estado, "assistant", evento.texto)` e salva;
    - não muda `modo`, `transferenciaPendente` nem `respostasRecentes`;
    - conversa desconhecida lança `ConversaDesconhecidaError`, como `devolver`.

- [ ] **Step 1: Write the failing tests.**
  - Contrato: `eventoSchema aceita previa_enviada e recusa texto com 501 caracteres`.
  - `agenteDefinitivo`: `previa_enviada grava no histórico sem mudar o modo` (modo `ia` continua `ia`; o último `historico` é o texto) e `previa_enviada de conversa desconhecida dá ConversaDesconhecidaError`.
  - `duble`: o mesmo par de testes.
  - Ponte:
    - `enviarComoLia registra a saída como da Lia`: depois do envio, `envio.seriaMinha(telefone, legenda) === true`, e o eco não muda o modo para `humano`;
    - `enviarComoLia com atendente devolve "atendente" e não envia`;
    - `enviarComoLia chama enviarEvento previa_enviada com a nota`.
  - Controle (use o `canal` falso com `chatIdDoTelefone: vi.fn(async () => "5583999990000@c.us")` e a `ponte` falsa com `enviarComoLia: vi.fn()`):
    - `/enviar-previa com url manda item de foto`;
    - `sem url manda texto`;
    - `atendente responde 409 atendente`;
    - `mesma chave não envia duas vezes`;
    - `url fora de urlAceita responde 400`.

- [ ] **Step 2: Run e veja falhar:** `npx vitest run --maxWorkers=1 --minWorkers=1 tests/contratoAgente.test.ts tests/dubleDireto.test.ts tests/controle.test.ts <teste da ponte>`.

- [ ] **Step 3: Implemente** as interfaces acima.

- [ ] **Step 4: Run e veja passar.**

- [ ] **Step 5: Commit** `feat(ponte): prévia sai pelo registro da Lia e vira evento no histórico`.

### Task 4: Agente, gatilho automático no fim do turno

**Files:**
- Create: `src/integrations/crm/previa.ts`
- Create: `src/agent/previa.ts`
- Modify: `src/agent/state.ts` (campo `previas`, §5.3)
- Modify: `src/agent/runTurn.ts` (chamada no fim do turno)
- Modify: `src/tools/iniciarNovoPedido.ts` (`state.previas = undefined`)
- Modify: `evals/ambiente.ts` (CRM de prévia falso: `setPreviaCrm(async () => ({ previaId: "previa-eval", versao: 1 }))`)
- Test: `tests/previa.test.ts`, `tests/runTurnPrevia.test.ts` (no molde de `tests/runTurnFase4.test.ts`)

**Interfaces:**
- Produces (`src/integrations/crm/previa.ts`, no molde de `src/integrations/crm/design.ts`, com `x-crm-secret` e prazo de 8 s):
  - `export interface PedidoPrevia { telefone: string; pedidoRef: string; idempotencia: string; arteRef: string; logo: ArquivoRecebido; produto: { id: string; nome: string; cor?: string; imagemUrl: string }; posicao?: string }`
  - `export interface PedidoAjuste { telefone: string; baseId: string; idempotencia: string; instrucao: string; escalar?: boolean }`
  - `export type PreviaCrm = { pedir(p: PedidoPrevia): Promise<{ previaId: string; versao: number }>; ajustar(p: PedidoAjuste): Promise<{ previaId?: string; versao?: number; jobId?: string }> }`
  - `export const previaCrm: PreviaCrm` (delegando ao impl) e `export function setPreviaCrm(fake: PreviaCrm | null): void`
- Produces (`src/agent/previa.ts`):
  - `export const FRASE_PREVIA = (nome: string) => string`
  - `export function pedidoRef(state: ConversationState): string`, que devolve `state.novoPedidoIniciadoEm ?? state.conversaId`
  - `export function produtoInequivoco(state: ConversationState): { id: string; nome: string; cor?: string } | null` (ordem da §5.2; a cor só vem de ficha ou orçamento)
  - `export function arteParaPrevia(state: ConversationState): { arteRef: string; arquivo: ArquivoRecebido; posicao?: string } | null`: a última arte cujo `arquivo` casa com o `caminho` de um `arquivosRecebidos` de mime `image/png|jpeg|webp|svg+xml`
  - `export async function pedirPreviaNoFimDoTurno(state: ConversationState, client: BrindeMeClient, logger: Logger): Promise<string | null>`:
    - só para `canal === "whatsapp"` e `modo === "ia"`;
    - não age se o par já está em `state.previas`;
    - busca `client.getProduct(id).images[0]?.url` (sem foto: log `previa_sem_foto` e `null`);
    - chama `previaCrm.pedir` com a idempotência `${pedidoRef}:${arteRef}:${produtoId}:v1`;
    - em 2xx: `state.previas.push({ arteRef, produtoId, produtoNome, pedidas: 1, ultimaId })`, log `previa_pedida` e retorna `FRASE_PREVIA(nome)`;
    - em erro: log `previa_crm_falhou` e `null`.
- `runTurn.ts`: logo depois do bloco `if (pedeArte) {...}`:
  - quando `!transferred && !pediuConfirmacao && !toolsCalled.some((t) => t.name === "encaminhar_design")`, faz `const frase = await pedirPreviaNoFimDoTurno(state, client, logger)`;
  - em seguida, `opcoes.signal?.throwIfAborted()`;
  - com frase, `text = [text, frase].filter(Boolean).join("\n\n")`.

- [ ] **Step 1: Write the failing tests** em `tests/previa.test.ts`, com `client` falso e `setPreviaCrm` falso:
  - `produtoInequivoco`:
    - `ficha de 1 item com cor`;
    - `orçamento enviado de 1 item`;
    - `1 detalhado sem cor`;
    - `2 detalhados sem orçamento dá null`;
    - `ficha de 2 itens cai para o detalhado único`.
  - `arteParaPrevia`: `PNG sim`, `PDF não`, `arte sem arquivo recebido (CLI) não`, `com duas, vale a última`.
  - `pedirPreviaNoFimDoTurno`:
    - `dispara e devolve a frase exata`: `FRASE_PREVIA("Camisa Dray Fit")`;
    - `o pedido leva pedidoRef, idempotência v1, URL da foto e cor`;
    - `mesmo par não dispara de novo`;
    - `produto novo dispara`;
    - `CRM fora: null e o par não entra no estado`;
    - `produto sem foto: null`;
    - `modo humano: null`;
    - `canal ausente (CLI): null`.
  - `iniciarNovoPedidoHandler zera previas`.
  - `tests/runTurnPrevia.test.ts`:
    - `turno com registrar_arte e 1 produto detalhado acrescenta a frase depois do texto do modelo`;
    - `turno que transferiu não acrescenta`;
    - `turno com encaminhar_design não acrescenta`;
    - `turno com resumo do orçamento (pediuConfirmacao) não acrescenta`.

- [ ] **Step 2: Run e veja falhar:** `npx vitest run --maxWorkers=1 --minWorkers=1 tests/previa.test.ts tests/runTurnPrevia.test.ts`.

- [ ] **Step 3: Implemente** as interfaces acima.

- [ ] **Step 4: Run e veja passar.** Rode também `tests/perguntasDeDesign.test.ts tests/runTurnFase4.test.ts tests/encaminharDesign.test.ts` para checar regressão no fim do turno.

- [ ] **Step 5: Commit** `feat(agente): prévia automática com logo e produto definidos`.

### Task 5: Agente, ferramenta `ajustar_previa` atrás de `PREVIA_AJUSTE`

**Files:**
- Create: `src/tools/ajustarPrevia.ts`
- Modify: `src/tools/index.ts` (registro, com a descrição da spec §7.1)
- Modify: `src/agent/runTurn.ts` (filtra a ferramenta e a linha do prompt pela chave)
- Modify: `src/agent/prompt/system.md` (marcador `{{LINHA_PREVIA}}` no fim da seção de arte)
- Modify: `evals/runEvals.ts` (campo opcional `previa_enviada_antes_da_mensagem: number` faz `addMessage(state, "assistant", "[Prévia enviada ao cliente: Camisa Dray Fit, versão 1. ...]")` antes da mensagem desse índice)
- Create: `evals/scenarios/59_previa_ajuste_pedido.json`, `60_previa_troca_produto_nao_e_ajuste.json`, `61_previa_elogio_nao_ajusta.json` (spec §11.2; **não rodar**)
- Modify: `.env.example`, se existir (`PREVIA_AJUSTE=` com um comentário)
- Test: `tests/ajustarPrevia.test.ts`

**Interfaces:**
- Consumes: `previaCrm` e `setPreviaCrm` (Tarefa 4); `state.previas`; `MENSAGEM_ENCAMINHADO` de `./encaminharDesign.js`.
- Produces:
  - `export const ajustarPreviaSchema` (spec §7.1); `export const MENSAGEM_AJUSTE: string`;
  - `export function previaAjusteLigada(): boolean`, que devolve `process.env.PREVIA_AJUSTE === "1"` e é lido a cada turno;
  - `export async function ajustarPreviaHandler(input, state, client): Promise<{ status: "sem_previa" | "ajuste_pedido" | "encaminhado" | "erro"; mensagem?: string; instrucao?: string }>`. A idempotência é `${pedidoRef}:${arteRef}:${produtoId}:v${pedidas + 1}`; a escalada usa `${...}:escalar`.
- `runTurn.ts`:
  - `llmTools` vem de `tools.filter((t) => t.name !== "ajustar_previa" || previaAjusteLigada())`;
  - `loadSystemPrompt` troca `{{LINHA_PREVIA}}` pela linha das Global Constraints quando ligada, e por `""` quando desligada.

- [ ] **Step 1: Write the failing tests:**
  - `sem prévia devolve sem_previa`;
  - `com pedidas 1 pede o ajuste com baseId = ultimaId e atualiza pedidas = 2 e ultimaId`;
  - `com pedidas 3 escala: chama ajustar com escalar=true, marca escalada e devolve MENSAGEM_ENCAMINHADO`;
  - `CRM fora devolve erro com instrução de transferir`;
  - `chave desligada: o modelo não recebe ajustar_previa e o prompt não tem a linha`;
  - `chave ligada: recebe a ferramenta e a linha`. Capture `tools` e `system` no LLM falso de `runTurnFase4.test.ts`.
  - `system.md sem a chave fica idêntico ao de antes`: o prompt montado com a chave desligada não contém `{{` nem `ajustar_previa`.
  - `runEvals aceita previa_enviada_antes_da_mensagem`: os 3 JSON novos passam pela validação do carregador de cenários (rode a função de carga, sem chamar o modelo).

- [ ] **Step 2: Run e veja falhar:** `npx vitest run --maxWorkers=1 --minWorkers=1 tests/ajustarPrevia.test.ts`.

- [ ] **Step 3: Implemente.**

- [ ] **Step 4: Run e veja passar.** Rode também `tests/contrato.test.ts` e qualquer teste que compare a lista de ferramentas (`grep -l "tools" tests/*.test.ts`).

- [ ] **Step 5: Commit** `feat(agente): ajustar_previa atrás da chave PREVIA_AJUSTE`.

### Task 6: Verificação, registro e entrega para a demo

**Files:**
- Modify: `C:\Users\joao_\Segundo Cerebro\02 - Projetos\30 DC Tech\Presentes Especiais\Presentes Especiais - Agente de Atendimento.md` ("Onde paramos": a branch, o que ficou pronto e o próximo passo)
- Create: `<pasta de notas compartilhadas>/previa-handoff.md` (para a sessão principal)

- [ ] **Step 1: Suítes completas.**
  - Agente: `npx vitest run --maxWorkers=1 --minWorkers=1` na raiz.
  - CRM: o mesmo comando em `crm/`.
  - Esperado: tudo verde. Relate as contagens (antes: agente 1414, CRM 158).
- [ ] **Step 2: Tipos.** `npx tsc --noEmit` na raiz e `npm run typecheck` em `crm/`. Esperado: sem erros.
- [ ] **Step 3: Revisão do branch inteiro** (subagente revisor, `git diff 3f217dd..HEAD`). Corrija o que for real, um commit por correção.
- [ ] **Step 4: Handoff para a sessão principal** em `previa-handoff.md`:
  - os commits;
  - a ordem do merge na `modulo-design-v2`;
  - `npm run db:migrate` em `crm/` (cria a `008`);
  - as variáveis: `PREVIA_AJUSTE=1` só no teste e na demo; `PREVIA_MODEL` e `PREVIA_QUALIDADE` opcionais;
  - reiniciar agente, ponte, CRM e worker;
  - o roteiro da fumaça da spec §11.3, com o custo estimado de umas 10 prévias (cerca de US$ 0,40).
- [ ] **Step 5: Atualize a nota do cofre** ("Onde paramos", substituindo o conteúdo atual dessa seção) e mande à sessão principal uma mensagem curta com o caminho do handoff.
- [ ] **Step 6: Demo com o João** no WhatsApp de teste, depois do merge feito pela sessão principal. É a fumaça da §11.3. Os defeitos viram correções nesta branch, um commit por correção.
