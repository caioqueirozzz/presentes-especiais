/**
 * Números do piloto a partir dos logs de conversa (logs/<conversaId>.jsonl).
 * Substitui, para o piloto, as métricas ao vivo da Fase 5 (C4, não entregue): é lido depois, não em tempo real.
 * Os logs já saem mascarados pelo Logger, então o relatório também.
 */
export interface EventoLog {
  timestamp?: string;
  type?: string;
  [campo: string]: unknown;
}

export interface ResumoPiloto {
  periodo: { de: string | null; ate: string | null };
  conversas: number;
  mensagensRecebidas: number;
  respostasEnviadas: number;
  tokens: { entrada: number; saida: number };
  ferramentas: Record<string, number>;
  errosDeFerramenta: Record<string, number>;
  transferencias: { total: number; porMotivo: Record<string, number>; conversasTransferidas: number };
  /** Transferências com a estimativa para a equipe emitir (R5). */
  orcamentosParaEmitir: number;
  lacunas: Array<{ pergunta: string; vezes: number }>;
  alertas: Record<string, number>;
  mensagensComAgenteSuspenso: number;
  /** Chamadas ao modelo do turno (eventos llm_chamada): custo, tier e falhas, para a troca de modelo. */
  llm: ResumoLLM;
  /** Do message_received ao response_sent de cada turno, do lado do agente. */
  latencia: ResumoLatencia;
}

export interface ResumoLLM {
  chamadas: number;
  porModelo: Record<string, number>;
  porTier: Record<string, number>;
  tokens: { entrada: number; cache: number; saida: number; raciocinio: number };
  /** Por erro ("429 resource_unavailable", "cancelada"...). */
  falhas: Record<string, number>;
  /** 429: no Flex, falta de capacidade. */
  falhasDeCapacidade: number;
  cortadas: number;
  /** null sem tabela de preços (--precos). */
  custoUsd: number | null;
  custoPorConversa: { media: number; pior: number } | null;
  /** Modelos que apareceram nos logs e não estão na tabela de preços: o custo deles ficou de fora. */
  semPreco: string[];
}

export interface ResumoLatencia {
  turnos: number;
  medianaMs: number | null;
  piorMs: number | null;
  acimaDe60s: number;
  /** Turnos cortados pelo teto (alerta teto_do_turno): entram com o tempo até o corte. */
  tetoEstourado: number;
  /** Turnos em que alguma chamada levou 429 (Flex sem capacidade). */
  comFalhaDeCapacidade: { turnos: number; medianaMs: number | null; piorMs: number | null };
}

/** US$ por 1 milhão de tokens. Chave = id do modelo; "modelo@flex" para o preço de um tier. */
export type TabelaPrecos = Record<string, { entrada: number; cache?: number; saida: number }>;

const somar = (m: Record<string, number>, chave: string) => (m[chave] = (m[chave] ?? 0) + 1);

/**
 * Preço de um modelo como a OpenAI o devolve na resposta ("gpt-4o-mini-2024-07-18"): exato, senão a chave mais
 * longa que é prefixo dele. Com tier, tenta antes "modelo@tier".
 */
export function precoDoModelo(precos: TabelaPrecos, modelo: string, tier?: string) {
  const achar = (alvo: string, sufixo: string) => {
    const chaves = Object.keys(precos).filter((k) => k.endsWith(sufixo) && !(sufixo === "" && k.includes("@")));
    const nome = (k: string) => k.slice(0, k.length - sufixo.length);
    const exata = chaves.find((k) => nome(k) === alvo);
    if (exata) return precos[exata];
    const prefixo = chaves.filter((k) => alvo.startsWith(`${nome(k)}-`)).sort((a, b) => b.length - a.length)[0];
    return prefixo ? precos[prefixo] : undefined;
  };
  return (tier ? achar(modelo, `@${tier}`) : undefined) ?? achar(modelo, "");
}

export function custoDaChamada(p: { entrada: number; cache?: number; saida: number }, e: EventoLog): number {
  const entrada = Number(e.input_tokens ?? 0);
  const cache = Math.min(Number(e.cached_tokens ?? 0), entrada);
  // O raciocínio já está dentro de output_tokens (a OpenAI cobra os dois como saída)
  const saida = Number(e.output_tokens ?? 0);
  return ((entrada - cache) * p.entrada + cache * (p.cache ?? p.entrada) + saida * p.saida) / 1_000_000;
}

