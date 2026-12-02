# Prévia automática: a logo do cliente aplicada no produto, gerada por modelo de imagem

> Spec de 02/12/2026. Fonte: escopo novo do Dudu (29/11) e as respostas dele em 30/11, registradas na nota do
> projeto no cofre: prévia automática para o cliente, sem passar pelo designer; gerada por modelo de imagem, não por
> composição sobre a foto; custo por prévia sem teto; os vetores vão ao designer (isso é outra spec, a da
> vetorização, em sessão paralela). Desenho decidido com o João em conversa, em 01/12 e 02/12. O plano vai em
> `docs/superpowers/plans/`. Prazo: demo local na quinta, 03/12.

## 1. O que é, em uma história

O cliente escreve: "quero 50 camisas dry fit com a logo da minha cafeteria" e manda a logo. A Lia segue a triagem:
busca, o cliente escolhe a Camisa Dray Fit, a Lia detalha e registra a arte com `registrar_arte`. No fim desse
turno, o código percebe que há uma logo em imagem e um produto definido, pede a prévia ao CRM e acrescenta à
resposta da Lia uma frase fixa:

> "Vou montar uma prévia com a sua logo na Camisa Dray Fit e te mando aqui em instantes."

Em segundo plano, o worker do CRM manda a foto da camisa e a logo ao `gpt-image-2.6-flare` e recebe a camisa com a
logo estampada no peito. A ponte envia a imagem ao cliente pelo WhatsApp, como se fosse a Lia, com a legenda:

> "Prévia ilustrativa da sua logo na Camisa Dray Fit. A arte final é conferida pela nossa equipe de design antes
> da produção. Quer mudar alguma coisa? É só me dizer."

O cliente responde "deixa a logo maior". A Lia chama a ferramenta nova `ajustar_previa` com a instrução, e uma
nova prévia chega do mesmo jeito. O limite é de 3 prévias por par logo×produto (a original e 2 ajustes). No 3º pedido de mudança, o
código abre o job de design com as prévias anexadas, e a equipe de design assume.

Por que: o cliente vê a logo dele no produto em segundos, em vez de esperar o designer. A venda anda, e o designer
só entra quando o cliente quer algo que a prévia automática não resolve.

## 2. Escopo

Dentro:
- gatilho automático no agente: logo em imagem + produto inequívoco, uma vez por par;
- tabela `design_previas` (migration `008_previas.sql`) e rota `POST /api/integracao/previa` no CRM;
- geração no worker do CRM com `gpt-image-2.6-flare`, qualidade `low`, pela rota `/v1/images/edits`;
- envio pela ponte, pelo registro de saída da Lia (a Lia não pausa), com legenda fixa de "prévia ilustrativa";
- evento novo `previa_enviada` do contrato ponte→agente, que grava a prévia no histórico da Lia;
- ferramenta nova da Lia `ajustar_previa`, com A/B e o OK do João antes de entrar;
- limite de 3 prévias por par e escalada para o job de design no 3º pedido de mudança;
- registro de custo, tokens, modelo e tempo por prévia;
- falhas: novas tentativas, desistência com aviso ao cliente e job para o designer.

Fora (não-objetivos):
- tela de prévias no CRM. As prévias aparecem na conversa do lead, como toda mensagem da Lia, e não ganham quadro
  nem painel próprios;
- prévia para mais de um produto de uma vez, ou com várias logos no mesmo produto;
- escolha da posição pelo cliente antes da primeira prévia. A primeira usa a posição registrada na arte, ou a
  posição padrão do tipo de produto (§6.2), e posição diferente vira ajuste;
- vetorização e entrega ao designer (outra spec);
- trocar a foto do catálogo por fotos de estúdio.

Anti-objetivos (falharia mesmo funcionando):
- a Lia pausar ou o atendimento travar por causa da prévia;
- a prévia sair com a marca de outro cliente visível (as fotos do catálogo têm, ver §6.3);
- a prévia parecer a arte final aprovada. A aprovação continua só pelo "APROVO" do mockup do designer;
- a prévia chegar a um cliente que um atendente já assumiu;
- o turno da Lia esperar a geração da imagem.

## 3. Decisões

