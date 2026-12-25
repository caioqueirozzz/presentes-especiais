import { readFileSync } from "fs";
import { CATEGORIAS_PRINCIPAIS } from "../catalogo/site.js";
import { semRepetirCartoes, temProdutoRedigitado, textoDosCartoes, type ApresentacaoDaBusca, type Cartao } from "../tools/cartao.js";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import type { LLMProvider, LLMMessage, LLMResponse } from "../llm/types.js";
import { tipoDito } from "./dadosDoCliente.js";
import { novoPedidoIndevido } from "./novoPedido.js";
import type { ConversationState, Mensagem } from "./state.js";
import { addMessage, marcaDaMensagem, marcaUltimaMensagemCliente, mensagensDoPedido } from "./state.js";
import { tools, toolMap } from "../tools/index.js";
import { catalogoTemModelo } from "../tools/buscarProdutos.js";
import { modeloQueNaoTemos } from "../tools/cartao.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { Logger } from "../logging/logger.js";
import {
  translateApiError,
  isFalhaApi,
  exigeTransferenciaImediata,
} from "../integrations/brindeme/errors.js";
import { config } from "../config.js";
import { detectarIntencao } from "./intencao.js";
import { clienteDaLoja, historicoDoCliente, type PedidoDoCliente } from "../integrations/crm/historicoCliente.js";
import { scoreDoLead } from "../integrations/crm/lead.js";
import { PEDIU_A_ARTE, PERGUNTA_DE_DESIGN, perguntasDeDesignLiberadas, temSinalDeArte } from "./perguntasDeDesign.js";
import { arquivosDaUltimaMensagem, enviarLogosAoDesign } from "../tools/registrarArte.js";
import { encaminharDesignHandler } from "../tools/encaminharDesign.js";
import { arteParaPrevia, MARCADOR_PREVIA, MARCADOR_PREVIA_FALHOU, pedirPreviaNoFimDoTurno, produtosComPrevia, produtosParaPrevia } from "./previa.js";
import { prometeBuscar, prometePrevia } from "./promessas.js";
import { previaAjusteLigada } from "../tools/ajustarPrevia.js";
import { podeVerOutroProduto } from "../tools/previaOutroProduto.js";
import { AVISO_ESTIMATIVA } from "../tools/prepararOrcamento.js";
import {
  MENSAGEM_CANCELAMENTO,
  MENSAGEM_ORCAMENTO_PARA_EMITIR,
  PREVIA_ILUSTRATIVA_CLIENTE,
  MENSAGEM_TRANSFERENCIA,
  motivoForcado,
  transferirHumanoHandler,
  type MotivoTransferencia,
  type ResumoTransferencia,
} from "../tools/transferirHumano.js";

const __dir = dirname(fileURLToPath(import.meta.url));

/** Falhas de API seguidas antes de instruir transferência (decisão técnica #6 do README). */
const FALHAS_PARA_TRANSFERIR = 2;

/** Modelo que não para de chamar ferramenta trava o turno para sempre; passou disto, o turno falha. */
export const MAX_RODADAS_DE_FERRAMENTA = 10;

/** Mensagens do histórico mandadas ao modelo (contando a nova). */
// Com 40, o modelo copiava respostas antigas sem chamar ferramenta (replay de 01/12: 20 acertou 6/6)
const JANELA_HISTORICO = 20;
const ABERTURA_DO_TRECHO = "[início do trecho da conversa]";

/** "Vou transferir" escrito sem chamar a ferramenta (4o-mini, eval 32): ninguém é avisado e o cliente fica esperando. */
const PROMETE_TRANSFERIR =
  /\b(vou|irei|vamos)\s+(te\s+|lhe\s+)?transferir\b|\b(estou|já estou)\s+(te\s+)?(transferindo|encaminhando)\b|\b(vou|irei|vamos)\s+(te\s+|lhe\s+)?(encaminhar|conectar|passar|chamar)\b[^.!?\n]{0,60}\b(atendente|atendimento|equipe|pessoa|humano|especialista|consultor|eles)/i;
const COBRANCA_DE_TRANSFERENCIA =
  "[aviso do sistema, não do cliente] Sua resposta diz que vai transferir, mas transferir_humano não foi chamada e ninguém da equipe foi avisado. Se o caso é de transferência, chame transferir_humano agora com o motivo que o descreve; se não, responda ao cliente sem prometer transferência.";

/** Linha que é só uma anotação entre colchetes, ou o prefixo "[Atendente]: ": o modelo copiava do histórico (SP-05 e SP-08 de 01/12). */
const LINHA_DE_MARCADOR = /^[ \t]*\[[^\]\n]+\][ \t]*(?:\n|$)/gm;
const PREFIXO_DE_ATENDENTE = /^[ \t]*\[Atendente\]:[ \t]*/gm;
export function semMarcadorInterno(texto: string): string {
  return texto.replace(LINHA_DE_MARCADOR, "").replace(PREFIXO_DE_ATENDENTE, "").replace(/\n{3,}/g, "\n\n").trim();
}
/** "Total estimado" é a frase do resumo de preparar_orcamento; sem a ferramenta no turno, o valor veio do histórico (SP-04 de 01/12). */
const TOTAL_SEM_ESTIMATIVA = /total\s+estimado/i;
const COBRANCA_DE_TOTAL =
  "[aviso do sistema, não do cliente] Sua resposta traz um total estimado, mas nenhuma estimativa saiu neste turno: o valor pode estar velho ou errado. Para mostrar a estimativa, chame preparar_orcamento com os itens; sem ela, não escreva total.";
/** Teste ao vivo de 03/12: com a ficha já mostrada, o modelo reescrevia o resumo e pedia o e-mail a cada turno. */
const COBRANCA_DE_RESUMO_REPETIDO = " O cliente já viu o resumo: não o repita nem peça o e-mail de novo; responda ao que ele disse.";
const COBRANCA_DE_MARCADOR =
  "[aviso do sistema, não do cliente] Sua resposta repetiu uma anotação interna da conversa (texto entre colchetes). O cliente não vê essas anotações. Responda à última mensagem do cliente.";
/** Testes ao vivo de 03/12: recusada a escolha, o modelo pedia "me confirme a escolha" em vez de chamar de novo. */
const cobrancaDeEscolha = (mensagem: string) =>
  `[aviso do sistema, não do cliente] preparar_orcamento recusou porque faltou escolha_do_cliente. A última mensagem do cliente foi: "${mensagem.slice(0, 300)}". Se ela aponta uma das opções mostradas, chame preparar_orcamento agora com escolha_do_cliente = o trecho dela. Se não aponta, pergunte qual das opções ele quer, citando cada uma pelo nome. Não peça ao cliente para confirmar a escolha.`;
/** SP-25 de 03/12: no pedido de mudança o modelo imitava a nota da prévia em vez de chamar a ferramenta, e depois prometia a prévia. */
const COBRANCA_COM_AJUSTE =
  " Se ele pediu mudança na prévia (tamanho, posição, cor da logo), chame ajustar_previa agora; sem a ferramenta, não diga que ajustou nem que vai enviar outra prévia.";

/** "Vou buscar opções" e o turno acabava sem a busca: o cliente ficava esperando (conversa B, defeito 3). */
const COBRANCA_DE_BUSCA =
  "[aviso do sistema, não do cliente] Sua resposta diz que vai buscar produtos, mas o turno acaba aqui e nada foi buscado: o cliente ficaria esperando. Chame buscar_produtos agora com o que ele já disse. Se falta um dado sem o qual não dá para buscar, pergunte só ele, sem prometer a busca.";
/** Opções redigitadas do histórico: tirado o cartão, sobrava "Cores disponíveis: …" sem nome nem foto (08/12). */
const COBRANCA_DE_OPCOES =
  "[aviso do sistema, não do cliente] Sua resposta escreveu produtos de memória, e esse texto não vai ao cliente: nome, cores, foto e preço só saem pelos cartões das ferramentas. Se ele pediu produtos, chame buscar_produtos agora (ou detalhar_produto, se é um que já foi mostrado). Se não pediu, responda à última mensagem dele sem listar produto.";
