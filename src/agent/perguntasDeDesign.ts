import type { ConversationState } from "./state.js";

/** Abaixo disso o pedido ainda está pouco apurado (o score de quem está respondendo já é 40 ou mais). */
export const SCORE_MIN_PERGUNTAS_DE_DESIGN = 55;

/** Se a Lia pode fazer as perguntas de design neste turno. O sinal de arte vem de `temSinalDeArte`. */
export function perguntasDeDesignLiberadas(state: ConversationState, score: number | null): boolean {
  if (score === null || score < SCORE_MIN_PERGUNTAS_DE_DESIGN) return false;
  if (state.perguntasDesignNoCiclo === (state.ciclo ?? 0)) return false;
  const inicio = state.novoPedidoIniciadoEm;
  // Arquivo sem data é de estado salvo antes da Fase 4: conta como deste pedido
  const arquivoNoPedido = (state.arquivosRecebidos ?? []).some((a) => !a.recebidoEm || !inicio || a.recebidoEm > inicio);
  if (state.artes.length > 0 || arquivoNoPedido) return false;
  return state.modo === "ia";
}

export const PERGUNTA_DE_DESIGN =
  "Pra adiantar a arte: você tem a identidade visual (logo)? Tem algum design de referência, ou uma peça já gerada por IA? Se tiver, manda a foto aqui.";

/** Reconhece a pergunta já feita no texto do modelo; é o mesmo padrão dos evals. */
export const PEDIU_A_ARTE = /identidade visual|refer[eê]ncia|gerad[ao] por IA/i;

// "Logo" solto também quer dizer "rápido" ("preciso logo"): só conta depois de artigo ou possessivo.
// shortcut: lista fixa de termos, não pega "com a cara da nossa empresa"; trocar por classificação se a fumaça mostrar perda.
const SINAL_DE_ARTE =
  /\b(logomarca|logotipo|identidade visual|(a|da|na|nossa|minha|sua|com) logo|(nossa|minha) (arte|marca)|com o nome d[aoe]|uniforme|brasao|escudo|mascote)\b/;

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Se o cliente já disse, em alguma mensagem do histórico, que tem uma arte própria para a peça (spec D4). */
export function temSinalDeArte(state: ConversationState): boolean {
  return state.historico.some((m) => m.role === "user" && SINAL_DE_ARTE.test(semAcento(m.content)));
}
