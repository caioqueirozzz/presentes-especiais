import { z } from "zod";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { discutirProduto, marcaUltimaMensagemCliente, mensagensDoPedido, type ConversationState } from "../agent/state.js";
import type { IndiceCatalogo, ProductIndexStore } from "../catalogo/indice.js";
import { FileOccasionTagStore, rotuloDaOcasiao, type OccasionTagStore } from "../catalogo/ocasioes.js";
import { recomendar, type Ajuste, type Recomendacao } from "../catalogo/recomendar.js";
import type { MotivoInelegivel } from "../catalogo/oferta.js";
import { cotou, guardarCotacoes, type Cotacao } from "../catalogo/cotacao.js";
import { corDaConsulta } from "../catalogo/cores.js";
import { linkDaCategoria } from "../catalogo/site.js";
import { montarCartao, palavrasDoModelo, type ApresentacaoDaBusca } from "./cartao.js";
import { arredondar } from "../integrations/brindeme/mappers.js";
import { MotorSemantico } from "../catalogo/semantica.js";
import { canonizarTipo } from "../catalogo/tipos.js";
import { tokenizar } from "../busca/texto.js";
import { iniciarNovoPedidoHandler } from "./iniciarNovoPedido.js";

export const buscarProdutosSchema = z.object({
  consulta: z
    .string()
    .describe("O que o cliente procura, em palavras-chave (produto, material, uso). Ex: 'caneca', 'algo para professores'"),
  tipo_produto: z
    .string()
    .optional()
    .describe(
      "O objeto que o cliente nomeou, no singular e sem o complemento: 'cadeira de praia' → cadeira, 'camisa polo' → camisa, 'caneca de porcelana' → caneca, 'boné trucker' → boné. Preencha sempre que ele nomear um objeto; omita só se não nomeou (ex.: 'algo para professores')."
    ),
  quantidade: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Quantidade desejada. Sem ela o preço é só 'a partir de'. Omita se o cliente não disse um número. Nunca use 1 por padrão."
    ),
  preco_max_unitario: z.number().positive().optional().describe("Preço máximo por unidade, em reais"),
  orcamento_total: z
    .number()
    .positive()
    .optional()
    .describe("Valor total que o cliente quer gastar, em reais. Exige quantidade"),
  ocasiao: z.string().optional().describe("Ocasião do brinde (ex: natal, dia das mães, onboarding, corporativo)"),
  cor: z
    .string()
    .optional()
    .describe("Cor que o cliente pediu ('guarda-chuva preto' → preto): só vêm produtos nessa cor. Preencha sempre que ele citar uma; omita se não citou"),
  mais_opcoes: z
    .boolean()
    .optional()
    .describe("true quando ele não gostou das opções mostradas ou pediu para ver mais: repita a mesma busca com este campo e vêm outros produtos"),
});

export type BuscarProdutosInput = z.infer<typeof buscarProdutosSchema>;

/** Injetáveis para teste; em produção lêem o índice sincronizado e a tabela da loja. */
let indexPadrao: ProductIndexStore | null = null;
/** O índice em uso: carregado uma vez e trocado só por `recarregarIndice`, nunca lido a cada pergunta. */
let indiceCarregado: IndiceCatalogo | null = null;
let tagsPadrao: OccasionTagStore | null = null;
let semanticaPadrao: MotorSemantico | null = null;

export function setProductIndexStore(store: ProductIndexStore | null): void {
  indexPadrao = store;
  indiceCarregado = null;
}
/** Relê o catálogo do store e passa a buscar nele. A partida e o sync chamam; a busca não. */
export async function recarregarIndice(): Promise<IndiceCatalogo> {
  if (!indexPadrao) throw new Error("store do catálogo não ligado: chame ligarStores(banco) na partida");
  indiceCarregado = await indexPadrao.carregar();
  return indiceCarregado;
}
export function setOccasionTagStore(store: OccasionTagStore | null): void {
  tagsPadrao = store;
}
/** `null` desliga a busca semântica e devolve o BM25 (usado pelos testes e pelo modo de reserva). */
export function setMotorSemantico(motor: MotorSemantico | null): void {
  semanticaPadrao = motor;
}
async function getIndice(): Promise<IndiceCatalogo> {
  if (indiceCarregado) return indiceCarregado;
  return recarregarIndice();
}
/**
 * Algum produto do catálogo traz todas as palavras do modelo no nome, nas cores ou na descrição. A IA só vê até 3 produtos:
 * sem isto, "não encontrei caneta azul entre as opções" viraria "não temos" com centenas no catálogo.
 */
