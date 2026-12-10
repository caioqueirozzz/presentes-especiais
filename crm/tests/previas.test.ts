import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { one, query } from "@/lib/db";
import { abrirOuAnexar, anexarMockup, mudarEtapa } from "@/lib/design";
import { armazem } from "@/lib/arquivos";
import { ajustarPrevia, criarPrevia, escalarPrevias, LIMITE_24H } from "@/lib/previas";
import { POST } from "@/app/api/integracao/previa/route";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const SEGREDO = "segredo-da-integracao-123";
const TEL = "5583999990000";
const FOTO = "https://cdn.brinde.me/tenants/x/products/original/camisa.webp";

let logo: Buffer;
let jpg: Buffer;
beforeAll(async () => {
  process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
  process.env.CRM_INTEGRATION_SECRET = SEGREDO;
  logo = await sharp({ create: { width: 120, height: 60, channels: 3, background: "#C0392B" } }).png().toBuffer();
  jpg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#FFFFFF" } }).jpeg().toBuffer();
});
beforeEach(limparBanco);

let seq = 0;
function nova(leadId: string, extra: Partial<Parameters<typeof criarPrevia>[0]> = {}) {
  seq++;
  return criarPrevia({
    leadId,
    pedidoRef: "pedido-1",
    idempotencia: `pedido-1:arte-1:prod-1:v1:${seq}`,
    arteRef: "arte-1",
    logo: { bytes: logo, nome: "logo.png" },
    produto: { id: "prod-1", nome: "Camisa Dray Fit", imagemUrl: FOTO },
    ...extra,
  });
}
const linha = (id: string) => one<Record<string, unknown>>("SELECT * FROM design_previas WHERE id = $1", [id]);

/** Simula o worker: a prévia já tem imagem gerada e foi enviada. */
async function comImagem(id: string) {
  const chave = `design/previas/${id}/v.jpg`;
  await armazem().salvar(chave, jpg, "image/jpeg");
  await query("UPDATE design_previas SET arquivo = $2, status = 'ENVIADA' WHERE id = $1", [id, chave]);
}

