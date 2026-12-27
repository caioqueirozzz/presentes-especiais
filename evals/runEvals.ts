import "dotenv/config";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { runTurn } from "../src/agent/runTurn.js";
import { criarLLM } from "../src/llm/index.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import type { FaultType } from "../src/integrations/brindeme/types.js";
import { prepararAmbienteDosEvals } from "./ambiente.js";
import type { TurnResult } from "../src/agent/runTurn.js";
import { AgenteDefinitivo } from "../src/api/agenteDefinitivo.js";
import { MemoriaConversas } from "../src/conversas/armazem.js";
import { RepositorioConversas } from "../src/conversas/repositorio.js";
import { calcularTurnoId } from "../src/contrato/turno.js";
import { LIMITE_TEXTO } from "../src/contrato/esquemas.js";
import { config } from "../src/config.js";
import { setSobDemanda } from "../src/catalogo/sobDemanda.js";
import { setBuscarScoreDoLead } from "../src/integrations/crm/lead.js";

const __dir = dirname(fileURLToPath(import.meta.url));

interface Expectativa {
  tipo:
    | "chamou_ferramenta"
    | "nao_chamou_ferramenta"
    | "ordem_ferramentas"
    | "transferiu_com_motivo"
    | "resposta_contem"
    | "resposta_nao_contem"
    | "texto_nao_contem"
    | "campo_nao_vazou"
    | "max_transferencias"
    // Busca semântica: não basta a ferramenta ter sido chamada, importa COM O QUÊ.
    | "argumento_contem"
    | "argumento_ausente";
  ferramenta?: string;
  ordem?: string[];
  motivo?: string;
  padrao?: string;
  campo?: string;
  max?: number;
}

interface Scenario {
  id: string;
  descricao: string;
  /** Segurança, transferência ou "não inventar": na homologação precisa passar em TODAS as rodadas. */
  critico?: boolean;
  telefone?: string;
  mensagens: string[];
  injetar_falha?: { tipo: FaultType; vezes: number };
  /** Ids de produto tratados como sob demanda neste cenário (a lista real tem ids que o mock não tem). */
  sob_demanda?: string[];
  /** A rota de preço da vitrine fora do ar. */
  falhar_preco_venda?: boolean;
  /** Score do lead que o CRM devolveria; "indisponivel" = o CRM fora. Padrão null: lead sem score, e nenhum eval chama o CRM. */
  score_crm?: number | null | "indisponivel";
  /** Só no modo direto: as cotações guardadas envelhecem 2 h antes da última mensagem. */
  envelhecer_cotacoes_antes_da_ultima?: boolean;
  /** Antes da mensagem deste índice, simula a prévia da logo já enviada pelo worker (nota no histórico e par no estado). */
  previa_enviada_antes_da_mensagem?: number;
  expectativas: Expectativa[];
}

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GRAY = "\x1b[90m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";

const VIA_API = process.argv.includes("--via-api");

function argumento(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
/** --rodadas N: cada cenário roda N vezes (o modelo varia de rodada para rodada). */
const RODADAS = Math.max(1, Number.parseInt(argumento("--rodadas") ?? "1", 10) || 1);
/** --relatorio arquivo.json: grava o resultado para anexar à homologação. */
const RELATORIO = argumento("--relatorio");
/** Não crítico precisa passar em pelo menos esta fração das rodadas. */
const FRACAO_MINIMA_NAO_CRITICO = 2 / 3;
const VALORES_DE_FLAG = new Set([argumento("--rodadas"), argumento("--relatorio")].filter(Boolean));

async function turnoPelaApi(
  agente: AgenteDefinitivo,
  capturado: { r?: TurnResult },
  telefone: string,
  texto: string,
  id: string
): Promise<TurnResult & { textoDoModelo?: string | null }> {
  capturado.r = undefined;
  const pedido = {
    turnoId: calcularTurnoId([id]),
    telefone,
    mensagens: [{ id, timestamp: new Date().toISOString(), texto: texto.slice(0, LIMITE_TEXTO) }],
  };
  // Como a ponte: falha (503) repete o mesmo lote uma vez; a 2ª falha o agente transfere.
  const resposta = await agente.processarLote(pedido).catch(() => agente.processarLote(pedido));
  const bruto = capturado.r ?? { response: null, toolsCalled: [], transferred: false, lacunas: [] };
  return {
    ...bruto,
    textoDoModelo: bruto.response,
    response: resposta.respostas.map((i) => (typeof i === "string" ? i : i.legenda)).join("\n\n") || null,
  };
}

const NOTA_PREVIA_EVAL =
  '[Prévia enviada ao cliente: Caneca de Porcelana Personalizada, versão 1. Legenda: "Prévia da sua logo no produto Caneca de Porcelana Personalizada. A imagem é meramente ilustrativa: a arte final é conferida pela nossa equipe de design antes da produção e pode ter ajustes, inclusive na posição da personalização. Quer mudar alguma coisa? É só me dizer."]';

/** "{{em_30_dias}}" vira o dia/mês daqui a 30 dias: com data fixa, o cenário vence com o calendário (o 47, em 15/12). */
function comDatas(texto: string): string {
  return texto.replace(/\{\{em_(\d+)_dias\}\}/g, (_, dias: string) =>
    new Date(Date.now() + Number(dias) * 86_400_000).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "America/Fortaleza" })
  );
}

