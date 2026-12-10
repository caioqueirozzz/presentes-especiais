import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { MARCO_DO_PEDIDO_NOVO, MAX_RODADAS_DE_FERRAMENTA, montarJanela, runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState, type Mensagem } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { setBaseConhecimento, setLacunaStore } from "../src/tools/consultarConhecimento.js";
import { MemoryLacunaStore } from "../src/knowledge/lacunas.js";
import { BaseConhecimento } from "../src/knowledge/base.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import type { LLMProvider, LLMResponse } from "../src/llm/types.js";

const TEL = "5583999990000";

describe("montarJanela (histórico que vai ao modelo)", () => {
  const T0 = "2026-10-14T12:00:00.000Z";
  const m = (role: Mensagem["role"], content: string): Mensagem => ({ role, content, timestamp: T0 });

  it("junta mensagens seguidas do mesmo lado e sempre começa pelo cliente", () => {
    const historico = [m("assistant", "[Atendente]: oi"), m("assistant", "[devolvido à IA]"), m("user", "quero canecas")];
    expect(montarJanela(historico, "quero canecas")).toEqual([
      { role: "user", content: "[início do trecho da conversa]" },
      { role: "assistant", content: "[Atendente]: oi\n\n[devolvido à IA]" },
      { role: "user", content: "quero canecas" },
    ]);
  });

  it("descarta mensagem vazia e junta o que sobrou do mesmo lado", () => {
    const historico = [m("user", "oi"), m("assistant", ""), m("user", "e aí?")];
    expect(montarJanela(historico, "e aí?")).toEqual([{ role: "user", content: "oi\n\ne aí?" }]);
  });

  describe("aviso do pedido atual", () => {
    it("histórico cortado no pedido: a primeira mensagem leva o aviso", () => {
      const janela = montarJanela([m("user", "quero fazer um novo pedido")], "quero fazer um novo pedido", true);
      expect(janela).toEqual([{ role: "user", content: `${MARCO_DO_PEDIDO_NOVO}

quero fazer um novo pedido` }]);
    });

    it("sem corte no pedido: sem aviso", () => {
      expect(montarJanela([m("user", "chaveiros")], "chaveiros")).toEqual([{ role: "user", content: "chaveiros" }]);
    });
  });

  it("janela cortada que começa numa resposta ganha a abertura do cliente", () => {
    const historico: Mensagem[] = [];
    for (let i = 0; i < 25; i++) historico.push(m("user", `p${i}`), m("assistant", `r${i}`));
    historico.push(m("user", "nova"));
    const janela = montarJanela(historico, "nova");
    expect(janela[0].role).toBe("user");
    expect(janela.every((x, i) => i === 0 || x.role !== janela[i - 1].role)).toBe(true);
  });

  it("leva só as 20 últimas mensagens: com mais, o modelo copiava respostas antigas sem chamar ferramenta (testes de 01/12)", () => {
    const historico: Mensagem[] = [];
    for (let i = 0; i < 25; i++) historico.push(m("user", `p${i}`), m("assistant", `r${i}`));
    historico.push(m("user", "nova"));
    const janela = montarJanela(historico, "nova");
    const conteudos = janela.map((x) => x.content);
    expect(conteudos).toContain("r15");
    expect(conteudos).not.toContain("p15");
  });
});

/** Estimativa mostrada num turno anterior: a mensagem nova do cliente é a confirmação. */
function comFichaPedido(state: ConversationState): ConversationState {
  state.fichaPedido = {
    mensagemDoResumo: "resumo-de-um-turno-anterior",
    resumo: { tipo: "PJ", nome: "Empresa", email: "a@b.test", telefone: TEL, itens: [], total_estimado: 0, arte_refs: [] },
  };
  return state;
}