export async function catalogoTemModelo(modelo: string): Promise<boolean> {
  const palavras = palavrasDoModelo(modelo);
  return (await getIndice()).produtos.some((p) => {
    const doProduto = new Set(palavrasDoModelo([p.nome, ...p.subprodutos.map((s) => s.cor), p.descricao].join(" ")));
    return palavras.every((x) => doProduto.has(x));
  });
}
function getTags(): OccasionTagStore {
  if (!tagsPadrao) tagsPadrao = new FileOccasionTagStore();
  return tagsPadrao;
}

/** Sem motor ligado (`ligarSemantica`), a busca segue lexical (BM25). */
function getSemantica(): MotorSemantico | undefined {
  return semanticaPadrao ?? undefined;
}

export const OBSERVACAO_PRECOS =
  "Preço do site por quantidade.";

const ROTULO_MOTIVO: Record<MotivoInelegivel, string> = {
  abaixo_do_minimo: "com pedido mínimo acima da quantidade pedida",
  estoque_insuficiente: "sem estoque suficiente em uma única cor para essa quantidade",
  sem_estoque: "sem estoque",
  sem_faixa_de_preco: "sem faixa de preço para essa quantidade",
  acima_do_orcamento: "acima do valor informado",
};

const INSTRUCAO_CARTOES =
  'Os cartões (foto, nome, cores, preço e condição para mais unidades) já vão ao cliente antes da sua mensagem. Não copie nem redigite o cartão (nome, cores, preço por unidade, condição, foto). total_se_o_cliente_perguntar: não cite; diga só se ele perguntar o total. Se o cliente já escolheu uma destas opções (pelo nome, pela posição ou por um detalhe que só ela tem), a cor, PF ou PJ e o nome, chame preparar_orcamento agora com o subproduto_id dessa cor (o e-mail pode faltar); faltando algo, peça, nunca invente. Senão, apresente em uma frase e pergunte qual agrada. Cartão com "Valor a confirmar com a equipe": se o cliente quiser fechar esse produto, transfira com transferir_humano.';

/** Sem quantidade a regra roda no pedido mínimo: "essa quantidade" seria uma que o cliente não disse (04/12). */
const ROTULO_NO_MINIMO: Partial<Record<MotivoInelegivel, string>> = {
  estoque_insuficiente: "sem estoque suficiente em uma única cor para o pedido mínimo",
  sem_faixa_de_preco: "sem faixa de preço para o pedido mínimo",
};

function explicar(eliminadosPor: Partial<Record<MotivoInelegivel, number>>, comQuantidade: boolean): string {
  const partes = (Object.keys(ROTULO_MOTIVO) as MotivoInelegivel[])
    .filter((m) => (eliminadosPor[m] ?? 0) > 0)
    .map((m) => `${eliminadosPor[m]} ${(comQuantidade ? undefined : ROTULO_NO_MINIMO[m]) ?? ROTULO_MOTIVO[m]}`);
  return partes.length ? partes.join("; ") : "Nenhum produto atende aos critérios.";
}

function soEstoque(eliminadosPor: Partial<Record<MotivoInelegivel, number>>): boolean {
  const motivos = Object.keys(eliminadosPor);
  return motivos.length > 0 && motivos.every((m) => m === "sem_estoque" || m === "estoque_insuficiente");
}

/** "brinde", "presente", "produto": não dizem o tipo de nada, todo produto da loja é um (04/12: virou "não trabalhamos com brinde"). */
const soGenericas = (texto: string) => tokenizar(texto, { semGenericasDeProduto: true }).length === 0;

/** Passado isto o estoque pode ter mudado, e a mesma busca roda de novo. */
const VALIDADE_SEM_ESTOQUE_MS = 60 * 60 * 1000;

function semEstoqueRecente(state: ConversationState): ConversationState["buscaSemEstoque"] {
  const b = state.buscaSemEstoque;
  return b && Date.now() - Date.parse(b.em) < VALIDADE_SEM_ESTOQUE_MS ? b : undefined;
}