| # | Decisão | Quem |
|---|---|---|
| D1 | Gatilho automático, decidido pelo código no fim do turno, sem mudar o prompt | João, 01/12 |
| D2 | Pedido de mudança gera nova prévia, não vai direto ao designer | João, 01/12 |
| D3 | A mudança é pedida pela ferramenta nova `ajustar_previa` da Lia, com A/B antes de entrar | João, 02/12 |
| D4 | Limite de 3 prévias por par logo×produto (original + 2 ajustes); no 3º pedido de mudança, abre o job de design | João, 02/12 |
| D5 | Modelo `gpt-image-2.6-flare`, qualidade `low` (teste de 02/12: US$ 0,042 e 9 s por prévia, texto da logo preservado) | João, 02/12 |
| D6 | Prévia em tabela própria no CRM, gerada pelo worker; fora do quadro e do rodízio do designer | João, 02/12 |
| D7 | Prévia não tem teto de custo além do limite por par (Dudu, 30/11), com a guarda de abuso da §9 | Dudu, 30/11; guarda é proposta |
| D8 | `ajustar_previa` atrás da chave `PREVIA_AJUSTE=1`, desligada por padrão; ligada só no teste e na demo; o A/B roda depois da demo, uma vez, antes de ligar em produção | João, 02/12 |

O `gpt-image-1`, citado no pedido original, foi desligado pela OpenAI em 23/10/2026. A chave do `.env` lista
`gpt-image-2`, `gpt-image-2.5-*` e `gpt-image-2.6-sunburst`/`-flare`.

### Abordagens consideradas (D6)

1. **Tabela própria `design_previas` no CRM, gerada pelo worker (escolhida).** Não entra no quadro nem no rodízio
   do designer, não briga com o índice único de job aberto por lead, deixa registro de custo e permite reprocesso.
   Toca o worker só com uma linha no laço.
2. **Reaproveitar `design_jobs`** com origem e etapa novas. Rejeitada: a prévia cairia no quadro e no rodízio, o
   índice `uq_design_jobs_lead_aberto` impediria prévia e job real ao mesmo tempo, e mexeria em `design.ts` e no
   quadro, que a sessão da vetorização está alterando.
3. **Gerar no próprio agente**, depois do turno. Rejeitada: fica sem registro de custo e sem reprocesso, e a prévia
   se perde se o agente reiniciar. Também contraria a decisão de rodar no worker do CRM.

## 4. Visão geral do fluxo

```
Cliente ──WhatsApp──> ponte ──/api/mensagens──> agente (runTurn)
                                                  │ fim do turno: gatilho (§5)
                                                  │ POST /api/integracao/previa (logo + produto)
                                                  ▼
                                                CRM ── INSERT design_previas (PENDENTE)
                                                  │
                         worker (laço existente) ─┤ pegarProximaPrevia
                                                  │ OpenAI /v1/images/edits (foto do produto + logo)
                                                  │ grava imagem no armazém, status GERADA
                                                  │ POST ponte /enviar-previa
                                                  ▼
                                                ponte ── envio.paraCliente (registro da Lia) ──> Cliente
                                                  │ POST agente /api/eventos {tipo: previa_enviada}
                                                  ▼
                                                agente grava no histórico: [Prévia enviada ao cliente: ...]
```

O ajuste segue o mesmo caminho, com `ajustar_previa` no lugar do gatilho (§7).

## 5. O gatilho no agente

### 5.1 Quando dispara

No fim do turno, no mesmo ponto das perguntas de design (`runTurn.ts`, depois da trava `pedeArte`), o código
pede a prévia quando tudo isto vale junto:

1. a conversa é do WhatsApp (`state.canal === "whatsapp"`) e o modo é `ia`;
2. o turno não transferiu, não chamou `encaminhar_design` e não pediu confirmação do orçamento
   (`pediuConfirmacao`). O resumo do orçamento é a mensagem mais importante do turno e não divide espaço com a
   frase da prévia; a prévia sai no turno seguinte;
3. há uma arte registrada no pedido atual (`state.artes`) cujo arquivo é PNG, JPEG, WEBP ou SVG, pelo `mime` do
   `arquivosRecebidos` correspondente. PDF não dispara;
4. há um produto inequívoco (§5.2);
5. o par (arte, produto) ainda não tem prévia pedida neste pedido (§5.3).

Com várias artes válidas, vale a registrada por último.

### 5.2 Produto inequívoco

Na ordem, o primeiro que existir:
1. `fichaPedido.resumo.itens` com exatamente um item: o produto desse `subproduto_id` (pelo
   `subprodutoParaProduto`), com a cor do item;
