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
