import { createHash, randomUUID } from "node:crypto";
import { one, query, transaction } from "@/lib/db";
import { EXTENSAO, LIMITE_BYTES, MIME, armazem, detectarTipo } from "@/lib/arquivos";
import { abrirOuAnexar, registrarEvento, salvarAsset } from "@/lib/design";

/*
 * Prévia automática (spec de 02/12): a logo do cliente aplicada no produto por modelo de imagem.
 * Aqui ficam o pedido, o ajuste e a escalada; a geração e o envio são do worker (designIa/previa.ts).
 */

export const LIMITE_VERSOES = 3;
export const LIMITE_24H = 10;
export const HOSTS_FOTO = ["https://cdn.brinde.me/", "https://cdn.brindeme.com/"];

export class PreviaError extends Error {
  constructor(
    msg: string,
    public status: number
  ) {
    super(msg);
  }
}

/** Só o CDN do catálogo: a URL vem da integração e o worker a baixa. */
export const fotoPermitida = (url: string) => HOSTS_FOTO.some((h) => url.startsWith(h)) && !url.includes("..");

export type PreviaCriada = { previaId: string; versao: number; status: string };
type Linha = { id: string; versao: number; status: string };
const criada = (l: Linha): PreviaCriada => ({ previaId: l.id, versao: l.versao, status: l.status });

async function porIdempotencia(leadId: string, chave: string): Promise<Linha | null> {
  return one<Linha>("SELECT id, versao, status FROM design_previas WHERE lead_id = $1 AND idempotencia = $2", [leadId, chave]);
}

async function conferirGuarda(leadId: string): Promise<void> {
  const r = await one<{ n: number }>(
    "SELECT count(*)::int AS n FROM design_previas WHERE lead_id = $1 AND created_at > NOW() - interval '24 hours'",
    [leadId]
  );
  if ((r?.n ?? 0) >= LIMITE_24H) throw new PreviaError("Limite de prévias do dia para este cliente.", 429);
}

