import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { one, query } from "@/lib/db";
import { abrirOuAnexar } from "@/lib/design";
import { linhaDeValores, SEM_ESTIMATIVA } from "@/lib/designIa/valores";
import { ingestConversation } from "@/lib/ingest";
import { pegarProximo, processarJob } from "@/lib/designIa/worker";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const nbsp = (t: string) => t.replace(/\u00a0/g, " ");

describe("linha de valores do briefing (teste dos 50 guarda-chuvas, 19/11)", () => {
  it("unitário e total rotulados, iguais aos da estimativa", () => {
    const linha = linhaDeValores({
      itens: [{ nome_produto: "Guarda-chuva", cor: "Preto", quantidade: 50, preco_unitario: 37.19, subtotal: 1859.5 }],
      total_estimado: 1859.5,
    });
    expect(nbsp(linha!)).toBe("Valores da estimativa: 50 × Guarda-chuva (Preto) a R$ 37,19 cada = R$ 1.859,50. Total do pedido: R$ 1.859,50.");
  });

  it("dois itens: cada um com o seu subtotal", () => {
    const linha = linhaDeValores({
      itens: [
        { nome_produto: "Caneca", quantidade: 50, preco_unitario: 21.08, subtotal: 1054 },
        { nome_produto: "Squeeze", cor: "Azul", quantidade: 30, preco_unitario: 8.98, subtotal: 269.4 },
      ],
      total_estimado: 1323.4,
    });
    expect(nbsp(linha!)).toBe(
      "Valores da estimativa: 50 × Caneca a R$ 21,08 cada = R$ 1.054,00; 30 × Squeeze (Azul) a R$ 8,98 cada = R$ 269,40. Total do pedido: R$ 1.323,40."
    );
  });

  it("sem estimativa, ou com item sem preço: sem linha", () => {
    expect(linhaDeValores(null)).toBeNull();
    expect(linhaDeValores({ itens: [], total_estimado: null })).toBeNull();
    expect(linhaDeValores({ itens: [{ nome_produto: "Caneca", quantidade: 50 }], total_estimado: 1054 })).toBeNull();
  });
});

