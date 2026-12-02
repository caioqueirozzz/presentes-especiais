import { readFile } from "fs/promises";
import { config } from "../../config.js";
import type { ArquivoRecebido } from "../../agent/state.js";

/**
 * Prévia da logo no produto (spec de 02/12): o agente pede ao CRM, e o worker de lá gera e manda ao cliente.
 * O CRM é dono da prévia: a mesma idempotência devolve a mesma prévia.
 */
export interface PedidoPrevia {
  telefone: string;
  pedidoRef: string;
  idempotencia: string;
  arteRef: string;
  logo: ArquivoRecebido;
  produto: { id: string; nome: string; cor?: string; imagemUrl: string };
  posicao?: string;
}

export interface PedidoAjuste {
  telefone: string;
  baseId: string;
  idempotencia: string;
  instrucao: string;
  escalar?: boolean;
}

export type PreviaCrm = {
  /** status PENDENTE/GERADA: a prévia ainda vai sair; ENVIADA, RETIDA ou FALHOU: o par já foi tratado. */
  pedir(p: PedidoPrevia): Promise<{ previaId: string; versao: number; status: string }>;
  ajustar(p: PedidoAjuste): Promise<{ previaId?: string; versao?: number; jobId?: string }>;
};

const PRAZO_MS = 8_000;

async function enviar(form: FormData): Promise<Record<string, unknown>> {
  if (!config.crm.url || config.crm.segredo.length < 16) throw new Error("CRM não configurado.");
  const res = await fetch(`${config.crm.url}/api/integracao/previa`, {
    method: "POST",
    headers: { "x-crm-secret": config.crm.segredo },
    body: form,
    signal: AbortSignal.timeout(PRAZO_MS),
  });
  if (!res.ok) throw new Error(`CRM respondeu ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

const noCrm: PreviaCrm = {
  async pedir(p) {
    const form = new FormData();
    const campos: Array<[string, string | undefined]> = [
      ["telefone", p.telefone],
      ["pedido_ref", p.pedidoRef],
      ["idempotencia", p.idempotencia],
      ["arte_ref", p.arteRef],
      ["produto_id", p.produto.id],
      ["produto_nome", p.produto.nome],
      ["produto_cor", p.produto.cor],
      ["produto_imagem_url", p.produto.imagemUrl],
      ["posicao", p.posicao],
    ];
    for (const [k, v] of campos) if (v) form.set(k, v);
    form.set("logo", new Blob([new Uint8Array(await readFile(p.logo.caminho))], { type: p.logo.mime }), p.logo.nome);
    const r = await enviar(form);
    if (typeof r.previaId !== "string") throw new Error("CRM respondeu sem previaId");
    return { previaId: r.previaId, versao: Number(r.versao), status: String(r.status) };
  },
  async ajustar(p) {
    const form = new FormData();
    form.set("telefone", p.telefone);
    form.set("base_previa_id", p.baseId);
    form.set("idempotencia", p.idempotencia);
    form.set("instrucao", p.instrucao);
    if (p.escalar) form.set("escalar", "1");
    const r = await enviar(form);
    return {
      ...(typeof r.previaId === "string" ? { previaId: r.previaId, versao: Number(r.versao) } : {}),
      ...(typeof r.jobId === "string" ? { jobId: r.jobId } : {}),
    };
  },
};

let impl: PreviaCrm = noCrm;

export const previaCrm: PreviaCrm = {
  pedir: (p) => impl.pedir(p),
  ajustar: (p) => impl.ajustar(p),
};

/** Testes e evals trocam o CRM por um falso; null volta ao CRM de verdade. */
export function setPreviaCrm(fake: PreviaCrm | null): void {
  impl = fake ?? noCrm;
}
