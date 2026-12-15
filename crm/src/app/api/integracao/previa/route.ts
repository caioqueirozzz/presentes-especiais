import { NextResponse } from "next/server";
import { jsonError, serverError } from "@/lib/access";
import { one } from "@/lib/db";
import { LEAD_DO_TELEFONE, integrationAuthorized } from "@/lib/integration";
import { phoneVariants } from "@/lib/orders";
import { PreviaError, ajustarPrevia, criarPrevia, escalarPrevias } from "@/lib/previas";

/**
 * O agente pede a prévia da logo no produto (gatilho no fim do turno), o ajuste (ajustar_previa) ou, no 3º pedido
 * de mudança, a escalada para o designer. A geração e o envio ficam com o worker.
 */
export async function POST(request: Request) {
  if (!integrationAuthorized(request)) return jsonError("Não autorizado.", 401);
  const form = await request.formData().catch(() => null);
  if (!form) return jsonError("Corpo inválido.", 400);
  const texto = (campo: string, max: number) => {
    const v = form.get(campo);
    return typeof v === "string" ? v.trim().slice(0, max) || undefined : undefined;
  };
  const telefone = (texto("telefone", 20) ?? "").replace(/\D/g, "");
  if (telefone.length < 10) return jsonError("telefone obrigatório.", 400);

  try {
    const lead = await one<{ id: string }>(`SELECT id FROM leads WHERE ${LEAD_DO_TELEFONE}`, [phoneVariants(telefone), telefone]);
    if (!lead) return jsonError("Lead não encontrado.", 404);

    const baseId = texto("base_previa_id", 64);
    const instrucao = texto("instrucao", 300);
    if (baseId) {
      if (texto("escalar", 1) === "1") return NextResponse.json(await escalarPrevias({ leadId: lead.id, baseId, instrucao: instrucao ?? "" }));
      const idempotencia = texto("idempotencia", 200);
      if (!idempotencia || !instrucao) return jsonError("idempotencia e instrucao são obrigatórias no ajuste.", 400);
      return NextResponse.json(await ajustarPrevia({ leadId: lead.id, baseId, idempotencia, instrucao }));
    }

    const logo = form.get("logo");
    const campos = {
      pedidoRef: texto("pedido_ref", 100),
      idempotencia: texto("idempotencia", 200),
      arteRef: texto("arte_ref", 60),
      produtoId: texto("produto_id", 64),
      produtoNome: texto("produto_nome", 200),
      imagemUrl: texto("produto_imagem_url", 500),
    };
    if (typeof logo !== "object" || logo === null || !("arrayBuffer" in logo) || Object.values(campos).some((v) => !v)) {
      return jsonError("logo, pedido_ref, idempotencia, arte_ref e produto são obrigatórios.", 400);
    }
    return NextResponse.json(
      await criarPrevia({
        leadId: lead.id,
        pedidoRef: campos.pedidoRef!,
        idempotencia: campos.idempotencia!,
        arteRef: campos.arteRef!,
        logo: { bytes: Buffer.from(await logo.arrayBuffer()), nome: (logo.name || "logo").slice(0, 120) },
        produto: { id: campos.produtoId!, nome: campos.produtoNome!, cor: texto("produto_cor", 60), imagemUrl: campos.imagemUrl! },
        posicao: texto("posicao", 100),
      })
    );
  } catch (err) {
    if (err instanceof PreviaError) return jsonError(err.message, err.status);
    return serverError(err, "integração de prévia");
  }
}
