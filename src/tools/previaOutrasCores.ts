import { z } from "zod";
import type { ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { coresPendentes } from "../agent/previa.js";

export const previaOutrasCoresSchema = z.object({
  cores: z.array(z.string().min(1).max(40)).max(20).optional().describe("As cores que o cliente pediu; vazio = todas as que faltam"),
});

export type PreviaOutrasCoresInput = z.infer<typeof previaOutrasCoresSchema>;

/** Só marca as cores: as prévias saem do código no fim do turno, com a frase. */
export async function previaOutrasCoresHandler(
  input: PreviaOutrasCoresInput,
  state: ConversationState,
  _client: BrindeMeClient
): Promise<{ status: "previas_pedidas" | "cor_fora_do_pedido" | "sem_cores_pendentes"; cores?: string[]; cores_validas?: string[]; instrucao?: string }> {
  const validas = [...new Set(coresPendentes(state).flatMap((p) => p.cores))];
  if (!validas.length) return { status: "sem_cores_pendentes", instrucao: "Não há outra cor do pedido sem prévia. Siga o atendimento normal." };
  const achar = (c: string) => validas.find((v) => v.trim().toLowerCase() === c.trim().toLowerCase());
  const pedidas = input.cores?.length ? input.cores : validas;
  if (pedidas.some((c) => !achar(c))) {
    return { status: "cor_fora_do_pedido", cores_validas: validas, instrucao: "Só há prévia para as cores do pedido. Confirme com o cliente qual delas ele quer ver." };
  }
  const cores = [...new Set(pedidas.map((c) => achar(c)!))];
  state.coresPedidasNaPrevia = [...new Set([...(state.coresPedidasNaPrevia ?? []), ...cores])];
  return { status: "previas_pedidas", cores };
}