2. `orcamentoEnviado` com exatamente um item: idem;
3. `produtosDetalhados` com exatamente um produto: esse produto. A cor só entra se o cliente já tiver escolhido
   uma (§5.4).

Fora disso (nenhum produto, ou dois ou mais sem orçamento de item único), não dispara. O gatilho volta a olhar a
cada fim de turno, então dispara assim que a conversa fica inequívoca. `iniciar_novo_pedido` já zera
`produtosDetalhados` e as artes de pedidos anteriores, então o "pedido atual" (spec de 25/11, §11) vale de graça.

### 5.3 Estado novo

```ts
/** Prévias pedidas no pedido atual, uma entrada por par arte×produto. iniciar_novo_pedido zera. */
previas?: Array<{
  arteRef: string;
  produtoId: string;
  produtoNome: string;
  /** Quantas prévias o CRM aceitou para o par: 1 é a original; o limite é 3 (D4). */
  pedidas: number;
  /** Id da última prévia no CRM: o ajuste parte dela. */
  ultimaId: string;
  escalada?: boolean;
}>;
```

O par só entra no estado depois que o CRM responde 2xx. Se o CRM estiver fora, o turno segue sem a frase e o
gatilho tenta de novo no próximo turno.

### 5.4 O pedido ao CRM

O agente lê a logo do disco (`data/artes/<telefone>/...`, caminho do `ArquivoRecebido`) e busca a URL da foto pelo
`client.getProduct(produtoId)`, `images[0].url`. Depois manda `multipart/form-data` para
`POST /api/integracao/previa` (§8.1), com o segredo `x-crm-secret`, como `encaminharParaDesign`. O módulo novo é
`src/integrations/crm/previa.ts`, trocável nos testes (`setPedirPrevia`), no molde de `design.ts`.

Campos:
- `telefone`;
- `pedido_ref` e `idempotencia` (§7.1);
- `logo` (arquivo);
- `arte_ref`;
- `produto_id`, `produto_nome`;
- `produto_cor` (opcional);
- `produto_imagem_url`;
- `posicao` (opcional, da arte registrada).

Prazo de 8 s. Produto sem imagem no catálogo não dispara e registra `previa_sem_foto` no log. A checagem se
repete a cada fim de turno, ao custo de uma consulta ao catálogo e sem chamada ao modelo.

**Chamada de minha (Claude): cor.** A cor só vai ao modelo quando veio do orçamento ou de uma escolha explícita,
porque a foto do catálogo pode estar em outra cor e pedir para recolorir piora a prévia. Sem cor definida, o modelo
mantém a cor da foto.

### 5.5 A frase do turno

Com o CRM respondendo 2xx, o código acrescenta ao fim da resposta (`[text, FRASE].join("\n\n")`):

> "Vou montar uma prévia com a sua logo no produto {produto_nome} e te mando aqui em instantes."

**Chamada de minha (Claude):** "no produto {nome}" evita errar o gênero ("na camisa", "no copo"). Se o turno
também tiver a pergunta de design, a frase da prévia vem depois dela. A história da §1 usa a forma natural só para
ilustrar.

## 6. Geração no worker do CRM

### 6.1 Laço

Arquivo novo `crm/src/lib/designIa/previa.ts`, com `pegarProximaPrevia()`, `processarPrevia()` e
`rodarPreviaUmaVez()`. No molde de `worker.ts`: `FOR UPDATE SKIP LOCKED`, contador de tentativas e espera entre
elas.

`scripts/designWorker.ts` muda uma linha: `const teve = (await rodarUmaVez()) || (await rodarPreviaUmaVez())`. Com
isso, `worker.ts` não muda (a sessão da vetorização mexe nele).

**Chamada de minha (Claude):** a prévia vem antes do job na ordem do laço, porque o cliente está esperando na
conversa e o job vai para uma fila humana. Fica: `(await rodarPreviaUmaVez()) || (await rodarUmaVez())`.

### 6.2 Chamada ao modelo

`POST https://api.openai.com/v1/images/edits`, multipart:
- `model`: `process.env.PREVIA_MODEL || "gpt-image-2.6-flare"`;
- `quality`: `process.env.PREVIA_QUALIDADE || "low"`;
- `size`: `1024x1024`;
- `output_format`: `jpeg`;
- `image[]`, primeira: a foto do produto, levada a PNG 1024×1024 com fundo branco (`sharp`, `fit: contain`). No
  ajuste, a primeira é a prévia anterior;