export function mediana(valores: number[]): number | null {
  if (valores.length === 0) return null;
  const v = [...valores].sort((a, b) => a - b);
  const meio = Math.floor(v.length / 2);
  return v.length % 2 ? v[meio] : Math.round((v[meio - 1] + v[meio]) / 2);
}

const ms = (a: string, b: string) => Date.parse(b) - Date.parse(a);

/** `eventosPorConversa`: um array por arquivo de log (uma conversa). `precos`: para o custo em US$. */
export function resumirLogs(eventosPorConversa: EventoLog[][], desde?: string, precos?: TabelaPrecos): ResumoPiloto {
  const r: ResumoPiloto = {
    periodo: { de: null, ate: null },
    conversas: 0,
    mensagensRecebidas: 0,
    respostasEnviadas: 0,
    tokens: { entrada: 0, saida: 0 },
    ferramentas: {},
    errosDeFerramenta: {},
    transferencias: { total: 0, porMotivo: {}, conversasTransferidas: 0 },
    orcamentosParaEmitir: 0,
    lacunas: [],
    alertas: {},
    mensagensComAgenteSuspenso: 0,
    llm: {
      chamadas: 0,
      porModelo: {},
      porTier: {},
      tokens: { entrada: 0, cache: 0, saida: 0, raciocinio: 0 },
      falhas: {},
      falhasDeCapacidade: 0,
      cortadas: 0,
      custoUsd: precos ? 0 : null,
      custoPorConversa: null,
      semPreco: [],
    },
    latencia: {
      turnos: 0,
      medianaMs: null,
      piorMs: null,
      acimaDe60s: 0,
      tetoEstourado: 0,
      comFalhaDeCapacidade: { turnos: 0, medianaMs: null, piorMs: null },
    },
  };
  const lacunas: Record<string, number> = {};
  const semPreco = new Set<string>();
  const custosPorConversa: number[] = [];
  const latencias: number[] = [];
  const latenciasComCapacidade: number[] = [];

  for (const todos of eventosPorConversa) {
    const eventos = todos.filter((e) => !desde || (e.timestamp ?? "") >= desde);
    if (eventos.length === 0) continue;
    r.conversas++;
    let transferida = false;
    let custoDaConversa = 0;
    // Turno aberto: com turnoId (agente no WhatsApp), vale o primeiro message_received do turno, inclusive
    // nas novas tentativas do mesmo lote; sem turnoId (chat e evals), o último message_received.
    let turno: { id: unknown; inicio: string; capacidade: boolean } | null = null;
    const fecharTurno = (fim: string | undefined) => {
      if (!turno || !fim) return;
      const dur = ms(turno.inicio, fim);
      if (Number.isFinite(dur)) {
        latencias.push(dur);
        if (turno.capacidade) latenciasComCapacidade.push(dur);
      }
      turno = null;
    };
    for (const e of eventos) {
      if (e.timestamp) {
        if (!r.periodo.de || e.timestamp < r.periodo.de) r.periodo.de = e.timestamp;
        if (!r.periodo.ate || e.timestamp > r.periodo.ate) r.periodo.ate = e.timestamp;
      }
      switch (e.type) {
        case "message_received":
          r.mensagensRecebidas++;
          if (e.timestamp && !(turno && e.turnoId !== undefined && turno.id === e.turnoId)) {
            turno = { id: e.turnoId, inicio: e.timestamp, capacidade: false };
          }
          break;
        case "response_sent":
          r.respostasEnviadas++;
          // Os totais do turno existem desde o log por chamada; antes, só havia o uso da última chamada
          r.tokens.entrada += Number(e.input_tokens_turno ?? e.input_tokens ?? 0);
          r.tokens.saida += Number(e.output_tokens_turno ?? e.output_tokens ?? 0);
          fecharTurno(e.timestamp);
          break;
        case "llm_chamada": {
          const l = r.llm;
          l.chamadas++;
          if (e.erro) {
            const erro = String(e.erro).slice(0, 60);
            somar(l.falhas, erro);
            if (erro.startsWith("429")) {
              l.falhasDeCapacidade++;
              if (turno) turno.capacidade = true;
            }
            break;
          }
          const modelo = String(e.modelo ?? "desconhecido");
          const tier = e.service_tier ? String(e.service_tier) : undefined;
          somar(l.porModelo, modelo);
          somar(l.porTier, tier ?? "—");
          l.tokens.entrada += Number(e.input_tokens ?? 0);
          l.tokens.cache += Number(e.cached_tokens ?? 0);
          l.tokens.saida += Number(e.output_tokens ?? 0);
          l.tokens.raciocinio += Number(e.reasoning_tokens ?? 0);
          if (e.cortada) l.cortadas++;
          if (precos) {
            const p = precoDoModelo(precos, modelo, tier);
            if (p) custoDaConversa += custoDaChamada(p, e);
            else semPreco.add(tier ? `${modelo}@${tier}` : modelo);
          }
          break;
        }
        case "tool_call": {
          const nome = String(e.name);
          somar(r.ferramentas, nome);
          if (e.error) somar(r.errosDeFerramenta, `${nome}: ${String(e.error).slice(0, 60)}`);
          const saida = (e.output ?? {}) as { status?: string };
          if (nome === "transferir_humano" && saida.status === "transferido") {
            r.transferencias.total++;
            const motivo = String((e.input as { motivo?: string })?.motivo ?? "outro");
            somar(r.transferencias.porMotivo, motivo);
            if (motivo === "orcamento_para_emitir") r.orcamentosParaEmitir++;
            transferida = true;
          }
          break;
        }
        case "transfer":
          // Transferência feita pelo sistema (falha do modelo, teto de tempo, limite por hora).
          r.transferencias.total++;
          somar(r.transferencias.porMotivo, `${String(e.motivo)} (sistema)`);
          transferida = true;
          // O cliente recebe o aviso de falha no lugar da resposta: o turno termina aqui
          fecharTurno(e.timestamp);
          break;
        case "kb_consulta":
          if (e.resultado === "lacuna") somar(lacunas, String(e.pergunta).toLowerCase().trim());
          break;
        case "alerta":
          somar(r.alertas, String(e.motivo).slice(0, 80));
          if (e.motivo === "teto_do_turno" && turno) {
            r.latencia.tetoEstourado++;
            fecharTurno(e.timestamp);
          }
          break;
        case "state_change":
          if (e.change === "mensagem_com_agente_suspenso") r.mensagensComAgenteSuspenso++;
          break;
      }
    }
    if (transferida) r.transferencias.conversasTransferidas++;
    if (precos && r.llm.custoUsd !== null) {
      r.llm.custoUsd += custoDaConversa;
      if (custoDaConversa > 0) custosPorConversa.push(custoDaConversa);
    }
  }

  r.llm.semPreco = [...semPreco].sort();
  if (custosPorConversa.length > 0) {
    r.llm.custoPorConversa = {
      media: custosPorConversa.reduce((a, b) => a + b, 0) / custosPorConversa.length,
      pior: Math.max(...custosPorConversa),
    };
  }
  r.latencia.turnos = latencias.length;
  r.latencia.medianaMs = mediana(latencias);
  r.latencia.piorMs = latencias.length ? Math.max(...latencias) : null;
  r.latencia.acimaDe60s = latencias.filter((v) => v > 60_000).length;
  r.latencia.comFalhaDeCapacidade = {
    turnos: latenciasComCapacidade.length,
    medianaMs: mediana(latenciasComCapacidade),
    piorMs: latenciasComCapacidade.length ? Math.max(...latenciasComCapacidade) : null,
  };

  r.lacunas = Object.entries(lacunas)
    .map(([pergunta, vezes]) => ({ pergunta, vezes }))
    .sort((a, b) => b.vezes - a.vezes)
    .slice(0, 15);
  return r;
}

