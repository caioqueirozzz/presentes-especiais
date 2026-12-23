import type { ReasoningEffort } from "openai/resources/shared";
import { config } from "../config.js";
import { OpenAIProvider } from "./openai.js";
import { OpenAIResponsesProvider } from "./openaiResponses.js";
import type { LLMProvider } from "./types.js";

const ESFORCOS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const APIS = ["chat", "responses"] as const;
/** Os valores de service_tier que as duas APIs aceitam ("fast" é o novo nome de "priority"). */
export const TIERS = ["auto", "default", "flex", "priority", "fast"] as const;
export type Tier = (typeof TIERS)[number];

/** A família gpt-4 não tem raciocínio: com reasoning_effort, a OpenAI devolve 400 em todo turno. */
export function aceitaRaciocinio(modelo: string): boolean {
  return !/^gpt-4/.test(modelo);
}

export function tierValido(v: string): v is Tier {
  return (TIERS as readonly string[]).includes(v);
}

/** Único lugar que escolhe o modelo: sem chave ou sem modelo, nada sobe. */
export function criarLLM(
  cfg: { openaiApiKey: string; llmModel: string; llmRaciocinio: string; llmApi?: string; llmServiceTier?: string } = config
): LLMProvider {
  if (!cfg.openaiApiKey) throw new Error("OPENAI_API_KEY não configurada no .env.");
  if (!cfg.llmModel) throw new Error("LLM_MODEL não configurado no .env: coloque o id do modelo da OpenAI (ex.: gpt-6-luna).");
  const esforco = cfg.llmRaciocinio || undefined;
  if (esforco && !(ESFORCOS as readonly string[]).includes(esforco)) {
    throw new Error(`LLM_REASONING="${esforco}" não é aceito pela OpenAI. Use um de: ${ESFORCOS.join(", ")} (ou deixe vazio).`);
  }
  if (esforco && !aceitaRaciocinio(cfg.llmModel)) {
    throw new Error(`${cfg.llmModel} não aceita raciocínio: deixe LLM_REASONING vazio no .env.`);
  }
  const api = cfg.llmApi || "chat";
  if (!(APIS as readonly string[]).includes(api)) {
    throw new Error(`LLM_API="${api}" não existe. Use chat (padrão) ou responses.`);
  }
  const servico = cfg.llmServiceTier?.trim() || undefined;
  if (servico && !tierValido(servico)) {
    throw new Error(`LLM_SERVICE_TIER="${servico}" não existe. Use um de: ${TIERS.join(", ")} (ou deixe vazio para o tier padrão do projeto).`);
  }
  const opcoes = { esforco: esforco as ReasoningEffort | undefined, servico: servico as Tier | undefined };
  return api === "responses"
    ? OpenAIResponsesProvider.comChave(cfg.openaiApiKey, opcoes)
    : OpenAIProvider.comChave(cfg.openaiApiKey, opcoes);
}