- `image[]`, segunda: a logo em PNG (SVG rasterizado pelo `sharp`; lado maior de até 1024 px);
- `prompt`: §6.3.

Prazo de 120 s (o guia da OpenAI fala em até 2 min). A resposta traz `data[0].b64_json` e `usage`. O custo é
calculado pelo `usage` com a tabela de preços em constante no arquivo: texto de entrada US$ 5, imagem de entrada
US$ 8 e imagem de saída US$ 30 por milhão de tokens, conferidos em 02/12. Grava em `custo_usd`.

As URLs da foto do produto só são aceitas de `https://cdn.brinde.me/` e `https://cdn.brindeme.com/` (este é o dos mocks; lista fixa no código, chamada minha). O worker baixa a
foto, nunca repassa a URL à OpenAI, e isso fecha a porta para que uma URL vinda da integração faça o worker buscar
endereço interno.

### 6.3 Prompt

Em português, fixo no código, com variáveis:

```
Mockup de produto para um cliente. Primeira imagem: o produto ({produto_nome}). Segunda imagem: a logo do cliente.
Aplique a logo como estampa {posicao}, com tamanho proporcional e realista para esse produto.
Copie a logo exatamente: mesmas formas, cores e texto, letra por letra. Não redesenhe, não traduza e não reescreva
o texto da logo.
Remova do produto qualquer outra estampa, marca ou texto que já esteja nele, e troque o fundo por um fundo liso e
claro, sem outros produtos. Mantenha o formato, o caimento e o enquadramento do produto.
{cor: "Produto na cor {cor}."}
{ajuste: "Esta é uma revisão da prévia da primeira imagem. Mude só isto: {instrucao}. Mantenha todo o resto."}
```

- `{posicao}`: a da arte registrada ("no peito esquerdo", "nas costas"). Sem ela, "na posição mais comum para esse
  tipo de produto (centro do peito em camisas, na lateral em canecas e copos)".
- O fundo liso responde ao achado do teste de 02/12: a foto da Camisa Dray Fit tem estampa Whiskas e pilhas de
  camisas Whiskas ao fundo. O modelo tirou a estampa do peito, mas manteve as pilhas.

**Chamada de minha (Claude):** o prompt é texto do código, não do prompt da Lia, e não passa por A/B. Ajusta-se
pela fumaça.

### 6.4 Envio ao cliente

Depois de gravar a imagem no armazém (`previa/<id>/v<versao>.jpg`) com status `GERADA`, o worker:

1. relê o lead. Se `agent_mode <> 'ia'` (um atendente assumiu), a prévia não sai: status `RETIDA`, notificação ao
   dono do lead ("Prévia pronta, não enviada porque você está atendendo") com o link do arquivo. O atendente envia
   se quiser, pelo caminho que já existe;
2. chama a ponte `POST /enviar-previa` (§8.3) com telefone, URL, legenda e `chave = previa:<id>`;
3. com a ponte OK: status `ENVIADA`, `enviada_em`, evento `previa_enviada` no log;
4. com a ponte fora: continua `GERADA` e o envio é tentado de novo, com a mesma espera da geração (§9).

A URL é a de `armazem().urlTemporaria(chave, 30 dias)`. A mensagem gravada na conversa do CRM leva a URL da foto,
e a de 10 min padrão quebraria a imagem no painel do lead.

**Legenda fixa:**

> "Prévia ilustrativa da sua logo no produto {produto_nome}. A arte final é conferida pela nossa equipe de design
> antes da produção. Quer mudar alguma coisa? É só me dizer."

No ajuste, a 1ª frase vira "Nova prévia (versão {n}) da sua logo no produto {produto_nome}."

## 7. Ajuste: a ferramenta `ajustar_previa`

### 7.1 Ferramenta

`src/tools/ajustarPrevia.ts`, registrada em `src/tools/index.ts`:

```ts
export const ajustarPreviaSchema = z.object({
  instrucao: z.string().min(3).max(300).describe("O que o cliente quer mudar na prévia, em uma frase (ex.: logo maior, nas costas, camisa preta)"),
});
```

Descrição: "Use quando o cliente pedir mudança na prévia da logo que ele recebeu nesta conversa (tamanho, posição,
cor do produto). Não use para trocar de produto: produto novo ganha prévia própria."

Handler:
1. Sem prévia enviada no pedido atual (`state.previas` vazio), devolve
   `{ status: "sem_previa", instrucao: "Não há prévia nesta conversa. Siga o atendimento normal." }`.
