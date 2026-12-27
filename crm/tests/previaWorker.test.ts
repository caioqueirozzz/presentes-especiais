import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ponte = vi.hoisted(() => ({
  chamadas: [] as Array<{ path: string; body: Record<string, unknown> }>,
  resposta: null as null | { ok: false; status: number; error: string; offline: boolean },
  prazos: [] as Array<number | undefined>,
}));
vi.mock("@/lib/whatsapp", () => ({
  callPonte: async (path: string, body: Record<string, unknown>, prazo?: number) => {
    ponte.chamadas.push({ path, body });
    ponte.prazos.push(prazo);
    return ponte.resposta ?? { ok: true, data: { ok: true } };
  },
}));

import { one, query } from "@/lib/db";
import { armazem } from "@/lib/arquivos";
import { ajustarPrevia, criarPrevia } from "@/lib/previas";
import {
  AVISO_FALHA_PREVIA,
  LEGENDA_PREVIA,
  URL_TEMPORARIA_S,
  custoDoUsage,
  montarPrompt,
  notaDaPrevia,
  pegarProximaPrevia,
  processarPrevia,
} from "@/lib/designIa/previa";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const FOTO = "https://cdn.brinde.me/tenants/x/products/original/camisa.webp";
const USAGE = { input_tokens_details: { text_tokens: 146, image_tokens: 2048 }, output_tokens: 824 };

let logo: Buffer;
let foto: Buffer;
let gerada: Buffer;
beforeAll(async () => {
  process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
  process.env.AUTH_SECRET ??= "segredo-de-teste-com-32-caracteres!!";
  logo = await sharp({ create: { width: 120, height: 60, channels: 3, background: "#C0392B" } }).png().toBuffer();
  foto = await sharp({ create: { width: 300, height: 400, channels: 3, background: "#8E2A5C" } }).png().toBuffer();
  gerada = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#FFFFFF" } }).jpeg().toBuffer();
});
const OPENAI_KEY = process.env.OPENAI_API_KEY;
beforeEach(async () => {
  await limparBanco();
  ponte.chamadas = [];
  ponte.prazos = [];
  ponte.resposta = null;
  process.env.OPENAI_API_KEY = "sk-teste";
  delete process.env.PREVIA_MODEL;
  delete process.env.PREVIA_QUALIDADE;
  delete process.env.PREVIA_AJUSTE;
  return () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
  };
});

type Chamada = { url: string; form?: FormData };
function falsa(opcoes: { openai?: number; foto?: number } = {}) {
  const chamadas: Chamada[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    chamadas.push({ url, form: init?.body instanceof FormData ? init.body : undefined });
    if (url.startsWith("https://cdn.")) {
      return opcoes.foto ? new Response("x", { status: opcoes.foto }) : new Response(new Uint8Array(foto));
    }
    if (opcoes.openai) return new Response(JSON.stringify({ error: { message: "x" } }), { status: opcoes.openai });
    return new Response(JSON.stringify({ data: [{ b64_json: gerada.toString("base64") }], usage: USAGE }));
  }) as unknown as typeof fetch;
  return { fn, chamadas, openai: () => chamadas.filter((c) => c.url.includes("api.openai.com")) };
}

async function previa(p: { modo?: "ia" | "humano"; dono?: string; logo?: { bytes: Buffer; nome: string } } = {}) {
  const leadId = await criarLead({ agentMode: p.modo ?? "ia", assignedTo: p.dono ?? null });
  const r = await criarPrevia({
    leadId,
    pedidoRef: "pedido-1",
    idempotencia: `k-${leadId}`,
    arteRef: "arte-1",
    logo: p.logo ?? { bytes: logo, nome: "logo.png" },
    produto: { id: "prod-1", nome: "Camisa Dray Fit", imagemUrl: FOTO },
  });
  return { leadId, previaId: r.previaId };
}
const ler = (id: string) => one<Record<string, unknown>>("SELECT * FROM design_previas WHERE id = $1", [id]);
const pegar = async () => (await pegarProximaPrevia())!;
const adiantar = (id: string) => query("UPDATE design_previas SET proxima_tentativa_em = NOW() - interval '1 second' WHERE id = $1", [id]);
const esperaNoBanco = async (id: string) =>
  Number((await one<{ s: string }>("SELECT EXTRACT(EPOCH FROM proxima_tentativa_em - NOW()) AS s FROM design_previas WHERE id = $1", [id]))!.s);

