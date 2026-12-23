import { timingSafeEqual } from "crypto";

export const TAMANHO_MINIMO_SEGREDO = 16;
export const CABECALHO_AGENTE = "x-agente-secret";

/** Compara o cabeçalho com o segredo em tempo constante; segredo curto nunca confere. */
export function segredoConfere(dado: unknown, segredo: string): boolean {
  if (typeof dado !== "string" || segredo.length < TAMANHO_MINIMO_SEGREDO) return false;
  const a = Buffer.from(dado);
  const b = Buffer.from(segredo);
  return a.length === b.length && timingSafeEqual(a, b);
}
