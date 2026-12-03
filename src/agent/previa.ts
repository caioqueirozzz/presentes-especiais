import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { previaCrm } from "../integrations/crm/previa.js";
import type { Logger } from "../logging/logger.js";
import type { ArquivoRecebido, ConversationState } from "./state.js";

/*
 * Gatilho da prévia automática (spec de 02/12, §5): no fim do turno, com uma logo em imagem e um produto definido,
 * o agente pede ao CRM a prévia da logo no produto. Decidido pelo código: o prompt da Lia não muda.
 */

/**
 * Marcadores que o evento previa_enviada grava no histórico (texto montado pelo worker do CRM, numa linha só).
 * São do sistema: a trava de envio não deixa o modelo repeti-los ao cliente.
 */
export const MARCADOR_PREVIA = "[Prévia enviada ao cliente:";
export const MARCADOR_PREVIA_FALHOU = "[Não foi possível gerar a prévia; o caso foi para a equipe de design]";

export const FRASE_PREVIA =(nome: string) => `Vou montar uma prévia com a sua logo no produto ${nome} e te mando aqui em instantes.`;

const MIMES_PREVIA = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);

/** O pedido atual: o mesmo par logo×produto num pedido novo ganha prévia nova. */
export const pedidoRef = (state: Pick<ConversationState, "novoPedidoIniciadoEm" | "conversaId">) => state.novoPedidoIniciadoEm ?? state.conversaId;

/** Os arquivos do pedido atual: num pedido novo, só os que chegaram depois que ele começou (arquivo sem data entra). */
export function arquivosDoPedido(state: Pick<ConversationState, "arquivosRecebidos" | "novoPedidoIniciadoEm">): ArquivoRecebido[] {
  const inicio = state.novoPedidoIniciadoEm;
  return (state.arquivosRecebidos ?? []).filter((a) => !inicio || !a.recebidoEm || a.recebidoEm >= inicio);
}

type Produto = { id: string; nome: string; cor?: string };

function doItemUnico(state: ConversationState, itens: Array<{ subproduto_id: string; cor: string; nome_produto: string }> | undefined): Produto | null {
  if (itens?.length !== 1) return null;
  const id = state.subprodutoParaProduto[itens[0].subproduto_id];
  return id ? { id, nome: itens[0].nome_produto, cor: itens[0].cor } : null;
}

/** Ficha de 1 item, depois orçamento enviado de 1 item, depois o único produto detalhado. A cor só vem do orçamento. */
export function produtoInequivoco(state: ConversationState): Produto | null {
  const p = candidato(state);
  // Busca nova sem o produto: o cliente mudou de assunto e a ficha ficou do pedido anterior (teste real de 03/12)
  const opcoes = state.ultimasOpcoes ?? [];
  return p && (opcoes.length === 0 || opcoes.some((o) => o.id === p.id)) ? p : null;
}

function candidato(state: ConversationState): Produto | null {
  const daFicha = state.fichaPedido?.resumo.itens;
  if (daFicha?.length === 1) return doItemUnico(state, daFicha);
  const doOrcamento = state.orcamentoEnviado?.itens;
  if (doOrcamento?.length === 1) return doItemUnico(state, doOrcamento);
  const detalhados = state.produtosDetalhados ?? [];
  return detalhados.length === 1 ? { id: detalhados[0].id, nome: detalhados[0].nome } : null;
}

/** A última arte registrada cujo arquivo chegou pelo WhatsApp em imagem (PDF não dispara). */
export function arteParaPrevia(state: ConversationState): { arteRef: string; arquivo: ArquivoRecebido; posicao?: string } | null {
  for (const arte of [...state.artes].reverse()) {
    const arquivo = state.arquivosRecebidos?.find((a) => a.caminho === arte.arquivo);
    if (arquivo && MIMES_PREVIA.has(arquivo.mime)) return { arteRef: arte.ref, arquivo, ...(arte.posicao ? { posicao: arte.posicao } : {}) };
  }
  return null;
}

/** Devolve a frase a acrescentar à resposta, ou null quando a prévia não foi pedida. Nunca lança. */
export async function pedirPreviaNoFimDoTurno(state: ConversationState, client: BrindeMeClient, logger: Logger): Promise<string | null> {
  if (state.canal !== "whatsapp" || state.modo !== "ia") return null;
  const arte = arteParaPrevia(state);
  const produto = arte && produtoInequivoco(state);
  if (!arte || !produto) return null;
  if (state.previas?.some((p) => p.arteRef === arte.arteRef && p.produtoId === produto.id)) return null;

  try {
    const imagemUrl = (await client.getProduct(produto.id)).images?.[0]?.url;
    if (!imagemUrl) {
      logger.log({ type: "state_change", change: "previa_sem_foto" });
      return null;
    }
    const ref = pedidoRef(state);
    const r = await previaCrm.pedir({
      telefone: state.telefone,
      pedidoRef: ref,
      idempotencia: `${ref}:${arte.arteRef}:${produto.id}:v1`,
      arteRef: arte.arteRef,
      logo: arte.arquivo,
      produto: { ...produto, imagemUrl },
      ...(arte.posicao ? { posicao: arte.posicao } : {}),
    });
    (state.previas ??= []).push({ arteRef: arte.arteRef, produtoId: produto.id, produtoNome: produto.nome, pedidas: r.versao, ultimaId: r.previaId });
    // Logo reenviada para um par que o CRM já tem: a prévia que existe já saiu (ou não vai sair); prometer de novo seria falso
    if (r.status !== "PENDENTE" && r.status !== "GERADA") {
      logger.log({ type: "state_change", change: `previa_ja_existente: ${r.status}` });
      return null;
    }
    logger.log({ type: "state_change", change: "previa_pedida" });
    return FRASE_PREVIA(produto.nome);
  } catch (err) {
    logger.log({ type: "state_change", change: `previa_crm_falhou: ${String(err).slice(0, 200)}` });
    return null;
  }
}
