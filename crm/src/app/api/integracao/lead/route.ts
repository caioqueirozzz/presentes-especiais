import { NextResponse } from "next/server";
import { jsonError, serverError } from "@/lib/access";
import { one } from "@/lib/db";
import { LEAD_DO_TELEFONE, integrationAuthorized as authorized, telefoneDoCorpo } from "@/lib/integration";
import { phoneVariants } from "@/lib/orders";

/** Score do lead para a Lia decidir as perguntas de design. Só o número sai. */
export async function POST(request: Request) {
  if (!authorized(request)) return jsonError("Não autorizado.", 401);
  const pedido = await telefoneDoCorpo(request);
  if (!pedido) return jsonError("Telefone inválido.", 400);
  const phone = pedido.telefone;
  try {
    const lead = await one<{ lead_score: number | null }>(`SELECT lead_score FROM leads WHERE ${LEAD_DO_TELEFONE}`, [phoneVariants(phone), phone]);
    return NextResponse.json({ score: lead?.lead_score ?? null });
  } catch (err) {
    return serverError(err, "score do lead (integração)");
  }
}