/** A mesma busca que acabou de falhar por estoque: o mesmo tipo ou, sem tipo, a mesma consulta, na mesma quantidade. */
function repeteSemEstoque(state: ConversationState, input: BuscarProdutosInput): boolean {
  const antes = semEstoqueRecente(state);
  if (!antes || antes.quantidade !== input.quantidade) return false;
  if (antes.cor !== corDoPedido(input)) return false;
  const tipo = canonizarTipo(input.tipo_produto ?? "");
  if (tipo) return tipo === antes.tipo;
  const consulta = canonizarTipo(input.consulta);
  return consulta === antes.consulta || consulta === antes.tipo;
}

const corDoPedido = (input: BuscarProdutosInput): string | undefined => input.cor?.trim().toLowerCase() || corDaConsulta(input.consulta);

/** "não gostei", "tem outras opções?", "mostra o resto": vale mesmo quando o modelo esquece mais_opcoes. */
const PEDE_MAIS =
  /\bn[ãa]o\s+(?:gostei|curti|me\s+agradou|me\s+agradaram)|\b(?:outr[ao]s|mais)\s+(?:algum\w*\s+)?(?:op[çc][õo]es|op[çc][ãa]o|modelos?|sugest[õo]es)|\b(?:mostra|mostre|manda|mande|ver|vejo)\s+(?:[ao]\s+resto|(?:[ao]s\s+)?outr[ao]s|mais)\b(?!\s+\d)|\btem\s+(?:mais|outr[ao]s)\s*\??\s*$/i;

function pedeMais(state: ConversationState, input: BuscarProdutosInput): boolean {
  if (input.mais_opcoes) return true;
  const ultima = mensagensDoPedido(state).filter((m) => m.role === "user").at(-1);
  return ultima !== undefined && PEDE_MAIS.test(ultima.content);
}

/** O que o cliente lê em "Temos 62 opções de …": o nome do produto, sem a cor, que vai à parte. */
function rotuloDaBusca(input: BuscarProdutosInput, comComplemento: boolean): string | undefined {
  const tipo = input.tipo_produto?.trim().toLowerCase();
  if (!comComplemento && tipo) return tipo;
  let consulta = input.consulta.toLowerCase();
  for (const cor of [input.cor?.toLowerCase(), corDaConsulta(consulta)]) if (cor) consulta = consulta.replace(cor, " ");
  return consulta.replace(/\b\d+\b/g, " ").replace(/\s+/g, " ").trim() || tipo;
}

const COMO_BUSCAR_OUTRAS =
  'chame buscar_produtos sem tipo_produto, com a consulta pelo uso ou pela ocasião (sem nenhum dos dois, "brindes")';

/**
 * Põe os produtos de `ajustes_sugeridos` no estado da conversa, do mesmo jeito
 * que os produtos com cartão. Sem isso o cliente dizia "quero 200 dessa" sobre
 * um produto que só apareceu como ajuste, e o modelo, sem achar o id, buscava
 * de novo e trazia outra coisa (dogfooding de 09/11, §3.2).
 */
function registrarAjustes(state: ConversationState, ajustes: Ajuste[]): void {
  if (ajustes.length === 0) return;
  const vistos = new Set<string>();
  const opcoes: ConversationState["ultimasOpcoes"] = [];
  for (const a of ajustes) {
    if (vistos.has(a.produto_id)) continue;
    vistos.add(a.produto_id);
    discutirProduto(state, a.produto_id, a.nome);
    if (a.subproduto_id) state.subprodutoParaProduto[a.subproduto_id] = a.produto_id;
    opcoes.push({
      id: a.produto_id,
      nome: a.nome,
      cores: a.subproduto_id ? [{ subproduto_id: a.subproduto_id, cor: a.cor ?? "" }] : [],
    });
  }
  state.ultimasOpcoes = opcoes;
}

function guardarNecessidade(state: ConversationState, input: BuscarProdutosInput): void {
  const n = state.necessidade;
  if (input.ocasiao) n.ocasiao = input.ocasiao;
  if (input.quantidade) n.quantidade = input.quantidade;
  if (input.preco_max_unitario) n.precoMaxUnitario = input.preco_max_unitario;
  if (input.orcamento_total) n.orcamentoTotal = input.orcamento_total;
}

