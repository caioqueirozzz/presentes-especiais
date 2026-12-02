import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { query, transaction } from "@/lib/db";
import type { Executor } from "@/lib/db";
import { registrarEvento, salvarAsset } from "@/lib/design";
import { EXTENSAO, LIMITE_BYTES, armazem, detectarTipo } from "@/lib/arquivos";
import type { TipoArquivo } from "@/lib/arquivos";

/*
 * Vetorização automática das referências do job (benchmark-vetorizacao/vetorizar_job.py, a v2 do Dudu).
 * Roda depois da ficha, num processo próprio (npm run design:vetor), e nunca muda a etapa do job.
 */

const Elemento = z.object({
  origem: z.enum(["elemento", "imagem_inteira"]),
  texto: z.string(),
  tipo: z.string(),
  ocorrencias: z.number().int(),
  recorte_px: z.tuple([z.number().int(), z.number().int()]),
  cores: z.array(z.string()),
  caminhos: z.number().int(),
  nota: z.number().int().min(0).max(100),
  classe: z.enum(["A", "B", "C"]),
  svg: z.string(),
});
const Resultado = z.object({
  ferramenta: z.string(),
  dispositivo: z.string(),
  ms: z.number(),
  imagens: z.array(z.object({ id: z.string(), erro: z.string().nullable(), elementos: z.array(Elemento) })),
});
export type ResultadoVetor = z.infer<typeof Resultado>;
export type ImagemVetor = { id: string; caminho: string };
export type DepsVetor = { executar?: (imagens: ImagemVetor[]) => Promise<ResultadoVetor> };
export type JobVetor = { id: string; rodada: number; tentativa: number };
type Saida = "ok" | "vazio" | "nova_tentativa" | "falhou" | "descartado";

/** Falha que outra tentativa não resolve: vai direto para FALHOU. */
export class PythonAusente extends Error {}

const MAX_TENTATIVAS = 2;
const ESPERA_SEGUNDOS = 60;
const TIMEOUT_MS = 5 * 60_000;