/** Ajuste de prévia prometido sem ferramenta (SP-25 de 03/12). Só cita ajustar_previa quando ela existe para o modelo. */
const cobrancaDePrevia = (podeVerOutraCor: boolean) =>
  `[aviso do sistema, não do cliente] Sua resposta diz que ajustou ou que vai enviar a prévia, mas nenhuma ferramenta foi chamada: nenhuma prévia nova vai sair. Se o cliente pediu mudança na prévia, chame ${previaAjusteLigada() ? "ajustar_previa" : "encaminhar_design com motivo ajuste_de_arte"} agora${podeVerOutraCor ? " (previa_outras_cores, se ele quer ver o produto em outra cor)" : ""}; se quer ver a logo em outro produto, chame previa_outro_produto. Se não pediu, responda sem dizer que ajustou nem que vai enviar prévia.`;
/** "Preciso encaminhar a prévia para a equipe de design" seguido de "Vou montar uma prévia": o cliente não sabe quem faz (23/12). */
const PASSA_AO_DESIGN = /[^.!?\n]*\b(?:encaminh|envi|pass|solicit)\w*[^.!?\n]*\b(?:mockup|equipe de design|designers?)\b[^.!?\n]*[.!?]?/gi;
const semPassarAoDesign = (texto: string) => texto.replace(PASSA_AO_DESIGN, "").replace(/\n{3,}/g, "\n\n").trim();
const PREVIA_NAO_SAIU = "Não consegui montar essa prévia agora. Quer que eu passe o pedido para a nossa equipe de design?";
const MENSAGEM_AJUSTE_AO_DESIGN = "Vou passar seu pedido de ajuste para a equipe de design, que vai te chamar por aqui.";

/**
 * Há prévia a caminho: pedida e ainda não entregue (cada uma que sai, ou falha, deixa um marcador no histórico), ou que o
 * código vai pedir no fim deste turno (produto do pedido ainda sem prévia com a logo atual).
 */
function previaEmProducao(state: ConversationState): boolean {
  const arte = arteParaPrevia(state);
  const cor = (c?: string) => (c ?? "").trim().toLowerCase();
  const jaPedida = (id: string, c?: string) => state.previas?.some((p) => p.arteRef === arte?.arteRef && p.produtoId === id && cor(p.cor) === cor(c));
  if (arte && produtosParaPrevia(state).some((p) => !jaPedida(p.id, p.cor))) return true;
  const pedidas = (state.previas ?? []).reduce((n, p) => n + p.pedidas, 0);
  const concluidas = mensagensDoPedido(state).filter(
    (m) => m.role === "assistant" && (m.content.startsWith(MARCADOR_PREVIA) || m.content.startsWith(MARCADOR_PREVIA_FALHOU))
  ).length;
  return pedidas > concluidas;
}

/** Foto respondida sem ferramenta (fumaça de 28/11, eval 55): a Lia diz "registrada" e o arquivo não chega a ninguém. */
/** Só o sucesso trata o arquivo: a recusa da registrar_arte (foto de referência, spec §12) não conta. */
/** A resposta diz que a arte foi registrada ou enviada: sem a ferramenta, isso é falso. */
const AFIRMA_QUE_TRATOU = /\b(registrad[ao]s?|registrei|anotei|anotad[ao]|inclu[ií]|enviei|encaminhei|passei)/i;
const TRATAM_O_ARQUIVO: Record<string, string> = {
  registrar_arte: "arte_registrada",
  encaminhar_design: "encaminhado",
  transferir_humano: "transferido",
};
const cobrancaDoArquivo = (nomes: string[]) =>
  `[aviso do sistema, não do cliente] O cliente mandou ${nomes.join(", ")} e nenhuma ferramenta tratou o arquivo: nada foi registrado nem enviado. Se é a arte dele para a peça, chame registrar_arte; se é referência ou pede criação ou ajuste, chame encaminhar_design; se não é arte, responda sem dizer que registrou.`;

/**
 * Ferramenta → status de sucesso que muda a loja ou o estado e precisa ser salvo na hora.
 * Ferramenta com efeito termina mesmo com o turno cancelado: abandonada no meio, a loja ficaria sem saber.
 */
const EFEITOS: Record<string, string> = {
  registrar_arte: "arte_registrada",
  transferir_humano: "transferido",
  iniciar_novo_pedido: "novo_pedido_iniciado",
};

/** A janela leva só o pedido atual (spec do design, §11); este aviso diz ao modelo onde está o resto. */
export const MARCO_DO_PEDIDO_NOVO =
  "[aviso do sistema, não do cliente] Início do pedido atual. Os pedidos anteriores desta conversa estão resumidos em pedidos_anteriores_nesta_conversa: não use quantidade, produto, prazo nem arte deles, a não ser que o cliente peça igual a um deles.";

/**
 * A API do modelo recusa mensagem vazia, dois papéis iguais seguidos e conversa que começa pela resposta.
 * `avisoDePedido`: o histórico foi cortado no pedido atual (`mensagensDoPedido`).
 */
export function montarJanela(historico: Mensagem[], userMessage: string, avisoDePedido = false): LLMMessage[] {
  const janela: Array<{ role: Mensagem["role"]; content: string }> = [];
  for (const m of [...historico.slice(-JANELA_HISTORICO, -1), { role: "user" as const, content: userMessage }]) {
    if (!m.content.trim()) continue;
    const anterior = janela.at(-1);
    if (anterior?.role === m.role) anterior.content += `

${m.content}`;
    else janela.push({ role: m.role, content: m.content });
  }
  // Com o pedido maior que a janela, a abertura já saiu dela e o aviso não teria onde ficar.
  if (avisoDePedido && historico.length <= JANELA_HISTORICO && janela[0]?.role === "user") {
    janela[0].content = `${MARCO_DO_PEDIDO_NOVO}

${janela[0].content}`;
  }
  if (janela[0]?.role === "assistant") janela.unshift({ role: "user", content: ABERTURA_DO_TRECHO });
  return janela;
}

/** Soma as chamadas ao modelo de um turno: cada rodada de ferramenta reenvia o prompt inteiro e é cobrada. */
class UsoDoTurno {
  private chamadas = 0;
  private ms = 0;
  private entrada = 0;
  private saida = 0;
  private cache = 0;
  private raciocinio = 0;

  somar(r: LLMResponse, ms: number): void {
    this.chamadas++;
    this.ms += ms;
    this.entrada += r.usage.input_tokens;
    this.saida += r.usage.output_tokens;
    this.cache += r.usage.cached_tokens ?? 0;
    this.raciocinio += r.usage.reasoning_tokens ?? 0;
  }

  totais() {
    return {
      chamadas_llm: this.chamadas,
      llm_ms: this.ms,
      input_tokens_turno: this.entrada,
      output_tokens_turno: this.saida,
      cached_tokens_turno: this.cache,
      reasoning_tokens_turno: this.raciocinio,
    };
  }
}

/** Erro de chamada ao modelo em poucas palavras, sem o corpo: o 429 do Flex vira "429 resource_unavailable". */
export function descreverErroLLM(err: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return "cancelada";
  const e = err as { status?: unknown; code?: unknown; type?: unknown; message?: unknown };
  const partes = [e?.status, e?.code ?? e?.type].filter((p) => typeof p === "string" || typeof p === "number");
  if (partes.length > 0) return partes.join(" ");
  return String(e?.message ?? err).slice(0, 200);
}

/** Provedor ou ferramenta que ignora o sinal não segura o turno depois do cancelamento. */
function esperarOuCancelar<T>(promessa: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promessa;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aoCancelar = () => reject(signal.reason);
    signal.addEventListener("abort", aoCancelar, { once: true });
    promessa.then(
      (v) => {
        signal.removeEventListener("abort", aoCancelar);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", aoCancelar);
        reject(e);
      }
    );
  });
}