const pct = (a: number, b: number) => (b === 0 ? "—" : `${Math.round((a / b) * 100)}%`);

function tabela(titulo: string, m: Record<string, number>): string[] {
  const linhas = Object.entries(m).sort((a, b) => b[1] - a[1]);
  if (linhas.length === 0) return [`**${titulo}:** nenhum`, ""];
  return [`**${titulo}**`, "", "| | Qtde |", "|---|---:|", ...linhas.map(([k, v]) => `| ${k} | ${v} |`), ""];
}

const segundos = (v: number | null) => (v === null ? "—" : `${(v / 1000).toFixed(1)} s`);
const usd = (v: number) => `US$ ${v.toFixed(4)}`;

function secaoModelo(r: ResumoPiloto): string[] {
  const { llm: l, latencia: t } = r;
  if (l.chamadas === 0 && t.turnos === 0) return [];
  const custo =
    l.custoUsd === null
      ? "sem tabela de preços (--precos)"
      : `${usd(l.custoUsd)}${l.semPreco.length ? ` (sem preço: ${l.semPreco.join(", ")})` : ""}`;
  return [
    "## Modelo: custo e latência",
    "",
    "| Indicador | Valor |",
    "|---|---:|",
    `| Chamadas ao modelo | ${l.chamadas} |`,
    `| Tokens (entrada / em cache / saída / raciocínio) | ${l.tokens.entrada} / ${l.tokens.cache} / ${l.tokens.saida} / ${l.tokens.raciocinio} |`,
    `| Custo total | ${custo} |`,
    `| Custo por conversa (média / pior) | ${l.custoPorConversa ? `${usd(l.custoPorConversa.media)} / ${usd(l.custoPorConversa.pior)}` : "—"} |`,
    `| Turnos medidos | ${t.turnos} |`,
    `| Latência do turno (mediana / pior) | ${segundos(t.medianaMs)} / ${segundos(t.piorMs)} |`,
    `| Turnos acima de 60 s | ${t.acimaDe60s} |`,
    `| Turnos cortados pelo teto | ${t.tetoEstourado} |`,
    `| Respostas cortadas no limite de tokens | ${l.cortadas} |`,
    `| Falhas por capacidade (429) | ${l.falhasDeCapacidade} de ${l.chamadas} chamadas (${pct(l.falhasDeCapacidade, l.chamadas)}) |`,
    `| Turnos com 429 (quantos / mediana / pior) | ${t.comFalhaDeCapacidade.turnos} / ${segundos(t.comFalhaDeCapacidade.medianaMs)} / ${segundos(t.comFalhaDeCapacidade.piorMs)} |`,
    "",
    ...tabela("Chamadas por modelo", l.porModelo),
    ...tabela("Chamadas por tier", l.porTier),
    ...tabela("Falhas de chamada ao modelo", l.falhas),
  ];
}