describe("criarPrevia", () => {
  it("grava PENDENTE versão 1 com a logo no armazém", async () => {
    const leadId = await criarLead({ phone: TEL });
    const p = await nova(leadId);
    expect(p).toMatchObject({ versao: 1, status: "PENDENTE" });
    const l = await linha(p.previaId);
    expect(String(l!.logo_arquivo)).toMatch(/^design\/previas\//);
    expect(String(l!.logo_sha256)).toHaveLength(64);
    expect(await armazem().ler(String(l!.logo_arquivo))).toEqual(logo);
  });

  it("mesma idempotência devolve a mesma prévia", async () => {
    const leadId = await criarLead();
    const a = await nova(leadId, { idempotencia: "k1" });
    const b = await nova(leadId, { idempotencia: "k1" });
    expect(b.previaId).toBe(a.previaId);
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM design_previas"))!.n).toBe(1);
  });

  it("mesma idempotência em outro lead não devolve a prévia do primeiro", async () => {
    const a = await nova(await criarLead(), { idempotencia: "igual" });
    const b = await nova(await criarLead(), { idempotencia: "igual" });
    expect(b.previaId).not.toBe(a.previaId);
  });

  it("mesmo par com outra chave devolve a versão mais alta da cadeia, com o status dela", async () => {
    const leadId = await criarLead();
    const v1 = await nova(leadId, { idempotencia: "k1" });
    await query("UPDATE design_previas SET status = 'ENVIADA' WHERE id = $1", [v1.previaId]);
    const v2 = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2", instrucao: "maior" });
    const r = await nova(leadId, { idempotencia: "k-outra", arteRef: "arte-reenviada" });
    expect(r).toEqual({ previaId: v2.previaId, versao: 2, status: "PENDENTE" });
  });

  it("mesmo produto em outra cor é outra prévia; a mesma cor devolve a existente", async () => {
    const leadId = await criarLead();
    const preto = await nova(leadId, { produto: { id: "prod-1", nome: "Caixa de Som", cor: "Preto", imagemUrl: FOTO } });
    const prata = await nova(leadId, { produto: { id: "prod-1", nome: "Caixa de Som", cor: "Prata", imagemUrl: FOTO } });
    expect(prata.previaId).not.toBe(preto.previaId);
    expect(prata.versao).toBe(1);
    const denovo = await nova(leadId, { produto: { id: "prod-1", nome: "Caixa de Som", cor: "Prata", imagemUrl: FOTO } });
    expect(denovo.previaId).toBe(prata.previaId);
  });

  it("ajuste de uma cor não esbarra na versão da outra cor", async () => {
    const leadId = await criarLead();
    const preto = await nova(leadId, { produto: { id: "prod-1", nome: "Caixa de Som", cor: "Preto", imagemUrl: FOTO } });
    const prata = await nova(leadId, { produto: { id: "prod-1", nome: "Caixa de Som", cor: "Prata", imagemUrl: FOTO } });
    const pretoV2 = await ajustarPrevia({ leadId, baseId: preto.previaId, idempotencia: "aj-preto", instrucao: "maior" });
    const prataV2 = await ajustarPrevia({ leadId, baseId: prata.previaId, idempotencia: "aj-prata", instrucao: "maior" });
    expect(prataV2.previaId).not.toBe(pretoV2.previaId);
    expect((await linha(prataV2.previaId))!.produto_cor).toBe("Prata");
  });

  it("pedido_ref novo gera versão 1 nova para o mesmo par", async () => {
    const leadId = await criarLead();
    const a = await nova(leadId, { idempotencia: "k1" });
    const b = await nova(leadId, { idempotencia: "k2", pedidoRef: "pedido-2" });
    expect(b.previaId).not.toBe(a.previaId);
    expect(b.versao).toBe(1);
  });

  it("foto fora dos hosts dá 400", async () => {
    const leadId = await criarLead();
    await expect(nova(leadId, { produto: { id: "p", nome: "X", imagemUrl: "https://exemplo.com/x.webp" } })).rejects.toMatchObject({ status: 400 });
  });

  it("SVG com href externo dá 400", async () => {
    const leadId = await criarLead();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="http://127.0.0.1/x.png"/></svg>');
    await expect(nova(leadId, { logo: { bytes: svg, nome: "logo.svg" } })).rejects.toMatchObject({ status: 400 });
  });

  it("arquivo que não é imagem dá 400", async () => {
    const leadId = await criarLead();
    await expect(nova(leadId, { logo: { bytes: Buffer.from("%PDF-1.4 x"), nome: "logo.pdf" } })).rejects.toMatchObject({ status: 400 });
  });

  it(`a ${LIMITE_24H + 1}ª prévia do lead em 24 h dá 429`, async () => {
    const leadId = await criarLead();
    for (let i = 0; i < LIMITE_24H; i++) await nova(leadId, { produto: { id: `p${i}`, nome: "X", imagemUrl: FOTO } });
    await expect(nova(leadId, { produto: { id: "p-extra", nome: "X", imagemUrl: FOTO } })).rejects.toMatchObject({ status: 429 });
  });
});

describe("ajustarPrevia", () => {
  it("herda logo e produto, versão + 1 e instrução", async () => {
    const leadId = await criarLead();
    const base = await nova(leadId, { posicao: "peito esquerdo", produto: { id: "prod-1", nome: "Camisa Dray Fit", cor: "Preta", imagemUrl: FOTO } });
    const a = await ajustarPrevia({ leadId, baseId: base.previaId, idempotencia: "aj-1", instrucao: "logo maior" });
    expect(a).toMatchObject({ versao: 2, status: "PENDENTE" });
    const l = await linha(a.previaId);
    const b = await linha(base.previaId);
    expect(l).toMatchObject({
      base_id: base.previaId,
      instrucao: "logo maior",
      logo_arquivo: b!.logo_arquivo,
      produto_id: "prod-1",
      produto_cor: "Preta",
      posicao: "peito esquerdo",
      pedido_ref: "pedido-1",
    });
  });

  it("mesma idempotência no ajuste devolve o mesmo", async () => {
    const leadId = await criarLead();
    const base = await nova(leadId);
    const a = await ajustarPrevia({ leadId, baseId: base.previaId, idempotencia: "aj-1", instrucao: "maior" });
    const b = await ajustarPrevia({ leadId, baseId: base.previaId, idempotencia: "aj-1", instrucao: "maior" });
    expect(b.previaId).toBe(a.previaId);
  });

  it("ajuste de base que já tem a versão seguinte devolve a existente, sem 500", async () => {
    const leadId = await criarLead();
    const v1 = await nova(leadId);
    const v2 = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2", instrucao: "maior" });
    const outra = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2-outra", instrucao: "menor" });
    expect(outra).toEqual(v2);
  });

  it("ajuste de prévia de outro lead dá 404", async () => {
    const leadA = await criarLead();
    const leadB = await criarLead();
    const base = await nova(leadA);
    await expect(ajustarPrevia({ leadId: leadB, baseId: base.previaId, idempotencia: "x", instrucao: "maior" })).rejects.toMatchObject({ status: 404 });
  });

  it("ajuste além da versão 3 dá 409", async () => {
    const leadId = await criarLead();
    const v1 = await nova(leadId);
    const v2 = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2", instrucao: "maior" });
    const v3 = await ajustarPrevia({ leadId, baseId: v2.previaId, idempotencia: "a3", instrucao: "maior" });
    expect(v3.versao).toBe(3);
    await expect(ajustarPrevia({ leadId, baseId: v3.previaId, idempotencia: "a4", instrucao: "maior" })).rejects.toMatchObject({ status: 409 });
  });
});

describe("escalarPrevias", () => {
  const assets = (jobId: string) =>
    query<{ tipo: string; versao: number; nome: string | null }>(
      "SELECT tipo, versao, meta->>'nome' AS nome FROM design_assets WHERE job_id = $1 ORDER BY tipo, versao",
      [jobId]
    );

  it("abre job com a logo ORIGINAL e as prévias MOCKUP", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    const v1 = await nova(leadId);
    await comImagem(v1.previaId);
    const v2 = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2", instrucao: "maior" });
    await comImagem(v2.previaId);

    const { jobId } = await escalarPrevias({ leadId, baseId: v2.previaId, instrucao: "nas costas" });
    const a = await assets(jobId);
    expect(a.filter((x) => x.tipo === "ORIGINAL")).toHaveLength(1);
    expect(a.filter((x) => x.tipo === "MOCKUP")).toEqual([
      { tipo: "MOCKUP", versao: 1, nome: "previa-v1.jpg" },
      { tipo: "MOCKUP", versao: 2, nome: "previa-v2.jpg" },
    ]);
    const ev = await query<{ tipo: string }>("SELECT tipo FROM design_events WHERE job_id = $1", [jobId]);
    expect(ev.map((e) => e.tipo)).toContain("previas_anexadas");
    expect((await linha(v2.previaId))!.job_id).toBe(jobId);
    const job = await one<{ briefing: string; pedido_ref: string }>("SELECT briefing, pedido_ref FROM design_jobs WHERE id = $1", [jobId]);
    expect(job!.briefing).toContain("nas costas");
    expect(job!.pedido_ref).toBe("pedido-1");
  });

  it("cliente recorrente com a mesma logo: a escalada ainda anexa a logo ao job novo", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    // Pedido anterior com a mesma logo, já aprovado
    const antigo = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [{ bytes: logo, nome: "logo.png" }] });
    await query("UPDATE design_jobs SET stage = 'APROVADO', updated_at = NOW() - interval '1 day' WHERE id = $1", [antigo.jobId]);
    const v1 = await nova(leadId);
    await comImagem(v1.previaId);
    const { jobId } = await escalarPrevias({ leadId, baseId: v1.previaId, instrucao: "nas costas" });
    expect(jobId).not.toBe(antigo.jobId);
    expect((await assets(jobId)).filter((x) => x.tipo === "ORIGINAL")).toHaveLength(1);
  });

  it("escalada em job com mockup v1 do designer anexa as prévias como v2 e v3", async () => {
    const designer = await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [] });
    await mudarEtapa(jobId, "EM_CRIACAO", designer);
    await anexarMockup(jobId, { bytes: jpg, nome: "m.jpg" }, designer);

    const v1 = await nova(leadId);
    await comImagem(v1.previaId);
    const v2 = await ajustarPrevia({ leadId, baseId: v1.previaId, idempotencia: "a2", instrucao: "maior" });
    await comImagem(v2.previaId);
    const r = await escalarPrevias({ leadId, baseId: v2.previaId, instrucao: "maior ainda" });

    expect(r.jobId).toBe(jobId);
    const mock = (await assets(jobId)).filter((x) => x.tipo === "MOCKUP");
    expect(mock.map((m) => [m.versao, m.nome])).toEqual([
      [1, "m.jpg"],
      [2, "previa-v1.jpg"],
      [3, "previa-v2.jpg"],
    ]);
  });
});