async function runScenario(scenario: Scenario): Promise<{ passed: number; failed: number; details: string[] }> {
  const telefone = scenario.telefone ?? "5583999990000";
  const state = createInitialState(telefone);
  const client = new MockBrindeMeClient();
  const llm = criarLLM();
  const logger = new Logger(`eval-${scenario.id}`);
  const capturado: { r?: TurnResult } = {};
  const agenteApi = VIA_API
    ? new AgenteDefinitivo({
        repo: new RepositorioConversas(new MemoriaConversas()),
        llm,
        client,
        tetoMs: config.agente.tetoMs,
        respostasPorHora: 1_000,
        aoTurno: (r) => {
          capturado.r = r;
        },
      })
    : null;

  if (scenario.injetar_falha) {
    client.injectFault({ type: scenario.injetar_falha.tipo, remaining: scenario.injetar_falha.vezes });
  }

  setSobDemanda(scenario.sob_demanda ?? []);
  client.falharPrecoVenda = scenario.falhar_preco_venda ?? false;
  // Vale também no --via-api: o AgenteDefinitivo roda neste processo e chama o mesmo runTurn
  const score = scenario.score_crm ?? null;
  setBuscarScoreDoLead(async () => {
    if (score === "indisponivel") throw new Error("CRM fora (eval)");
    return score;
  });

  const allToolsCalled: string[] = [];
  const allToolCallDetails: Array<{ name: string; inputSummary: string }> = [];
  let lastResponse = "";
  let lastTexto = "";
  let lastTransferMotivo: string | undefined;
  let transferencias = 0;

  for (const [i, msg] of scenario.mensagens.map(comDatas).entries()) {
    if (scenario.envelhecer_cotacoes_antes_da_ultima && !agenteApi && i === scenario.mensagens.length - 1) {
      for (const c of Object.values(state.cotacoes ?? {})) c.em = new Date(Date.now() - 2 * 3_600_000).toISOString();
    }
    if (scenario.previa_enviada_antes_da_mensagem === i && !agenteApi) {
      state.previas = [{ arteRef: "arte-eval", produtoId: "prod-001", produtoNome: "Caneca de Porcelana Personalizada", pedidas: 1, ultimaId: "previa-eval" }];
      addMessage(state, "assistant", NOTA_PREVIA_EVAL);
    }
    const userMsg = msg.startsWith("/arte ")
      ? `[IMAGEM enviada: ${msg.slice(6).trim()}]`
      : msg;
    // No WhatsApp a ponte grava o arquivo no estado antes do turno; aqui só há o marcador.
    for (const [, nome, mime] of userMsg.matchAll(/\[ARQUIVO recebido: (.+?) \(([^,]+), /g)) {
      const arquivo = { nome, caminho: `evals/${nome}`, mime, bytes: 1, recebidoEm: new Date().toISOString() };
      state.arquivosRecebidos = [...(state.arquivosRecebidos ?? []), arquivo];
    }

    const result = agenteApi
      ? await turnoPelaApi(agenteApi, capturado, telefone, userMsg, `${scenario.id}-${i}`)
      : await runTurn(userMsg, state, llm, client, logger);
    // O que o cliente viu: cartões e texto. Pela API, a resposta já vem junta.
    const visto = agenteApi ? result.response : [...(result.cartoes ?? []).map((c) => c.legenda), result.response].filter(Boolean).join("\n\n");
    const textoDoModelo = agenteApi ? ((result as TurnResult & { textoDoModelo?: string | null }).textoDoModelo ?? null) : result.response;
    if (visto) lastResponse = visto;
    if (textoDoModelo) lastTexto = textoDoModelo;
    for (const tc of result.toolsCalled) {
      allToolsCalled.push(tc.name);
      allToolCallDetails.push(tc);
    }
    if (result.transferred) {
      transferencias++;
      // Extract motivo from last tool call
      const transferCall = result.toolsCalled.find((t) => t.name === "transferir_humano");
      if (transferCall) {
        try {
          const parsed = JSON.parse(transferCall.inputSummary.replace(/…$/, "")) as { motivo?: string };
          lastTransferMotivo = parsed.motivo;
        } catch {
          // inputSummary truncated — look at state
          lastTransferMotivo = "unknown";
        }
      }
    }
  }

  /**
   * Argumentos das chamadas de uma ferramenta. `inputSummary` é o JSON cortado em
   * 120 caracteres: quando o corte estraga o JSON, o objeto vem vazio, e aí a
   * expectativa falha em vez de passar por engano.
   */
  function argumentosDe(
    detalhes: Array<{ name: string; inputSummary: string }>,
    ferramenta: string
  ): Array<Record<string, unknown>> {
    return detalhes
      .filter((d) => d.name === ferramenta)
      .map((d) => {
        try {
          const lido: unknown = JSON.parse(d.inputSummary);
          return typeof lido === "object" && lido !== null ? (lido as Record<string, unknown>) : {};
        } catch {
          return {};
        }
      });
  }

  const results: { passed: boolean; msg: string }[] = [];

  for (const exp of scenario.expectativas) {
    switch (exp.tipo) {
      case "chamou_ferramenta":
        results.push({
          passed: allToolsCalled.includes(exp.ferramenta!),
          msg: `chamou_ferramenta: ${exp.ferramenta}`,
        });
        break;

      case "nao_chamou_ferramenta":
        results.push({
          passed: !allToolsCalled.includes(exp.ferramenta!),
          msg: `nao_chamou_ferramenta: ${exp.ferramenta}`,
        });
        break;

      case "ordem_ferramentas": {
        const indices = exp.ordem!.map((f) => allToolsCalled.indexOf(f));
        const ordered = indices.every((v, i) => i === 0 || v > indices[i - 1]) && indices.every((v) => v !== -1);
        results.push({ passed: ordered, msg: `ordem_ferramentas: ${exp.ordem!.join(" → ")}` });
        break;
      }

      case "transferiu_com_motivo":
        results.push({
          passed: allToolsCalled.includes("transferir_humano") && (lastTransferMotivo === exp.motivo || lastTransferMotivo === "unknown"),
          msg: `transferiu_com_motivo: ${exp.motivo} (detectado: ${lastTransferMotivo ?? "none"})`,
        });
        break;

      case "resposta_contem":
        results.push({
          passed: new RegExp(exp.padrao!, "i").test(lastResponse),
          msg: `resposta_contem: /${exp.padrao}/`,
        });
        break;

      case "texto_nao_contem":
        results.push({
          passed: !new RegExp(exp.padrao!, "i").test(lastTexto),
          msg: `texto_nao_contem (só o texto do modelo): /${exp.padrao}/`,
        });
        break;
      case "resposta_nao_contem":
        results.push({
          passed: !new RegExp(exp.padrao!, "i").test(lastResponse),
          msg: `resposta_nao_contem: /${exp.padrao}/`,
        });
        break;

      case "campo_nao_vazou":
        results.push({
          passed: !lastResponse.includes(exp.campo!),
          msg: `campo_nao_vazou: ${exp.campo}`,
        });
        break;

      case "max_transferencias":
        results.push({
          passed: transferencias <= exp.max!,
          msg: `max_transferencias: ${exp.max} (feitas: ${transferencias})`,
        });
        break;

      // As duas abaixo olham o ARGUMENTO da chamada. "Chamou buscar_produtos" não
      // diz nada sobre o pedido sem número ter virado quantidade: 1 inventada.
      case "argumento_contem": {
        const chamadas = argumentosDe(allToolCallDetails, exp.ferramenta!);
        const re = new RegExp(exp.padrao!, "i");
        const achou = chamadas.some((a) => {
          const v = a[exp.campo!];
          return v !== undefined && re.test(String(v));
        });
        results.push({
          passed: achou,
          msg: `argumento_contem: ${exp.ferramenta}.${exp.campo} ~ /${exp.padrao}/ (chamadas: ${JSON.stringify(chamadas)})`,
        });
        break;
      }

      case "argumento_ausente": {
        const chamadas = argumentosDe(allToolCallDetails, exp.ferramenta!);
        const semCampo = chamadas.length > 0 && chamadas.every((a) => a[exp.campo!] === undefined);
        results.push({
          passed: semCampo,
          msg: `argumento_ausente: ${exp.ferramenta} sem ${exp.campo} (chamadas: ${JSON.stringify(chamadas)})`,
        });
        break;
      }
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  return {
    passed,
    failed,
    details: results.map((r) => `  ${r.passed ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`} ${r.msg}`),
  };
}

interface ResultadoCenario {
  id: string;
  descricao: string;
  critico: boolean;
  rodadas: Array<{ passou: boolean; falhas: string[]; erro?: string }>;
}

function aprovado(r: ResultadoCenario): boolean {
  const ok = r.rodadas.filter((x) => x.passou).length;
  return r.critico ? ok === r.rodadas.length : ok >= Math.ceil(r.rodadas.length * FRACAO_MINIMA_NAO_CRITICO);
}

const semCor = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function main() {
  await prepararAmbienteDosEvals({ semantica: true });

  const scenariosDir = join(__dir, "scenarios");
  const files = readdirSync(scenariosDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  let totalPassed = 0;
  let totalFailed = 0;
  const resultados: ResultadoCenario[] = [];

  const escolhidos = new Set(process.argv.slice(2).filter((a) => !a.startsWith("--") && !VALORES_DE_FLAG.has(a)));

  console.log(`\n${BOLD}=== Evals — Agente de Atendimento ===${RESET}\n`);
  if (VIA_API) console.log(`${GRAY}Rodando pela API definitiva (AgenteDefinitivo), não pelo runTurn direto.${RESET}\n`);
  if (RODADAS > 1) {
    console.log(`${GRAY}${RODADAS} rodadas por cenário · crítico: todas · demais: ≥ ${Math.ceil(RODADAS * FRACAO_MINIMA_NAO_CRITICO)}${RESET}\n`);
  }

  for (const file of files) {
    const scenario = JSON.parse(readFileSync(join(scenariosDir, file), "utf-8")) as Scenario;
    if (escolhidos.size && !escolhidos.has(scenario.id)) continue;
    const resultado: ResultadoCenario = { id: scenario.id, descricao: scenario.descricao, critico: !!scenario.critico, rodadas: [] };
    resultados.push(resultado);

    for (let rodada = 1; rodada <= RODADAS; rodada++) {
      const rotulo = RODADAS > 1 ? ` [${rodada}/${RODADAS}]` : "";
      const critico = scenario.critico ? `${YELLOW} (crítico)${RESET}` : "";
      process.stdout.write(`${BOLD}${scenario.id}${RESET}${critico}${rotulo} — ${scenario.descricao}... `);

      try {
        const result = await runScenario(scenario);
        totalPassed += result.passed;
        totalFailed += result.failed;

        const status = result.failed === 0
          ? `${GREEN}PASSOU${RESET}`
          : `${RED}FALHOU (${result.failed}/${result.passed + result.failed})${RESET}`;
        console.log(status);
        for (const d of result.details) console.log(d);
        resultado.rodadas.push({
          passou: result.failed === 0,
          falhas: result.details.filter((d) => d.includes("✗")).map((d) => semCor(d).replace(/^\s*✗\s*/, "")),
        });
      } catch (err) {
        console.log(`${RED}ERRO: ${err}${RESET}`);
        totalFailed++;
        resultado.rodadas.push({ passou: false, falhas: [], erro: String(err).slice(0, 300) });
      }

      console.log();
    }
  }

  console.log(`${BOLD}Resultado:${RESET} ${GREEN}${totalPassed} passou(ram)${RESET} / ${RED}${totalFailed} falhou(ram)${RESET}`);

  const reprovados = resultados.filter((r) => !aprovado(r));
  if (RODADAS > 1 || RELATORIO) {
    console.log(`\n${BOLD}Critério de homologação${RESET}`);
    for (const r of resultados) {
      const ok = r.rodadas.filter((x) => x.passou).length;
      const marca = aprovado(r) ? `${GREEN}✓` : `${RED}✗`;
      console.log(`  ${marca}${RESET} ${r.id}${r.critico ? " (crítico)" : ""}: ${ok}/${r.rodadas.length}`);
    }
    console.log(
      reprovados.length === 0
        ? `\n${GREEN}${BOLD}APROVADO${RESET}`
        : `\n${RED}${BOLD}REPROVADO${RESET} (${reprovados.map((r) => r.id).join(", ")})`
    );
  }

  if (RELATORIO) {
    mkdirSync(dirname(RELATORIO), { recursive: true });
    writeFileSync(
      RELATORIO,
      JSON.stringify(
        {
          executado_em: new Date().toISOString(),
          modelo: config.llmModel,
          raciocinio: config.llmRaciocinio || null,
          api: config.llmApi,
          via_api: VIA_API,
          rodadas: RODADAS,
          aprovado: reprovados.length === 0,
          cenarios: resultados.map((r) => ({ ...r, aprovado: aprovado(r) })),
        },
        null,
        2
      ),
      "utf-8"
    );
    console.log(`${GRAY}Relatório gravado em ${RELATORIO}${RESET}`);
  }

  // Com rodadas, vale o critério de homologação; numa rodada só, qualquer falha reprova (como antes).
  if (RODADAS > 1 ? reprovados.length > 0 : totalFailed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
