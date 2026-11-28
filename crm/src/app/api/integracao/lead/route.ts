import { NextResponse } from "next/server";
import { jsonError, serverError } from "@/lib/access";
import { one } from "@/lib/db";
import { integrationAuthorized as authorized } from "@/lib/integration";
import { phoneVariants } from "@/lib/orders";

/** Score do lead para a Lia decidir as perguntas de design. Só o número sai. */
export async function GET(request: Request) {
  if (!authorized(request)) return jsonError("Não autorizado.", 401);
  const phone = (new URL(request.url).searchParams.get("telefone") ?? "").replace(/\D/g, "");
  if (phone.length < 10) return jsonError("Telefone inválido.", 400);
  try {
    const lead = await one<{ lead_score: number | null }>(
      "SELECT lead_score FROM leads WHERE phone = ANY($1) ORDER BY created_at LIMIT 1",
      [phoneVariants(phone)]
    );
    return NextResponse.json({ score: lead?.lead_score ?? null });
  } catch (err) {
    return serverError(err, "score do lead (integração)");
  }
}
