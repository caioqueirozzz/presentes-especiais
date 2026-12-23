import { config } from "../config.js";
import OpenAI from "openai";
import { ajustesDoModelo, modeloRotulo, type ClienteRotulo } from "../llm/rotulador.js";
import { mensagensDoPedido, type ConversationState } from "./state.js";

/** Abaixo disso o pedido ainda está pouco apurado (o score de quem está respondendo já é 40 ou mais). */
export const SCORE_MIN_PERGUNTAS_DE_DESIGN = 55;

/** Se a Lia pode fazer as perguntas de design neste turno. O sinal de arte vem de `temSinalDeArte`. */
export function perguntasDeDesignLiberadas(state: ConversationState, score: number | null): boolean {
  if (score === null || score < SCORE_MIN_PERGUNTAS_DE_DESIGN) return false;
  if (state.perguntasDesignNoCiclo === (state.ciclo ?? 0)) return false;
  const inicio = state.novoPedidoIniciadoEm;
  // Arquivo sem data é de antes da Fase 4: só conta se o pedido nunca foi reiniciado
  const arquivoNoPedido = (state.arquivosRecebidos ?? []).some((a) => (a.recebidoEm ? !inicio || a.recebidoEm >= inicio : !inicio));
  if (state.artes.length > 0 || arquivoNoPedido) return false;
  return state.modo === "ia";
}

export const PERGUNTA_DE_DESIGN =
  "Pra adiantar a arte: você tem a identidade visual (logo)? Tem algum design de referência, ou uma peça já gerada por IA? Se tiver, manda a foto aqui.";

/** Reconhece a pergunta já feita no texto do modelo; é o mesmo padrão dos evals. */
export const PEDIU_A_ARTE = /identidade visual|(design|arte|foto|imagem|pe[çc]a) de refer[eê]ncia|refer[eê]ncia (de design|visual)|gerad[ao] por IA/i;

// "Logo" solto também quer dizer "rápido" ("preciso logo"): só conta depois de artigo ou possessivo.
// Pré-filtro: a lista pega "não tem a logo ainda" e "tamanho uniforme"; quem decide é o modelo (classificarArte).
const SINAL_DE_ARTE =
  /\b(logomarcas?|logotipos?|identidade visual|(as?|os?|das?|dos?|nas?|nos?|nossas?|nossos?|minhas?|meus?|suas?|seus?|com) logos?|(nossa|minha) (arte|marca)|com o nome d[aoe]|uniformes?|brasao|brasoes|escudos?|mascotes?)\b/;

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Mensagens do cliente, neste pedido, que citam uma arte (spec D4 e §11). */
export function candidatosDeArte(state: ConversationState): string[] {
  return mensagensDoPedido(state)
    .filter((m) => m.role === "user" && SINAL_DE_ARTE.test(semAcento(m.content)))
    .map((m) => m.content);
}

const PROMPT_ARTE = `Você lê mensagens de um cliente de uma loja de brindes personalizados.
Diga se o cliente quer a peça com uma arte própria dele (logo, logomarca, marca, brasão, escudo, mascote, identidade visual, nome da empresa ou o uniforme do time) e não disse que não tem essa arte.
Responda false quando ele diz que não tem ou ainda não tem a arte, pede para a loja criar a arte, ou quando a palavra não fala de arte ("tamanho uniforme", "preciso logo").
Responda SÓ com JSON: {"tem_arte": true} ou {"tem_arte": false}`;

/** Uma chamada curta ao modelo do rotulador (LLM_MODEL_ROTULO); erra com JSON fora do formato. */
export async function classificarComModelo(cliente: ClienteRotulo, mensagens: string[], modelo = modeloRotulo()): Promise<boolean> {
  const resposta = await cliente.chat.completions.create({
    model: modelo,
    messages: [
      { role: "system", content: PROMPT_ARTE },
      { role: "user", content: mensagens.map((m, i) => `${i + 1}. ${m}`).join("\n") },
    ],
    response_format: { type: "json_object" },
    max_completion_tokens: 20,
    ...ajustesDoModelo(modelo, 0),
  });
  const lido = JSON.parse(resposta.choices[0]?.message.content ?? "") as { tem_arte?: unknown };
  if (typeof lido.tem_arte !== "boolean") throw new Error("classificação de arte sem tem_arte");
  return lido.tem_arte;
}

let clientePadrao: ClienteRotulo | undefined;

async function classificarNoOpenAI(mensagens: string[]): Promise<boolean> {
  if (!config.openaiApiKey) throw new Error("sem OPENAI_API_KEY");
  // Sem novas tentativas: passou de 4 s, vale o pré-filtro e o cliente não espera
  clientePadrao ??= new OpenAI({ apiKey: config.openaiApiKey, timeout: 4_000, maxRetries: 0 }) as unknown as ClienteRotulo;
  return classificarComModelo(clientePadrao, mensagens);
}

let classificarArte: (mensagens: string[]) => Promise<boolean> = classificarNoOpenAI;

/** Injetável para teste (null volta ao modelo de verdade). */
export function setClassificarArte(fn: ((mensagens: string[]) => Promise<boolean>) | null): void {
  classificarArte = fn ?? classificarNoOpenAI;
}

/** Se o cliente já disse, neste pedido, que tem uma arte própria para a peça. Com o modelo fora, vale o pré-filtro. */
export async function temSinalDeArte(state: ConversationState): Promise<boolean> {
  const candidatos = candidatosDeArte(state);
  if (candidatos.length === 0) return false;
  const ciclo = state.ciclo ?? 0;
  const guardado = state.sinalDeArte;
  if (guardado && guardado.ciclo === ciclo && guardado.candidatos === candidatos.length) return guardado.tem;
  try {
    const tem = await classificarArte(candidatos);
    state.sinalDeArte = { ciclo, candidatos: candidatos.length, tem };
    return tem;
  } catch {
    return true;
  }
}
