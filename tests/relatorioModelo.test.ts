import { describe, it, expect } from "vitest";
import { custoDaChamada, formatarRelatorio, mediana, precoDoModelo, resumirLogs, type TabelaPrecos } from "../src/operacao/relatorio.js";

const PRECOS: TabelaPrecos = {
  "gpt-4o-mini": { entrada: 0.15, cache: 0.075, saida: 0.6 },
  "gpt-6-luna": { entrada: 0.1, cache: 0.01, saida: 0.5 },
  "gpt-6-luna@flex": { entrada: 0.05, cache: 0.005, saida: 0.25 },
};

const em = (s: number) => new Date(Date.UTC(2026, 11, 16, 12, 0, s)).toISOString();

describe("preço e custo por chamada", () => {
  it("acha o preço pelo id exato, pelo snapshot (prefixo) e pelo tier; modelo desconhecido fica sem preço", () => {
    expect(precoDoModelo(PRECOS, "gpt-4o-mini")).toBe(PRECOS["gpt-4o-mini"]);
    expect(precoDoModelo(PRECOS, "gpt-4o-mini-2024-07-18")).toBe(PRECOS["gpt-4o-mini"]);
    expect(precoDoModelo(PRECOS, "gpt-6-luna", "flex")).toBe(PRECOS["gpt-6-luna@flex"]);
    expect(precoDoModelo(PRECOS, "gpt-6-luna", "default")).toBe(PRECOS["gpt-6-luna"]);
    expect(precoDoModelo(PRECOS, "gpt-5.6-luna")).toBeUndefined();
  });

  it("entrada em cache sai pelo preço de cache; raciocínio já está na saída", () => {
    // 10k entrada (8k em cache) e 1k de saída no gpt-6-luna
    const c = custoDaChamada(PRECOS["gpt-6-luna"], { input_tokens: 10_000, cached_tokens: 8_000, output_tokens: 1_000, reasoning_tokens: 300 });
    expect(c).toBeCloseTo((2_000 * 0.1 + 8_000 * 0.01 + 1_000 * 0.5) / 1e6, 12);
  });

  it("mediana de lista par, ímpar e vazia", () => {
    expect(mediana([3, 1, 2])).toBe(2);
    expect(mediana([4, 1, 3, 2])).toBe(3); // (2+3)/2 arredondado
    expect(mediana([])).toBeNull();
  });
});

