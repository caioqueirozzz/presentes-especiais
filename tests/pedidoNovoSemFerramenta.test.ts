import { describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { iniciarNovoPedidoHandler, iniciarNovoPedidoSchema } from "../src/tools/iniciarNovoPedido.js";

// Quem decide abrir o pedido novo é o modelo, pela ferramenta (revisão de 30/11): o código não lê a frase do cliente.
describe("cliente pede pedido novo", () => {
  it("o modelo não chama a ferramenta: o ciclo não sobe", async () => {
    const llm = new ScriptedLLM([endTurn("O que você gostaria de pedir?")]);
    const state = createInitialState("5583999990000");
    const r = await turno(llm, state, "Oi! Gostaria de fazer um novo pedido");
    expect(state.ciclo ?? 0).toBe(0);
    expect(r.toolsCalled).toEqual([]);
  });

  it("o modelo chama a ferramenta: o ciclo sobe uma vez", async () => {
    const llm = new ScriptedLLM([toolUse("iniciar_novo_pedido", {}), endTurn("Pedido novo aberto!")]);
    const state = createInitialState("5583999990000");
    state.necessidade.quantidade = 50;
    await turno(llm, state, "quero fazer um novo pedido");
    expect(state.ciclo).toBe(1);
  });
});

const turno = (llm: ScriptedLLM, state = createInitialState("5583999990000"), mensagem = "agora quero chaveiros pro fim de ano") =>
  runTurn(mensagem, state, llm, new MockBrindeMeClient(), new Logger("t-pedido-novo"));

describe("iniciar_novo_pedido não leva o que o cliente procura", () => {
  // O modelo preenchia o campo com o produto do pedido anterior ("50 canecas", fumaça de 30/11) e ele vazava para a busca
  it("o schema não tem o_que_procura", () => expect(iniciarNovoPedidoSchema.shape).not.toHaveProperty("o_que_procura"));

  it("o resultado não devolve o que veio no campo", async () => {
    const state = createInitialState("5583999990000");
    state.necessidade.quantidade = 50;
    const o = await iniciarNovoPedidoHandler({ o_que_procura: "50 canecas" } as never, state, new MockBrindeMeClient());
    expect(JSON.stringify(o)).not.toContain("canecas");
  });
});
