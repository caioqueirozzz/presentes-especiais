import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { one, query } from "@/lib/db";
import { armazem, detectarTipo } from "@/lib/arquivos";
import { abrirOuAnexar, mudarEtapa } from "@/lib/design";
import { pegarProximo, processarJob } from "@/lib/designIa/worker";
import { PythonAusente, ambientePython, pegarProximoVetor, processarVetor, svgSeguro, type DepsVetor, type ResultadoVetor } from "@/lib/designIa/vetorizacao";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const FICHA = { peca: "camisa", gola: null, manga: null, tecido_provavel: null, elementos: [], observacoes: null, briefing: "Polo." };
const fichaOk = (async () =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(FICHA) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))) as unknown as typeof fetch;

const SVG_OK = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M0 0L10 10" fill="#000"/></svg>';
const elemento = (nota: number, classe: "A" | "B" | "C", extra: Partial<ResultadoVetor["imagens"][0]["elementos"][0]> = {}) => ({
  origem: "elemento" as const,
  texto: "ACME",
  tipo: "logo com texto",
  ocorrencias: 1,
  recorte_px: [100, 50] as [number, number],
  cores: ["#000000"],
  caminhos: 3,
  nota,
  classe,
  svg: SVG_OK,
  ...extra,
});
const resultado = (imagens: ResultadoVetor["imagens"]): ResultadoVetor => ({ ferramenta: "v2", dispositivo: "cpu", ms: 10, imagens });
const devolve = (r: unknown, antes?: (ids: string[]) => Promise<unknown>): DepsVetor => ({
  executar: async (imgs) => {
    await antes?.(imgs.map((i) => i.id));
    return r as ResultadoVetor;
  },
});

type Job = { stage: string; vetor_status: string | null; vetor_rodada: number; vetor_tentativas: number };
const ler = (id: string) => one<Job>("SELECT stage, vetor_status, vetor_rodada, vetor_tentativas FROM design_jobs WHERE id = $1", [id]);
const svgs = (id: string) =>
  query<{ mime: string; versao: number; meta: Record<string, unknown> }>("SELECT mime, versao, meta FROM design_assets WHERE job_id = $1 AND tipo = 'SVG' ORDER BY versao, created_at", [id]);
const eventos = (id: string) => query<{ tipo: string; dados: Record<string, unknown> }>("SELECT tipo, dados FROM design_events WHERE job_id = $1 ORDER BY created_at, id", [id]);
const esperaNoBanco = async (id: string) =>
  Number((await one<{ s: string }>("SELECT EXTRACT(EPOCH FROM vetor_proxima_tentativa_em - NOW()) AS s FROM design_jobs WHERE id = $1", [id]))!.s);
const adiantar = (id: string) => query("UPDATE design_jobs SET vetor_proxima_tentativa_em = NOW() - interval '1 second' WHERE id = $1", [id]);
const original = async (id: string) => (await one<{ id: string }>("SELECT id FROM design_assets WHERE job_id = $1 AND tipo = 'ORIGINAL' LIMIT 1", [id]))!.id;

let png: Buffer;
async function fichaFeita(jobId: string) {
  await processarJob((await pegarProximo())!, { fetchFn: fichaOk });
  return jobId;
}
async function jobPendente(extras: { bytes: Buffer; nome: string }[] = []): Promise<{ jobId: string; leadId: string }> {
  await criarUsuario({ role: "DESIGNER" });
  const leadId = await criarLead();
  const { jobId } = await abrirOuAnexar({ leadId, origem: "VENDEDOR", imagens: [{ bytes: png, nome: "ref.png" }, ...extras] });
  await fichaFeita(jobId);
  return { jobId, leadId };
}
async function reprocessar(jobId: string) {
  await mudarEtapa(jobId, "PROCESSANDO_IA", null);
  await fichaFeita(jobId);
}

beforeAll(async () => {
  process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
  png = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#0A2A66" } }).png().toBuffer();
});
const chave = process.env.OPENAI_API_KEY;
beforeEach(async () => {
  await limparBanco();
  process.env.OPENAI_API_KEY = "sk-teste";
});
afterEach(() => {
  process.env.OPENAI_API_KEY = chave;
});