describe("POST /api/integracao/previa", () => {
  function form(campos: Record<string, string>, comLogo = true) {
    const f = new FormData();
    for (const [k, v] of Object.entries(campos)) f.set(k, v);
    if (comLogo) f.set("logo", new File([new Uint8Array(logo)], "logo.png", { type: "image/png" }));
    return f;
  }
  const BASE = {
    telefone: TEL,
    pedido_ref: "pedido-1",
    idempotencia: "rota-1",
    arte_ref: "arte-1",
    produto_id: "prod-1",
    produto_nome: "Camisa Dray Fit",
    produto_imagem_url: FOTO,
  };
  const pedir = (f: FormData, segredo = SEGREDO) =>
    POST(new Request("http://x/api/integracao/previa", { method: "POST", headers: { "x-crm-secret": segredo }, body: f }));

  it("401 sem o segredo certo", async () => {
    expect((await pedir(form(BASE), "errado-errado-errado")).status).toBe(401);
  });

  it("404 com lead inexistente", async () => {
    expect((await pedir(form(BASE))).status).toBe(404);
  });

  it("com segredo cria e devolve previaId", async () => {
    await criarLead({ phone: TEL });
    const r = await pedir(form(BASE));
    expect(r.status).toBe(200);
    const corpo = await r.json();
    expect(corpo).toMatchObject({ versao: 1, status: "PENDENTE" });
    expect(typeof corpo.previaId).toBe("string");
  });

  it("ajuste pela rota e escalada pela rota", async () => {
    await criarUsuario({ role: "DESIGNER" });
    await criarLead({ phone: TEL });
    const { previaId } = await (await pedir(form(BASE))).json();
    const aj = await pedir(form({ telefone: TEL, base_previa_id: previaId, idempotencia: "rota-aj", instrucao: "maior" }, false));
    expect(await aj.json()).toMatchObject({ versao: 2 });
    const esc = await pedir(form({ telefone: TEL, base_previa_id: previaId, instrucao: "nas costas", escalar: "1" }, false));
    expect(esc.status).toBe(200);
    expect(typeof (await esc.json()).jobId).toBe("string");
  });

  it("400 sem logo na prévia nova", async () => {
    await criarLead({ phone: TEL });
    expect((await pedir(form(BASE, false))).status).toBe(400);
  });
});
