/**
 * Replay de decisão: roda o primeiro passo do runTurn com o modelo real e para antes de qualquer ferramenta.
 * Mede mudança de prompt barato (1 chamada por caso e rodada) com casos reconstruídos das situações-problema.
 *
 *   npx tsx evals/replayDecisao.ts --casos evals/replay/casos-sp.json --rodadas 3 [--variante v.json] [--so id1,id2]
 *     [--precos evals/precos-modelos.json]
 *
 * Cada linha traz os tokens e o tempo da chamada; no fim, os totais e, com --precos, o custo em US$
 * (base da estimativa de custo da troca de modelo: tokens medidos, não chutados).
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
import type { LLMProvider, LLMResponse } from "../src/llm/types.js";
import { custoDaChamada, mediana, precoDoModelo, type TabelaPrecos } from "../src/operacao/relatorio.js";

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
    precos: { type: "string" },
  },
});
if (!values.casos) throw new Error("--casos é obrigatório");

const casos: Caso[] = JSON.parse(readFileSync(values.casos, "utf-8"));
const so = values.so?.split(",");
const trocas: Troca[] = values.variante ? JSON.parse(readFileSync(values.variante, "utf-8")) : [];
const rodadas = Number(values.rodadas);
const precos: TabelaPrecos | undefined = values.precos ? JSON.parse(readFileSync(values.precos, "utf-8")) : undefined;

const medidas: Array<{ ms: number; resp: LLMResponse }> = [];
const semPreco = new Set<string>();
function custo(r: LLMResponse): number | null {
  if (!precos) return null;
  const p = precoDoModelo(precos, r.model ?? "", r.service_tier);
  if (!p) {
    semPreco.add(r.model ?? "desconhecido");
    return null;
  }
  return custoDaChamada(p, r.usage as unknown as Record<string, unknown>);
}
function uso(ms: number, r: LLMResponse): string {
  const u = r.usage;
  const c = custo(r);
  return `[${u.input_tokens} ent / ${u.cached_tokens ?? 0} cache / ${u.output_tokens} saí${u.reasoning_tokens ? ` (${u.reasoning_tokens} rac.)` : ""} · ${(ms / 1000).toFixed(1)} s${c === null ? "" : ` · US$ ${c.toFixed(5)}`}${r.cortada ? " · CORTADA" : ""}]`;
}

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

  let resp: LLMResponse | undefined;
  let ms = 0;
  const llm: LLMProvider = {
    async chat(req) {
      const tools = req.tools.map((t) => ({ ...t, description: aplicar(t.description, "ferramenta") }));
      const inicio = Date.now();
      resp = await real.chat({ ...req, system: aplicar(req.system, "sistema"), tools });
      ms = Date.now() - inicio;
      medidas.push({ ms, resp });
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
  const sufixo = resp ? " " + uso(ms, resp) : "";
  const tools = blocos.filter((b) => b.type === "tool_use");
  if (tools.length) return "TOOL " + tools.map((b) => `${b.name} ${JSON.stringify(b.input).slice(0, 140)}`).join(" | ") + sufixo;
  const txt = blocos.filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ");
  return "TEXTO " + txt.replace(/\s+/g, " ").slice(0, 160) + sufixo;
}

for (const caso of casos.filter((c) => !so || so.includes(c.id))) {
  console.log(`\n## ${caso.id} — esperado: ${caso.esperado}`);
  for (let r = 0; r < rodadas; r++) console.log("  " + (await decisao(caso)));
}

if (medidas.length > 0) {
  const soma = (f: (m: (typeof medidas)[number]) => number) => medidas.reduce((a, m) => a + f(m), 0);
  const custos = medidas.map((m) => custo(m.resp));
  const modelos = [...new Set(medidas.map((m) => `${m.resp.model ?? "?"}${m.resp.service_tier ? `@${m.resp.service_tier}` : ""}`))];
  console.log(`\n## Totais (${medidas.length} chamadas, ${modelos.join(", ")})`);
  console.log(`  entrada ${soma((m) => m.resp.usage.input_tokens)} (cache ${soma((m) => m.resp.usage.cached_tokens ?? 0)}) · saída ${soma((m) => m.resp.usage.output_tokens)} (raciocínio ${soma((m) => m.resp.usage.reasoning_tokens ?? 0)})`);
  console.log(`  entrada média por chamada ${Math.round(soma((m) => m.resp.usage.input_tokens) / medidas.length)} · saída média ${Math.round(soma((m) => m.resp.usage.output_tokens) / medidas.length)}`);
  const tempos = medidas.map((m) => m.ms);
  console.log(`  tempo da chamada: mediana ${((mediana(tempos) ?? 0) / 1000).toFixed(1)} s · pior ${(Math.max(...tempos) / 1000).toFixed(1)} s`);
  if (precos) {
    const total = custos.reduce<number>((a, c) => a + (c ?? 0), 0);
    console.log(`  custo US$ ${total.toFixed(4)}${semPreco.size ? ` (sem preço: ${[...semPreco].join(", ")})` : ""}`);
  }
  const cortadas = medidas.filter((m) => m.resp.cortada).length;
  if (cortadas) console.log(`  ATENÇÃO: ${cortadas} resposta(s) cortada(s) no limite de tokens`);
}