describe("worker acrescenta os valores ao briefing", () => {
  const FICHA = { peca: null, gola: null, manga: null, tecido_provavel: null, elementos: [], observacoes: null, briefing: "50 guarda-chuvas pretos com a logo." };
  const fetchOk = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(FICHA) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))) as unknown as typeof fetch;
  const ESTIMATIVA = { itens: [{ nome_produto: "Guarda-chuva", cor: "Preto", quantidade: 50, preco_unitario: 37.19, subtotal: 1859.5 }], total_estimado: 1859.5 };
  let png: Buffer;
  const chave = process.env.OPENAI_API_KEY;
  beforeAll(async () => {
    process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
    png = await sharp({ create: { width: 50, height: 50, channels: 3, background: "#0A2A66" } }).png().toBuffer();
  });
  beforeEach(async () => {
    await limparBanco();
    process.env.OPENAI_API_KEY = "sk-teste";
  });
  afterEach(() => {
    process.env.OPENAI_API_KEY = chave;
  });

  async function processar(qualification: unknown) {
    await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    if (qualification) await query("UPDATE leads SET qualification = $2::jsonb WHERE id = $1", [leadId, JSON.stringify(qualification)]);
    const { jobId } = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [{ bytes: png, nome: "logo.png" }] });
    expect(await processarJob((await pegarProximo())!, { fetchFn: fetchOk })).toBe("ok");
    return (await one<{ briefing: string }>("SELECT briefing FROM design_jobs WHERE id = $1", [jobId]))!.briefing;
  }

  it("lead com estimativa: o briefing termina com a linha de valores", async () => {
    const briefing = await processar({
      itens: [{ nome_produto: "Guarda-chuva", cor: "Preto", quantidade: 50, preco_unitario: 37.19, subtotal: 1859.5 }],
      total_estimado: 1859.5,
    });
    expect(nbsp(briefing)).toBe(`${FICHA.briefing}\nValores da estimativa: 50 × Guarda-chuva (Preto) a R$ 37,19 cada = R$ 1.859,50. Total do pedido: R$ 1.859,50.`);
  });

  it("logo antes do orçamento: o briefing avisa que ainda não há estimativa", async () => {
    expect(await processar(null)).toBe(`${FICHA.briefing}\n${SEM_ESTIMATIVA}`);
  });

  it("job de outro pedido: sem linha de valores", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    await query("UPDATE leads SET qualification = $2::jsonb WHERE id = $1", [leadId, JSON.stringify({ ...ESTIMATIVA, pedido_ref: "pedido-2" })]);
    const { jobId } = await abrirOuAnexar({ leadId, origem: "LIA", pedidoRef: "pedido-1", imagens: [{ bytes: png, nome: "logo.png" }] });
    expect(await processarJob((await pegarProximo())!, { fetchFn: fetchOk })).toBe("ok");
    expect((await one<{ briefing: string }>("SELECT briefing FROM design_jobs WHERE id = $1", [jobId]))!.briefing).toBe(FICHA.briefing);
  });

  it("job sem pedido, com a estimativa já ligada ao pedido de outro job: sem linha de valores", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const leadId = await criarLead();
    await query("UPDATE leads SET qualification = $2::jsonb WHERE id = $1", [leadId, JSON.stringify({ ...ESTIMATIVA, pedido_ref: "pedido-1" })]);
    await query("INSERT INTO design_jobs (lead_id, origem, pedido_ref, stage, created_at) VALUES ($1, 'LIA', 'pedido-1', 'APROVADO', NOW() - interval '1 day')", [leadId]);
    const { jobId } = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [{ bytes: png, nome: "logo.png" }] });
    expect(await processarJob((await pegarProximo())!, { fetchFn: fetchOk })).toBe("ok");
    expect((await one<{ briefing: string }>("SELECT briefing FROM design_jobs WHERE id = $1", [jobId]))!.briefing).toBe(FICHA.briefing);
  });

  describe("estimativa que sai depois do briefing", () => {
    const TEL = "5583999990001";
    const item = { nome_produto: "Guarda-chuva", cor: "Preto", quantidade: 50, preco_unitario: 37.19, subtotal: 1859.5 };
    const conversa = (resumo?: unknown, novoPedidoIniciadoEm?: string) => ({
      estado: {
        telefone: TEL,
        conversaId: "conv-1",
        novoPedidoIniciadoEm,
        historico: [{ role: "user", content: "segue a logo", timestamp: "2026-12-01T12:00:00.000Z" }],
        fichaPedido: resumo ? { resumo } : undefined,
      },
    });
    const briefingDe = async (jobId: string) => nbsp((await one<{ briefing: string }>("SELECT briefing FROM design_jobs WHERE id = $1", [jobId]))!.briefing);

    async function jobSemEstimativa() {
      await criarUsuario({ role: "DESIGNER" });
      const leadId = await criarLead({ phone: TEL });
      await ingestConversation(conversa() as never);
      const { jobId } = await abrirOuAnexar({ leadId, origem: "LIA", pedidoRef: "conv-1", imagens: [{ bytes: png, nome: "logo.png" }] });
      expect(await processarJob((await pegarProximo())!, { fetchFn: fetchOk })).toBe("ok");
      expect(await briefingDe(jobId)).toBe(`${FICHA.briefing}\n${SEM_ESTIMATIVA}`);
      return jobId;
    }

    it("a estimativa chega: o aviso dá lugar aos valores", async () => {
      const jobId = await jobSemEstimativa();
      await ingestConversation(conversa({ itens: [item], total_estimado: 1859.5 }) as never);
      expect(await briefingDe(jobId)).toBe(`${FICHA.briefing}\nValores da estimativa: 50 × Guarda-chuva (Preto) a R$ 37,19 cada = R$ 1.859,50. Total do pedido: R$ 1.859,50.`);
    });

    it("a estimativa é refeita: fica só a linha mais recente", async () => {
      const jobId = await jobSemEstimativa();
      await ingestConversation(conversa({ itens: [item], total_estimado: 1859.5 }) as never);
      await ingestConversation(conversa({ itens: [{ ...item, quantidade: 100, subtotal: 3719 }], total_estimado: 3719 }) as never);
      expect(await briefingDe(jobId)).toBe(`${FICHA.briefing}\nValores da estimativa: 100 × Guarda-chuva (Preto) a R$ 37,19 cada = R$ 3.719,00. Total do pedido: R$ 3.719,00.`);
    });

    it("quantidade trocada depois da estimativa: o lead mostra a da ficha, não a da triagem", async () => {
      const c = conversa({ itens: [{ ...item, quantidade: 100, subtotal: 3719 }], total_estimado: 3719 });
      await ingestConversation({ estado: { ...c.estado, necessidade: { quantidade: 50 } } } as never);
      const lead = await one<{ q: number }>("SELECT (qualification->>'quantidade')::int AS q FROM leads WHERE phone = $1", [TEL]);
      expect(lead!.q).toBe(100);
    });

    it("o cliente abre outro pedido: o briefing do pedido anterior não muda", async () => {
      const jobId = await jobSemEstimativa();
      await ingestConversation(conversa({ itens: [item], total_estimado: 1859.5 }) as never);
      const antes = await briefingDe(jobId);
      await ingestConversation(conversa(undefined, "2026-12-02T09:00:00.000Z") as never);
      await ingestConversation(conversa({ itens: [{ ...item, quantidade: 10, subtotal: 371.9 }], total_estimado: 371.9 }, "2026-12-02T09:00:00.000Z") as never);
      expect(await briefingDe(jobId)).toBe(antes);
    });
  });
});
