import { describe, expect, it } from "vitest";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";

const client = new MockBrindeMeClient();

function conversa(...doCliente: string[]) {
  const state = createInitialState("5583999990000");
  state.produtosDiscutidos = ["Caneca"];
  for (const texto of doCliente) {
    addMessage(state, "user", texto);
    addMessage(state, "assistant", "Certo!");
  }
  addMessage(state, "user", "quero fazer outro pedido, 100 canetas");
  return state;
}

describe("dados do cliente valem para a conversa inteira (menor 5 da revisão de 30/11)", () => {
  it("nome, e-mail e PJ ditos no pedido que não chegou a orçamento continuam no estado", async () => {
    const state = conversa("50 canecas, é para a minha empresa", "meu nome é ana lúcia, e-mail Ana@Exemplo.com.");
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.cliente).toMatchObject({ nome: "Ana Lúcia", email: "ana@exemplo.com", tipo: "PJ" });
  });

  it("o que já estava registrado não é trocado", async () => {
    const state = conversa("me chamo joão, sou pessoa física, joao@exemplo.com");
    state.cliente = { nome: "João Pedro", email: "jp@exemplo.com", tipo: "PJ" };
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.cliente).toMatchObject({ nome: "João Pedro", email: "jp@exemplo.com", tipo: "PJ" });
  });

  it("o nome para antes do resto da frase", async () => {
    const state = conversa("me chamo carla e quero 30 squeezes");
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.cliente.nome).toBe("Carla");
  });

  it("sem o cliente dizer, nada é presumido", async () => {
    const state = conversa("50 canecas brancas", "pode ser a primeira");
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.cliente).toEqual({});
  });

  it("sinais de PF e de PJ juntos: não decide", async () => {
    const state = conversa("presente de aniversário da empresa");
    await iniciarNovoPedidoHandler({}, state, client);
    expect(state.cliente.tipo).toBeUndefined();
  });
});
