import type { Executor } from "@/lib/db";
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

/** Logo que chegou antes do orçamento: o designer vê que ainda não há valor, em vez de um briefing mudo. */
export const SEM_ESTIMATIVA = "Valores: o cliente ainda não recebeu a estimativa.";

const LINHA_DE_VALORES = /^(Valores da estimativa: .*|Valores: o cliente ainda não recebeu a estimativa\.)$/;

/** O briefing com a linha de valores da estimativa atual no fim; a linha anterior, se havia, sai. */
export function comValores(briefing: string | null, q: Pick<LeadQualification, "itens" | "total_estimado"> | null | undefined): string {
  const resto = (briefing ?? "").split("\n").filter((l) => !LINHA_DE_VALORES.test(l.trim()));
  return [...resto, linhaDeValores(q) ?? SEM_ESTIMATIVA].join("\n").trim();
}

/** A estimativa saiu ou mudou depois do briefing: o job aberto do mesmo pedido passa a mostrar os valores dela. */
export async function atualizarValoresDoBriefing(tx: Executor, leadId: string, q: LeadQualification): Promise<void> {
  if (!q.pedido_ref) return;
  const jobs = await tx.query<{ id: string; briefing: string | null }>(
    `SELECT id, briefing FROM design_jobs
     WHERE lead_id = $1 AND pedido_ref = $2 AND stage NOT IN ('APROVADO','CANCELADO') FOR UPDATE`,
    [leadId, q.pedido_ref]
  );
  for (const job of jobs) {
    const novo = comValores(job.briefing, q);
    if (novo !== job.briefing) await tx.query("UPDATE design_jobs SET briefing = $2 WHERE id = $1", [job.id, novo]);
  }
}
