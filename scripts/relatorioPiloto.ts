/**
 * Números do piloto a partir de logs/*.jsonl (um arquivo por conversa).
 *
 *   npm run relatorio:piloto                          # tudo, na tela
 *   npm run relatorio:piloto -- --desde 2026-10-20    # a partir de uma data
 *   npm run relatorio:piloto -- --saida relatorio.md  # grava em arquivo
 *   npm run relatorio:piloto -- --precos evals/precos-modelos.json   # custo em US$ (troca de modelo)
 *   npm run relatorio:piloto -- --incluir-evals       # soma também os logs dos evals (eval-*.jsonl)
 *
 * Sem --incluir-evals, os eventos dos evals (eval-*.jsonl) ficam de fora.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { formatarRelatorio, resumirLogs, type EventoLog, type TabelaPrecos } from "../src/operacao/relatorio.js";

const args = process.argv.slice(2);
const valor = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const dir = join(process.cwd(), "logs");
const arquivos = existsSync(dir)
  ? readdirSync(dir).filter(
      (f) => f.endsWith(".jsonl") && f !== "api.jsonl" && (args.includes("--incluir-evals") || !f.startsWith("eval-")) && !f.startsWith("test-")
    )
  : [];

const conversas: EventoLog[][] = arquivos.map((f) =>
  readFileSync(join(dir, f), "utf-8")
    .split("\n")
    .filter(Boolean)
    .flatMap((linha) => {
      try {
        return [JSON.parse(linha) as EventoLog];
      } catch {
        return [];
      }
    })
);

const arquivoPrecos = valor("--precos");
const precos = arquivoPrecos ? (JSON.parse(readFileSync(arquivoPrecos, "utf-8")) as TabelaPrecos) : undefined;
if (precos) delete (precos as Record<string, unknown>)._fonte;

const texto = formatarRelatorio(resumirLogs(conversas, valor("--desde"), precos));
const saida = valor("--saida");
if (saida) {
  writeFileSync(saida, texto, "utf-8");
  console.log(`Relatório gravado em ${saida}`);
} else {
  console.log(texto);
}