function formatar(r: Recomendacao, input: BuscarProdutosInput, state: ConversationState, corAusente?: ApresentacaoDaBusca["cor_ausente"]): unknown {
  switch (r.tipo) {
    case "sem_mais":
      return {
        resultado: "sem_mais_opcoes",
        ja_vistas: r.vistos,
        link_do_site: linkDaCategoria(r.categoria).link,
        instrucao_ao_agente:
          "O cliente já viu todas as opções que atendem ao pedido. Diga isso em uma frase, mande o link_do_site e pergunte se ele quer outra cor, outro valor ou outro tipo de produto. Não reapresente as mesmas como se fossem novas.",
      };

    case "nenhum_na_cor":
      return {
        resultado: "nenhum_produto_encontrado",
        motivo: "cor_inexistente",
        razao: `Nenhum produto do que ele pediu tem a cor "${corDoPedido(input)}".`,
        ajustes_sugeridos: [] as Ajuste[],
        instrucao_ao_agente: "Diga que não temos esse produto nessa cor e pergunte se ele quer ver em outra cor.",
      };

    case "indice_vazio":
      return {
        erro: {
          falha_api: true as const,
          erro: "indice_indisponivel",
          tentar_novamente: false,
          transferir_imediato: true,
          alerta: true,
          detalhes: "O índice de catálogo está vazio. Rode: npm run sync:catalogo",
        },
      };

    case "falha_api":
      return { erro: r.erro };

    // O cliente nomeou um tipo e o catálogo não tem nenhum produto dele. Sem cartões
    // e sem vizinho de outro tipo: mostrar um foi o erro que o dogfooding pegou, e sem
    // cartão a frase fixa do turno não entra (runTurn), então o modelo pode explicar.
    case "nenhum_do_tipo":
      return {
        resultado: "nenhum_do_tipo",
        tipo_pedido: r.tipoPedido,
        razao: `O catálogo não tem nenhum produto do tipo "${r.tipoPedido}".`,
        ajustes_sugeridos: [] as Ajuste[],
        instrucao_ao_agente:
          "Diga em UMA frase que a loja não trabalha com esse tipo de produto e ofereça falar com um atendente (transferir_humano com motivo outro, se ele aceitar). Não sugira produto de outro tipo, não invente substituto e não chame buscar_produtos de novo com as mesmas palavras.",
      };

    case "nenhum": {
      if (r.motivo === "sem_correspondencia") {
        return {
          resultado: "nenhum_produto_encontrado",
          motivo: "sem_correspondencia",
          razao: `Nenhum produto do catálogo corresponde a "${input.consulta}".`,
          ajustes_sugeridos: [] as Ajuste[],
          instrucao_ao_agente:
            "Diga que não encontrou e peça outras palavras ou o uso do brinde. Não sugira produto que não veio de uma ferramenta.",
        };
      }
      // O produto do ajuste entra no estado como se tivesse sido mostrado: o "quero 200
      // dessa" do dogfooding só achava produto em ultimasOpcoes, e o id do ajuste não
      // estava lá — o modelo buscava de novo e trazia outro produto (#dogfooding 3.2).
      registrarAjustes(state, r.ajustes);
      return {
        resultado: "nenhum_produto_encontrado",
        motivo: "regras_nao_fecham",
        razao: explicar(r.eliminadosPor, input.quantidade !== undefined),
        candidatos_relevantes: r.candidatosRelevantes,
        ajustes_sugeridos: r.ajustes,
        instrucao_ao_agente: soEstoque(r.eliminadosPor)
          ? `Diga que não tem no estoque${input.quantidade !== undefined ? " para essa quantidade" : " (sem falar em quantidade: o cliente não disse nenhuma)"}. Ofereça o ajuste de ajustes_sugeridos, se houver, e o atendimento humano para confirmar a disponibilidade (transferir_humano com motivo outro se ele aceitar). Não cite produto que não esteja em ajustes_sugeridos. Se o cliente aceitar ver outras opções, ${COMO_BUSCAR_OUTRAS}; não repita esta busca.`
          : "Explique ao cliente, em uma frase, o que não fechou (quantidade, estoque ou valor). Se o cliente pediu um modelo específico (ex.: camisa polo) e o produto do ajuste é outro modelo, diga primeiro que não temos esse modelo e ofereça o do ajuste como alternativa. Se houver ajustes_sugeridos, ofereça o mais próximo e, se ele aceitar, chame buscar_produtos de novo com os novos números. Ajuste valor_com_equipe: o produto atende a quantidade, mas o valor para ela a equipe confirma; se o cliente quiser esse produto, transfira (transferir_humano com motivo outro). Não cite produto que não esteja em ajustes_sugeridos.",
      };
    }

    case "encontrados": {
      for (const { produto } of r.itens) {
        for (const sub of produto.subprodutos) state.subprodutoParaProduto[sub.id] = produto.id;
        discutirProduto(state, produto.id, produto.nome);
      }
      // Com as cores: o turno seguinte ("aceito", "pode ser essa") precisa do subproduto_id, não do id do produto (#28).
      state.ultimasOpcoesApos = marcaUltimaMensagemCliente(state);
      state.escolhaRecusada = undefined; // a recusa valia para a lista anterior
      state.escolhidosSemFicha = undefined;
      state.ultimasOpcoes = r.itens.map(({ produto, oferta, outrasCores }) => ({
        id: produto.id,
        nome: produto.nome,
        cores: [...oferta.cores, ...(outrasCores ?? [])].map((c) => ({ subproduto_id: c.subproduto_id, cor: c.cor })),
        ...(corDoPedido(input) && oferta.cores.length === 1 ? { corPedida: oferta.cores[0].cor } : {}),
      }));
      state.produtosMostrados = [...new Set([...(state.produtosMostrados ?? []), ...r.itens.map((i) => i.produto.id)])];
      const cor = corDoPedido(input);
      // Sem tipo_produto a busca pode ter deduzido o tipo pela consulta: o número seria do tipo, e o nome na frase, da consulta
      const totalDoPedido = input.tipo_produto ? r.total : null;
      const informada = r.quantidadeInformada;
      guardarCotacoes(state, r.itens.flatMap((i) => i.cotacoes));
      for (const { outrasCores, produto } of r.itens) for (const c of outrasCores ?? []) state.subprodutoParaProduto[c.subproduto_id] = produto.id;
      const apresentacao: ApresentacaoDaBusca = {
        rotulo: totalDoPedido !== null ? rotuloDaBusca(input, r.totalDoComplemento) : input.tipo_produto?.trim().toLowerCase(),
        ...(cor ? { cor } : {}),
        ...(informada ? { quantidade: input.quantidade } : {}),
        ...(totalDoPedido !== null ? { total: totalDoPedido } : {}),
        tem_mais: r.temMais,
        repeticao: r.repeticao,
        ...(corAusente ? { cor_ausente: corAusente } : {}),
        ...linkDaCategoria(r.categoria),
      };
      const cartoes = r.itens.map(({ produto: p, oferta, cotacoes, fotoDaCor }) =>
        montarCartao({
          produto_id: p.id,
          nome: p.nome,
          imagem_url: fotoDaCor === undefined ? p.imagem_url : fotoDaCor,
          ...(fotoDaCor === null && cor ? { cor_sem_foto: cor } : {}),
          quantidade: oferta.quantidade,
          no_minimo: !informada,
          cotadas: oferta.cores.slice(0, cotacoes.length).map((c, i) => ({ cor: c.cor, cotacao: cotacoes[i] })),
          outras: oferta.cores.slice(cotacoes.length).map((c) => c.cor),
        })
      );
      return {
        resultado: "produtos_encontrados",
        total: r.itens.length,
        ...(totalDoPedido !== null ? { total_no_catalogo: totalDoPedido } : {}),
        quantidade_considerada: r.quantidadeConsiderada,
        ...(input.ocasiao || r.ocasioes.length
          ? { ocasioes_consideradas: r.ocasioes.map(rotuloDaOcasiao) }
          : {}),
        ...(r.naoVerificados > 0 ? { produtos_nao_verificados: r.naoVerificados } : {}),
        observacao_precos: OBSERVACAO_PRECOS,
        ...(informada
          ? {}
          : {
              aviso:
                "O cliente não informou a quantidade. Os cartões já saíram com o preço do PEDIDO MÍNIMO de cada produto, que muda por faixa: não cite nem recalcule valor nenhum. Apresente as opções e pergunte quantas unidades ele quer; depois chame buscar_produtos de novo com a quantidade.",
            }),
        ...(corAusente ? { aviso_cor: `Nenhum produto atende na cor "${cor}": estes são de outras cores.` } : {}),
        produtos: r.itens.map(({ produto: p, oferta, ocasiaoConfere, cotacoes, outrasCores }) => {
          const exatos = cotacoes.filter((c): c is Cotacao => cotou(c) && c.centavos > 0).map((c) => c.centavos);
          const menor = exatos.length ? Math.min(...exatos) : null;
          // Cores cotadas com preços diferentes: o total é o da mais barata, e o modelo precisa dizer qual é.
          const corDoTotal = exatos.some((e) => e !== menor)
            ? oferta.cores.find((_, i) => { const c = cotacoes[i]; return cotou(c) && c.centavos === menor; })?.cor
            : undefined;
          return {
            id: p.id,
            nome: p.nome,
            min_quantity: p.quantidade_minima,
            ...(informada
              ? {
                  preco_unitario_na_quantidade: menor === null ? null : menor / 100,
                  total_estimado: menor === null ? null : arredondar((menor * oferta.quantidade) / 100),
                  ...(corDoTotal ? { cor_do_total: corDoTotal } : {}),
                }
              : {
                  // Sem total: o cliente ainda não disse quantas unidades quer, e um total
                  // no mínimo pareceria o valor do pedido dele.
                  preco_unitario_no_pedido_minimo: menor === null ? null : menor / 100,
                }),
            // Produto sem variação de cor vem com color "" da API.
            cores_disponiveis: oferta.cores.map((c) => c.cor).filter(Boolean),
            ...(outrasCores?.length ? { outras_cores: outrasCores.map((c) => c.cor).filter(Boolean) } : {}),
            // O id da cor vai junto: sem ele, o modelo mandava o id do produto ao preparar_orcamento.
            subprodutos: oferta.cores.map((c) => (c.cor ? { subproduto_id: c.subproduto_id, cor: c.cor } : { subproduto_id: c.subproduto_id })),
            ...(r.ocasioes.length ? { indicado_para_a_ocasiao: ocasiaoConfere } : {}),
          };
        }),
        cartoes,
        apresentacao,
        instrucao_ao_agente: INSTRUCAO_CARTOES,
      };
    }
  }
}

