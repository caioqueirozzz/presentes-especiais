import type { LeadQualification } from "@/lib/types";

const reais = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/**
 * Quantidade, unitário e total da estimativa, montados pelo código: o resumo do modelo já chamou o total de "cada".
 * Sem estimativa completa (algum item sem preço), não há linha.
 */
export function linhaDeValores(q: Pick<LeadQualification, "itens" | "total_estimado"> | null | undefined): string | null {
  const itens = q?.itens ?? [];
  if (!itens.length || typeof q?.total_estimado !== "number") return null;
  const partes: string[] = [];
  for (const i of itens) {
    if (typeof i.preco_unitario !== "number" || typeof i.subtotal !== "number") return null;
    partes.push(`${i.quantidade} × ${i.nome_produto}${i.cor ? ` (${i.cor})` : ""} a ${reais(i.preco_unitario)} cada = ${reais(i.subtotal)}`);
  }
  return `Valores da estimativa: ${partes.join("; ")}. Total do pedido: ${reais(q.total_estimado)}.`;
}
