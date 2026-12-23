import { describe, it, expect } from "vitest";
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import type { Response, ResponseCreateParamsNonStreaming } from "openai/resources/responses/responses";
import { criarLLM } from "../src/llm/index.js";
import { OpenAIProvider, type OpcoesProvedor } from "../src/llm/openai.js";
import { OpenAIResponsesProvider } from "../src/llm/openaiResponses.js";
import { verificarAmbiente, type FatosAmbiente } from "../src/operacao/verificacaoAmbiente.js";

const CHAT: ChatCompletion = {
  id: "c",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [{ index: 0, logprobs: null, finish_reason: "stop", message: { role: "assistant", content: "ok", refusal: null } }],
};
const RESP = { id: "r", status: "completed", output: [], incomplete_details: null } as unknown as Response;
const PEDIDO = { system: "s", model: "m", tools: [], messages: [{ role: "user" as const, content: "oi" }] };

async function bodyDoChat(opcoes: OpcoesProvedor) {
  const bodies: ChatCompletionCreateParamsNonStreaming[] = [];
  await new OpenAIProvider({ chat: { completions: { create: async (b) => (bodies.push(b), CHAT) } } }, opcoes).chat(PEDIDO);
  return bodies[0];
}
async function bodyDoResponses(opcoes: OpcoesProvedor) {
  const bodies: ResponseCreateParamsNonStreaming[] = [];
  await new OpenAIResponsesProvider({ responses: { create: async (b) => (bodies.push(b), RESP) } }, opcoes).chat(PEDIDO);
  return bodies[0];
}

describe("LLM_SERVICE_TIER", () => {
  it("vazio: service_tier não vai no body (nem chat, nem responses)", async () => {
    expect(await bodyDoChat({})).not.toHaveProperty("service_tier");
    expect(await bodyDoResponses({})).not.toHaveProperty("service_tier");
  });

  it("configurado: vai no body das duas APIs", async () => {
    expect((await bodyDoChat({ servico: "flex" })).service_tier).toBe("flex");
    expect((await bodyDoResponses({ servico: "flex" })).service_tier).toBe("flex");
  });

  it("criarLLM recusa valor que a OpenAI não aceita, com os valores válidos; vazio e válido passam", () => {
    const base = { openaiApiKey: "chave", llmModel: "gpt-6-luna", llmRaciocinio: "none" };
    expect(() => criarLLM({ ...base, llmServiceTier: "flexivel" })).toThrow(/LLM_SERVICE_TIER="flexivel".*auto, default, flex, priority, fast/);
    expect(criarLLM({ ...base, llmServiceTier: "" })).toBeInstanceOf(OpenAIProvider);
    expect(criarLLM({ ...base, llmServiceTier: " flex " })).toBeInstanceOf(OpenAIProvider);
    expect(criarLLM({ ...base, llmApi: "responses", llmServiceTier: "default" })).toBeInstanceOf(OpenAIResponsesProvider);
  });
});

describe("verificar:env com LLM_SERVICE_TIER", () => {
  const FATOS: FatosAmbiente = { temArquivoEnv: true, produtosNoIndice: 10, itensAprovados: 1, suspenso: false, ferramentasDesligadasRuntime: [] };
  const ENV = { OPENAI_API_KEY: "sk-proj-abc", LLM_MODEL: "gpt-6-luna", LLM_REASONING: "none", AMBIENTE: "dev" };
  const doTier = (env: Record<string, string>) =>
    verificarAmbiente(env, FATOS, { producao: false }).filter((a) => a.item === "LLM_SERVICE_TIER");

  it("vazio: nada a dizer", () => {
    expect(doTier(ENV)).toEqual([]);
  });

  it("valor inválido é ERRO (barra a partida)", () => {
    expect(doTier({ ...ENV, LLM_SERVICE_TIER: "barato" })).toEqual([expect.objectContaining({ gravidade: "erro", mensagem: expect.stringMatching(/"barato"/) })]);
  });

  it("flex é aviso; com a família gpt-4, mais um aviso de que o modelo não tem flex", () => {
    expect(doTier({ ...ENV, LLM_SERVICE_TIER: "flex" }).map((a) => a.gravidade)).toEqual(["aviso"]);
    const comMini = doTier({ ...ENV, LLM_MODEL: "gpt-4o-mini", LLM_REASONING: "", LLM_SERVICE_TIER: "flex" });
    expect(comMini).toHaveLength(2);
    expect(comMini[1].mensagem).toMatch(/gpt-4o-mini/);
  });

  it("outro valor válido é ok", () => {
    expect(doTier({ ...ENV, LLM_SERVICE_TIER: "default" })).toEqual([{ gravidade: "ok", item: "LLM_SERVICE_TIER", mensagem: "default" }]);
  });
});
