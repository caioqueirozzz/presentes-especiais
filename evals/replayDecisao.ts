/**
 * Replay de decisão: roda o primeiro passo do runTurn com o modelo real e para antes de qualquer ferramenta.
 * Mede mudança de prompt barato (1 chamada por caso e rodada) com casos reconstruídos das situações-problema.
 *
 *   npx tsx evals/replayDecisao.ts --casos evals/replay/casos-sp.json --rodadas 3 [--variante v.json] [--so id1,id2]
 *
 * A variante é uma lista de trocas [{ "de": "...", "para": "..." }] aplicada ao prompt do sistema e às descrições
 * das ferramentas da chamada: o system.md do disco não muda (a Lia em execução lê o mesmo arquivo).
 */
import "dotenv/config";
import { readFileSync } from "fs";
import { parseArgs } from "util";
import { criarLLM } from "../src/llm/index.js";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState, type Mensagem } from "../src/agent/state.js";
import type { BrindeMeClient } from "../src/integrations/brindeme/client.js";
import { setBuscarHistoricoCliente } from "../src/integrations/crm/historicoCliente.js";
import type { Logger } from "../src/logging/logger.js";
import type { LLMProvider } from "../src/llm/types.js";

interface Caso {
  id: string;
  mensagem: string;
  esperado: string;
  historico?: Array<[Mensagem["role"], string]>;
  estado?: Partial<ConversationState> & { cliente?: ConversationState["cliente"] };
}
/** alvo "ferramenta" troca nas descrições das ferramentas; sem alvo, no prompt do sistema (e falha se não achar). */
type Troca = { de: string; para: string; alvo?: "sistema" | "ferramenta" };

const { values } = parseArgs({
  options: {
    casos: { type: "string" },
    rodadas: { type: "string", default: "3" },
    variante: { type: "string" },
    so: { type: "string" },
  },
});
if (!values.casos) throw new Error("--casos é obrigatório");

const casos: Caso[] = JSON.parse(readFileSync(values.casos, "utf-8"));
const so = values.so?.split(",");
const trocas: Troca[] = values.variante ? JSON.parse(readFileSync(values.variante, "utf-8")) : [];
const rodadas = Number(values.rodadas);

function aplicar(texto: string, onde: "sistema" | "ferramenta"): string {
  for (const t of trocas.filter((x) => (x.alvo ?? "sistema") === onde)) {
    if (onde === "sistema" && !texto.includes(t.de)) throw new Error(`variante: trecho não achado no prompt: ${t.de.slice(0, 60)}`);
    texto = texto.split(t.de).join(t.para);
  }
  return texto;
}

const real = criarLLM();
// Pedido novo já aberto e ainda fora do quadro, como no CRM durante os testes (novo_pedido_em_qualificacao)
setBuscarHistoricoCliente(async () => []);
class Parar extends Error {}

async function decisao(caso: Caso): Promise<string> {
  const s = createInitialState("5500000000000");
  const T = "2026-12-02T12:00:00.000Z";
  const { cliente, ...resto } = caso.estado ?? {};
  Object.assign(s, structuredClone(resto));
  s.cliente = { nomeWhatsapp: "João Teste", ...cliente };
  s.historico = (caso.historico ?? []).map(([role, content]) => ({ role, content, timestamp: T }));

  let resp: Awaited<ReturnType<LLMProvider["chat"]>> | undefined;
  const llm: LLMProvider = {
    async chat(req) {
      const tools = req.tools.map((t) => ({ ...t, description: aplicar(t.description, "ferramenta") }));
      resp = await real.chat({ ...req, system: aplicar(req.system, "sistema"), tools });
      throw new Parar();
    },
  };
  const logger = { log() {} } as unknown as Logger;
  try {
    await runTurn(caso.mensagem, s, llm, {} as BrindeMeClient, logger);
  } catch (e) {
    if (!(e instanceof Parar)) return `ERRO ${(e as Error).message}`;
  }
  const blocos = resp?.content ?? [];
  const tools = blocos.filter((b) => b.type === "tool_use");
  if (tools.length) return "TOOL " + tools.map((b) => `${b.name} ${JSON.stringify(b.input).slice(0, 140)}`).join(" | ");
  const txt = blocos.filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ");
  return "TEXTO " + txt.replace(/\s+/g, " ").slice(0, 160);
}

for (const caso of casos.filter((c) => !so || so.includes(c.id))) {
  console.log(`\n## ${caso.id} — esperado: ${caso.esperado}`);
  for (let r = 0; r < rodadas; r++) console.log("  " + (await decisao(caso)));
}