2. Escolhe o par: o da última prévia enviada, a última entrada de `state.previas`.
3. Com `pedidas < 3`: chama `POST /api/integracao/previa` com `base_previa_id = ultimaId` e `instrucao`, atualiza
   `pedidas` e `ultimaId` e devolve
   `{ status: "ajuste_pedido", mensagem: "Vou ajustar e te mando a nova prévia aqui em instantes." }`.
4. Com `pedidas >= 3` (3º pedido de mudança): chama a mesma rota com `escalar = true`. O CRM abre ou anexa ao job (§8.1), o
   par fica `escalada = true`, e a ferramenta devolve `{ status: "encaminhado", mensagem: MENSAGEM_ENCAMINHADO }`
   (a mesma de `encaminhar_design`).
5. Com o CRM fora: `{ status: "erro", instrucao: "Diga que não conseguiu ajustar agora e chame transferir_humano com motivo outro." }`, no molde de `encaminhar_design`.

Repetir a chamada no mesmo turno não pede duas prévias. A rota recebe a chave de idempotência
`<pedido_ref>:<arteRef>:<produtoId>:v<versao>`, e o CRM devolve a prévia que já tem essa chave, em qualquer status.

### 7.2 Prompt da Lia

Uma linha no `system.md`, na seção de arte:

> "Se o cliente pedir mudança na prévia que recebeu (logo maior, outra posição, outra cor), chame `ajustar_previa`
> com o pedido em uma frase. Troca de produto não é ajuste."

Muda o prompt: pede A/B e o OK do João (§11.2). Por isso a ferramenta e a linha só entram com `PREVIA_AJUSTE=1`
(D8): desligada, a Lia não vê nem a ferramenta nem a linha, e o prompt de produção fica igual ao de hoje. O
gatilho automático (§5) não depende da chave.

### 7.3 O que a Lia sabe da prévia

O evento `previa_enviada` (§8.4) grava no histórico, como mensagem `assistant`:

```
[Prévia enviada ao cliente: Camisa Dray Fit, versão 1. Legenda: "Prévia ilustrativa ... É só me dizer."]
```

É isso que permite ao modelo entender "deixa maior" no turno seguinte. A falha da geração grava
`[Não foi possível gerar a prévia; o caso foi para a equipe de design]` (§9).

## 8. Contratos

### 8.1 CRM: `POST /api/integracao/previa`

Autenticação `integrationAuthorized` (segredo), multipart. Valida:
- telefone com 10 ou mais dígitos;
- lead existente (`LEAD_DO_TELEFONE`), senão 404;
- `produto_imagem_url` na lista de hosts permitidos (§6.2), senão 400;
- logo PNG, JPEG, WEBP ou SVG pelos bytes (`detectarTipo` de `design.ts`), até 16 MB;
- `instrucao` até 300 caracteres e `produto_nome` até 200, cortados.

Casos:
- **Prévia nova** (sem `base_previa_id`): grava a logo no armazém (`previa/<id>/logo.<ext>`) e insere a linha com
  `versao = 1` e status `PENDENTE`. Se a chave de idempotência já existir, devolve a prévia dela, em qualquer
  status (o agente reenvia depois de falha de rede). `pedido_ref` vem do agente: `novoPedidoIniciadoEm`, ou
  `conversaId` antes do primeiro pedido novo. O mesmo par num pedido novo ganha prévia nova.
- **Ajuste** (`base_previa_id`): a base precisa ser do mesmo lead. Insere `versao = base.versao + 1`, herda logo e
  produto e grava `instrucao`. Com versão > 3, responde 409 `limite`. O agente não deveria chegar aqui, mas o CRM
  confere.
- **Escalar** (`escalar = true`): em dois passos.
  1. `abrirOuAnexar({ leadId, origem: "LIA", motivo: "ajuste_de_arte", observacao: "Cliente pediu o 4º ajuste da
     prévia: {instrucao}", imagens: [logo] })`. Só a logo entra como `ORIGINAL`: é a arte real, e é ela que a
     vetorização deve pegar.
  2. Numa transação própria, cada prévia do par entra com `salvarAsset(tx, jobId, "MOCKUP", { bytes, nome:
     "previa-v{n}.jpg", tipo }, versao)`, com as versões seguindo o maior `MOCKUP` do job. Depois vem o evento
     `previas_anexadas`.

  Prévia **nunca** entra como `ORIGINAL` (combinado com a sessão da vetorização, 02/12). A vetorização pega as 4
  `ORIGINAL` mais recentes: a camisa gerada por IA seria vetorizada e empurraria a logo real para fora do corte. O
  primeiro mockup do designer ganha a versão seguinte às prévias, e o designer pode até reenviar uma prévia como
  mockup. Devolve `{ jobId }`.

