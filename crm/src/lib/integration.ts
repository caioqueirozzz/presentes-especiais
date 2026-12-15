import { timingSafeEqual } from "node:crypto";

/** Chamadas da ponte/sync do agente: header x-crm-secret igual a CRM_INTEGRATION_SECRET. */
export function integrationAuthorized(request: Request): boolean {
  const expected = process.env.CRM_INTEGRATION_SECRET;
  const given = request.headers.get("x-crm-secret");
  if (!expected || expected.length < 16 || !given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Telefone da conversa vem no corpo JSON: na URL ele ficaria nos logs de acesso. */
export async function telefoneDoCorpo(request: Request): Promise<{ telefone: string; corpo: Record<string, unknown> } | null> {
  const corpo: unknown = await request.json().catch(() => null);
  if (!corpo || typeof corpo !== "object") return null;
  const telefone = String((corpo as Record<string, unknown>).telefone ?? "").replace(/\D/g, "");
  return telefone.length < 10 ? null : { telefone, corpo: corpo as Record<string, unknown> };
}

/** O lead da conversa: o número exato (onde a ingestão grava), senão a variante com/sem 9. Parâmetros: [phoneVariants(tel), tel]. */
export const LEAD_DO_TELEFONE = "phone = ANY($1) ORDER BY phone = $2 DESC, created_at DESC, id LIMIT 1";
