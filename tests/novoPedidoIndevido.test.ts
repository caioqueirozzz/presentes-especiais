import { describe, expect, it } from "vitest";
import { novoPedidoIndevido } from "../src/agent/novoPedido.js";
import { runTurn } from "../src/agent/runTurn.js";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

function comCanecasNaTela(mensagem?: string) {
  const state = createInitialState("5583999990000");
  addMessage(state, "user", "quero 50 canecas");
  addMessage(state, "assistant", "Temos estas opções: Caneca de Cerâmica e Caneca de Alumínio.");
  state.produtosDiscutidos = ["prod-001", "prod-002"];
  state.ultimasOpcoes = [
    { id: "prod-001", nome: "Caneca de Cerâmica 300ml" },
    { id: "prod-002", nome: "Caneca de Alumínio 500ml" },
  ];
  if (mensagem) addMessage(state, "user", mensagem);
  return state;
}

describe("iniciar_novo_pedido com o cliente ainda escolhendo (defeito 1 de 02/12)", () => {
  it.each(["segue a logo", "[ARQUIVO recebido: mochila-azul.png (image/png, 40 KB)]\nsegue a logo", "meu nome é Ana", "pode fazer o orçamento", "quero a branca", "a de cerâmica", "quero um copo desses"])(
    "'%s' não abre pedido novo",
    (m) => expect(novoPedidoIndevido(comCanecasNaTela(m))).toBe(true)
  );

  it.each([
    "quero fazer um novo pedido",
    "quero fazer um novo pedido de canecas",
    "quero fazer um pedido de outro produto",
    "em vez de caneca, quero outra coisa",
    "na verdade prefiro mochilas",
    "tem guarda-chuva?",
  ])("'%s' abre pedido novo", (m) => expect(novoPedidoIndevido(comCanecasNaTela(m))).toBe(false));

  it("sem opções mostradas, ou com a estimativa já feita, a trava não age", () => {
    const vazio = createInitialState("5583999990000");
    addMessage(vazio, "user", "segue a logo");
    expect(novoPedidoIndevido(vazio)).toBe(false);

    const estimado = comCanecasNaTela("segue a logo");
    estimado.fichaPedido = {} as never;
    expect(novoPedidoIndevido(estimado)).toBe(false);
  });

  it("no turno: a chamada é recusada com a instrução e o pedido segue como estava", async () => {
    const state = comCanecasNaTela();
    const llm = new ScriptedLLM([toolUse("iniciar_novo_pedido", {}), endTurn("Qual das duas?")]);
    await runTurn("pode fazer o orçamento", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.ultimasOpcoes).toHaveLength(2);
    expect(state.ciclo ?? 0).toBe(0);
    expect(JSON.stringify(llm.seen.at(-1))).toContain(
      "O cliente ainda está neste pedido: mandar logo, nome, cor ou pedir o orçamento não abre pedido novo. Siga no pedido atual."
    );
  });

  it("no turno: 'quero fazer um novo pedido' abre", async () => {
    const state = comCanecasNaTela();
    const llm = new ScriptedLLM([toolUse("iniciar_novo_pedido", {}), endTurn("Claro! O que procura?")]);
    await runTurn("quero fazer um novo pedido", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.ultimasOpcoes).toBeUndefined();
    expect(state.ciclo).toBe(1);
  });
});