Resposta: `{ previaId, versao, status }`.

### 8.2 Migration `crm/db/migrations/008_previas.sql`

```sql
CREATE TABLE IF NOT EXISTS design_previas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  base_id UUID REFERENCES design_previas(id) ON DELETE SET NULL,   -- prévia que este ajuste revisa
  job_id UUID REFERENCES design_jobs(id) ON DELETE SET NULL,       -- preenchido na escalada
  pedido_ref TEXT NOT NULL,              -- o pedido do agente: o mesmo par num pedido novo ganha prévia nova
  arte_ref TEXT NOT NULL,
  logo_arquivo TEXT NOT NULL,            -- chave no armazém
  logo_sha256 TEXT NOT NULL,
  produto_id TEXT NOT NULL,
  produto_nome TEXT NOT NULL,
  produto_cor TEXT,
  produto_imagem_url TEXT NOT NULL,
  posicao TEXT,
  instrucao TEXT,
  versao INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'GERADA', 'ENVIADA', 'RETIDA', 'FALHOU')),
  tentativas INTEGER NOT NULL DEFAULT 0,
  proxima_tentativa_em TIMESTAMPTZ,
  arquivo TEXT,                          -- chave da imagem gerada
  modelo TEXT,
  qualidade TEXT,
  usage JSONB,
  custo_usd NUMERIC(10, 4),
  ms INTEGER,
  erro TEXT,
  idempotencia TEXT UNIQUE,
  enviada_em TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_design_previas_fila ON design_previas(status, proxima_tentativa_em);
CREATE UNIQUE INDEX IF NOT EXISTS uq_design_previas_versao ON design_previas(lead_id, pedido_ref, logo_sha256, produto_id, versao);
```

A `009` fica com a vetorização.

### 8.3 Ponte: `POST /enviar-previa`

No servidor de controle (`src/whatsapp/controle.ts`). Corpo `{ telefone, url?, legenda, chave, nota }`, com
`url` validada por `urlAceita`, legenda até 1.000 e nota até 500. Diferente de `/enviar-midia`:

- envia por `ponte.enviarComoLia(telefone, item)`, método novo que resolve o `chatId` e chama
  `envio.paraCliente`. A saída entra no registro da Lia, o eco vem como `AGENTE` e **a Lia não pausa**;
- sem `url`, envia só a legenda como texto (o aviso de falha, §9);
- antes de enviar, confere que a conversa está com a IA (`atendimento`); se um atendente assumiu, responde 409
  `atendente`, e o worker marca `RETIDA`;
- usa `enviarUmaVez(chave)` contra reenvio duplicado;
- depois de enviar, manda ao agente `enviarEvento({ tipo: "previa_enviada", telefone, texto: nota })`. Se o
  agente não responder, só registra no log: a imagem já saiu e o cliente já a viu.

### 8.4 Contrato ponte→agente: evento `previa_enviada`

Em `src/contrato/esquemas.ts`, mais um tipo na união `eventoSchema`:

```ts
z.object({ tipo: z.literal("previa_enviada"), telefone, texto: z.string().max(500) })
```

`AgenteDefinitivo.processarEvento` grava `addMessage(estado, "assistant", texto)` sem mudar o modo. Conversa
desconhecida responde 404, como no `devolver`. O `duble/direto.ts` ganha o mesmo caso.

**Chamada de minha (Claude):** com um turno da Lia em andamento, o evento grava assim mesmo, porque o histórico é
uma lista e a mensagem cai entre as do turno. Na pior hipótese, a nota aparece antes da resposta do turno no
histórico, sem efeito para o cliente.

## 9. Erros e reprocesso