export async function pegarProximoVetor(): Promise<JobVetor | null> {
  return transaction(async (tx) => {
    const [job] = await tx.query<{ id: string }>(
      `SELECT id FROM design_jobs WHERE vetor_status = 'PENDENTE' AND stage NOT IN ('APROVADO','CANCELADO')
         AND (vetor_proxima_tentativa_em IS NULL OR vetor_proxima_tentativa_em <= NOW())
       ORDER BY prioridade = 'alta' DESC, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!job) return null;
    // Aluguel: se o processo morrer no meio, o job volta sozinho em 10 min, e a morte conta como tentativa
    const [r] = await tx.query<{ vetor_tentativas: number; vetor_rodada: number }>(
      `UPDATE design_jobs SET vetor_tentativas = vetor_tentativas + 1, vetor_proxima_tentativa_em = NOW() + interval '10 minutes'
       WHERE id = $1 RETURNING vetor_tentativas, vetor_rodada`,
      [job.id]
    );
    return { id: job.id, rodada: r.vetor_rodada, tentativa: r.vetor_tentativas };
  });
}

/** Grava só se a rodada e a tentativa são as que foram pegas: imagem nova ou "Reprocessar IA" sobem a rodada. */
async function comGuarda(job: JobVetor, sets: string, params: unknown[], depois: (tx: Executor) => Promise<void>): Promise<boolean> {
  return transaction(async (tx) => {
    const linhas = await tx.query(
      `UPDATE design_jobs SET ${sets} WHERE id = $1 AND vetor_status = 'PENDENTE' AND vetor_rodada = $2 AND vetor_tentativas = $3 RETURNING id`,
      [job.id, job.rodada, job.tentativa, ...params]
    );
    if (!linhas.length) return false;
    await depois(tx);
    return true;
  });
}

// O vtracer põe "<!-- Generator: visioncortex VTracer -->" no topo; comentário não executa, então sai antes da lista branca
const semComentarios = (svg: string) => svg.replace(/<!--[\s\S]*?-->/g, "");

/**
 * Lista branca do que o vtracer gera: só <svg> e <path>, sem DOCTYPE/ENTITY/CDATA, href ou on...=.
 * Protege também quem abre o arquivo no Illustrator/Inkscape, onde o <img> do CRM não ajuda.
 */
export function svgSeguro(svg: string): boolean {
  svg = semComentarios(svg);
  const bytes = Buffer.from(svg, "utf8");
  if (detectarTipo(bytes) !== "svg" || bytes.length > LIMITE_BYTES || svg.includes("<!")) return false;
  const tags = [...svg.matchAll(/<\s*([a-zA-Z][\w:.-]*)/g)].map((m) => m[1].toLowerCase());
  return tags.every((t) => t === "svg" || t === "path") && !/href/i.test(svg) && !/\son\w+\s*=/i.test(svg);
}

const nomeArquivo = (texto: string, tipo: string, nota: number) => `${(texto || tipo).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60).trim()}-${nota}.svg`;

const AMBIENTE = ["PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "HOME"];
/** O Python roda código do modelo (trust_remote_code): não herda DATABASE_URL, chaves da OpenAI, do R2 nem o segredo das assinaturas. */
export function ambientePython(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const limpo: Record<string, string> = { HF_HUB_OFFLINE: "1" };
  for (const k of AMBIENTE) if (env[k] !== undefined) limpo[k] = env[k]!;
  return limpo;
}

/** O limite TS do contrato: hoje um processo filho; no Modal, o corpo vira um fetch e devolve o mesmo JSON. */
export async function vetorizarArte(imagens: ImagemVetor[]): Promise<ResultadoVetor> {
  const pasta = resolve(process.cwd(), "../benchmark-vetorizacao");
  const script = join(pasta, "vetorizar_job.py");
  const python = process.env.VETORIZACAO_PYTHON || join(pasta, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  if (!existsSync(python) || !existsSync(script)) throw new PythonAusente(`não achei ${existsSync(python) ? script : python}`);
  const tmp = await mkdtemp(join(tmpdir(), "vetor-saida-"));
  try {
    const saida = join(tmp, "resultado.json");
    await promisify(execFile)(python, ["-I", "-X", "utf8", script, "--saida", saida, ...imagens.map((i) => `${i.id}=${i.caminho}`)], {
      env: ambientePython() as NodeJS.ProcessEnv, // os tipos do Next exigem NODE_ENV; o Python não precisa
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    }).catch((e: Error & { stderr?: string }) => {
      const ultima = e.stderr?.trim().split("\n").pop();
      throw new Error(ultima || e.message);
    });
    return JSON.parse(await readFile(saida, "utf8"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function processarVetor(job: JobVetor, deps: DepsVetor = {}): Promise<Saida> {
  const inicio = Date.now();
  const log = (etapa: Saida, extra: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ job: job.id, vetor: etapa, ms: Date.now() - inicio, ...extra }));
    return etapa;
  };
  const tmp = await mkdtemp(join(tmpdir(), "vetor-"));
  try {
    const originais = await query<{ id: string; arquivo: string; mime: string }>(
      `SELECT id, arquivo, mime FROM design_assets WHERE job_id = $1 AND tipo = 'ORIGINAL' AND mime IN ('image/png','image/jpeg','image/webp')
       ORDER BY created_at DESC LIMIT 4`,
      [job.id]
    );
    const imagens: ImagemVetor[] = [];
    for (const o of originais) {
      const tipo = o.mime.split("/")[1] as TipoArquivo;
      const caminho = join(tmp, `${o.id}.${EXTENSAO[tipo]}`);
      await writeFile(caminho, await armazem().ler(o.arquivo));
      imagens.push({ id: o.id, caminho });
    }

    const lido = Resultado.safeParse(await (deps.executar ?? vetorizarArte)(imagens));
    if (!lido.success) throw new Error("resultado fora do formato");
    const r = lido.data;
    const enviados = new Set(imagens.map((i) => i.id));
    const daqui = r.imagens.filter((i) => enviados.has(i.id));
    if (!daqui.length || daqui.every((i) => i.erro)) throw new Error(daqui.find((i) => i.erro)?.erro ?? "nenhuma imagem processada");

    const validos = daqui.flatMap((i) => i.elementos.map((e) => ({ ...e, original: i.id })));
    const elementos = validos.filter((e) => svgSeguro(e.svg));
    const descartados = validos.length - elementos.length;
    const por_classe = { A: 0, B: 0, C: 0 };
    for (const e of elementos) por_classe[e.classe]++;

    if (!elementos.length) {
      const gravou = await comGuarda(job, "vetor_status = 'SEM_ELEMENTOS', vetor_proxima_tentativa_em = NULL", [], (tx) =>
        registrarEvento(tx, job.id, null, "vetor_vazio", { descartados, ms: r.ms })
      );
      return log(gravou ? "vazio" : "descartado", { elementos: 0, descartados });
    }
    const gravou = await comGuarda(job, "vetor_status = 'OK', vetor_proxima_tentativa_em = NULL", [], async (tx) => {
      const [{ v }] = await tx.query<{ v: number }>("SELECT COALESCE(MAX(versao), 0) + 1 AS v FROM design_assets WHERE job_id = $1 AND tipo = 'SVG'", [job.id]);
      for (const { svg, tipo, ...e } of elementos) {
        const meta = { ...e, tipo_elemento: tipo };
        await salvarAsset(tx, job.id, "SVG", { bytes: Buffer.from(semComentarios(svg), "utf8"), tipo: "svg", nome: nomeArquivo(e.texto, tipo, e.nota), meta }, v);
      }
      await registrarEvento(tx, job.id, null, "vetor_ok", { elementos: elementos.length, por_classe, descartados, ms: r.ms, dispositivo: r.dispositivo });
    });
    return log(gravou ? "ok" : "descartado", { elementos: elementos.length, descartados });
  } catch (err) {
    const motivo = (err as Error).message.slice(0, 200);
    const definitiva = err instanceof PythonAusente;
    if (definitiva) console.error(`\n*** vetor worker: Python da vetorização não encontrado (${motivo}). Confira VETORIZACAO_PYTHON. ***\n`);
    if (definitiva || job.tentativa >= MAX_TENTATIVAS) {
      const gravou = await comGuarda(job, "vetor_status = 'FALHOU', vetor_proxima_tentativa_em = NULL", [], (tx) =>
        registrarEvento(tx, job.id, null, "vetor_falhou", { motivo })
      );
      return log(gravou ? "falhou" : "descartado", { erro: motivo });
    }
    const gravou = await comGuarda(job, `vetor_proxima_tentativa_em = NOW() + interval '${ESPERA_SEGUNDOS} seconds'`, [], async () => {});
    return log(gravou ? "nova_tentativa" : "descartado", { erro: motivo });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function vetorizarUmaVez(deps: DepsVetor = {}): Promise<boolean> {
  const job = await pegarProximoVetor();
  if (!job) return false;
  await processarVetor(job, deps);
  return true;
}