describe("relatorio:piloto: custo, latência e Flex a partir dos logs", () => {
  const conversaA = [
    { timestamp: em(0), type: "message_received", turnoId: "t1" },
    { timestamp: em(2), type: "llm_chamada", modelo: "gpt-6-luna", service_tier: "flex", input_tokens: 9000, cached_tokens: 8000, output_tokens: 50 },
    { timestamp: em(5), type: "llm_chamada", erro: "429 resource_unavailable" },
    { timestamp: em(9), type: "llm_chamada", modelo: "gpt-6-luna", service_tier: "flex", input_tokens: 9500, output_tokens: 80 },
    { timestamp: em(10), type: "response_sent", input_tokens: 9500, output_tokens: 80, input_tokens_turno: 18500, output_tokens_turno: 130 },
    // Nova tentativa do mesmo lote: a latência conta desde o primeiro message_received do turno
    { timestamp: em(20), type: "message_received", turnoId: "t2" },
    { timestamp: em(25), type: "message_received", turnoId: "t2" },
    { timestamp: em(26), type: "llm_chamada", modelo: "gpt-6-luna-2026-10-01", service_tier: "default", input_tokens: 9000, output_tokens: 40 },
    { timestamp: em(30), type: "response_sent", input_tokens_turno: 9000, output_tokens_turno: 40 },
  ];
  const conversaB = [
    { timestamp: em(0), type: "message_received" },
    { timestamp: em(1), type: "llm_chamada", modelo: "gpt-5.6-luna", input_tokens: 1000, output_tokens: 10, cortada: true },
    { timestamp: em(50), type: "alerta", motivo: "teto_do_turno" },
  ];

  it("soma os totais do turno, mede a latência por turno e conta as falhas por capacidade", () => {
    const r = resumirLogs([conversaA, conversaB], undefined, PRECOS);
    expect(r.tokens).toEqual({ entrada: 27500, saida: 170 });
    expect(r.llm).toMatchObject({
      chamadas: 5,
      porModelo: { "gpt-6-luna": 2, "gpt-6-luna-2026-10-01": 1, "gpt-5.6-luna": 1 },
      porTier: { flex: 2, default: 1, "—": 1 },
      falhasDeCapacidade: 1,
      cortadas: 1,
      semPreco: ["gpt-5.6-luna"],
    });
    expect(r.llm.tokens).toEqual({ entrada: 28500, cache: 8000, saida: 180, raciocinio: 0 });
    const flex = PRECOS["gpt-6-luna@flex"];
    const padrao = PRECOS["gpt-6-luna"];
    const esperado =
      (1000 * flex.entrada + 8000 * flex.cache! + 50 * flex.saida) / 1e6 +
      (9500 * flex.entrada + 80 * flex.saida) / 1e6 +
      (9000 * padrao.entrada + 40 * padrao.saida) / 1e6;
    expect(r.llm.custoUsd).toBeCloseTo(esperado, 12);
    expect(r.llm.custoPorConversa?.media).toBeCloseTo(esperado, 12);

    // Turnos: 10 s (t1), 10 s (t2, do primeiro message_received) e 50 s (cortado pelo teto)
    expect(r.latencia).toMatchObject({ turnos: 3, medianaMs: 10_000, piorMs: 50_000, acimaDe60s: 0, tetoEstourado: 1 });
    expect(r.latencia.comFalhaDeCapacidade).toEqual({ turnos: 1, medianaMs: 10_000, piorMs: 10_000 });

    const md = formatarRelatorio(r);
    expect(md).toContain("## Modelo: custo e latência");
    expect(md).toContain("| Latência do turno (mediana / pior) | 10.0 s / 50.0 s |");
    expect(md).toContain("| Falhas por capacidade (429) | 1 de 5 chamadas (20%) |");
    expect(md).toContain("sem preço: gpt-5.6-luna");
  });

  it("turno que falhou por capacidade e terminou transferido pelo sistema entra na latência dos turnos com 429", () => {
    const r = resumirLogs([
      [
        { timestamp: em(0), type: "message_received", turnoId: "t1" },
        { timestamp: em(40), type: "llm_chamada", erro: "429 resource_unavailable" },
        { timestamp: em(41), type: "alerta", motivo: "falha_no_turno: 429" },
        { timestamp: em(45), type: "message_received", turnoId: "t1" },
        { timestamp: em(80), type: "llm_chamada", erro: "429 resource_unavailable" },
        { timestamp: em(81), type: "transfer", motivo: "falha_sistema" },
      ],
    ]);
    expect(r.llm.falhasDeCapacidade).toBe(2);
    expect(r.latencia.comFalhaDeCapacidade).toEqual({ turnos: 1, medianaMs: 81_000, piorMs: 81_000 });
    expect(r.latencia.acimaDe60s).toBe(1);
  });

  it("sem tabela de preços, o custo fica em branco; log antigo, sem llm_chamada, ainda mede a latência", () => {
    const antigo = [
      { timestamp: em(0), type: "message_received" },
      { timestamp: em(70), type: "response_sent", input_tokens: 100, output_tokens: 10 },
    ];
    const r = resumirLogs([antigo]);
    expect(r.llm.custoUsd).toBeNull();
    expect(r.latencia).toMatchObject({ turnos: 1, piorMs: 70_000, acimaDe60s: 1 });
    expect(formatarRelatorio(r)).toContain("sem tabela de preços (--precos)");
  });
});