describe("runTurn — Fase 4", () => {
  beforeEach(() => {
    setLacunaStore(new MemoryLacunaStore());
    setBaseConhecimento(new BaseConhecimento([], { incluirRascunhos: false }));
  });
  afterEach(() => setBaseConhecimento(null));

  it("texto do cliente com $' $& $` entra literal no ESTADO do prompt do sistema", async () => {
    const state = createInitialState(TEL);
    state.cliente = { ...state.cliente, nome: "Ana $' $& $`" };
    const llm = new ScriptedLLM([endTurn("oi")]);
    await runTurn("oi", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(llm.sistemas[0]).toContain(JSON.stringify("Ana $' $& $`"));
    expect(llm.sistemas[0]).not.toContain("{{ESTADO}}");
  });

  it("sinal já cancelado: rejeita sem chamar o modelo", async () => {
    const llm = new ScriptedLLM([endTurn("oi")]);
    const controle = new AbortController();
    controle.abort();
    const state = createInitialState(TEL);
    await expect(
      runTurn("oi", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId), { signal: controle.signal })
    ).rejects.toThrow();
    expect(llm.seen).toHaveLength(0);
  });

  it("cancelado enquanto o modelo pensava: a ferramenta seguinte não roda", async () => {
    const controle = new AbortController();
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        controle.abort();
        return toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" });
      },
    };
    const state = comFichaPedido(createInitialState(TEL));
    await expect(
      runTurn("pode enviar", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId), { signal: controle.signal })
    ).rejects.toThrow();
    expect(state.modo).toBe("ia");
    expect(state.fichaPedido).toBeDefined();
  });

  it("aoEfeito roda logo depois da transferência com a estimativa", async () => {
    const state = comFichaPedido(createInitialState(TEL));
    const vistos: string[] = [];
    const llm = new ScriptedLLM([toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" }), endTurn("Enviei!")]);
    const r = await runTurn("pode enviar", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId), {
      aoEfeito: () => vistos.push(state.modo),
    });
    expect(vistos).toEqual(["humano"]);
    expect(r.transferencia?.ficha_pedido?.email).toBe("a@b.test");
  });

  it("aoEfeito roda logo depois de registrar_arte", async () => {
    const state = createInitialState(TEL);
    const artes: number[] = [];
    const llm = new ScriptedLLM([toolUse("registrar_arte", { descricao_arquivo: "logo.png" }), endTurn("Recebi!")]);
    await runTurn("[ARQUIVO recebido: logo.png (image/png, 2 KB)]", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId), {
      aoEfeito: () => artes.push(state.artes.length),
    });
    expect(artes).toEqual([1]);
  });

  it("devolve o resumo da transferência e a pergunta sem resposta", async () => {
    const state = createInitialState(TEL);
    const llm = new ScriptedLLM([
      toolUse("consultar_conhecimento", { pergunta: "qual o horário de vocês?" }),
      toolUse("transferir_humano", { motivo: "lacuna_conhecimento", prioridade: "normal" }),
      endTurn("Vou chamar alguém da equipe."),
    ]);
    const r = await runTurn("qual o horário?", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(r.transferred).toBe(true);
    expect(r.transferencia?.motivo).toBe("lacuna_conhecimento");
    expect(r.lacunas).toEqual(["qual o horário de vocês?"]);
  });

  it("modelo que não para de chamar ferramenta: o turno desiste depois do limite de rodadas", async () => {
    let chamadas = 0;
    const teimoso: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        chamadas++;
        return toolUse("consultar_pedido", { codigo: "X" });
      },
    };
    const state = createInitialState(TEL);
    await expect(runTurn("oi", state, teimoso, new MockBrindeMeClient(), new Logger(state.conversaId))).rejects.toThrow(
      /rodadas/
    );
    expect(chamadas).toBe(MAX_RODADAS_DE_FERRAMENTA);
  });

  it("sem transferência: lacunas vazias e sem resumo", async () => {
    const state = createInitialState(TEL);
    const r = await runTurn("oi", state, new ScriptedLLM([endTurn("Olá!")]), new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(r.lacunas).toEqual([]);
    expect(r.transferencia).toBeUndefined();
  });

  describe("marcador interno (SP-05 e SP-08 de 01/12)", () => {
    const AVISO = "[aviso do sistema, não do cliente]";
    const cobrancas = (llm: ScriptedLLM) =>
      llm.seen.flat().filter((m) => typeof m.content === "string" && m.content.startsWith(AVISO) && m.content.includes("anotação interna")).length;
    const rodar = async (llm: ScriptedLLM, msg = "quero fazer um novo pedido") => {
      const state = createInitialState(TEL);
      return { r: await runTurn(msg, state, llm, new MockBrindeMeClient(), new Logger(state.conversaId)), state };
    };

    it("resposta que é só o marcador: cobra uma vez e manda a resposta refeita", async () => {
      const llm = new ScriptedLLM([endTurn("[Atendente devolveu o atendimento à IA]"), endTurn("Oi! O que você procura?")]);
      const { r } = await rodar(llm);
      expect(r.response).toBe("Oi! O que você procura?");
      expect(cobrancas(llm)).toBe(1);
    });

    it("modelo insiste: a linha do marcador sai mesmo assim", async () => {
      const llm = new ScriptedLLM([endTurn("[Atendente devolveu o atendimento à IA]"), endTurn("[Atendente]: Oi! Tudo bem?")]);
      const { r } = await rodar(llm);
      expect(r.response).not.toContain("[");
      expect(r.response).toContain("Oi! Tudo bem?");
    });

    it("marcador da prévia também", async () => {
      const t = "[Prévia enviada ao cliente: Camisa Dray Fit, versão 1]\n\nGostou?";
      const { r } = await rodar(new ScriptedLLM([endTurn(t), endTurn(t)]));
      expect(r.response).toBe("Gostou?");
    });

    it("com prévia no pedido e o ajuste ligado, a cobrança lembra de ajustar_previa (SP-25 de 03/12)", async () => {
      const antes = process.env.PREVIA_AJUSTE;
      process.env.PREVIA_AJUSTE = "1";
      try {
        const state = createInitialState(TEL);
        state.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas: 1, ultimaId: "pv-1" }];
        const t = "[Prévia enviada ao cliente: Caneca, versão 2]\n\nPronto!";
        const llm = new ScriptedLLM([endTurn(t), endTurn("Certo!")]);
        await runTurn("muda pra cor branca", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
        const cobranca = llm.seen.flat().find((m) => typeof m.content === "string" && m.content.includes("anotação interna"));
        expect(String(cobranca?.content)).toContain("ajustar_previa");
      } finally {
        if (antes === undefined) delete process.env.PREVIA_AJUSTE;
        else process.env.PREVIA_AJUSTE = antes;
      }
    });

    it("sem prévia no pedido, a cobrança não fala de ajustar_previa", async () => {
      const llm = new ScriptedLLM([endTurn("[Atendente devolveu o atendimento à IA]"), endTurn("Oi!")]);
      await rodar(llm);
      const cobranca = llm.seen.flat().find((m) => typeof m.content === "string" && m.content.includes("anotação interna"));
      expect(String(cobranca?.content)).not.toContain("ajustar_previa");
    });

    it("texto com colchete no meio passa sem cobrança", async () => {
      const llm = new ScriptedLLM([endTurn("Temos a caneca [modelo 2024] em azul.")]);
      const { r } = await rodar(llm);
      expect(r.response).toBe("Temos a caneca [modelo 2024] em azul.");
      expect(cobrancas(llm)).toBe(0);
    });

    it("mensagem do cliente com colchetes não dispara", async () => {
      const llm = new ScriptedLLM([endTurn("Claro!")]);
      const { r } = await rodar(llm, "[urgente] quero canecas");
      expect(r.response).toBe("Claro!");
      expect(cobrancas(llm)).toBe(0);
    });
  });

  describe("total sem preparar_orcamento (SP-04 de 01/12)", () => {
    const cobrancas = (llm: ScriptedLLM) =>
      llm.seen.flat().filter((m) => typeof m.content === "string" && m.content.includes("total estimado, mas nenhuma estimativa saiu")).length;
    const rodar = async (llm: ScriptedLLM, msg = "volta pras canecas de antes") => {
      const state = createInitialState(TEL);
      return runTurn(msg, state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    };

    it("'Total estimado' sem preparar_orcamento no turno: cobra", async () => {
      const llm = new ScriptedLLM([
        endTurn("Aqui está o resumo:\n\nTotal estimado: R$ 2.946,00\n\nPosso enviar?"),
        endTurn("Quer que eu refaça a estimativa com os itens de antes?"),
      ]);
      const r = await rodar(llm);
      expect(cobrancas(llm)).toBe(1);
      expect(r.response).toBe("Quer que eu refaça a estimativa com os itens de antes?");
    });

    it("com preparar_orcamento no turno: não cobra", async () => {
      const llm = new ScriptedLLM([
        toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
        toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", email: "ana@exemplo.com", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] }),
        endTurn("Total estimado: R$ 500,00. Posso enviar?"),
      ]);
      await rodar(llm, "50 da branca, PF, Ana, ana@exemplo.com");
      expect(cobrancas(llm)).toBe(0);
    });

    it("total pedido pelo cliente depois da busca passa", async () => {
      const llm = new ScriptedLLM([endTurn("O total para 10 un. fica R$ 424,10. Quer que eu prepare a estimativa?")]);
      const r = await rodar(llm, "quanto fica o total?");
      expect(cobrancas(llm)).toBe(0);
      expect(r.response).toContain("R$ 424,10");
    });
  });

  it("Logger grava o contexto (turnoId) em cada linha", () => {
    const id = `teste-contexto-${Date.now()}`;
    new Logger(id, { turnoId: "0123456789abcdef" }).log({ type: "state_change", change: "x" });
    const linha = readFileSync(join(process.cwd(), "logs", `${id}.jsonl`), "utf-8").trim();
    expect(JSON.parse(linha)).toMatchObject({ turnoId: "0123456789abcdef", type: "state_change" });
  });
});