/** Silêncio a partir do qual a mensagem nova é um retorno do cliente, não a continuação da conversa. */
const PAUSA_DE_RETORNO_MS = 6 * 60 * 60 * 1000;

/**
 * Em que ponto da conversa o cliente está. A mensagem nova já está no fim do histórico.
 * "inicio": a assistente ainda não falou · "retorno": voltou depois de um tempo · "andamento": o resto.
 */
export function momentoDaConversa(historico: Mensagem[]): "inicio" | "retorno" | "andamento" {
  const anteriores = historico.slice(0, -1);
  if (!anteriores.some((m) => m.role === "assistant")) return "inicio";
  const atual = Date.parse(historico.at(-1)?.timestamp ?? "");
  const ultima = Date.parse(anteriores.at(-1)?.timestamp ?? "");
  return atual - ultima >= PAUSA_DE_RETORNO_MS ? "retorno" : "andamento";
}

const LINHA_PREVIA =
  "Se o cliente pedir mudança na prévia que recebeu (logo maior, outra posição, um detalhe do produto), chame ajustar_previa com uma mudança por item. Para ver o produto em outra cor, chame previa_outras_cores. Para ver a logo em outro produto ou modelo, chame previa_outro_produto: não é ajuste nem caso de transferir.";

function loadSystemPrompt(state: ConversationState, pedidosDoCliente: PedidoDoCliente[] | null = null): string {
  const template = readFileSync(join(__dir, "prompt/system.md"), "utf-8");
  const stateForPrompt = {
    // Sem a data, o modelo completava "20/11" com o ano do treino (2023-11-20 na ficha, 25/10).
    hoje: new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }),
    momento_da_conversa: momentoDaConversa(state.historico),
    modo: state.modo,
    cliente: state.cliente,
    memoria: state.memoria?.fatos ?? [],
    necessidade: state.necessidade,
    artes_registradas: state.artes.length,
    produtos_discutidos: state.produtosDiscutidos.map((id) => ({ id, nome: state.nomesProdutos?.[id] })),
    ultimas_opcoes_apresentadas: state.ultimasOpcoes?.map((o, i) => ({ posicao: i + 1, ...o })),
    produtos_detalhados: state.produtosDetalhados,
    // A busca seguinte apaga a lista: sem isto "o guarda-chuva mesmo" virou outro guarda-chuva (fumaça de 24/12)
    previas_ja_pedidas: state.previas?.map((p) => ({ produto_id: p.produtoId, nome: p.produtoNome, cor: p.cor, subproduto_id: p.subprodutoId })),
    // Resultados de ferramenta não passam para o turno seguinte: sem isto a confirmação não acha a estimativa.
    estimativa_aguardando_confirmacao: state.fichaPedido?.resumo,
    // Memória: o cliente que volta depois do orçamento não é tratado como conversa nova.
    orcamento_ja_enviado_a_equipe: state.orcamentoEnviado,
    // Pedidos no quadro do CRM: diz se é cliente que voltou e separa os pedidos dele do pedido novo
    // Enviado à equipe, o pedido novo saiu da qualificação: sem isto o modelo não abria o próximo
    cliente_da_loja: clienteDaLoja(pedidosDoCliente, state.orcamentoEnviado ? undefined : state.novoPedidoIniciadoEm),
    pedidos_anteriores_nesta_conversa: state.pedidosAnteriores,
    // "igual ao último" detalhava os dois mais recentes; pedido que parou sem estimativa não tem itens a repetir (SP-28 de 03/12)
    ultimo_pedido_desta_conversa: [...(state.pedidosAnteriores ?? [])].reverse().find((p) => p.itens?.length),
  };

  return template
    .replace(/\{\{ASSISTANT_NAME\}\}/g, config.assistantName)
    .replace(/\{\{STORE_NAME\}\}/g, config.storeName)
    .replace(/\{\{SITE\}\}/g, config.siteUrl)
    .replace(/\{\{CATEGORIAS\}\}/g, CATEGORIAS_PRINCIPAIS)
    .replace("{{LINHA_PREVIA}}", previaAjusteLigada() ? ` ${LINHA_PREVIA}` : "")
    // Função, não string: o replace com string interpretaria $' $& $` vindos do texto do cliente
    .replace("{{ESTADO}}", () => JSON.stringify(stateForPrompt, null, 2));
}

export interface TurnResult {
  response: string | null;
  toolsCalled: Array<{ name: string; inputSummary: string }>;
  transferred: boolean;
  /** Resumo devolvido por transferir_humano quando a transferência aconteceu. */
  transferencia?: ResumoTransferencia;
  /** Perguntas que a base de conhecimento não cobriu neste turno. */
  lacunas: string[];
  /** Cartões de produto do turno (foto + legenda): a ponte envia antes do texto. */
  cartoes?: Cartao[];
}

export interface OpcoesTurno {
  /** Conferido antes de cada chamada ao modelo e de cada ferramenta. */
  signal?: AbortSignal;
  /** Chamado logo depois de uma ferramenta com efeito (orçamento criado, arte registrada, transferência). */
  aoEfeito?: () => void;
  /** Chamado na transferência, antes de aoEfeito: quem chamou fica sabendo mesmo que o turno falhe depois. */
  aoTransferir?: (resumo: ResumoTransferencia, lacunas: string[]) => void;
  /** Ferramentas cujo handler não deve ser chamado: respondem com ferramenta_desligada → transferência. */
  ferramentasDesligadas?: Set<string>;
}

/** O e-mail do orçamento tem de ter vindo do cliente: já guardado no estado ou escrito numa mensagem dele. */
function emailDoCliente(state: ConversationState, email: string): boolean {
  const e = email.trim().toLowerCase();
  // E-mail inteiro: "ana@x.com" não pode casar dentro de "banana@x.com".
  const escritos = (texto: string) => texto.toLowerCase().match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+/g)?.map((x) => x.replace(/[.?!]+$/, "")) ?? [];
  return (
    state.cliente.email?.toLowerCase() === e ||
    state.historico.some((m) => m.role === "user" && escritos(m.content).includes(e))
  );
}

