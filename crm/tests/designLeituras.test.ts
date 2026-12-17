import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query, transaction } from "@/lib/db";
import {
  DesignError,
  abrirOuAnexar,
  assumir,
  detalharJob,
  gatilhoArte,
  jobsAbertosDoLead,
  jobDoUsuario,
  ligarConversaComDesigner,
  listarJobs,
  salvarAsset,
} from "@/lib/design";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const PNG = { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), nome: "ref.png" };
const SVG = { bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), nome: "logo.svg" };

beforeAll(() => {
  process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
});
beforeEach(limparBanco);

async function doisDesigners() {
  const d1 = await criarUsuario({ role: "DESIGNER" });
  const d2 = await criarUsuario({ role: "DESIGNER" });
  const admin = await criarUsuario({ role: "ADMIN" });
  const j1 = (await abrirOuAnexar({ leadId: await criarLead(), origem: "VENDEDOR", imagens: [] })).jobId; // vai ao d1
  const j2 = (await abrirOuAnexar({ leadId: await criarLead(), origem: "VENDEDOR", imagens: [] })).jobId; // vai ao d2
  return { d1, d2, admin, j1, j2 };
}

describe("listarJobs", () => {
  it("designer vê só os dele; admin vê todos; aprovado antigo some", async () => {
    const { d1, admin, j1, j2 } = await doisDesigners();
    expect((await listarJobs({ id: d1, role: "DESIGNER" })).map((j) => j.id)).toEqual([j1]);
    expect((await listarJobs({ id: admin, role: "ADMIN" })).map((j) => j.id).sort()).toEqual([j1, j2].sort());
    await query("UPDATE design_jobs SET stage = 'APROVADO', updated_at = NOW() - interval '15 days' WHERE id = $1", [j2]);
    expect((await listarJobs({ id: admin, role: "ADMIN" })).map((j) => j.id)).toEqual([j1]);
  });
  it("designer vê também os jobs sem dono, para poder assumir", async () => {
    const { d1, j1, j2 } = await doisDesigners();
    await query("UPDATE design_jobs SET designer_id = NULL WHERE id = $1", [j2]);
    expect((await listarJobs({ id: d1, role: "DESIGNER" })).map((j) => j.id).sort()).toEqual([j1, j2].sort());
  });
  it("o card nunca traz o telefone", async () => {
    const { admin } = await doisDesigners();
    const [card] = await listarJobs({ id: admin, role: "ADMIN" });
    expect(JSON.stringify(card)).not.toMatch(/55119/);
  });
});

describe("jobDoUsuario e assumir", () => {
  it("designer não acha job de outro; admin acha qualquer", async () => {
    const { d1, admin, j2 } = await doisDesigners();
    expect(await jobDoUsuario(j2, { id: d1, role: "DESIGNER" })).toBeNull();
    expect((await jobDoUsuario(j2, { id: admin, role: "ADMIN" }))?.id).toBe(j2);
    expect(await jobDoUsuario("nao-e-uuid", { id: admin, role: "ADMIN" })).toBeNull();
  });
  it("job sem designer: designer acha e pode assumir; com designer, assumir falha", async () => {
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [] }); // sem designer ativo
    const d = await criarUsuario({ role: "DESIGNER" });
    expect((await jobDoUsuario(jobId, { id: d, role: "DESIGNER" }))?.id).toBe(jobId);
    await assumir(jobId, d);
    expect((await jobDoUsuario(jobId, { id: d, role: "DESIGNER" }))?.designer_id).toBe(d);
    const outro = await criarUsuario({ role: "DESIGNER" });
    await expect(assumir(jobId, outro)).rejects.toBeInstanceOf(DesignError);
  });
});

describe("gatilhoArte e ligarConversaComDesigner", () => {
  it("lead ou pedido em ARTE abre job de origem PEDIDO; sem lead não faz nada", async () => {
    const lead = await criarLead();
    const ator = await criarUsuario({ role: "ADMIN" });
    await gatilhoArte({ leadId: lead, atorId: ator });
    await gatilhoArte({ leadId: lead, atorId: ator }); // já aberto: nada muda
    await gatilhoArte({ leadId: null, atorId: ator });
    const jobs = await query<{ origem: string }>("SELECT origem FROM design_jobs");
    expect(jobs).toEqual([{ origem: "PEDIDO" }]);
  });
  it("liga a conversa só no job aberto do próprio designer", async () => {
    const d1 = await criarUsuario({ role: "DESIGNER" });
    const d2 = await criarUsuario({ role: "DESIGNER" });
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [] }); // d1
    await ligarConversaComDesigner(lead, d2);
    const flag = async () => (await query<{ c: boolean }>("SELECT conversa_com_designer AS c FROM design_jobs WHERE id = $1", [jobId]))[0].c;
    expect(await flag()).toBe(false);
    await ligarConversaComDesigner(lead, d1);
    expect(await flag()).toBe(true);
  });
});