/**
 * A quantidade tem de ter vindo do cliente: o modelo preenchia o campo mesmo sem número (SP-16 de 01/12, "pra 15/12"
 * virou 10, 15 ou 100; o prompt não resolveu no replay). Vale o número solto numas mensagens do pedido, fora de data,
 * ou a já apurada. A de um pedido anterior não vale: "umas canecas" virava a quantidade do último (SP-30 de 03/12);
 * "igual ao último" vai por detalhar_produto. Sem mensagem do cliente no estado (chamada direta), não confere.
 */
function quantidadeDoCliente(state: ConversationState, quantidade: number): boolean {
  const doCliente = mensagensDoPedido(state).filter((m) => m.role === "user");
  if (doCliente.length === 0) return true;
  if (state.necessidade.quantidade === quantidade) return true;
  const solto = new RegExp(`(?<![\\d/.,])${quantidade}(?![\\d/])`);
  return doCliente.some((m) => solto.test(m.content.replace(/(\d)\.(?=\d{3}\b)/g, "$1")));
}

/**
 * "Miniatura" sozinha não diz o objeto, e no catálogo "miniatura de empilhadeira" e "miniatura de carro" são tipos diferentes
 * (rotulador). Com o complemento cortado, a empilhadeira sem estoque virava Fusca (evals 44 a 46, 15/12): volta da consulta.
 */
