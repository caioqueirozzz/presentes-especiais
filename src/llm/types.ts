export interface LLMTool {
  name: string;
  description: string;
  input_schema: object;
}

export interface LLMMessage {
  role: "user" | "assistant";
  content: string | LLMContentBlock[];
}

export interface LLMContentBlock {
  type: "text" | "tool_use" | "tool_result";
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}

export interface LLMResponse {
  id: string;
  stop_reason: "end_turn" | "tool_use" | "max_tokens" | string;
  content: LLMContentBlock[];
  usage: LLMUso;
  /** Modelo e tier que a OpenAI diz ter usado: auditam a troca de modelo e o Flex. */
  model?: string;
  service_tier?: string;
  /** Parou no limite de tokens, mesmo trazendo chamada de ferramenta (os argumentos podem ter vindo truncados). */
  cortada?: boolean;
}

export interface LLMUso {
  input_tokens: number;
  output_tokens: number;
  /** Parte da entrada que veio do cache da OpenAI (cobrada mais barato). */
  cached_tokens?: number;
  /** Parte da saída gasta em raciocínio (cobrada, mas não aparece no texto). */
  reasoning_tokens?: number;
}

/** Só os campos presentes: resposta sem detalhe de uso continua com o formato antigo. */
export function semVazios<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== "")) as T;
}

export interface LLMProvider {
  chat(params: {
    system: string;
    messages: LLMMessage[];
    tools: LLMTool[];
    model: string;
    signal?: AbortSignal;
  }): Promise<LLMResponse>;
}