describe("job novo depois de um fechado (teste de 19/11: as canecas do pedido anterior voltaram)", () => {
  const antes = () => new Date(Date.now() - 3_600_000).toISOString();
  const depois = () => new Date(Date.now() + 60_000).toISOString();
  const originais = async (jobId: string) =>
    (await query<{ nome: string }>("SELECT meta->>'nome' AS nome FROM design_assets WHERE job_id = $1 AND tipo = 'ORIGINAL' ORDER BY created_at", [jobId])).map((r) => r.nome);

  async function leadComJobFechado() {
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [{ ...PNG, recebidoEm: antes() }] });
    await query("UPDATE design_jobs SET stage = 'APROVADO', updated_at = NOW() WHERE id = $1", [jobId]);
    return lead;
  }

  it("arquivo que chegou antes do último job fechado não entra; o que chegou depois entra", async () => {
    const lead = await leadComJobFechado();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [{ ...PNG, recebidoEm: antes() }, { ...SVG, recebidoEm: depois() }] });
    expect(await originais(jobId)).toEqual(["logo.svg"]);
  });

  it("a mesma logo mandada de novo depois do job fechado entra no job novo", async () => {
    const lead = await leadComJobFechado();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [{ ...PNG, recebidoEm: depois() }] });
    expect(await originais(jobId)).toEqual(["ref.png"]);
  });

  it("cancelar e reabrir o mesmo pedido mantém os arquivos, com e sem data (teste de 19/11: o job novo veio vazio)", async () => {
    const lead = await leadComJobFechado();
    const { jobId: cancelado } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [{ ...SVG, recebidoEm: depois() }] });
    await query("UPDATE design_jobs SET stage = 'CANCELADO', updated_at = NOW() + interval '5 minutes' WHERE id = $1", [cancelado]);
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [{ ...SVG, recebidoEm: depois() }] });
    expect(await originais(jobId)).toEqual(["logo.svg"]);
    const semData = await abrirOuAnexar({ leadId: await leadComCancelado(), origem: "VENDEDOR", imagens: [SVG] });
    expect(await originais(semData.jobId)).toEqual(["logo.svg"]);
  });

  async function leadComCancelado() {
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [SVG] });
    await query("UPDATE design_jobs SET stage = 'CANCELADO', updated_at = NOW() WHERE id = $1", [jobId]);
    return lead;
  }

  it("arquivo sem data (estado antigo) que já esteve num job anterior fica de fora", async () => {
    const lead = await leadComJobFechado();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [PNG, SVG] });
    expect(await originais(jobId)).toEqual(["logo.svg"]);
  });
});

describe("detalharJob", () => {
  it("mensagem de áudio guardado vem com has_media e a transcrição", async () => {
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [] });
    await query(
      `INSERT INTO messages (lead_id, external_id, author, body, sent_at, source, kind, media_key, media_mime, transcription, transcription_status)
       VALUES ($1, 'wa-a', 'CLIENTE', '🎤 Áudio', NOW(), 'WHATSAPP', 'audio', $2, 'audio/ogg', 'quero canecas', 'OK')`,
      [lead, `audios/${lead}/x.ogg`]
    );
    const m = (await detalharJob(jobId)).mensagens.find((x) => x.kind === "audio")!;
    expect(m).toMatchObject({ has_media: true, transcription: "quero canecas", transcription_status: "OK" });
  });

  it("PNG sai com url assinada; SVG só para download", async () => {
    const lead = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId: lead, origem: "VENDEDOR", imagens: [PNG, SVG] });
    const det = await detalharJob(jobId);
    const png = det.assets.find((a) => a.mime === "image/png")!;
    const svg = det.assets.find((a) => a.mime === "image/svg+xml")!;
    expect(png.url).toContain("/api/design/arquivo?");
    expect(png.download).toBe(false);
    expect(svg.download).toBe(true);
    expect(det.eventos.length).toBeGreaterThan(0);
    expect(det.job.id).toBe(jobId);
  });
  it("jobsAbertosDoLead lista um por pedido e ignora o cancelado", async () => {
    const lead = await criarLead();
    const a = await abrirOuAnexar({ leadId: lead, origem: "LIA", pedidoRef: "pedido-a", imagens: [] });
    const b = await abrirOuAnexar({ leadId: lead, origem: "LIA", pedidoRef: "pedido-b", imagens: [] });
    expect((await jobsAbertosDoLead(lead)).map((j) => j.id)).toEqual([a.jobId, b.jobId]);
    await query("UPDATE design_jobs SET stage = 'CANCELADO' WHERE id = $1", [a.jobId]);
    expect((await jobsAbertosDoLead(lead)).map((j) => j.id)).toEqual([b.jobId]);
  });
});

describe("detalharJob e os vetores", () => {
  it("devolve o meta do SVG em vetor; ORIGINAL não tem vetor", async () => {
    const leadId = await criarLead();
    const { jobId } = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [PNG] });
    await transaction((tx) => salvarAsset(tx, jobId, "SVG", { ...SVG, tipo: "svg", meta: { nota: 80, classe: "A", origem: "elemento" } }, 1));
    const { assets } = await detalharJob(jobId);
    const vetor = assets.find((a) => a.tipo === "SVG")!;
    expect(vetor.vetor).toMatchObject({ nota: 80, classe: "A", origem: "elemento" });
    expect(vetor.download).toBe(true);
    expect(assets.find((a) => a.tipo === "ORIGINAL")!.vetor).toBeUndefined();
  });
});