describe("ambientePython", () => {
  it("o Python não herda os segredos do CRM", () => {
    const env = ambientePython({ PATH: "/bin", SYSTEMROOT: "C:/Windows", TEMP: "/t", DATABASE_URL: "postgres://x", OPENAI_API_KEY: "sk", R2_SECRET_ACCESS_KEY: "r2", AUTH_SECRET: "s" });
    expect(env).toEqual({ PATH: "/bin", SYSTEMROOT: "C:/Windows", TEMP: "/t", HF_HUB_OFFLINE: "1" });
  });
});

describe("worker da vetorização", () => {
  it("sucesso grava SVGs, evento vetor_ok e OK, sem mudar a etapa", async () => {
    const { jobId } = await jobPendente();
    const orig = await original(jobId);
    const deps = devolve(resultado([{ id: orig, erro: null, elementos: [elemento(80, "A"), elemento(40, "C"), elemento(95, "A", { origem: "imagem_inteira", tipo: "imagem inteira", texto: "" })] }]));
    expect(await processarVetor((await pegarProximoVetor())!, deps)).toBe("ok");
    expect(await ler(jobId)).toMatchObject({ stage: "NA_FILA", vetor_status: "OK" });
    const s = await svgs(jobId);
    expect(s).toHaveLength(3);
    expect(s[0]).toMatchObject({ mime: "image/svg+xml", versao: 1 });
    expect(s.map((a) => a.meta.nota).sort()).toEqual([40, 80, 95]);
    expect(s.find((a) => a.meta.nota === 80)!.meta).toMatchObject({ classe: "A", origem: "elemento", texto: "ACME", tipo_elemento: "logo com texto", original: orig, nome: "ACME-80.svg" });
    expect(s.find((a) => a.meta.nota === 95)!.meta).toMatchObject({ origem: "imagem_inteira", nome: "imagem inteira-95.svg" });
    const ev = (await eventos(jobId)).find((e) => e.tipo === "vetor_ok");
    expect(ev?.dados).toMatchObject({ elementos: 3, por_classe: { A: 2, B: 0, C: 1 }, dispositivo: "cpu" });
  });

  it("logo em WebP: o job abre, a ficha e a paleta saem, e a vetorização recebe o .webp", async () => {
    await criarUsuario({ role: "DESIGNER" });
    const webp = await sharp(png).webp({ lossless: true }).toBuffer();
    const { jobId } = await abrirOuAnexar({ leadId: await criarLead(), origem: "LIA", imagens: [{ bytes: webp, nome: "logo.webp" }] });
    let naIa = "";
    const fetchFn = (async (url: string, init: RequestInit) => {
      naIa = JSON.parse(String(init.body)).messages[1].content[1].image_url.url;
      return fichaOk(url, init);
    }) as unknown as typeof fetch;
    expect(await processarJob((await pegarProximo())!, { fetchFn })).toBe("ok");
    expect(naIa.startsWith("data:image/jpeg;base64,")).toBe(true);
    const job = await one<{ ia_status: string; ficha: { paleta: Array<{ hex: string }> } }>("SELECT ia_status, ficha FROM design_jobs WHERE id = $1", [jobId]);
    expect(job!.ia_status).toBe("OK");
    expect(job!.ficha.paleta[0].hex).toBe("#0A2A66");

    const recebidas: Array<{ extensao: string; tipo: string | null }> = [];
    const executar: DepsVetor["executar"] = async (imgs) => {
      for (const i of imgs) recebidas.push({ extensao: i.caminho.split(".").pop()!, tipo: detectarTipo(readFileSync(i.caminho)) });
      return resultado(imgs.map((i) => ({ id: i.id, erro: null, elementos: [elemento(80, "A")] })));
    };
    expect(await processarVetor((await pegarProximoVetor())!, { executar })).toBe("ok");
    expect(recebidas).toEqual([{ extensao: "webp", tipo: "webp" }]);
    expect(await svgs(jobId)).toHaveLength(1);
  });

  it("segunda rodada grava versão 2 e mantém a 1", async () => {
    const { jobId } = await jobPendente();
    const deps = devolve(resultado([{ id: await original(jobId), erro: null, elementos: [elemento(80, "A")] }]));
    await processarVetor((await pegarProximoVetor())!, deps);
    await reprocessar(jobId);
    expect(await processarVetor((await pegarProximoVetor())!, deps)).toBe("ok");
    expect((await svgs(jobId)).map((a) => a.versao)).toEqual([1, 2]);
  });

  it("sem elementos vira SEM_ELEMENTOS", async () => {
    const { jobId } = await jobPendente();
    expect(await processarVetor((await pegarProximoVetor())!, devolve(resultado([{ id: await original(jobId), erro: null, elementos: [] }])))).toBe("vazio");
    expect(await ler(jobId)).toMatchObject({ vetor_status: "SEM_ELEMENTOS" });
    expect((await eventos(jobId)).map((e) => e.tipo)).toContain("vetor_vazio");
  });

  it.each([
    ["script maiúsculo", SVG_OK.replace("</svg>", "<SCRIPT>alert(1)</SCRIPT></svg>")],
    ["foreignObject", SVG_OK.replace("</svg>", "<foreignObject></foreignObject></svg>")],
    ["xlink:href", SVG_OK.replace("<path ", '<path xlink:href="x" ')],
    ["DOCTYPE", SVG_OK.replace("<svg", "<!DOCTYPE svg><svg")],
    ["ENTITY", SVG_OK.replace("<svg", '<!ENTITY x "y"><svg')],
    ["onload maiúsculo", SVG_OK.replace("<path ", '<path ONLOAD="x" ')],
    ["use", SVG_OK.replace("</svg>", '<use href="#a"/></svg>')],
    ["style", SVG_OK.replace("</svg>", "<style>*{}</style></svg>")],
    ["não é SVG", "<html><body></body></html>"],
  ])("SVG perigoso é descartado: %s", async (_nome, perigoso) => {
    expect(svgSeguro(perigoso)).toBe(false);
    const { jobId } = await jobPendente();
    const deps = devolve(resultado([{ id: await original(jobId), erro: null, elementos: [elemento(70, "B", { svg: perigoso }), elemento(80, "A")] }]));
    expect(await processarVetor((await pegarProximoVetor())!, deps)).toBe("ok");
    expect((await svgs(jobId)).map((a) => a.meta.nota)).toEqual([80]);
  });

  it("SVG do vtracer passa na lista branca", () => {
    expect(svgSeguro(SVG_OK)).toBe(true);
    expect(svgSeguro('<svg width="1" height="1"><path d="M0 0" fill="#FFF" transform="translate(1,2)"/></svg>')).toBe(true);
  });

  it("comentário do vtracer passa, e o SVG é gravado sem ele", async () => {
    const real = SVG_OK.replace("<svg", "\n<!-- Generator: visioncortex VTracer 0.6.12 -->\n<svg");
    const { jobId } = await jobPendente();
    expect(await processarVetor((await pegarProximoVetor())!, devolve(resultado([{ id: await original(jobId), erro: null, elementos: [elemento(80, "A", { svg: real })] }])))).toBe("ok");
    const [{ arquivo }] = await query<{ arquivo: string }>("SELECT arquivo FROM design_assets WHERE job_id = $1 AND tipo = 'SVG'", [jobId]);
    expect((await armazem().ler(arquivo)).toString("utf8")).not.toContain("<!--");
    expect(svgSeguro(real.replace("<!-- Generator", "<!DOCTYPE x><!-- Generator"))).toBe(false);
  });

  it("JSON fora do formato conta como falha", async () => {
    const { jobId } = await jobPendente();
    expect(await processarVetor((await pegarProximoVetor())!, devolve({ imagens: "x" }))).toBe("nova_tentativa");
    expect(await ler(jobId)).toMatchObject({ vetor_status: "PENDENTE" });
  });

  it("todas as imagens com erro conta como falha", async () => {
    const { jobId } = await jobPendente();
    expect(await processarVetor((await pegarProximoVetor())!, devolve(resultado([{ id: await original(jobId), erro: "corrompida", elementos: [] }])))).toBe(
      "nova_tentativa"
    );
  });

  it("1ª falha espera ~60 s, 2ª vira FALHOU", async () => {
    const { jobId } = await jobPendente();
    const morre: DepsVetor = {
      executar: async () => {
        throw new Error("morreu");
      },
    };
    expect(await processarVetor((await pegarProximoVetor())!, morre)).toBe("nova_tentativa");
    const espera = await esperaNoBanco(jobId);
    expect(espera).toBeGreaterThan(50);
    expect(espera).toBeLessThan(70);
    expect(await pegarProximoVetor()).toBeNull();
    await adiantar(jobId);
    expect(await processarVetor((await pegarProximoVetor())!, morre)).toBe("falhou");
    expect(await ler(jobId)).toMatchObject({ vetor_status: "FALHOU", stage: "NA_FILA" });
    expect((await eventos(jobId)).find((e) => e.tipo === "vetor_falhou")?.dados).toMatchObject({ motivo: "morreu" });
   }, 20_000);

  it("Python ausente vira FALHOU direto", async () => {
    const { jobId } = await jobPendente();
    const ausente: DepsVetor = {
      executar: async () => {
        throw new PythonAusente("sem python");
      },
    };
    expect(await processarVetor((await pegarProximoVetor())!, ausente)).toBe("falhou");
    expect(await ler(jobId)).toMatchObject({ vetor_status: "FALHOU", vetor_tentativas: 1 });
  });

  it("guarda: reprocessar no meio descarta o resultado, mesmo com a rodada nova já pega", async () => {
    const { jobId } = await jobPendente();
    const pego = (await pegarProximoVetor())!;
    const deps = devolve(resultado([{ id: await original(jobId), erro: null, elementos: [elemento(80, "A")] }]), async () => {
      await reprocessar(jobId);
      expect(await pegarProximoVetor()).toMatchObject({ id: jobId, rodada: 2, tentativa: 1 });
    });
    expect(await processarVetor(pego, deps)).toBe("descartado");
    expect(await svgs(jobId)).toHaveLength(0);
    expect(await ler(jobId)).toMatchObject({ vetor_status: "PENDENTE", vetor_rodada: 2 });
  });

  it("cancelado não é pego", async () => {
    const { jobId } = await jobPendente();
    await mudarEtapa(jobId, "CANCELADO", null);
    expect(await pegarProximoVetor()).toBeNull();
  });

  it("aluguel vencido volta à fila e conta tentativa", async () => {
    const { jobId } = await jobPendente();
    expect(await pegarProximoVetor()).toMatchObject({ id: jobId, rodada: 1, tentativa: 1 });
    const aluguel = await esperaNoBanco(jobId);
    expect(aluguel).toBeGreaterThan(590);
    expect(aluguel).toBeLessThan(610);
    expect(await pegarProximoVetor()).toBeNull();
    await adiantar(jobId);
    expect(await pegarProximoVetor()).toMatchObject({ id: jobId, tentativa: 2 });
  });

  it("só imagens entram, em arquivos temporários apagados no fim", async () => {
    const outra = await sharp({ create: { width: 50, height: 50, channels: 3, background: "#FFCC00" } }).jpeg().toBuffer();
    const { jobId } = await jobPendente([
      { bytes: Buffer.from("%PDF-1.4"), nome: "logo.pdf" },
      { bytes: outra, nome: "outra.jpg" },
    ]);
    let caminhos: string[] = [];
    const deps: DepsVetor = {
      executar: async (imgs) => {
        caminhos = imgs.map((i) => i.caminho);
        expect(caminhos.every((c) => existsSync(c))).toBe(true);
        return resultado(imgs.map((i) => ({ id: i.id, erro: null, elementos: [elemento(80, "A")] })));
      },
    };
    expect(await processarVetor((await pegarProximoVetor())!, deps)).toBe("ok");
    expect(caminhos).toHaveLength(2);
    expect(caminhos.some((c) => existsSync(c))).toBe(false);
    expect(await svgs(jobId)).toHaveLength(2);
  });
});