const normalizado = (t: string) => ` ${t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

/** O nome do orçamento tem de ter vindo do cliente: já guardado ou escrito por ele (o do perfil do WhatsApp não vale: SP-21 de 02/12). */
function nomeDoCliente(state: ConversationState, nome: string): boolean {
  const n = normalizado(nome);
  if (n.trim().length < 2) return false;
  return (
    (state.cliente.nome !== undefined && normalizado(state.cliente.nome) === n) ||
    state.historico.some((m) => m.role === "user" && normalizado(m.content).includes(n))
  );
}

/**
 * Com mais de uma opção na tela, a estimativa de uma delas precisa citar o que o cliente escreveu depois da lista
 * (SP-21 de 02/12: com 3 canecas mostradas, a Lia estimava a primeira quando o cliente só deu o nome).
 * Vale a paráfrase (a maioria das palavras numa mensagem dele) e, recusado uma vez, o mesmo item no turno seguinte
 * passa: com o trecho exato a Lia ficou pedindo confirmação em loop (SP-21 de 03/12).
 */
function escolhaDoCliente(state: ConversationState, dados: { itens: { subproduto_id: string }[]; escolha_do_cliente?: string }): boolean {
  const opcoes = state.ultimasOpcoes ?? [];
  if (opcoes.length < 2) return true;
  const daLista = dados.itens.some((i) => opcoes.some((o) => o.cores?.some((c) => c.subproduto_id === i.subproduto_id)));
  if (!daLista) return true;
  const recusa = state.escolhaRecusada;
  // Recusada, a Lia perguntou qual: a resposta seguinte do cliente passa, mesmo com outro item (a recusa podia ser um palpite)
  if (recusa && recusa.mensagem !== marcaUltimaMensagemCliente(state)) return true;
  const escolha = normalizado(dados.escolha_do_cliente ?? "");
  if (escolha.trim().length < 2) return false;
  const ditas = palavras(escolha);
  const doCliente = state.historico.filter((m) => m.role === "user");
  const lista = doCliente.map((m) => marcaDaMensagem(m.content)).lastIndexOf(state.ultimasOpcoesApos ?? "");
  return doCliente.slice(lista + 1).some((m) => {
    if (!ditas.length) return normalizado(m.content).includes(escolha);
    const naMensagem = new Set(palavras(m.content));
    return ditas.filter((p) => naMensagem.has(p)).length / ditas.length >= 0.6;
  });
}

/**
 * Item de um pedido anterior que não apareceu neste pedido (nem na lista nem detalhado): com a busca falhando, o modelo
 * estimou a caneca do último pedido sem o cliente escolher (03/12). "Igual ao último" passa, porque detalha antes.
 */
function itemDePedidoAnterior(state: ConversationState, itens: { subproduto_id: string }[]): boolean {
  const deAntes = new Set((state.pedidosAnteriores ?? []).flatMap((p) => p.itens?.map((i) => i.subproduto_id) ?? []));
  const mostrados = new Set(
    [...(state.ultimasOpcoes ?? []), ...(state.produtosDetalhados ?? [])].flatMap((p) => [p.id, ...(p.cores ?? []).map((c) => c.subproduto_id)])
  );
  return itens.some((i) => deAntes.has(i.subproduto_id) && !mostrados.has(i.subproduto_id) && !mostrados.has(state.subprodutoParaProduto[i.subproduto_id]));
}

/**
 * O cliente viu a logo em alguns produtos, e o item é outro, que não está na lista atual nem foi detalhado antes deste
 * turno: o modelo tirou o código de uma lista antiga (fumaça de 24/12).
 */
function itemForaDasPrevias(state: ConversationState, itens: { subproduto_id: string }[], detalhadosAntes: string[]): boolean {
  if (!state.previas?.length) return false;
  const produtoDe = (id: string) => state.subprodutoParaProduto[id] ?? id;
  const conhecidos = new Set([
    ...detalhadosAntes,
    ...state.previas.map((p) => p.produtoId),
    ...(state.ultimasOpcoes ?? []).map((o) => o.id),
    ...(state.fichaPedido?.resumo.itens ?? []).map((i) => produtoDe(i.subproduto_id)),
  ]);
  return itens.some((i) => !conhecidos.has(produtoDe(i.subproduto_id)));
}

/** PF/PJ tem de ter sinal numa mensagem do cliente (ou já estar guardado): o modelo registrava o tipo sem ele dizer (02/12). */
function tipoDoCliente(state: ConversationState, tipo: "PF" | "PJ"): boolean {
  return state.cliente.tipo === tipo || state.historico.some((m) => m.role === "user" && tipoDito(m.content) === tipo);
}

/** A ocasião tem de ter ao menos uma palavra escrita pelo cliente (ou já estar guardada). */
function ocasiaoDoCliente(state: ConversationState, ocasiao: string): boolean {
  if (state.necessidade.ocasiao && normalizado(state.necessidade.ocasiao) === normalizado(ocasiao)) return true;
  const ditas = palavras(ocasiao).filter((p) => p.length >= 4);
  const doCliente = state.historico.filter((m) => m.role === "user").flatMap((m) => palavras(m.content));
  return ditas.some((d) => doCliente.some((c) => c.length >= 4 && (c.includes(d) || d.includes(c))));
}

const palavras = (t: string) => normalizado(t).trim().split(" ").filter((p) => p.length >= 3);

const chaveDaEntrada = (dados: unknown) =>
  JSON.stringify(((dados as { itens?: { subproduto_id: string; quantidade: number }[] } | undefined)?.itens ?? []).map((i) => `${i.subproduto_id}:${i.quantidade}`).sort());

export async function runTurn(
  userMessage: string,
  state: ConversationState,
  llm: LLMProvider,
  client: BrindeMeClient,
  logger: Logger,
  opcoes: OpcoesTurno = {}
): Promise<TurnResult> {
  logger.log({ type: "message_received", role: "user", content: userMessage });
  addMessage(state, "user", userMessage);

  if (state.modo === "humano") {
    logger.log({ type: "state_change", change: "message_in_human_mode_ignored" });
    return { response: null, toolsCalled: [], transferred: false, lacunas: [] };
  }

  // Cancelamento e estorno nunca passam pelo modelo: vão direto para uma pessoa, com prioridade alta.
  const sinal = detectarIntencao(userMessage);
  if (sinal?.tipo === "cancelamento") {
    const input = {
      motivo: "cancelamento_estorno" as const,
      prioridade: "alta" as const,
      observacao: `cliente pediu cancelamento ou estorno ("${sinal.termo}"): a Lia não respondeu`,
    };
    const o = await transferirHumanoHandler(input, state, client);
    logger.log({ type: "tool_call", name: "transferir_humano", input, output: o, duration_ms: 0 });
    if (o.status === "transferido") {
      opcoes.aoTransferir?.(o.resumo_para_atendente, []);
      opcoes.aoEfeito?.();
      logger.log({ type: "response_sent", content: MENSAGEM_CANCELAMENTO, input_tokens: 0, output_tokens: 0 });
      addMessage(state, "assistant", MENSAGEM_CANCELAMENTO);
      return {
        response: MENSAGEM_CANCELAMENTO,
        toolsCalled: [{ name: "transferir_humano", inputSummary: JSON.stringify(input).slice(0, 120) }],
        transferred: true,
        transferencia: o.resumo_para_atendente,
        lacunas: [],
      };
    }
  }

  // Antes do prompt: o modelo já lê o estado do pedido novo, e se chamar a ferramenta de novo ela não abre outro ciclo.
  /** O score lido no início do turno é do pedido anterior: a pergunta de design espera o próximo turno. */
  let pedidoAbertoNoTurno = false;
  let janelaDoPedidoNovo = false;

  const [pedidosDoCliente, { score, indisponivel }] = await esperarOuCancelar(
    Promise.all([historicoDoCliente(state.telefone), scoreDoLead(state.telefone)]),
    opcoes.signal
  );
  if (indisponivel) logger.log({ type: "crm_score_indisponivel" });
  const systemPrompt = loadSystemPrompt(state, pedidosDoCliente);

  // ajustar_previa só com PREVIA_AJUSTE=1, até o A/B (spec da prévia, D8); previa_outras_cores só com prévia do pedido atual;
  // previa_outro_produto só com a logo já recebida
  const podeVerOutraCor = produtosComPrevia(state).length > 0;
  const llmTools = tools
    .filter((t) => (t.name !== "ajustar_previa" || previaAjusteLigada()) && (t.name !== "previa_outras_cores" || podeVerOutraCor) && (t.name !== "previa_outro_produto" || podeVerOutroProduto(state)))
    .map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

  const doPedido = mensagensDoPedido(state);
  const messages = montarJanela(doPedido, userMessage, doPedido.length < state.historico.length);

  const toolsCalled: Array<{ name: string; inputSummary: string }> = [];
  let transferred = false;
  let transferencia: ResumoTransferencia | undefined;
  const lacunas: string[] = [];
  let cartoes: Cartao[] = [];
  /** Da última busca com cartão: total, cor e link do texto fixo. */
  let apresentacao: ApresentacaoDaBusca | undefined;
  /** Itens da base de conhecimento usados neste turno (auditoria da Fase 3). */
  const kbItens = new Set<string>();
  /** Motivo da última ferramenta que mandou transferir; vale mesmo se o modelo não obedecer. */
  let transferenciaPendente: MotivoTransferencia | undefined;
  /** Sem falha de ferramenta, `falha_sistema` é o modelo fugindo do fluxo (20/10: estoque lido errado). */
  let falhaDeSistemaVista = false;
  let cobrouTransferencia = false;
  let cobrouArquivo = false;
  let cobrouMarcador = false;
  let cobrouTotal = false;
  let cobrouEscolha = false;
  let cobrouBusca = false;
  let cobrouOpcoes = false;
  let cobrouPrevia = false;
  /** Uma ferramenta tratou o pedido sobre a prévia: ajuste pedido, outras cores pedidas ou caso com o designer. */
  let previaTratada = false;
  let arquivoTratado = false;
  /** O resumo do orçamento pediu "pode enviar?": um "sim" à pergunta de design viraria a confirmação. */
  let pediuConfirmacao = false;
  // Itens da estimativa já feita neste turno: outra estimativa no mesmo turno é escolha que só o cliente faz (SP-21 de 02/12)
  let itensEstimados: string | undefined;
  let escolhaRecusadaNoTurno = false;
  const detalhadosAntes = (state.produtosDetalhados ?? []).map((d) => d.id);
  let avisouForaDasPrevias = false;
  let estimativaNoTurno = false;
  let ajusteEncaminhado: string | undefined;
  let outrasCoresNoTurno = false;
  let outroProdutoNoTurno = false;
  const resultado = (response: string | null): TurnResult => ({
    response,
    toolsCalled,
    transferred,
    lacunas,
    ...(cartoes.length ? { cartoes } : {}),
    ...(transferencia ? { transferencia } : {}),
  });

  // Agentic loop
  let continueLoop = true;
  let rodadas = 0;
  const usoDoTurno = new UsoDoTurno();
  while (continueLoop) {
    opcoes.signal?.throwIfAborted();
    if (++rodadas > MAX_RODADAS_DE_FERRAMENTA) {
      logger.log({ type: "alerta", gravidade: "alta", motivo: "rodadas_de_ferramenta_demais" });
      throw new Error(`turno passou de ${MAX_RODADAS_DE_FERRAMENTA} rodadas de ferramenta`);
    }
    const inicioChamada = Date.now();
    let response: LLMResponse;
    try {
      response = await esperarOuCancelar(
        llm.chat({
          system: systemPrompt,
          messages,
          tools: llmTools,
          model: config.llmModel,
          signal: opcoes.signal,
        }),
        opcoes.signal
      );
    } catch (err) {
      logger.log({ type: "llm_chamada", rodada: rodadas, ms: Date.now() - inicioChamada, erro: descreverErroLLM(err, opcoes.signal) });
      throw err;
    }
    const msChamada = Date.now() - inicioChamada;
    usoDoTurno.somar(response, msChamada);
    logger.log({
      type: "llm_chamada",
      rodada: rodadas,
      ms: msChamada,
      modelo: response.model,
      service_tier: response.service_tier,
      stop_reason: response.stop_reason,
      ...(response.cortada ? { cortada: true } : {}),
      ...response.usage,
    });
    // Corte no limite de tokens passava calado: virava end_turn com texto pela metade, ou ferramenta com argumentos {}
    if (response.cortada) logger.log({ type: "alerta", gravidade: "alta", motivo: "resposta_cortada_max_tokens" });

    if (response.stop_reason === "tool_use") {
      const assistantContent = response.content;
      messages.push({ role: "assistant", content: assistantContent });

      const toolResults: LLMMessage["content"] = [];
      if (!Array.isArray(toolResults)) throw new Error("unreachable");

      for (const block of assistantContent) {
        if (block.type !== "tool_use") continue;
        opcoes.signal?.throwIfAborted();

        const toolName = block.name!;
        const toolInput = block.input;
        const toolId = block.id!;
        const toolDef = toolMap.get(toolName);

        const inputSummary = JSON.stringify(toolInput).slice(0, 120);
        toolsCalled.push({ name: toolName, inputSummary });

        const start = Date.now();
        let output: unknown;
        let error: string | undefined;
        const entrada = toolDef?.schema.safeParse(toolInput ?? {});

        if (opcoes.ferramentasDesligadas?.has(toolName)) {
          output = { erro: "ferramenta_desligada", instrucao: "transferir", motivo_sugerido: "falha_sistema" };
          error = "ferramenta_desligada";
        } else if (!toolDef || !entrada) {
          output = { erro: "ferramenta_nao_encontrada" };
          error = "unknown_tool";
        } else if (!entrada.success) {
          // Erro do modelo, não da loja: não conta como falha de API nem leva a transferir.
          output = {
            erro: "parametros_invalidos",
            detalhes: entrada.error.issues
              .slice(0, 5)
              .map((i) => `${i.path.join(".") || "(entrada)"}: ${i.message}`),
            instrucao_ao_agente:
              "Corrija os parâmetros conforme o schema da ferramenta e chame de novo. Se faltar dado do cliente, pergunte a ele.",
          };
          error = "parametros_invalidos";
        } else if (
          toolName === "transferir_humano" &&
          (entrada.data as { motivo?: unknown }).motivo === "falha_sistema" &&
          !falhaDeSistemaVista &&
          state.falhasConsecutivas === 0
        ) {
          output = {
            erro: "motivo_invalido",
            instrucao_ao_agente:
              "Nenhuma ferramenta falhou: falha_sistema não se aplica. Siga o atendimento pelas ferramentas (estoque e orçamento se conferem em preparar_orcamento). Se o caso precisar mesmo de atendente, use o motivo que o descreve.",
          };
          error = "motivo_invalido";
        } else if (toolName === "iniciar_novo_pedido" && escolhaRecusadaNoTurno) {
          // Depois da recusa o modelo recomeçava o pedido em vez de perguntar (dogfooding 03/12): zerava as opções e subia o ciclo
          output = {
            erro: "pedido_em_andamento",
            instrucao_ao_agente: "O cliente está escolhendo entre as opções mostradas: não é um pedido novo. Pergunte qual delas ele quer, citando cada uma pelo nome.",
          };
          error = "pedido_em_andamento";
        } else if (toolName === "iniciar_novo_pedido" && novoPedidoIndevido(state)) {
          output = {
            erro: "pedido_em_andamento",
            instrucao_ao_agente:
              "O cliente ainda está neste pedido: mandar logo, nome, cor ou pedir o orçamento não abre pedido novo. Siga no pedido atual.",
          };
          error = "pedido_em_andamento";
        } else if (toolName === "preparar_orcamento" && perguntasDeDesignLiberadas(state, score) && (await temSinalDeArte(state))) {
          // O resumo bloqueia a pergunta (D5) e o turno seguinte é o "pode enviar": sem isto ela nunca sai (fumaça de 30/11)
          output = {
            erro: "pergunte_a_arte_antes",
            instrucao_ao_agente: `Antes do resumo do orçamento, mande ao cliente esta pergunta, com estas palavras, e espere a resposta: "${PERGUNTA_DE_DESIGN}" Não mostre o resumo neste turno; depois que ele responder, chame preparar_orcamento de novo.`,
          };
          error = "pergunte_a_arte_antes";
        } else if (toolName === "preparar_orcamento" && itensEstimados !== undefined && itensEstimados !== chaveDaEntrada(entrada.data)) {
          output = {
            erro: "uma_estimativa_por_vez",
            instrucao_ao_agente:
              "Já há uma estimativa neste turno. Não estime outro produto: mostre a que já saiu ou, se o cliente ainda não escolheu, pergunte qual produto e cor ele quer.",
          };
          error = "uma_estimativa_por_vez";
        } else if (toolName === "preparar_orcamento" && !escolhaDoCliente(state, entrada.data as Parameters<typeof escolhaDoCliente>[1])) {
          state.escolhaRecusada = { itens: chaveDaEntrada(entrada.data), mensagem: marcaUltimaMensagemCliente(state) };
          output = {
            erro: "escolha_nao_informada",
            instrucao_ao_agente:
              "Falta escolha_do_cliente. Se a mensagem do cliente já aponta uma das opções mostradas, chame preparar_orcamento de novo agora com escolha_do_cliente = as palavras dele, sem perguntar. Se ele ainda não escolheu (pedir o produto, mandar a logo, dar o nome ou pedir o orçamento não é escolher), pergunte qual das opções ele quer, citando cada uma pelo nome. Nunca peça ao cliente trecho, campo ou confirmação de escolha, nem fale deste aviso.",
          };
          error = "escolha_nao_informada";
          escolhaRecusadaNoTurno = true;
        } else if (toolName === "preparar_orcamento" && itemDePedidoAnterior(state, (entrada.data as { itens: { subproduto_id: string }[] }).itens)) {
          output = {
            erro: "produto_de_pedido_anterior",
            instrucao_ao_agente:
              "Esse produto é de um pedido anterior e não foi mostrado neste pedido. Se o cliente pediu igual a um pedido anterior, chame detalhar_produto com o produto_id dele antes de estimar. Se não, busque o que ele pediu e deixe que ele escolha; se a busca falhar, siga as regras de falha.",
          };
          error = "produto_de_pedido_anterior";
        } else if (
          toolName === "preparar_orcamento" &&
          !avisouForaDasPrevias &&
          itemForaDasPrevias(state, (entrada.data as { itens: { subproduto_id: string }[] }).itens, detalhadosAntes)
        ) {
          avisouForaDasPrevias = true;
          output = {
            erro: "produto_diferente_da_previa",
            previas_ja_pedidas: state.previas?.map((p) => ({ nome: p.produtoNome, cor: p.cor, subproduto_id: p.subprodutoId, produto_id: p.produtoId })),
            instrucao_ao_agente:
              "O cliente viu a prévia de outros produtos, não deste. Se ele fala de um de previas_ja_pedidas, chame preparar_orcamento com o subproduto_id dele (sem subproduto_id, chame detalhar_produto antes). Se ele quer mesmo este, chame preparar_orcamento de novo igual. Na dúvida, pergunte qual dos dois.",
          };
          error = "produto_diferente_da_previa";
        } else if (toolName === "preparar_orcamento" && !nomeDoCliente(state, (entrada.data as { nome: string }).nome)) {
          output = {
            erro: "nome_nao_informado",
            instrucao_ao_agente:
              "O cliente não escreveu esse nome nesta conversa (o nome do perfil do WhatsApp não vale para o orçamento). Peça o nome dele (ou o da empresa, se for PJ) e chame preparar_orcamento de novo com o nome que ele der.",
          };
          error = "nome_nao_informado";
        } else if (toolName === "preparar_orcamento" && !tipoDoCliente(state, (entrada.data as { tipo: "PF" | "PJ" }).tipo)) {
          // Depois de escolha e nome: a pergunta de PF/PJ só sai quando é o que falta para a estimativa.
          output = {
            erro: "tipo_nao_informado",
            instrucao_ao_agente:
              "O cliente não disse se compra como pessoa física ou jurídica. Pergunte a ele e chame preparar_orcamento de novo com a resposta.",
          };
          error = "tipo_nao_informado";
        } else {
          const dados = entrada.data as { email?: string; nome?: string };
          if (toolName === "registrar_contexto" && dados.nome?.trim() && !nomeDoCliente(state, dados.nome)) {
            logger.log({ type: "state_change", change: "nome_nao_informado_removido" });
            delete dados.nome;
          }
          if (toolName === "registrar_contexto") {
            const contexto = entrada.data as { tipo_cliente?: "PF" | "PJ"; ocasiao?: string };
            if (contexto.tipo_cliente && !tipoDoCliente(state, contexto.tipo_cliente)) {
              logger.log({ type: "state_change", change: "tipo_nao_informado_removido" });
              delete contexto.tipo_cliente;
            }
            if (contexto.ocasiao?.trim() && !ocasiaoDoCliente(state, contexto.ocasiao)) {
              logger.log({ type: "state_change", change: "ocasiao_nao_informada_removida" });
              delete contexto.ocasiao;
            }
          }
          if (toolName === "preparar_orcamento" && dados.email && !emailDoCliente(state, dados.email)) {
            // E-mail que o cliente não escreveu (inventado, "", "indisponivel": eval 39 e SP-01 de 01/12) sai: a estimativa vai sem ele.
            logger.log({ type: "state_change", change: "email_nao_informado_removido" });
            delete dados.email;
          }
          try {
            // Entrada já conferida: campo a mais (ex.: telefone inventado) não chega ao handler.
            const execucao = toolDef.handler(entrada.data, state, client);
            output = EFEITOS[toolName] !== undefined ? await execucao : await esperarOuCancelar(execucao, opcoes.signal);
          } catch (err) {
            opcoes.signal?.throwIfAborted();
            output = { erro: translateApiError(err) };
            error = String(err);
          }
        }

        if (error === "nome_nao_informado" || error === "tipo_nao_informado") {
          state.escolhidosSemFicha = (entrada!.data as { itens: { subproduto_id: string; cor?: string }[] }).itens.map((i) => ({ subproduto_id: i.subproduto_id, cor: i.cor }));
        }
        if (toolName === "preparar_orcamento" && (output as { status?: unknown } | null)?.status === "estimativa_pronta") estimativaNoTurno = true;
        if (toolName === "ajustar_previa") {
          const o = output as { status?: unknown; mensagem?: unknown } | null;
          if (o?.status === "encaminhado" && typeof o.mensagem === "string") ajusteEncaminhado = o.mensagem;
        }
        if (toolName === "previa_outras_cores" && (output as { status?: unknown } | null)?.status === "previas_pedidas") outrasCoresNoTurno = true;
        if (toolName === "previa_outro_produto" && (output as { status?: unknown } | null)?.status === "previas_pedidas") outroProdutoNoTurno = true;
        if (["ajuste_pedido", "encaminhado", "previas_pedidas"].includes(String((output as { status?: unknown } | null)?.status))) previaTratada = true;

        // Contagem centralizada de falhas de infraestrutura. Antes cada tool
        // engolia o erro internamente e o contador nunca subia, então a regra
        // "2 falhas seguidas → transferir" só funcionava em criar_orcamento.
        if (isFalhaApi(output)) {
          falhaDeSistemaVista = true;
          state.falhasConsecutivas += 1;
          const erro = (output as { erro?: { erro?: string; alerta?: boolean } }).erro;

          // 401/403 e 412 não esperam a segunda falha (tabela de falhas da Fase 2).
          const imediato = exigeTransferenciaImediata(output);
          // Na 1ª falha só o motivo: se o modelo já transferir, não sai como "outro" (eval 11, 25/10).
          output = { ...(output as object), motivo_sugerido: "falha_sistema" };
          if (imediato || state.falhasConsecutivas >= FALHAS_PARA_TRANSFERIR) {
            output = { ...(output as object), instrucao: "transferir" };
          }
          if (erro?.alerta) {
            logger.log({
              type: "alerta",
              gravidade: "critica",
              motivo: erro.erro ?? "falha_api",
              ferramenta: toolName,
            });
          }
        } else if (error !== "parametros_invalidos" && error !== "unknown_tool" && error !== "motivo_invalido" && error !== "pergunte_a_arte_antes") {
          // Erro do modelo não chega à loja: não prova que a API voltou.
          state.falhasConsecutivas = 0;
        }

        const ordem = output as { instrucao?: unknown; motivo_sugerido?: unknown } | null;
        // Lacuna fica com o modelo: com a base quase vazia, forçar derrubaria quem só consultou de passagem.
        if (ordem?.instrucao === "transferir" && ordem.motivo_sugerido !== "lacuna_conhecimento") {
          transferenciaPendente = motivoForcado(ordem.motivo_sugerido);
          if (transferenciaPendente === "falha_sistema") falhaDeSistemaVista = true;
        }

        logger.log({
          type: "tool_call",
          name: toolName,
          input: toolInput,
          output,
          duration_ms: Date.now() - start,
          error,
        });

        const daFerramenta = (output as { cartoes?: Cartao[] } | null)?.cartoes;
        let paraOModelo = output;
        if (Array.isArray(daFerramenta)) {
          if (toolName === "buscar_produtos") apresentacao = (output as { apresentacao?: ApresentacaoDaBusca }).apresentacao;
          // Busca nova troca a vitrine do turno; detalhe acrescenta ou substitui o cartão do mesmo produto.
          cartoes =
            toolName === "buscar_produtos"
              ? daFerramenta
              : [...cartoes.filter((c) => !daFerramenta.some((n) => n.produto_id === c.produto_id)), ...daFerramenta];
          // Com a legenda à vista, o modelo a copiava no texto (eval 35): ele só fica sabendo que os cartões saíram.
          const {
            cartoes: _enviados,
            apresentacao: _doTextoFixo,
            produtos,
            subprodutos_ativos,
            preco_para_quantidade_a_partir_de: _aPartirDe,
            ...resto
          } = output as Record<string, unknown>;
          // O preço unitário também está no cartão: à vista, o modelo o redigitava. O total da busca fica, para quando o cliente perguntar.
          paraOModelo = {
            ...resto,
            ...(Array.isArray(produtos)
              ? {
                  produtos: produtos.map(({ preco_unitario_na_quantidade: _p, total_estimado, cor_do_total, ...p }) => ({
                    ...p,
                    total_se_o_cliente_perguntar: total_estimado,
                    ...(cor_do_total ? { total_vale_so_para_a_cor: cor_do_total } : {}),
                  })),
                }
              : {}),
            ...(Array.isArray(subprodutos_ativos)
              ? { subprodutos_ativos: subprodutos_ativos.map(({ preco_para_quantidade: _p, ...s }) => s) }
              : {}),
            cartoes_enviados: daFerramenta.length,
          };
        }

        if (toolName === "consultar_conhecimento") {
          const o = output as { resultado?: string; itens?: Array<{ id: string }> };
          const pergunta = String((toolInput as { pergunta?: unknown })?.pergunta ?? "");
          const ids = o.itens?.map((i) => i.id) ?? [];
          for (const id of ids) kbItens.add(id);
          if (o.resultado !== "encontrado") lacunas.push(pergunta);
          logger.log({
            type: "kb_consulta",
            pergunta,
            itens: ids,
            resultado: o.resultado === "encontrado" ? "encontrado" : "lacuna",
          });
        }

        if (toolName === "transferir_humano") {
          const o = output as { status?: string; resumo_para_atendente?: ResumoTransferencia };
          transferred ||= o.status === "transferido";
          if (o.status === "transferido" && o.resumo_para_atendente) {
            transferencia = o.resumo_para_atendente;
            opcoes.aoTransferir?.(transferencia, [...lacunas]);
          }
        }

        const status = (output as { status?: unknown } | null)?.status;
        if (TRATAM_O_ARQUIVO[toolName] !== undefined && status === TRATAM_O_ARQUIVO[toolName]) arquivoTratado = true;
        if (toolName === "preparar_orcamento" && (status === "estimativa_pronta" || status === "ficha_ja_apresentada")) {
          pediuConfirmacao = true;
          itensEstimados ??= chaveDaEntrada(entrada?.data);
        }
        if (EFEITOS[toolName] !== undefined && status === EFEITOS[toolName]) opcoes.aoEfeito?.();
        if (toolName === "iniciar_novo_pedido" && status === EFEITOS.iniciar_novo_pedido) pedidoAbertoNoTurno = true;

        (toolResults as Array<{ type: string; tool_use_id: string; content: string }>).push({
          type: "tool_result",
          tool_use_id: toolId,
          content: JSON.stringify(paraOModelo),
        });
      }

      messages.push({ role: "user", content: toolResults });
      if (pedidoAbertoNoTurno && !janelaDoPedidoNovo) {
        // O resto do turno só vê o pedido que acabou de abrir (spec §11); a chamada e o resultado seguem no fim.
        janelaDoPedidoNovo = true;
        messages.splice(0, messages.length, ...montarJanela(mensagensDoPedido(state), userMessage, true), ...messages.slice(-2));
      }
    } else {
      // end_turn or max_tokens
      const textBlocks = response.content.filter((b) => b.type === "text");
      let text = textBlocks.map((b) => b.text ?? "").join("\n").trim();

      if (semMarcadorInterno(text) !== text) {
        if (!cobrouMarcador) {
          cobrouMarcador = true;
          logger.log({ type: "state_change", change: "marcador_interno_cobrado" });
          messages.push({ role: "assistant", content: response.content });
          const lembraAjuste = previaAjusteLigada() && (state.previas?.length ?? 0) > 0 && !toolsCalled.some((t) => t.name === "ajustar_previa");
          if (lembraAjuste) cobrouPrevia = true; // a cobrança é a mesma: insistindo na promessa, vai ao designer
          messages.push({ role: "user", content: COBRANCA_DE_MARCADOR + (lembraAjuste ? COBRANCA_COM_AJUSTE : "") });
          continue;
        }
        text = semMarcadorInterno(text);
        logger.log({ type: "state_change", change: "marcador_interno_removido" });
      }

      if (escolhaRecusadaNoTurno && !estimativaNoTurno && !transferred) {
        logger.log({ type: "state_change", change: cobrouEscolha ? "escolha_cobrada_ignorada" : "escolha_cobrada" });
        if (!cobrouEscolha) {
          cobrouEscolha = true;
          messages.push({ role: "assistant", content: response.content });
          messages.push({ role: "user", content: cobrancaDeEscolha(userMessage) });
          continue;
        }
      }

      if (TOTAL_SEM_ESTIMATIVA.test(text) && !estimativaNoTurno) {
        // Insistindo, a resposta segue: quem decide é o modelo, o log registra.
        logger.log({ type: "state_change", change: cobrouTotal ? "total_sem_estimativa" : "total_sem_estimativa_cobrado" });
        if (!cobrouTotal) {
          cobrouTotal = true;
          messages.push({ role: "assistant", content: response.content });
          messages.push({ role: "user", content: COBRANCA_DE_TOTAL + (state.fichaPedido ? COBRANCA_DE_RESUMO_REPETIDO : "") });
          continue;
        }
      }

      if (!transferred && !transferenciaPendente && !cobrouTransferencia && PROMETE_TRANSFERIR.test(text)) {
        cobrouTransferencia = true;
        logger.log({ type: "state_change", change: "prometeu_transferir_sem_chamar" });
        messages.push({ role: "assistant", content: response.content });
        messages.push({ role: "user", content: COBRANCA_DE_TRANSFERENCIA });
        continue;
      }

      const semTratar =
        transferred || transferenciaPendente || arquivoTratado ? [] : arquivosDaUltimaMensagem(state);
      if (semTratar.length > 0 && !cobrouArquivo) {
        cobrouArquivo = true;
        logger.log({ type: "state_change", change: "arquivo_sem_ferramenta" });
        messages.push({ role: "assistant", content: response.content });
        messages.push({ role: "user", content: cobrancaDoArquivo(semTratar.map((a) => a.nome)) });
        continue;
      }
      if (semTratar.length > 0 && AFIRMA_QUE_TRATOU.test(text)) {
        // Ignorou a cobrança e diz que registrou ou enviou: o designer vê a foto e decide. Sem afirmar, não era arte (comprovante, print).
        const input = { motivo: "referencia_uniforme" as const, observacao: "automática: o modelo não tratou o arquivo" };
        toolsCalled.push({ name: "encaminhar_design", inputSummary: JSON.stringify(input).slice(0, 120) });
        const o = await encaminharDesignHandler(input, state, client);
        logger.log({ type: "tool_call", name: "encaminhar_design", input, output: o, duration_ms: 0 });
        if (o.status === "encaminhado") text = o.mensagem;
        else transferenciaPendente = "outro";
      }

      if (!transferred && !transferenciaPendente && semTratar.length === 0) {
        const chamou = (...nomes: string[]) => toolsCalled.some((t) => nomes.includes(t.name));
        if (state.previas?.length && !previaTratada && prometePrevia(text, userMessage, previaEmProducao(state))) {
          logger.log({ type: "state_change", change: cobrouPrevia ? "previa_prometida_ao_design" : "previa_prometida_sem_ferramenta" });
          if (!cobrouPrevia) {
            cobrouPrevia = true;
            messages.push({ role: "assistant", content: response.content });
            messages.push({ role: "user", content: cobrancaDePrevia(podeVerOutraCor) });
            continue;
          }
          const input = { motivo: "ajuste_de_arte" as const, observacao: `Pedido de ajuste na prévia: ${userMessage}`.slice(0, 500) };
          toolsCalled.push({ name: "encaminhar_design", inputSummary: JSON.stringify(input).slice(0, 120) });
          const o = await encaminharDesignHandler(input, state, client);
          logger.log({ type: "tool_call", name: "encaminhar_design", input, output: o, duration_ms: 0 });
          if (o.status === "encaminhado") ajusteEncaminhado = MENSAGEM_AJUSTE_AO_DESIGN;
          else transferenciaPendente = "outro";
        } else if (cartoes.length === 0 && !falhaDeSistemaVista && !cobrouBusca && prometeBuscar(text)) {
          cobrouBusca = true;
          logger.log({ type: "state_change", change: "prometeu_buscar_sem_chamar" });
          messages.push({ role: "assistant", content: response.content });
          messages.push({ role: "user", content: COBRANCA_DE_BUSCA });
          continue;
        } else if (
          !cobrouOpcoes &&
          temProdutoRedigitado(text) &&
          // Com estas no turno, a lista veio da ferramenta (itens do pedido, resumo, resposta da base), não da memória
          !chamou("buscar_produtos", "detalhar_produto", "preparar_orcamento", "consultar_pedido", "andamento_pedido", "consultar_conhecimento")
        ) {
          cobrouOpcoes = true;
          logger.log({ type: "state_change", change: "opcoes_redigitadas_sem_busca" });
          messages.push({ role: "assistant", content: response.content });
          messages.push({ role: "user", content: COBRANCA_DE_OPCOES });
          continue;
        }
      }

      if (transferenciaPendente && !transferred) {
        const input = {
          motivo: transferenciaPendente,
          prioridade: "normal" as const,
          observacao: "automática: o modelo ignorou a instrução",
        };
        toolsCalled.push({ name: "transferir_humano", inputSummary: JSON.stringify(input).slice(0, 120) });
        const o = await transferirHumanoHandler(input, state, client);
        logger.log({ type: "tool_call", name: "transferir_humano", input, output: o, duration_ms: 0 });
        // Só o motivo de instrução de ferramenta é forçado; a recusa (orcamento_para_emitir sem ficha) não chega aqui.
        if (o.status === "transferido") {
          transferred = true;
          transferencia = o.resumo_para_atendente;
          opcoes.aoTransferir?.(o.resumo_para_atendente, [...lacunas]);
          opcoes.aoEfeito?.();
          text = MENSAGEM_TRANSFERENCIA;
        }
      }

      if (transferred && transferencia?.motivo === "orcamento_para_emitir") {
        text = transferencia.previa_enviada ? `${MENSAGEM_ORCAMENTO_PARA_EMITIR} ${PREVIA_ILUSTRATIVA_CLIENTE}` : MENSAGEM_ORCAMENTO_PARA_EMITIR;
      }

      // O resumo do orçamento vai como veio, com tópicos e valores: não passa pelo filtro.
      const comResumo = toolsCalled.some((t) => t.name === "preparar_orcamento");
      // Só na busca: o detalhar traz avisos (sem estoque, abaixo do mínimo, sem quantidade) que o texto precisa dizer.
      const soBusca = toolsCalled.some((t) => t.name === "buscar_produtos") && !toolsCalled.some((t) => t.name === "detalhar_produto");
      if (!transferred && !comResumo && soBusca && cartoes.length > 0) {
        const primeiroContato = !state.historico.some((m) => m.role === "assistant");
        const nome = state.cliente.nome ?? state.cliente.nomeWhatsapp;
        const saudacao = primeiroContato ? `Olá${nome ? `, ${nome}` : ""}! Sou a ${config.assistantName}, da ${config.storeName} 😊` : undefined;
        const doCliente = [...mensagensDoPedido(state).filter((m) => m.role === "user").map((m) => m.content), userMessage].join("\n");
        const ausente = modeloQueNaoTemos(text, doCliente, cartoes);
        const naoTemos = ausente && !(await catalogoTemModelo(ausente)) ? ausente : undefined;
        if (naoTemos) logger.log({ type: "state_change", change: "modelo_que_nao_temos" });
        text = textoDosCartoes(cartoes.length, saudacao, naoTemos, apresentacao);
        logger.log({ type: "state_change", change: "texto_fixo_com_cartao" });
      } else if (!transferred && !comResumo) {
        const limpo = semRepetirCartoes(text);
        if (limpo !== text) logger.log({ type: "state_change", change: "cartao_redigitado_removido" });
        text = limpo;
      }

      // Escalado ao designer, o modelo dizia "Ajustei o tamanho da logo" (SP-25 de 03/12)
      if (ajusteEncaminhado && !transferred) text = ajusteEncaminhado;

      // O modelo reescrevia o resumo e tirava o aviso de preço (SP-27 de 03/12)
      if (estimativaNoTurno && !transferred && !text.includes(AVISO_ESTIMATIVA)) {
        text = [text, `_${AVISO_ESTIMATIVA}_`].filter(Boolean).join("\n\n");
        logger.log({ type: "state_change", change: "aviso_da_estimativa_acrescentado" });
      }

      // Fim do turno: a trava vê o estado já mexido pelas ferramentas (registrar_arte bloqueia, pedido novo libera).
      const pedeArte =
        !transferred && !pediuConfirmacao && !pedidoAbertoNoTurno && cartoes.length === 0 && perguntasDeDesignLiberadas(state, score) && (await temSinalDeArte(state));
      // O atendente pode ter assumido enquanto o modelo classificava: a resposta da Lia não sai
      opcoes.signal?.throwIfAborted();
      if (pedeArte) {
        // Com o job aberto no design, a pergunta contradiria a mensagem do encaminhamento; o ciclo fica marcado.
        const encaminhou = toolsCalled.some((t) => t.name === "encaminhar_design");
        if (!encaminhou && !PEDIU_A_ARTE.test(text)) text = [text, PERGUNTA_DE_DESIGN].filter(Boolean).join("\n\n");
        state.perguntasDesignNoCiclo = state.ciclo ?? 0;
        logger.log({ type: "state_change", change: "perguntas_de_design" });
      }

      enviarLogosAoDesign(state);

      // Prévia automática: o job de design tem a vez. No turno da estimativa ela vai junto: no seguinte a confirmação transfere
      // e a prévia nunca saía (SP-21 de 02/12)
      if (!transferred && !toolsCalled.some((t) => t.name === "encaminhar_design")) {
        const frase = await pedirPreviaNoFimDoTurno(state, client, logger);
        opcoes.signal?.throwIfAborted();
        // Pedidas as outras cores, o modelo descrevia prévias que ainda não existiam (teste ao vivo de 03/12): vale só a frase
        if (frase) text = outrasCoresNoTurno || outroProdutoNoTurno ? frase : [semPassarAoDesign(text), frase].filter(Boolean).join("\n\n");
        // CRM fora, limite do dia ou produto sem foto: o texto do modelo já contava com a prévia
        else if (outroProdutoNoTurno) text = PREVIA_NAO_SAIU;
      }

      logger.log({
        type: "response_sent",
        content: text,
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        ...(kbItens.size > 0 ? { kb_itens: [...kbItens] } : {}),
        ...usoDoTurno.totais(),
      });

      // O histórico guarda o que o cliente viu: o modelo do turno seguinte e o CRM leem os cartões daqui.
      const visto = [text, ...cartoes.map((c) => c.legenda)].filter(Boolean).join("\n\n");
      if (visto) addMessage(state, "assistant", visto);
      continueLoop = false;

      return resultado(text);
    }
  }

  return resultado(null);
}