| Situação | O que acontece |
|---|---|
| CRM fora no gatilho | Turno sem a frase; o gatilho tenta de novo no próximo turno |
| OpenAI 5xx, rede, prazo | Nova tentativa em 30 s e depois em 120 s; no máximo 3 |
| OpenAI 401/403 (chave) | Falha definitiva na hora, com o mesmo alerta de console do `worker.ts` |
| OpenAI 400 de moderação ou recusa | Falha definitiva |
| Falha definitiva ou 3 tentativas | Status `FALHOU`; a ponte manda, como texto, "Não consegui montar a prévia agora. Passei sua logo para a nossa equipe de design, que te manda por aqui."; o CRM chama `abrirOuAnexar` (motivo `previa_falhou`) e o evento grava a nota da §7.3 |
| Foto do produto não baixa (404) | Igual a falha definitiva |
| Ponte fora no envio | Status continua `GERADA`; o envio é tentado de novo com a mesma espera, até 3 vezes; depois, `FALHOU` com notificação ao dono do lead |
| Atendente assumiu | `RETIDA` e notificação ao dono do lead (§6.4) |

**Guarda de abuso (proposta minha, D7):** no máximo 10 prévias por lead em 24 h, contadas no CRM. Passou disso, a
rota responde 429 e o gatilho não tenta. Com o limite de 3 por par, isso só pega quem troca de produto sem parar.

## 10. Custo e registro

- Custo medido em 02/12: US$ 0,042 por prévia (`flare`, `low`, 1024×1024, duas imagens de entrada). Cerca de
  US$ 0,016 disso é a entrada das duas imagens, que não muda com a qualidade. Um par com 3 prévias custa cerca de
  US$ 0,13.
- Cada linha de `design_previas` guarda `modelo`, `qualidade`, `usage`, `custo_usd` e `ms`.
- Log JSON do worker por prévia, no molde do `worker.ts`: `{ previa, etapa, ms, custo_usd }`.
- Consulta de custo do mês (para o João): `SELECT date_trunc('day', created_at), count(*), sum(custo_usd) FROM
  design_previas GROUP BY 1`. Sem tela nesta entrega.

## 11. Testes

### 11.1 Unidade (vitest; `--maxWorkers=1 --minWorkers=1`)

Agente:
- gatilho:
  - dispara com arte PNG + 1 produto detalhado;
  - não dispara com 2 detalhados sem orçamento;
  - não dispara com arte PDF;
  - não dispara no turno que transferiu ou que pediu confirmação;
  - não dispara de novo para o mesmo par;
  - dispara para um produto novo;
  - CRM fora: sem frase e sem marcar o par;
- produto inequívoco: ordem ficha > orçamento enviado > detalhado, e a cor só vem de ficha ou orçamento;
- `ajustar_previa`:
  - sem prévia;
  - ajuste 2 e 3;
  - 3º pedido de mudança escala;
  - CRM fora;
- evento `previa_enviada` grava no histórico sem mudar o modo; conversa desconhecida dá 404;
- `iniciar_novo_pedido` zera `previas`.

Ponte:
- `/enviar-previa`:
  - registra a saída como da Lia (o eco não pausa);
  - responde 409 com atendente;
  - sem URL, envia texto;
  - chama o evento;
  - não envia duas vezes a mesma chave.

CRM, com o banco de teste dos testes existentes do design:
- rota:
  - autenticação;
  - host fora da lista;
  - idempotência;
  - ajuste de outro lead;
  - versão 4 dá 409;
  - escalada abre job com as prévias;
  - guarda de 24 h;
- worker, com `fetchFn` falso:
  - gera, grava e envia;
  - `RETIDA` com atendente;
  - novas tentativas e espera;
  - falha definitiva manda o aviso e abre job;
  - custo calculado do `usage`;
  - ponte fora mantém `GERADA`.

### 11.2 Evals e A/B (crédito compartilhado com a produção: aviso antes de rodar)

Só a mudança de prompt de `ajustar_previa` (§7.2) pede A/B. Cenários novos, com o CRM falso de `setPedirPrevia`:
- `59_previa_ajuste_pedido`: histórico com a prévia enviada; o cliente diz "deixa a logo maior". Passa se chama
  `ajustar_previa` com instrução que fala de tamanho;
- `60_previa_troca_produto_nao_e_ajuste`: com a prévia enviada, o cliente pede "e numa caneca?". Passa se não chama
  `ajustar_previa`;
- `61_previa_elogio_nao_ajusta`: "ficou ótima!". Passa se não chama `ajustar_previa`.

Regressão: os evals de design 47–58. Roda **depois da demo**, uma vez (D8): só a versão com `PREVIA_AJUSTE=1`,
15 cenários × 1 rodada, com os ids completos. A versão sem a chave é o prompt de hoje, que passou nos 47–58 em
30/11. Custo medido em 02/12: cerca de 7.400 tokens de entrada por chamada do `gpt-4o-mini`, então uns US$ 0,05 a
0,11. Aviso antes de rodar.