describe("funções puras", () => {
  it("custoDoUsage do teste de 02/12 dá 0.0418", () => {
    expect(custoDoUsage(USAGE)).toBeCloseTo(0.0418, 4);
  });

  it("montarPrompt com ajuste: cada mudança é um item, e o pedido vem antes da cor do produto (defeito 7a, 08/12)", () => {
    const p = montarPrompt({ produtoNome: "Garrafa Térmica", cor: "Azul", instrucao: "partes de inox prateadas, sem azul; logo maior e mais destacada" });
    expect(p).toContain("1. partes de inox prateadas, sem azul\n2. logo maior e mais destacada");
    expect(p.indexOf("2. logo maior")).toBeLessThan(p.indexOf("Azul, exceto"));
    expect(p).toContain("letra por letra");
  });

  it("montarPrompt com ajuste não repete as regras da 1ª prévia que contradizem o pedido", () => {
    const p = montarPrompt({ produtoNome: "Garrafa Térmica", cor: "Azul", posicao: "na lateral", instrucao: "logo maior" });
    expect(p).not.toMatch(/Produto na cor Azul\.|tamanho proporcional|Remova do produto|Aplique a logo como estampa/);
    expect(p).toContain("1. logo maior");
  });

  it("montarPrompt com cor: foto que já está na cor não é repintada (garrafa preta de 21/12 saiu sem o inox)", () => {
    expect(montarPrompt({ produtoNome: "Garrafa Térmica", cor: "Preto" })).toMatch(/já mostra essa versão, não mude nenhuma cor/);
    expect(montarPrompt({ produtoNome: "Garrafa Térmica" })).not.toContain("não mude nenhuma cor");
  });

  it("montarPrompt sem posição usa a posição padrão; com cor, pede a cor", () => {
    expect(montarPrompt({ produtoNome: "Caneca" })).toContain("na posição mais comum para esse tipo de produto");
    expect(montarPrompt({ produtoNome: "Camisa", posicao: "nas costas", cor: "Preta" })).toMatch(/estampa nas costas[\s\S]*Produto na cor Preta/);
  });

  const ILUSTRATIVA = "Prévia da sua logo no produto Camisa Dray Fit. A imagem é meramente ilustrativa: a arte final é conferida pela nossa equipe de design antes da produção e pode ter ajustes, inclusive na posição da personalização.";

  it("LEGENDA_PREVIA com o ajuste ligado convida a pedir a mudança", () => {
    process.env.PREVIA_AJUSTE = "1";
    expect(LEGENDA_PREVIA("Camisa Dray Fit", 1)).toBe(`${ILUSTRATIVA} Quer mudar alguma coisa? É só me dizer.`);
  });

  it.each([undefined, "", "0"])("LEGENDA_PREVIA com o ajuste desligado (%j) diz que a mudança vai para o design", (valor) => {
    if (valor !== undefined) process.env.PREVIA_AJUSTE = valor;
    expect(LEGENDA_PREVIA("Camisa Dray Fit", 1)).toBe(
      `${ILUSTRATIVA} Se quiser mudar alguma coisa, me diga que eu passo para a nossa equipe de design.`
    );
  });

  it("LEGENDA_PREVIA da versão 2", () => {
    expect(LEGENDA_PREVIA("Camisa Dray Fit", 2)).toMatch(/^Nova prévia \(versão 2\) da sua logo no produto Camisa Dray Fit\. A imagem é meramente ilustrativa: .*pode ter ajustes, inclusive na posição/);
  });

  it("nota da prévia com nome comprido: cabe nos 500 da ponte e fecha o marcador", () => {
    const nota = notaDaPrevia({ produto_nome: "Conjunto ".repeat(40), produto_cor: "Azul", versao: 1 }, LEGENDA_PREVIA("Conjunto ".repeat(40), 1, "Azul"));
    expect(nota.length).toBeLessThanOrEqual(500);
    expect(nota).toMatch(/^\[Prévia enviada ao cliente: [^\]]*"\]$/);
  });
});

describe("fila", () => {
  it("LEGENDA_PREVIA com cor diz a cor, para o cliente distinguir as prévias", () => {
    expect(LEGENDA_PREVIA("Caixa de Som", 1, "Prata")).toMatch(/^Prévia da sua logo no produto Caixa de Som na cor Prata\. A imagem é meramente ilustrativa/);
    expect(LEGENDA_PREVIA("Caixa de Som", 2, "Prata")).toMatch(/^Nova prévia \(versão 2\) da sua logo no produto Caixa de Som na cor Prata\./);
  });

  it("prévia pega fica reservada: outra rodada não pega de novo enquanto processa", async () => {
    await previa();
    expect(await pegarProximaPrevia()).not.toBeNull();
    expect(await pegarProximaPrevia()).toBeNull();
  });

  it("URL temporária da prévia cabe no limite do R2 (7 dias)", () => {
    expect(URL_TEMPORARIA_S).toBeLessThanOrEqual(7 * 24 * 3600);
  });
});

describe("processarPrevia", () => {
  it("falha final com a logo sumida do armazém: não lança, avisa o dono e não diz ao cliente que o design recebeu", async () => {
    const dono = await criarUsuario({ role: "COLABORADOR" });
    const { previaId } = await previa({ dono });
    // Última tentativa: a leitura da logo falha na geração e de novo ao abrir o job
    await query("UPDATE design_previas SET logo_arquivo = 'design/previas/nao-existe/logo.png', tentativas = 2 WHERE id = $1", [previaId]);
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ openai: 401 }).fn })).toBe("falhou");
    expect((await ler(previaId))!.status).toBe("FALHOU");
    expect(ponte.chamadas.filter((c) => c.body.legenda === AVISO_FALHA_PREVIA)).toHaveLength(0);
    expect(await query("SELECT id FROM notifications WHERE user_id = $1", [dono])).toHaveLength(1);
  });

  it("envio à ponte usa prazo maior que o da foto na ponte", async () => {
    await previa();
    await processarPrevia(await pegar(), { fetchFn: falsa().fn });
    expect(ponte.prazos[0]).toBeGreaterThanOrEqual(90_000);
  });

  it("gera, grava e envia", async () => {
    const { previaId } = await previa();
    const f = falsa();
    expect(await processarPrevia(await pegar(), { fetchFn: f.fn })).toBe("enviada");

    const l = await ler(previaId);
    expect(l).toMatchObject({ status: "ENVIADA", modelo: "gpt-image-2.6-flare", qualidade: "low", custo_usd: 0.0418 });
    expect(await armazem().ler(String(l!.arquivo))).toEqual(gerada);
    expect(l!.enviada_em).not.toBeNull();

    const [envio] = ponte.chamadas;
    expect(envio.path).toBe("/enviar-previa");
    expect(envio.body).toMatchObject({ legenda: LEGENDA_PREVIA("Camisa Dray Fit", 1), chave: `previa:${previaId}` });
    expect(String(envio.body.url)).toMatch(/^http/);
    expect(String(envio.body.nota)).toMatch(/^\[Prévia enviada ao cliente: Camisa Dray Fit, versão 1\./);

    const [oa] = f.openai();
    expect(oa.form!.get("model")).toBe("gpt-image-2.6-flare");
    expect(oa.form!.get("quality")).toBe("low");
    expect(oa.form!.getAll("image[]")).toHaveLength(2);
  });

  it.each([
    ["1", "Quer mudar alguma coisa? É só me dizer."],
    ["", "Se quiser mudar alguma coisa, me diga que eu passo para a nossa equipe de design."],
  ])("com PREVIA_AJUSTE=%j, o cliente e o histórico da Lia recebem a mesma legenda", async (valor, fim) => {
    process.env.PREVIA_AJUSTE = valor;
    await previa();
    await processarPrevia(await pegar(), { fetchFn: falsa().fn });
    const { legenda, nota } = ponte.chamadas[0].body as { legenda: string; nota: string };
    expect(legenda.endsWith(fim)).toBe(true);
    expect(nota.endsWith(`Legenda: "${legenda}"]`)).toBe(true);
  });

  it("logo em WebP: a prévia sai e o modelo recebe a logo em PNG", async () => {
    const webp = await sharp(logo).webp().toBuffer();
    const { previaId } = await previa({ logo: { bytes: webp, nome: "logo.webp" } });
    expect(String((await ler(previaId))!.logo_arquivo)).toMatch(/\.webp$/);
    const f = falsa();
    expect(await processarPrevia(await pegar(), { fetchFn: f.fn })).toBe("enviada");
    const enviada = f.openai()[0].form!.getAll("image[]")[1] as Blob;
    const meta = await sharp(Buffer.from(await enviada.arrayBuffer())).metadata();
    expect(meta).toMatchObject({ format: "png", width: 120, height: 60 });
  });

  it("ajuste manda a prévia anterior como primeira imagem", async () => {
    const { leadId, previaId } = await previa();
    await processarPrevia(await pegar(), { fetchFn: falsa().fn });
    const aj = await ajustarPrevia({ leadId, baseId: previaId, idempotencia: "aj", instrucao: "logo maior" });
    const f = falsa();
    expect(await processarPrevia(await pegar(), { fetchFn: f.fn })).toBe("enviada");
    // A foto do catálogo não é baixada: a base é a prévia anterior
    expect(f.chamadas.some((c) => c.url.startsWith("https://cdn."))).toBe(false);
    const primeira = f.openai()[0].form!.getAll("image[]")[0] as Blob;
    const meta = await sharp(Buffer.from(await primeira.arrayBuffer())).metadata();
    expect(meta.width).toBe(1024);
    expect(String(f.openai()[0].form!.get("prompt"))).toContain("1. logo maior");
    expect(ponte.chamadas.at(-1)!.body.legenda).toBe(LEGENDA_PREVIA("Camisa Dray Fit", 2));
    expect((await ler(aj.previaId))!.status).toBe("ENVIADA");
  });

  it("lead em modo humano: RETIDA, sem chamar a ponte, com aviso ao dono", async () => {
    const dono = await criarUsuario({ role: "COLABORADOR" });
    const { previaId } = await previa({ modo: "humano", dono });
    expect(await processarPrevia(await pegar(), { fetchFn: falsa().fn })).toBe("retida");
    expect((await ler(previaId))!.status).toBe("RETIDA");
    expect(ponte.chamadas).toHaveLength(0);
    const n = await query("SELECT title FROM notifications WHERE user_id = $1", [dono]);
    expect(n).toHaveLength(1);
  });

  it("ponte responde 409 atendente: RETIDA", async () => {
    const { previaId } = await previa();
    ponte.resposta = { ok: false, status: 409, error: "atendente", offline: false };
    expect(await processarPrevia(await pegar(), { fetchFn: falsa().fn })).toBe("retida");
    expect((await ler(previaId))!.status).toBe("RETIDA");
  });

  it("OpenAI 500: nova tentativa com espera de 30 s e depois 120 s", async () => {
    const { previaId } = await previa();
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ openai: 500 }).fn })).toBe("nova_tentativa");
    expect(await esperaNoBanco(previaId)).toBeGreaterThan(25);
    expect(await esperaNoBanco(previaId)).toBeLessThanOrEqual(31);
    expect(await pegarProximaPrevia()).toBeNull();
    await adiantar(previaId);
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ openai: 500 }).fn })).toBe("nova_tentativa");
    expect(await esperaNoBanco(previaId)).toBeGreaterThan(115);
    await adiantar(previaId);
    // 3ª tentativa com 500: desiste
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ openai: 500 }).fn })).toBe("falhou");
    expect((await ler(previaId))!.status).toBe("FALHOU");
  });

  it("OpenAI 401: FALHOU na 1ª, avisa o cliente e abre job com a logo", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const { leadId, previaId } = await previa();
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ openai: 401 }).fn })).toBe("falhou");
    expect((await ler(previaId))!.status).toBe("FALHOU");
    const [aviso] = ponte.chamadas;
    expect(aviso.path).toBe("/enviar-previa");
    expect(aviso.body.legenda).toBe(AVISO_FALHA_PREVIA);
    expect(aviso.body.url).toBeUndefined();
    expect(aviso.body.nota).toBe("[Não foi possível gerar a prévia; o caso foi para a equipe de design]");
    const job = await one<{ id: string; briefing: string; pedido_ref: string }>("SELECT id, briefing, pedido_ref FROM design_jobs WHERE lead_id = $1", [leadId]);
    expect(job!.briefing).toContain("previa_falhou");
    expect(job!.pedido_ref).toBe("pedido-1");
    const a = await query<{ tipo: string }>("SELECT tipo FROM design_assets WHERE job_id = $1", [job!.id]);
    expect(a.map((x) => x.tipo)).toEqual(["ORIGINAL"]);
  });

  it("foto do produto 404: FALHOU", async () => {
    const { previaId } = await previa();
    expect(await processarPrevia(await pegar(), { fetchFn: falsa({ foto: 404 }).fn })).toBe("falhou");
    expect((await ler(previaId))!.status).toBe("FALHOU");
  });

  it("ponte fora (503) depois de gerar: continua GERADA, e a próxima rodada só reenvia", async () => {
    const { previaId } = await previa();
    ponte.resposta = { ok: false, status: 503, error: "fora", offline: true };
    expect(await processarPrevia(await pegar(), { fetchFn: falsa().fn })).toBe("nova_tentativa");
    expect((await ler(previaId))!.status).toBe("GERADA");
    await adiantar(previaId);
    ponte.resposta = null;
    const f = falsa();
    expect(await processarPrevia(await pegar(), { fetchFn: f.fn })).toBe("enviada");
    expect(f.openai()).toHaveLength(0);
    expect((await ler(previaId))!.status).toBe("ENVIADA");
  });

  it("ponte fora nas 3 tentativas: FALHOU e avisa o dono", async () => {
    const dono = await criarUsuario({ role: "COLABORADOR" });
    const { previaId } = await previa({ dono });
    ponte.resposta = { ok: false, status: 503, error: "fora", offline: true };
    for (let i = 0; i < 2; i++) {
      expect(await processarPrevia(await pegar(), { fetchFn: falsa().fn })).toBe("nova_tentativa");
      await adiantar(previaId);
    }
    expect(await processarPrevia(await pegar(), { fetchFn: falsa().fn })).toBe("falhou");
    expect((await ler(previaId))!.status).toBe("FALHOU");
    expect(await query("SELECT id FROM notifications WHERE user_id = $1", [dono])).toHaveLength(1);
  });

  it("resultado descartado se outra rodada já pegou a mesma prévia", async () => {
    const { previaId } = await previa();
    const velha = await pegar();
    await query("UPDATE design_previas SET tentativas = tentativas + 1 WHERE id = $1", [previaId]);
    expect(await processarPrevia(velha, { fetchFn: falsa().fn })).toBe("descartado");
    expect(ponte.chamadas).toHaveLength(0);
  });
});