function validarLogo(bytes: Buffer) {
  const tipo = bytes.length > 0 && bytes.length <= LIMITE_BYTES ? detectarTipo(bytes) : null;
  if (!tipo || tipo === "pdf") throw new PreviaError("A logo precisa ser PNG, JPEG, WEBP ou SVG de até 16 MB.", 400);
  // Rasterizar SVG com referência externa faria o servidor buscar endereço que o cliente escolheu
  if (tipo === "svg" && /href\s*=\s*["']\s*(https?:|file:|\/\/)/i.test(bytes.toString("utf8"))) {
    throw new PreviaError("SVG com imagem externa não é aceito.", 400);
  }
  return tipo;
}

export async function criarPrevia(p: {
  leadId: string;
  pedidoRef: string;
  idempotencia: string;
  arteRef: string;
  logo: { bytes: Buffer; nome: string };
  produto: { id: string; nome: string; cor?: string; imagemUrl: string };
  posicao?: string;
}): Promise<PreviaCriada> {
  if (!fotoPermitida(p.produto.imagemUrl)) throw new PreviaError("Foto do produto fora do catálogo.", 400);
  const tipo = validarLogo(p.logo.bytes);
  const existente = await porIdempotencia(p.leadId, p.idempotencia);
  if (existente) return criada(existente);
  const sha = createHash("sha256").update(p.logo.bytes).digest("hex");
  // Mesmo par no mesmo pedido com outra chave (logo reenviada, estado perdido no agente): vale a última versão
  // da cadeia, com o status dela; o agente só promete a prévia se ela ainda vai sair
  const doPar = await one<Linha>(
    `SELECT id, versao, status FROM design_previas WHERE lead_id = $1 AND pedido_ref = $2 AND logo_sha256 = $3 AND produto_id = $4
       AND produto_cor IS NOT DISTINCT FROM $5
     ORDER BY versao DESC LIMIT 1`,
    [p.leadId, p.pedidoRef, sha, p.produto.id, p.produto.cor ?? null]
  );
  if (doPar) return criada(doPar);
  await conferirGuarda(p.leadId);

  const id = randomUUID();
  const chave = `design/previas/${id}/logo.${EXTENSAO[tipo]}`;
  await armazem().salvar(chave, p.logo.bytes, MIME[tipo]);
  try {
    const [l] = await query<Linha>(
      `INSERT INTO design_previas (id, lead_id, pedido_ref, arte_ref, logo_arquivo, logo_sha256, produto_id, produto_nome,
         produto_cor, produto_imagem_url, posicao, idempotencia)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, versao, status`,
      [id, p.leadId, p.pedidoRef, p.arteRef, chave, sha, p.produto.id, p.produto.nome.slice(0, 200), p.produto.cor ?? null, p.produto.imagemUrl, p.posicao ?? null, p.idempotencia]
    );
    return criada(l);
  } catch (err) {
    // Duas chamadas iguais ao mesmo tempo: a que perdeu devolve a da outra
    if ((err as { code?: string }).code === "23505") {
      const outra = await porIdempotencia(p.leadId, p.idempotencia);
      if (outra) return criada(outra);
    }
    throw err;
  }
}

export async function ajustarPrevia(p: { leadId: string; baseId: string; idempotencia: string; instrucao: string }): Promise<PreviaCriada> {
  const existente = await porIdempotencia(p.leadId, p.idempotencia);
  if (existente) return criada(existente);
  const tentar = () => transaction(async (tx) => {
    const [base] = await tx.query<{ versao: number }>("SELECT versao FROM design_previas WHERE id = $1 AND lead_id = $2 FOR UPDATE", [
      p.baseId,
      p.leadId,
    ]);
    if (!base) throw new PreviaError("Prévia não encontrada.", 404);
    if (base.versao + 1 > LIMITE_VERSOES) throw new PreviaError("limite", 409);
    const [l] = await tx.query<Linha>(
      `INSERT INTO design_previas (lead_id, base_id, pedido_ref, arte_ref, logo_arquivo, logo_sha256, produto_id, produto_nome,
         produto_cor, produto_imagem_url, posicao, instrucao, versao, idempotencia)
       SELECT lead_id, id, pedido_ref, arte_ref, logo_arquivo, logo_sha256, produto_id, produto_nome, produto_cor,
         produto_imagem_url, posicao, $2, versao + 1, $3
       FROM design_previas WHERE id = $1 RETURNING id, versao, status`,
      [p.baseId, p.instrucao.slice(0, 300), p.idempotencia]
    );
    return criada(l);
  });
  try {
    return await tentar();
  } catch (err) {
    if ((err as { code?: string }).code !== "23505") throw err;
    // A versão seguinte já existe (outra chave, ou chamada concorrente): devolve a que está lá
    const ja = await one<Linha>(
      `SELECT n.id, n.versao, n.status FROM design_previas b JOIN design_previas n
         ON n.lead_id = b.lead_id AND n.pedido_ref = b.pedido_ref AND n.logo_sha256 = b.logo_sha256 AND n.produto_id = b.produto_id
           AND n.produto_cor IS NOT DISTINCT FROM b.produto_cor AND n.versao = b.versao + 1
       WHERE b.id = $1 AND b.lead_id = $2`,
      [p.baseId, p.leadId]
    );
    if (!ja) throw err;
    return criada(ja);
  }
}

/** 3º pedido de mudança: o designer assume. A logo entra como ORIGINAL; as prévias, como MOCKUP (nunca ORIGINAL: a vetorização pega as ORIGINAL). */
export async function escalarPrevias(p: { leadId: string; baseId: string; instrucao: string }): Promise<{ jobId: string }> {
  const base = await one<{ logo_arquivo: string; pedido_ref: string; logo_sha256: string; produto_id: string; produto_cor: string | null }>(
    "SELECT logo_arquivo, pedido_ref, logo_sha256, produto_id, produto_cor FROM design_previas WHERE id = $1 AND lead_id = $2",
    [p.baseId, p.leadId]
  );
  if (!base) throw new PreviaError("Prévia não encontrada.", 404);
  const ext = base.logo_arquivo.split(".").pop();
  const { jobId } = await abrirOuAnexar({
    leadId: p.leadId,
    origem: "LIA",
    pedidoRef: base.pedido_ref,
    motivo: "ajuste_de_arte",
    observacao: `Cliente pediu o 4º ajuste da prévia: ${p.instrucao}`.slice(0, 500),
    // recebidoEm: a logo é deste pedido mesmo que já tenha estado num job aprovado do cliente
    imagens: [{ bytes: await armazem().ler(base.logo_arquivo), nome: `logo.${ext}`, recebidoEm: new Date().toISOString() }],
  });
  const previas = await query<{ id: string; versao: number; arquivo: string }>(
    `SELECT id, versao, arquivo FROM design_previas
     WHERE lead_id = $1 AND pedido_ref = $2 AND logo_sha256 = $3 AND produto_id = $4 AND produto_cor IS NOT DISTINCT FROM $5
       AND arquivo IS NOT NULL AND job_id IS NULL
     ORDER BY versao`,
    [p.leadId, base.pedido_ref, base.logo_sha256, base.produto_id, base.produto_cor]
  );
  const imagens = await Promise.all(previas.map((v) => armazem().ler(v.arquivo)));
  await transaction(async (tx) => {
    await tx.query("SELECT id FROM design_jobs WHERE id = $1 FOR UPDATE", [jobId]);
    const [{ v }] = await tx.query<{ v: number }>("SELECT COALESCE(MAX(versao), 0) AS v FROM design_assets WHERE job_id = $1 AND tipo = 'MOCKUP'", [jobId]);
    for (const [i, pv] of previas.entries()) {
      await salvarAsset(tx, jobId, "MOCKUP", { bytes: imagens[i], nome: `previa-v${pv.versao}.jpg`, tipo: "jpeg" }, v + i + 1);
    }
    await registrarEvento(tx, jobId, null, "previas_anexadas", { previas: previas.map((x) => x.id) });
    await tx.query("UPDATE design_previas SET job_id = $2, updated_at = NOW() WHERE id = ANY($1::uuid[])", [
      [p.baseId, ...previas.map((x) => x.id)],
      jobId,
    ]);
  });
  return { jobId };
}
