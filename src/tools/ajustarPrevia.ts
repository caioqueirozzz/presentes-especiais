import { z } from "zod";
import type { ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { previaCrm } from "../integrations/crm/previa.js";
import { pedidoRef } from "../agent/previa.js";
import { MENSAGEM_ENCAMINHADO } from "./encaminharDesign.js";

export const ajustarPreviaSchema = z.object({
  instrucao: z
    .string()
    .min(3)
    .max(300)
    .describe(
      "Tudo o que o cliente pediu para mudar, uma mudança por item, separadas por ';', cada uma dizendo como deve ficar. O que ele dá como motivo também é item: 'queria o inox prateado, e a logo ficaria mais destacada' → 'partes de inox prateadas, sem azul; logo maior e mais destacada'"
    ),
});

export type AjustarPreviaInput = z.infer<typeof ajustarPreviaSchema>;

export const MENSAGEM_AJUSTE = "Vou ajustar e te mando a nova prévia aqui em instantes.";
/** Prévias por par logo×produto: a original e 2 ajustes. O pedido de mudança seguinte vai ao designer. */
const LIMITE_PREVIAS = 3;

/** A ferramenta só existe para o modelo com PREVIA_AJUSTE=1, até o A/B aprovar (spec de 02/12, D8). */
export const previaAjusteLigada = () => process.env.PREVIA_AJUSTE === "1";

export async function ajustarPreviaHandler(
  input: AjustarPreviaInput,
  state: ConversationState,
  _client: BrindeMeClient
): Promise<{ status: "sem_previa" | "ajuste_pedido" | "encaminhado" | "erro"; mensagem?: string; instrucao?: string }> {
  const par = state.previas?.at(-1);
  if (!par) return { status: "sem_previa", instrucao: "Não há prévia nesta conversa. Siga o atendimento normal." };
  if (par.escalada) return { status: "encaminhado", mensagem: MENSAGEM_ENCAMINHADO };

  const base = `${pedidoRef(state)}:${par.arteRef}:${par.produtoId}`;
  const escalar = par.pedidas >= LIMITE_PREVIAS;
  try {
    const r = await previaCrm.ajustar({
      telefone: state.telefone,
      baseId: par.ultimaId,
      idempotencia: escalar ? `${base}:escalar` : `${base}:v${par.pedidas + 1}`,
      instrucao: input.instrucao,
      ...(escalar ? { escalar: true } : {}),
    });
    if (escalar) {
      par.escalada = true;
      return { status: "encaminhado", mensagem: MENSAGEM_ENCAMINHADO };
    }
    par.pedidas++;
    if (r.previaId) par.ultimaId = r.previaId;
    return { status: "ajuste_pedido", mensagem: MENSAGEM_AJUSTE };
  } catch {
    return {
      status: "erro",
      mensagem: "Não consegui pedir o ajuste da prévia agora.",
      instrucao: "Diga que não conseguiu ajustar agora e chame transferir_humano com motivo outro.",
    };
  }
}
