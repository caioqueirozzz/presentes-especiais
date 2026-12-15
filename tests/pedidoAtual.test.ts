import { describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, mensagensDoPedido, type ConversationState, type Mensagem } from "../src/agent/state.js";
import { candidatosDeArte } from "../src/agent/perguntasDeDesign.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const client = new MockBrindeMeClient();
const em = (role: Mensagem["role"], content: string, timestamp: string): Mensagem => ({ role, content, timestamp });
const PEDIDO_ANTERIOR = [
  em("user", "80 camisas com a logo da empresa", "2026-11-30T02:21:53.000Z"),
  em("assistant", "Qual modelo?", "2026-11-30T02:21:56.000Z"),
];
const ABRIU = em("user", "quero fazer um novo pedido", "2026-11-30T02:40:13.100Z");
const INICIO = "2026-11-30T02:40:13.842Z";

function estado(historico: Mensagem[], inicio?: string): ConversationState {
  const s = createInitialState("5583999990000");
  s.historico = [...historico];
  if (inicio) {
    s.novoPedidoIniciadoEm = inicio;
    s.ciclo = 3;
  }
  return s;
}

describe("mensagensDoPedido", () => {
  it("sem pedido aberto: o histórico inteiro", () => {
    expect(mensagensDoPedido(estado([...PEDIDO_ANTERIOR, ABRIU]))).toHaveLength(3);
  });

  it("aberto no turno atual: só a mensagem que abriu", () => {
    expect(mensagensDoPedido(estado([...PEDIDO_ANTERIOR, ABRIU], INICIO))).toEqual([ABRIU]);
  });

  it("turnos seguintes: a partir da mensagem que abriu", () => {
    const depois = [em("assistant", "O que você procura?", "2026-11-30T02:40:19.000Z"), em("user", "chaveiros", "2026-11-30T02:42:00.000Z")];
    expect(mensagensDoPedido(estado([...PEDIDO_ANTERIOR, ABRIU, ...depois], INICIO))).toEqual([ABRIU, ...depois]);
  });
});

describe("o pedido atual", () => {
  it("o modelo abre o pedido: o resto do turno não vê o pedido anterior (turno das 02:40)", async () => {
    const state = estado(PEDIDO_ANTERIOR);
    state.necessidade.quantidade = 80;
    const llm = new ScriptedLLM([toolUse("iniciar_novo_pedido", {}), endTurn("O que você procura?")]);
    await runTurn("quero fazer um novo pedido", state, llm, client, new Logger("t-pedido-atual"));
    expect(state.ciclo).toBe(1);
    const janela = JSON.stringify(llm.seen[1]);
    expect(janela).not.toContain("80 camisas");
    expect(janela).toContain("pedidos_anteriores_nesta_conversa");
  });

  it("sinal de arte só do pedido anterior não conta", () => {
    expect(candidatosDeArte(estado([...PEDIDO_ANTERIOR, ABRIU], INICIO))).toEqual([]);
  });

  it("cliente falou de produto e pede pedido novo de novo: abre o ciclo seguinte (turno das 03:09)", async () => {
    const state = estado(
      [
        ...PEDIDO_ANTERIOR,
        ABRIU,
        em("assistant", "O que você procura?", "2026-11-30T02:40:19.000Z"),
        em("user", "80 camisas com a logo da empresa", "2026-11-30T02:42:32.000Z"),
        em("assistant", "Qual modelo?", "2026-11-30T02:42:34.000Z"),
        em("user", "quero fazer um novo pedido", "2026-11-30T03:09:53.000Z"),
      ],
      INICIO
    );
    const o = await iniciarNovoPedidoHandler({}, state, client);
    expect(o.status).toBe("novo_pedido_iniciado");
    expect(state.ciclo).toBe(4);
  });

  it("pede pedido novo de novo sem nada entre os dois: não abre outro", async () => {
    const state = estado(
      [...PEDIDO_ANTERIOR, ABRIU, em("assistant", "O que você procura?", "2026-11-30T02:40:19.000Z"), em("user", "quero fazer um novo pedido", "2026-11-30T02:41:00.000Z")],
      INICIO
    );
    const o = await iniciarNovoPedidoHandler({}, state, client);
    expect(o.status).toBe("ja_em_novo_pedido");
    expect(state.ciclo).toBe(3);
  });
});