export function tipoComObjeto(tipo: string | undefined, consulta: string): string | undefined {
  if (!tipo || !/^miniaturas?$/i.test(tipo.trim())) return tipo;
  const objeto = consulta
    .replace(/\s+(?:para|pra|com)\s.*$/i, "")
    .replace(/\bminiaturas?\b|\d+/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:d[eoa]s?|em)\s+|\s+(?:d[eoa]s?|em)$/gi, "");
  return /[a-zà-ú]{3}/i.test(objeto) ? `miniatura de ${objeto}` : "miniatura";
}

export async function buscarProdutosHandler(
  input: BuscarProdutosInput,
  state: ConversationState,
  client: BrindeMeClient
): Promise<unknown> {
  // Orçamento já com a equipe e o modelo busca de novo: é outro pedido, mesmo sem iniciar_novo_pedido (SP-23 de 03/12,
  // a prévia saía no produto do pedido anterior)
  if (state.orcamentoEnviado) await iniciarNovoPedidoHandler({}, state, client);
  const ignorada = input.quantidade !== undefined && !quantidadeDoCliente(state, input.quantidade) ? input.quantidade : undefined;
  if (ignorada !== undefined) input = { ...input, quantidade: undefined, orcamento_total: undefined };

  // Total sem quantidade não vira preço por unidade; é dado que falta, não busca vazia.
  if (input.orcamento_total !== undefined && input.quantidade === undefined) {
    return {
      resultado: "faltam_dados",
      faltando: ["quantidade"],
      mensagem:
        "Para usar o valor total como limite é preciso saber a quantidade. Pergunte a quantidade ao cliente antes de buscar.",
    };
  }

  guardarNecessidade(state, input);

  if (input.tipo_produto !== undefined && soGenericas(input.tipo_produto)) input = { ...input, tipo_produto: undefined };
  if (repeteSemEstoque(state, input)) {
    return {
      resultado: "busca_repetida",
      razao: "Esta mesma busca acabou de falhar por falta de estoque.",
      ajustes_sugeridos: [] as Ajuste[],
      instrucao_ao_agente: `Não repita esta busca. Se o cliente aceitou ver outras opções, ${COMO_BUSCAR_OUTRAS}, agora. Se ele insiste neste produto, diga que está sem estoque e ofereça falar com um atendente (transferir_humano com motivo outro, se ele aceitar).`,
    };
  }
  // O cliente aceitou "outras opções" sem dizer quais: "brindes" não lembra produto nenhum pelo texto e a semântica
  // devolveria vazio. A busca lexical, sem palavra de conteúdo, considera o catálogo todo.
  const ampla = semEstoqueRecente(state) !== undefined && !input.tipo_produto && soGenericas(input.consulta);

  const cor = corDoPedido(input);
  const pedido = {
    consulta: input.consulta,
    tipoProduto: tipoComObjeto(input.tipo_produto, input.consulta),
    quantidade: input.quantidade,
    precoMaxUnitario: input.preco_max_unitario,
    orcamentoTotal: input.orcamento_total,
    ocasiao: input.ocasiao,
    ...(pedeMais(state, input) ? { jaVistos: state.produtosMostrados ?? [] } : {}),
  };
  const deps = { indice: await getIndice(), tags: getTags(), client, semantica: ampla ? undefined : getSemantica() };
  let recomendacao = await recomendar({ ...pedido, cor }, deps);
  // Sem nada na cor pedida, vão as outras cores, com o aviso no texto: a ausência não pode passar calada nem encerrar a conversa
  let corAusente: ApresentacaoDaBusca["cor_ausente"];
  if (cor && (recomendacao.tipo === "nenhum_na_cor" || (recomendacao.tipo === "nenhum" && recomendacao.motivo === "regras_nao_fecham"))) {
    const outras = await recomendar(pedido, deps);
    if (outras.tipo === "encontrados") {
      corAusente = recomendacao.tipo === "nenhum_na_cor" ? "nao_existe" : "nao_atende";
      recomendacao = outras;
    }
  }
  // Falha da API não diz nada do estoque: o que se sabia antes continua valendo
  if (recomendacao.tipo !== "falha_api" && recomendacao.tipo !== "indice_vazio") {
    const faltouEstoque = recomendacao.tipo === "nenhum" && recomendacao.motivo === "regras_nao_fecham" && soEstoque(recomendacao.eliminadosPor);
    state.buscaSemEstoque = faltouEstoque
      ? { tipo: canonizarTipo(input.tipo_produto ?? ""), consulta: canonizarTipo(input.consulta), cor, quantidade: input.quantidade, em: new Date().toISOString() }
      : undefined;
  }

  const saida = formatar(recomendacao, input, state, corAusente) as object;
  // A frase fixa dos cartões só diz "não temos X" se a IA disser (modeloQueNaoTemos): sem o aviso, ela calava a ausência (eval 62)
  const avisoModelo =
    recomendacao.tipo === "encontrados" && input.tipo_produto && !(await catalogoTemModelo(input.consulta))
      ? {
          aviso_modelo: `Nenhum produto do catálogo tem tudo o que há em "${input.consulta}". Se o cliente pediu um modelo específico (ex.: camisa polo) e nenhum destes é esse modelo, comece a resposta por "Não temos <modelo>", com as palavras dele. Uso, ocasião e logo não são modelo: aí não diga nada.`,
        }
      : {};
  if (ignorada === undefined) return { ...saida, ...avisoModelo };
  return {
    ...saida,
    ...avisoModelo,
    quantidade_ignorada: ignorada,
    instrucao_quantidade: `O cliente não disse ${ignorada} unidades: a busca rodou sem quantidade. Pergunte quantas unidades ele precisa.`,
  };
}