export function formatarRelatorio(r: ResumoPiloto): string {
  return [
    "# Relatório do piloto — agente de atendimento",
    "",
    `Período: ${r.periodo.de ?? "—"} a ${r.periodo.ate ?? "—"}`,
    "",
    "| Indicador | Valor |",
    "|---|---:|",
    `| Conversas | ${r.conversas} |`,
    `| Mensagens recebidas | ${r.mensagensRecebidas} |`,
    `| Respostas da IA | ${r.respostasEnviadas} |`,
    `| Orçamentos enviados para emitir | ${r.orcamentosParaEmitir} |`,
    `| Conversas transferidas | ${r.transferencias.conversasTransferidas} (${pct(r.transferencias.conversasTransferidas, r.conversas)}) |`,
    `| Tokens (entrada / saída) | ${r.tokens.entrada} / ${r.tokens.saida} |`,
    `| Mensagens com o agente suspenso | ${r.mensagensComAgenteSuspenso} |`,
    "",
    ...tabela("Transferências por motivo", r.transferencias.porMotivo),
    ...tabela("Ferramentas chamadas", r.ferramentas),
    ...tabela("Erros de ferramenta", r.errosDeFerramenta),
    ...tabela("Alertas", r.alertas),
    ...secaoModelo(r),
    "**Perguntas sem resposta na base (para a loja aprovar)**",
    "",
    ...(r.lacunas.length ? r.lacunas.map((l) => `- ${l.pergunta} (${l.vezes}×)`) : ["nenhuma"]),
    "",
  ].join("\n");
}
