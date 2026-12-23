import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { runTurn, descreverErroLLM } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { Logger } from "../src/logging/logger.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import type { LLMResponse } from "../src/llm/types.js";
import { ScriptedLLM } from "./helpers/llmRoteirizado.js";

function logDa(conversaId: string): Array<Record<string, any>> {
  const f = join(process.cwd(), "logs", `${conversaId}.jsonl`);
  return readFileSync(f, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
}

const ferramenta = (usage: LLMResponse["usage"]): LLMResponse => ({
  id: "m",
  stop_reason: "tool_use",
  content: [{ type: "tool_use", id: `tu-${Math.random()}`, name: "consultar_conhecimento", input: { pergunta: "Vocês entregam no Brasil todo?" } }],
  usage,
  model: "gpt-teste",
  service_tier: "default",
});
const texto = (t: string, usage: LLMResponse["usage"], extra: Partial<LLMResponse> = {}): LLMResponse => ({
  id: "m",
  stop_reason: "end_turn",
  content: [{ type: "text", text: t }],
  usage,
  model: "gpt-teste",
  service_tier: "default",
  ...extra,
});

describe("uso do modelo no log do turno (medição da troca de modelo)", () => {
  it("uma llm_chamada por chamada e, no response_sent, a soma do turno inteiro", async () => {
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([
      ferramenta({ input_tokens: 9000, output_tokens: 40, cached_tokens: 8000 }),
      texto("Entregamos sim!", { input_tokens: 9500, output_tokens: 60, cached_tokens: 9000, reasoning_tokens: 10 }),
    ]);

    await runTurn("Vocês entregam no Brasil todo?", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));

    const log = logDa(state.conversaId);
    const chamadas = log.filter((e) => e.type === "llm_chamada");
    expect(chamadas).toHaveLength(2);
    expect(chamadas[0]).toMatchObject({ rodada: 1, modelo: "gpt-teste", service_tier: "default", stop_reason: "tool_use", input_tokens: 9000, cached_tokens: 8000 });
    expect(chamadas[1]).toMatchObject({ rodada: 2, stop_reason: "end_turn", input_tokens: 9500, reasoning_tokens: 10 });
    expect(typeof chamadas[0].ms).toBe("number");

    const enviada = log.find((e) => e.type === "response_sent")!;
    // Os campos antigos continuam sendo só da última chamada; os totais do turno vêm à parte
    expect(enviada).toMatchObject({
      input_tokens: 9500,
      output_tokens: 60,
      chamadas_llm: 2,
      input_tokens_turno: 18500,
      output_tokens_turno: 100,
      cached_tokens_turno: 17000,
      reasoning_tokens_turno: 10,
    });
    expect(enviada.llm_ms).toBeGreaterThanOrEqual(0);
    expect(log.some((e) => e.type === "alerta" && e.motivo === "resposta_cortada_max_tokens")).toBe(false);
  });

  it("resposta cortada no limite de tokens gera alerta", async () => {
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([texto("Olá, tudo", { input_tokens: 9000, output_tokens: 4096 }, { stop_reason: "max_tokens", cortada: true })]);

    await runTurn("oi", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));

    const log = logDa(state.conversaId);
    expect(log.find((e) => e.type === "llm_chamada")).toMatchObject({ stop_reason: "max_tokens", cortada: true });
    expect(log.find((e) => e.type === "alerta" && e.motivo === "resposta_cortada_max_tokens")).toMatchObject({ gravidade: "alta" });
  });

  it("chamada que falha fica no log com o status, e o erro segue para quem chamou o turno", async () => {
    const state = createInitialState("5583999990000");
    const falha = Object.assign(new Error("Resource Unavailable"), { status: 429, code: "resource_unavailable" });

    await expect(runTurn("oi", state, new ScriptedLLM([falha]), new MockBrindeMeClient(), new Logger(state.conversaId))).rejects.toThrow(
      "Resource Unavailable"
    );

    expect(logDa(state.conversaId).find((e) => e.type === "llm_chamada")).toMatchObject({ rodada: 1, erro: "429 resource_unavailable" });
  });
});

describe("descreverErroLLM", () => {
  it("status e código da OpenAI; cancelamento; erro sem status vira a mensagem curta", () => {
    expect(descreverErroLLM(Object.assign(new Error("x"), { status: 500, type: "server_error" }))).toBe("500 server_error");
    const c = new AbortController();
    c.abort();
    expect(descreverErroLLM(new Error("x"), c.signal)).toBe("cancelada");
    expect(descreverErroLLM(new Error("socket hang up"))).toBe("socket hang up");
  });
});