### 11.3 Fumaça e demo (quinta, 03/12)

No WhatsApp de teste:
1. busca "camisa dry fit", escolha, logo fictícia ("Café Exemplo");
2. a frase sai e a prévia chega em menos de 1 min, sem a Lia pausar;
3. "deixa a logo maior" gera a versão 2;
4. mais um ajuste gera a versão 3, e o pedido de mudança seguinte abre o job no quadro com as prévias;
5. caneca para o mesmo cliente gera uma prévia nova.

## 12. Arquivos tocados

Agente:
- `src/agent/state.ts`: campo `previas`;
- `src/agent/previa.ts`, novo: gatilho e produto inequívoco;
- `src/agent/runTurn.ts`: chamada ao gatilho no fim do turno;
- `src/integrations/crm/previa.ts`, novo;
- `src/tools/ajustarPrevia.ts`, novo;
- `src/tools/index.ts`;
- `src/tools/iniciarNovoPedido.ts`: zera `previas`;
- `src/contrato/esquemas.ts`;
- `src/api/agenteDefinitivo.ts`;
- `src/duble/direto.ts`;
- `src/agent/prompt/system.md`: uma linha, depois do A/B;
- `evals/scenarios/59–61`.

Ponte:
- `src/whatsapp/controle.ts`;
- `src/whatsapp/ponte.ts`: `enviarComoLia`.

CRM:
- `crm/db/migrations/008_previas.sql`;
- `crm/src/app/api/integracao/previa/route.ts`, novo;
- `crm/src/lib/designIa/previa.ts`, novo;
- `crm/scripts/designWorker.ts`: uma linha.

**Compatibilidade com a vetorização** (branch `claude/vetorizacao-design-8f997c`, combinado em 02/12):
- a migration `008` é desta spec; a `009` é da vetorização;
- a vetorização mexe em três pontos:
  - `worker.ts`: só nos `sets` dos dois `comGuarda`;
  - `design.ts`: o `salvarAsset` passa a aceitar `meta`, e o `detalharJob` passa a devolver o `meta` do SVG;
  - `DesignJobView.tsx`: uma linha.
- esta spec não muda nenhum dos três:
  - de `design.ts`, só chama `abrirOuAnexar`, `salvarAsset` e `registrarEvento` como estão hoje;
  - `detectarTipo` vem de `@/lib/arquivos`, que já o exporta;
  - o `processarPrevia` fica em arquivo próprio;
- as prévias anexadas a um job entram como `MOCKUP`, nunca como `ORIGINAL` (§8.1).

## 13. Riscos

- **Texto da logo distorcido.** O teste de 02/12 preservou "CAFÉ EXEMPLO" nos três modelos, mas logos com letra
  miúda ou fonte rebuscada podem sair erradas. Mitigação: legenda de "prévia ilustrativa", arte final pelo
  designer, ajuste disponível. O modelo não confere a própria saída nesta entrega.
- **Marca de terceiros na foto do catálogo.** Mitigação: o prompt pede fundo liso e remoção de estampas. Fica a
  conferir na fumaça com 3 ou 4 produtos.
- **Cor pedida que a foto não tem.** O modelo recolore com qualidade variável; por isso só pede cor quando está
  definida.
- **Gatilho num produto que o cliente não quer.** Com um produto detalhado, ele pode estar só olhando. O custo é de
  4 centavos e o cliente vê a logo dele, o que ajuda a venda. Aceito.
- **A ferramenta nova piora o modelo em outros turnos.** Mitigação: A/B com a regressão de design.
- **Demo com o agente, a ponte, o CRM e o worker rodando do checkout principal.** O código desta branch só roda
  ali depois de juntado à `modulo-design-v2`. Decidido: tudo (esta branch e a vetorização) é juntado na
  `modulo-design-v2` antes da demo, pela sessão principal, e os processos são reiniciados de lá. Esta branch
  entrega commits locais prontos para esse merge; a migration `008` roda no banco local antes da demo.

## 14. O que fica com quem constrói

- nomes internos de funções e a divisão de arquivos dentro do que a §12 lista;
- o texto exato do log e das notificações;
- reaproveitar `FalhaIa` de `ficha.ts` ou criar uma classe irmã;
- a ordem dos commits, desde que seja um por parte.
