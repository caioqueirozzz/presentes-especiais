import type { Cotacao } from "../catalogo/cotacao.js";
import { createHash } from "crypto";
import { v4 as uuidv4 } from "uuid";
import { markdownParaWhatsApp } from "../contrato/texto.js";

export interface Mensagem {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

export interface ArteRegistrada {
  ref: string;
  arquivo: string;
  posicao?: string;
  cores?: string;
}

export interface ArquivoRecebido {
  nome: string;
  caminho: string;
  mime: string;
  bytes: number;
  /** Quando a mensagem chegou: o CRM deixa de fora do job novo o que é do pedido anterior. */
  recebidoEm?: string;
}

/**
 * Estimativa que o cliente confirma e o atendente emite (requisito R5 da loja: o agente estima, quem emite
 * é pessoa). Fica no estado até a transferência com motivo orcamento_para_emitir.
 */
export interface FichaPedido {
  /**
   * Última mensagem do cliente quando o resumo foi gerado (hash do texto, ver marcaUltimaMensagemCliente).
   * A transferência só vale depois de uma mensagem nova do cliente: a confirmação.
   */
  mensagemDoResumo: string;
  resumo: {
    tipo: "PF" | "PJ";
    nome: string;
    email: string;
    telefone: string;
    itens: Array<{
      subproduto_id: string;
      cor: string;
      nome_produto: string;
      quantidade: number;
      preco_unitario: number;
      subtotal: number;
    }>;
    total_estimado: number;
    prazo_desejado?: string;
    personalizacao?: string;
    observacoes?: string;
    arte_refs: string[];
  };
}

export interface CorDoProduto {
  subproduto_id: string;
  cor: string;
}

export interface ProdutoDetalhado {
  id: string;
  nome: string;
  cores: CorDoProduto[];
  /** A cor em que o cliente quis este produto: é a da prévia enquanto não há estimativa. */
  corPedida?: string;
  /** Pediu uma cor que este produto não tem (ou sem estoque): não há prévia a montar até ele dizer outra. */
  corRecusada?: boolean;
}

export interface ConversationState {
  conversaId: string;
  telefone: string;
  modo: "ia" | "humano";
  /** "whatsapp": arte só a partir de arquivo que chegou de verdade. Ausente no CLI e nos evals locais. */
  canal?: "whatsapp";
  cliente: {
    tipo?: "PF" | "PJ";
    nome?: string;
    email?: string;
    /** Nome de perfil do WhatsApp, já limpo (ver limparNomeWhatsapp). É o "Olá, Fulano" da abertura. */
    nomeWhatsapp?: string;
    empresa?: string;
  };
  /**
   * Memória contextual: o que o cliente contou e precisa ser lembrado mesmo depois que a mensagem
   * sai da janela de histórico mandada ao modelo. Preenchida por registrar_contexto.
   */
  memoria?: {
    fatos: string[];
  };
  necessidade: {
    ocasiao?: string;
    quantidade?: number;
    precoMaxUnitario?: number;
    /** Valor total que o cliente quer gastar (reais). */
    orcamentoTotal?: number;
    dataLimite?: string;
  };
  produtosDiscutidos: string[];
  /** id → nome de tudo que entrou em produtosDiscutidos: a ficha do atendente mostra nome, não id. */
  nomesProdutos?: Record<string, string>;
  /** A última lista de buscar_produtos, na ordem mostrada: é a que "a primeira opção" aponta. */
  ultimasOpcoes?: Array<{ id: string; nome: string; cores?: CorDoProduto[]; corPedida?: string }>;
  /** Tudo o que buscar_produtos já mostrou neste pedido: "não gostei, tem outras?" traz as seguintes, não as mesmas. */
  produtosMostrados?: string[];
  /** Marca da última mensagem do cliente quando a lista foi mostrada: a escolha tem de vir depois dela. */
  ultimasOpcoesApos?: string;
  /** Última recusa por escolha_nao_informada: os itens e a mensagem do cliente daquele turno. */
  escolhaRecusada?: { itens: string; mensagem: string };
  /** O que o cliente escolheu quando faltou só o nome ou PF/PJ para a ficha: dá a cor da prévia até ela existir. */
  escolhidosSemFicha?: Array<{ subproduto_id: string; cor?: string }>;
  /**
   * A última busca, quando ela falhou só por estoque: repeti-la daria no mesmo, e "outras opções" vira busca ampla
   * (conversa de 04/12). Some na busca seguinte que não falhar assim e no pedido novo.
   */
  buscaSemEstoque?: { tipo: string; consulta: string; cor?: string; quantidade?: number; em: string };
  /** Os últimos de detalhar_produto, o mais recente primeiro: sem isto o subproduto_id da cor some no turno seguinte. */
  produtosDetalhados?: ProdutoDetalhado[];
  /**
   * subproduto_id → produto_id. GET /product (listagem) não traz subprodutos,
   * então só dá para resolver um subproduto via GET /product/{id}. O mapa é
   * preenchido por buscar_produtos e detalhar_produto.
   */
  subprodutoParaProduto: Record<string, string>;
  artes: ArteRegistrada[];
  /** Arquivos que chegaram pelo WhatsApp (gravados pela ponte). Ausente em estados salvos antes da Fase 4. */
  arquivosRecebidos?: ArquivoRecebido[];
  fichaPedido?: FichaPedido;
  /** Preços exatos do site já consultados nesta conversa (chave `subproduto_id:quantidade`), válidos por 1 h. */
  cotacoes?: Record<string, Cotacao>;
  /**
   * A estimativa que o cliente confirmou e foi para a equipe emitir. fichaPedido some na transferência;
   * isto fica: é o registro de que a triagem terminou (o CRM qualifica o lead como quente por ele).
   */
  orcamentoEnviado?: FichaPedido["resumo"] & { enviado_em: string };
  /**
   * Quantas vezes um cliente que já comprou começou um pedido novo (iniciar_novo_pedido). O CRM compara com o
   * ciclo do lead: subiu, o lead volta para prospecção e qualificação. Ausente = 0 (nunca recomeçou).
   */
  ciclo?: number;
  /** Ciclo (pedido) em que a Lia já fez as perguntas de design. Ausente = ainda não perguntou. */
  perguntasDesignNoCiclo?: number;
  /** Prévias pedidas no pedido atual, uma entrada por arte×produto×cor. iniciar_novo_pedido zera. */
  previas?: Array<{
    arteRef: string;
    produtoId: string;
    produtoNome: string;
    cor?: string;
    /** Da cor da prévia: o orçamento usa este código mesmo depois de o cliente ver outros produtos. */
    subprodutoId?: string;
    /** Quantas prévias o CRM aceitou para o par: 1 é a original; o limite é 3. */
    pedidas: number;
    /** Id da última prévia no CRM: o ajuste parte dela. */
    ultimaId: string;
    escalada?: boolean;
  }>;
  /** Cores que o cliente pediu ver na prévia além da 1ª (previa_outras_cores). iniciar_novo_pedido zera. */
  coresPedidasNaPrevia?: string[];
  /** Cores do produto fora do pedido que o cliente quis ver ("e em verde?"): só geram prévia. iniciar_novo_pedido zera. */
  coresExtrasNaPrevia?: Array<{ produtoId: string; cor: string }>;
  /** Produtos fora do pedido em que o cliente quis ver a logo (previa_outro_produto): valem só até o fim do turno. */
  produtosExtrasNaPrevia?: Array<{ id: string; nome: string; cor?: string }>;
  /** Último veredito do modelo sobre o sinal de arte: vale enquanto o ciclo e os candidatos forem os mesmos. */
  sinalDeArte?: { ciclo: number; candidatos: number; tem: boolean };
  /** Quando o pedido novo em andamento começou: o que veio antes dele é de pedidos anteriores. */
  novoPedidoIniciadoEm?: string;
  /** Logos registradas no turno, que vão ao design no fim dele (caminhos em arquivosRecebidos) */
  logosParaDesign?: string[];
  /** Resumo dos pedidos anteriores (o que foi apurado antes de cada iniciar_novo_pedido), o mais recente por último. */
  pedidosAnteriores?: Array<{
    encerrado_em: string;
    ocasiao?: string;
    quantidade?: number;
    produtos: string[];
    total_estimado?: number;
    /** Itens da estimativa, sem preço: "igual ao último" detalha de novo para mostrar as fotos e o preço de hoje. */
    itens?: Array<{ produto_id?: string; subproduto_id: string; nome_produto: string; cor: string; quantidade: number }>;
  }>;
  /**
   * A última transferência para uma pessoa. A pendente some ao concluir o turno; esta fica para o CRM saber o
   * motivo (reclamação e cancelamento/estorno marcam o contato como urgente).
   */
  ultimaTransferencia?: { motivo: string; prioridade: "normal" | "alta"; observacao?: string; em: string };
  falhasConsecutivas: number;
  falhasValidacaoPedido: number;
  /** Consultas de pedido nesta conversa — teto contra varredura de códigos. */
  consultasPedido: number;
  historico: Mensagem[];
}

export function createInitialState(telefone: string): ConversationState {
  return {
    conversaId: uuidv4(),
    telefone,
    modo: "ia",
    cliente: {},
    necessidade: {},
    produtosDiscutidos: [],
    subprodutoParaProduto: {},
    artes: [],
    arquivosRecebidos: [],
    falhasConsecutivas: 0,
    falhasValidacaoPedido: 0,
    consultasPedido: 0,
    historico: [],
  };
}

/**
 * O pedido atual: as mensagens a partir da que o abriu (spec do design, §11). Janela do modelo, sinal de arte e
 * "pedido vazio" leem daqui, para não misturar pedidos. O pedido abre durante o turno, depois de a mensagem que pediu
 * chegar: o corte recua sobre as mensagens do cliente logo antes da primeira gravada depois da abertura.
 */
export function mensagensDoPedido(state: ConversationState): Mensagem[] {
  const inicio = state.novoPedidoIniciadoEm;
  if (!inicio) return state.historico;
  const h = state.historico;
  let corte = h.findIndex((m) => m.timestamp > inicio);
  if (corte === -1) corte = h.length;
  while (corte > 0 && h[corte - 1].role === "user") corte--;
  return h.slice(corte);
}

export function addMessage(
  state: ConversationState,
  role: "user" | "assistant",
  content: string
): void {
  state.historico.push({ role, content, timestamp: new Date().toISOString() });
}

/**
 * Identifica a última mensagem do cliente no histórico (ou "" se ainda não houver) pelo CONTEÚDO.
 * Pelo timestamp não serve: o lote que falha e a ponte reenvia volta ao histórico com hora nova,
 * e a nova tentativa passaria por confirmação sem o cliente ter visto o resumo.
 * Efeito colateral aceito: confirmar com o mesmo texto exato da mensagem do resumo pede a confirmação de novo.
 */
export function marcaUltimaMensagemCliente(state: ConversationState): string {
  const m = [...state.historico].reverse().find((x) => x.role === "user");
  return m ? marcaDaMensagem(m.content) : "";
}

export const marcaDaMensagem = (conteudo: string) => createHash("sha256").update(conteudo.trim()).digest("hex").slice(0, 16);

/** O fim da conversa para o atendente, no formato que o WhatsApp mostra (o cliente recebeu assim, não em Markdown). */
export function ultimasMensagens(state: ConversationState): string {
  return state.historico
    .slice(-4)
    .map((m) => `[${m.role}]: ${markdownParaWhatsApp(m.content)}`)
    .join("\n");
}

/** Cobre "me fala da primeira, e da segunda? fico com a primeira". */
const PRODUTOS_DETALHADOS_GUARDADOS = 3;

/** O mais recente primeiro: é daqui que o subproduto_id da cor chega ao turno seguinte. */
export function lembrarDetalhado(state: ConversationState, detalhado: ProdutoDetalhado): void {
  // Detalhado de novo sem cor: vale a que ele já tinha dito
  const corPedida = detalhado.corPedida ?? state.produtosDetalhados?.find((d) => d.id === detalhado.id)?.corPedida;
  state.produtosDetalhados = [{ ...detalhado, ...(corPedida ? { corPedida } : {}) }, ...(state.produtosDetalhados ?? []).filter((d) => d.id !== detalhado.id)].slice(
    0,
    PRODUTOS_DETALHADOS_GUARDADOS
  );
}

/** Os produtos discutidos pelo nome, para o atendente; id sem nome conhecido fica como está. */
export function nomesDosProdutos(state: ConversationState): string[] {
  // As listas recentes cobrem estados gravados antes de nomesProdutos existir.
  const recentes = new Map([...(state.produtosDetalhados ?? []), ...(state.ultimasOpcoes ?? [])].map((p) => [p.id, p.nome]));
  return state.produtosDiscutidos.map((id) => state.nomesProdutos?.[id] ?? recentes.get(id) ?? id);
}

export function discutirProduto(state: ConversationState, id: string, nome: string): void {
  if (!state.produtosDiscutidos.includes(id)) state.produtosDiscutidos.push(id);
  state.nomesProdutos = { ...state.nomesProdutos, [id]: nome };
}

export function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, "");
}

export function phoneMatches(phone1: string, phone2: string): boolean {
  const a = normalizePhone(phone1);
  const b = normalizePhone(phone2);
  if (a === b) return true;
  // compare with/without country code 55
  const strip55 = (p: string) => (p.startsWith("55") && p.length > 11 ? p.slice(2) : p);
  return strip55(a) === strip55(b);
}

/**
 * Nome de perfil do WhatsApp em condição de virar "Olá, Fulano": sem emoji nem símbolo,
 * espaços colapsados. Perfil só com número, ponto ou emoji não é nome: undefined.
 */
export function limparNomeWhatsapp(nome: string | undefined): string | undefined {
  if (!nome) return undefined;
  const limpo = nome
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\s'.-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return /\p{L}{2,}/u.test(limpo) ? limpo : undefined;
}
