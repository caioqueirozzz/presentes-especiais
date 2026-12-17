import { describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

async function turno(mensagem: string, contexto: Record<string, unknown>) {
  const state = createInitialState("5583999990000");
  const llm = new ScriptedLLM([toolUse("registrar_contexto", contexto), endTurn("Certo!")]);
  await runTurn(mensagem, state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
  return state;
}

describe("registrar_contexto só grava o que o cliente disse (dados inventados, 02/12)", () => {
  it("PJ e ocasião que o cliente não disse: não entram no estado", async () => {
    const state = await turno("quero 50 canecas", { tipo_cliente: "PJ", ocasiao: "confraternização" });
    expect(state.cliente.tipo).toBeUndefined();
    expect(state.necessidade.ocasiao).toBeUndefined();
  });

  it("indício de PJ e ocasião escritos pelo cliente: entram", async () => {
    const state = await turno("quero 50 canecas para a confraternização da minha empresa", { tipo_cliente: "PJ", ocasiao: "Confraternização de fim de ano" });
    expect(state.cliente.tipo).toBe("PJ");
    expect(state.necessidade.ocasiao).toBe("Confraternização de fim de ano");
  });

  it("tipo contrário ao indício do cliente: não entra", async () => {
    const state = await turno("é um presente de aniversário pra mim", { tipo_cliente: "PJ" });
    expect(state.cliente.tipo).toBeUndefined();
  });

  it("o fato segue sendo gravado mesmo com os outros campos removidos", async () => {
    const state = await turno("quero 50 canecas", { tipo_cliente: "PF", fato: "quer 50 canecas" });
    expect(state.cliente.tipo).toBeUndefined();
    expect(state.memoria?.fatos).toEqual(["quer 50 canecas"]);
  });
});

describe("preparar_orcamento só estima com o PF/PJ que o cliente disse (02/12)", () => {
  const pedir = async (mensagens: string[]) => {
    const state = createInitialState("5583999990000");
    const client = new MockBrindeMeClient();
    const chamada = toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] });
    const detalhar = toolUse("detalhar_produto", { produto_id: "prod-001" });
    const llms = mensagens.map((_, i) => new ScriptedLLM(i === 0 ? [detalhar, chamada, endTurn("ok")] : [chamada, endTurn("ok")]));
    for (const [i, m] of mensagens.entries()) await runTurn(m, state, llms[i], client, new Logger(state.conversaId));
    return { state, llm: llms.at(-1)! };
  };
  const erroDe = (llm: ScriptedLLM) => JSON.stringify(llm.seen.at(-1));

  it("sem o cliente dizer: recusa com a instrução de perguntar, e não há estimativa", async () => {
    const { state, llm } = await pedir(["quero 50 canecas brancas, meu nome é Ana"]);
    expect(state.fichaPedido).toBeUndefined();
    expect(state.cliente.tipo).toBeUndefined();
    expect(erroDe(llm)).toContain("tipo_nao_informado");
    expect(erroDe(llm)).toContain("O cliente não disse se compra como pessoa física ou jurídica. Pergunte a ele e chame preparar_orcamento de novo com a resposta.");
  });

  it("o cliente responde 'física' no turno seguinte: a estimativa sai", async () => {
    const { state } = await pedir(["quero 50 canecas brancas, meu nome é Ana", "física"]);
    expect(state.fichaPedido).toBeDefined();
    expect(state.cliente.tipo).toBe("PF");
  });

  it("tipo contrário ao que o cliente disse: recusa", async () => {
    const { state } = await pedir(["quero 50 canecas brancas pra minha empresa, meu nome é Ana"]);
    expect(state.fichaPedido).toBeUndefined();
  });
});
