import { describe, expect, it } from "vitest";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";

const client = new MockBrindeMeClient();

function comEstimativa() {
  const state = createInitialState("5583999990000");
  state.subprodutoParaProduto = { "sq-preto": "squeeze", "cn-branca": "caneca" };
  state.fichaPedido = {
    mensagemDoResumo: "x",
    resumo: {
      tipo: "PF", nome: "Ana", email: "ana@exemplo.com", telefone: "5583999990000", arte_refs: [], total_estimado: 1323.4,
      itens: [
        { subproduto_id: "sq-preto", cor: "Preto", nome_produto: "Squeeze", quantidade: 30, preco_unitario: 8.98, subtotal: 269.4 },
        { subproduto_id: "cn-branca", cor: "Branco", nome_produto: "Caneca", quantidade: 50, preco_unitario: 21.08, subtotal: 1054 },
      ],
    },
  };
  addMessage(state, "user", "pode enviar");
  addMessage(state, "assistant", "Enviado!");
  addMessage(state, "user", "quero fazer um novo pedido");
  return state;
}

describe("pedido anterior guarda os itens (SP-03 e SP-04 de 01/12)", () => {
  it("novo pedido guarda os itens da estimativa anterior, com o produto e sem preço", async () => {
    const state = comEstimativa();
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.pedidosAnteriores?.[0].itens).toEqual([
      { produto_id: "squeeze", subproduto_id: "sq-preto", nome_produto: "Squeeze", cor: "Preto", quantidade: 30 },
      { produto_id: "caneca", subproduto_id: "cn-branca", nome_produto: "Caneca", cor: "Branco", quantidade: 50 },
    ]);
  });

  it("sem estimativa anterior: sem itens", async () => {
    const state = createInitialState("5583999990000");
    state.produtosDiscutidos = ["Caneta"];
    addMessage(state, "user", "50 canetas");
    addMessage(state, "assistant", "Separei estas.");
    addMessage(state, "user", "quero fazer um novo pedido");
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.pedidosAnteriores?.[0].itens).toBeUndefined();
  });
});
