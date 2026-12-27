import { z } from "zod";
import { guardarDadosDitos } from "../agent/dadosDoCliente.js";
import { mensagensDoPedido, type ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { arquivosDaUltimaMensagem } from "./registrarArte.js";
// Sem campos: o que o cliente quer está na mensagem que abriu o pedido (o campo trazia o produto do pedido anterior)
export const iniciarNovoPedidoSchema = z.object({});

export type IniciarNovoPedidoInput = z.infer<typeof iniciarNovoPedidoSchema>;

/** O cliente falou algo no pedido depois da primeira resposta, sem contar o turno atual (o modelo quase nunca registra). */
function clienteFalouNoPedido(state: ConversationState): boolean {
  const doPedido = mensagensDoPedido(state);
  let fim = doPedido.length;
  while (fim > 0 && doPedido[fim - 1].role === "user") fim--;
  const resposta = doPedido.findIndex((m) => m.role === "assistant");
  return resposta !== -1 && doPedido.slice(resposta, fim).some((m) => m.role === "user");
}

/** Nada apurado ainda desde o último recomeço: chamar de novo não abre outro ciclo. */
function cicloAindaVazio(state: ConversationState): boolean {
  const n = state.necessidade;
  return (
    !clienteFalouNoPedido(state) &&
    Boolean(state.novoPedidoIniciadoEm) &&
    !state.fichaPedido &&
    !state.orcamentoEnviado &&
    state.produtosDiscutidos.length === 0 &&
    !n.quantidade &&
    !n.ocasiao
  );
}

/**
 * Cliente que já comprou (ou que já tem um pedido em produção) quer fazer um pedido NOVO.
 * Guarda o resumo do que foi apurado antes, limpa o que é do pedido (necessidade, produtos, estimativa,
 * artes) e mantém quem é o cliente (nome, PF/PJ, e-mail, empresa, memória). O CRM vê o ciclo subir e
 * devolve o lead para prospecção e qualificação, sem misturar com os pedidos que já existem.
 */
export async function iniciarNovoPedidoHandler(input: IniciarNovoPedidoInput, state: ConversationState, _client: BrindeMeClient) {
  if (cicloAindaVazio(state)) {
    return { status: "ja_em_novo_pedido", instrucao_ao_agente: "O pedido novo já está aberto: siga a triagem." };
  }

  const agora = new Date().toISOString();
  const anterior = state.orcamentoEnviado ?? state.fichaPedido?.resumo;
  const temAlgo =
    anterior || state.produtosDiscutidos.length > 0 || state.necessidade.quantidade || state.necessidade.ocasiao;
  if (temAlgo) {
    state.pedidosAnteriores = [
      ...(state.pedidosAnteriores ?? []),
      {
        encerrado_em: agora,
        ...(state.necessidade.ocasiao ? { ocasiao: state.necessidade.ocasiao } : {}),
        ...(state.necessidade.quantidade ? { quantidade: state.necessidade.quantidade } : {}),
        produtos: anterior?.itens.map((i) => i.nome_produto) ?? state.produtosDiscutidos.slice(0, 5),
        ...(anterior ? { total_estimado: anterior.total_estimado } : {}),
        ...(anterior
          ? {
              itens: anterior.itens.map((i) => ({
                ...(state.subprodutoParaProduto[i.subproduto_id] ? { produto_id: state.subprodutoParaProduto[i.subproduto_id] } : {}),
                subproduto_id: i.subproduto_id,
                nome_produto: i.nome_produto,
                cor: i.cor,
                quantidade: i.quantidade,
              })),
            }
          : {}),
      },
    ].slice(-5);
  }

  // As mensagens do pedido que fecha saem da janela do modelo: o que o cliente disse de si fica em `cliente`
  guardarDadosDitos(state, mensagensDoPedido(state));
  state.necessidade = {};
  state.produtosDiscutidos = [];
  state.ultimasOpcoes = undefined;
  state.produtosMostrados = undefined;
  state.buscaSemEstoque = undefined;
  state.escolhaRecusada = undefined;
  state.escolhidosSemFicha = undefined;
  state.produtosDetalhados = undefined;
  state.previas = undefined;
  state.coresPedidasNaPrevia = undefined;
  state.coresExtrasNaPrevia = undefined;
  state.produtosExtrasNaPrevia = undefined;
  state.fichaPedido = undefined;
  state.orcamentoEnviado = undefined;
  // A arte que o cliente mandou nesta mensagem é do pedido novo: registrar_arte pode ter vindo antes, no mesmo turno
  const daMensagem = arquivosDaUltimaMensagem(state);
  const doTurno = new Set(daMensagem.flatMap((f) => [f.caminho, f.nome]));
  state.artes = state.artes.filter((a) => doTurno.has(a.arquivo));
  state.ciclo = (state.ciclo ?? 0) + 1;
  // O pedido começa na mensagem que o abriu: o arquivo dela chegou antes desta ferramenta rodar
  state.novoPedidoIniciadoEm = daMensagem.map((f) => f.recebidoEm).filter((t): t is string => Boolean(t)).sort()[0] ?? agora;

  return {
    status: "novo_pedido_iniciado",
    instrucao_ao_agente:
      "Este é um pedido NOVO e separado dos pedidos que o cliente já tem (cite esses só pelo código, se ele perguntar). Faça a triagem normal: o que procura, quantidade, ocasião, prazo. Não pergunte de novo o que já está em cliente (nome, PF/PJ, e-mail, empresa). Se já souber o que ele quer, chame buscar_produtos agora.",
  };
}
