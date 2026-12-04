import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectarIntencao } from "../src/agent/intencao.js";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { config } from "../src/config.js";
import { clienteDaLoja, setBuscarHistoricoCliente, type PedidoDoCliente } from "../src/integrations/crm/historicoCliente.js";
import { setBuscarScoreDoLead } from "../src/integrations/crm/lead.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import type { LLMProvider, LLMResponse } from "../src/llm/types.js";
import { Logger } from "../src/logging/logger.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { MENSAGEM_CANCELAMENTO } from "../src/tools/transferirHumano.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { PERGUNTA_DE_DESIGN, setClassificarArte } from "../src/agent/perguntasDeDesign.js";
import { setOccasionTagStore, setProductIndexStore } from "../src/tools/buscarProdutos.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";
import { semearMapaSubprodutos } from "./helpers/mapaSubprodutos.js";

describe("detectarIntencao", () => {
  it.each([
    "quero cancelar meu pedido",
    "Cancela tudo por favor",
    "preciso do ESTÔRNO",
    "vocês fazem reembolso?",
    "quero meu dinheiro de volta",
    "desisti do pedido",
    "não quero mais o pedido",
    "veio quebrado, quero o estorno",
  ])("cancelamento/estorno: %s", (texto) => {
    expect(detectarIntencao(texto)?.tipo).toBe("cancelamento");
  });

  it.each([
    "as canecas vieram quebradas",
    "o produto chegou errado",
    "a cor veio errada",
    "meu pedido ainda não chegou",
    "o pedido está atrasado",
    "atendimento péssimo",
    "quero trocar as camisetas",
    "tive um problema com o pedido",
    "veio faltando unidade",
    "vou abrir reclamação no Procon",
  ])("reclamação: %s", (texto) => {
    expect(detectarIntencao(texto)?.tipo).toBe("reclamacao");
  });

  it.each([
    "oi, tudo bem?",
    "quero 200 canecas para o natal",
    "sem problema, pode ser azul",
    "quanto custa o chaveiro?",
    "obrigado, chegou tudo certinho!",
    "me manda o catálogo",
  ])("conversa comum não dispara: %s", (texto) => {
    expect(detectarIntencao(texto)).toBeNull();
  });

  it("a cópia do CRM é idêntica (os dois projetos usam as mesmas palavras-chave)", () => {
    const raiz = join(import.meta.dirname, "..");
    expect(readFileSync(join(raiz, "crm/src/lib/intencao.ts"), "utf8")).toBe(readFileSync(join(raiz, "src/agent/intencao.ts"), "utf8"));
  });
});

describe("cancelamento e estorno nunca passam pela Lia", () => {
  it("transfere sem chamar o modelo, com prioridade alta e motivo cancelamento_estorno", async () => {
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([endTurn("não deveria responder")]);
    const transferencias: string[] = [];

    const r = await runTurn("quero cancelar o pedido PED-0003", state, llm, new MockBrindeMeClient(), new Logger("t-cancel"), {
      aoTransferir: (resumo) => transferencias.push(`${resumo.motivo}/${resumo.prioridade}`),
    });

    expect(llm.seen).toHaveLength(0);
    expect(r.response).toBe(MENSAGEM_CANCELAMENTO);
    expect(r.transferred).toBe(true);
    expect(transferencias).toEqual(["cancelamento_estorno/alta"]);
    expect(state.modo).toBe("humano");
    expect(state.ultimaTransferencia).toMatchObject({ motivo: "cancelamento_estorno", prioridade: "alta" });
  });

  it("com a conversa já com uma pessoa, nada sai", async () => {
    const state = createInitialState("5583999990000");
    state.modo = "humano";
    const r = await runTurn("quero estorno", state, new ScriptedLLM(), new MockBrindeMeClient(), new Logger("t-cancel"));
    expect(r.response).toBeNull();
  });
});

describe("iniciar_novo_pedido", () => {
  const cliente = {} as MockBrindeMeClient;

  it("guarda o pedido anterior, limpa o que é do pedido e mantém quem é o cliente", async () => {
    const state = createInitialState("5583999990000");
    state.cliente = { nome: "Ana", tipo: "PJ", email: "ana@x.com" };
    state.necessidade = { ocasiao: "natal", quantidade: 200 };
    state.produtosDiscutidos = ["Caneca"];
    state.orcamentoEnviado = {
      tipo: "PJ",
      nome: "Ana",
      email: "ana@x.com",
      telefone: "5583999990000",
      itens: [{ subproduto_id: "1", cor: "azul", nome_produto: "Caneca", quantidade: 200, preco_unitario: 10, subtotal: 2000 }],
      total_estimado: 2000,
      arte_refs: [],
      enviado_em: "2026-10-01T00:00:00.000Z",
    };

    const r = await iniciarNovoPedidoHandler({}, state, cliente);

    expect(r.status).toBe("novo_pedido_iniciado");
    expect(state.ciclo).toBe(1);
    expect(state.necessidade).toEqual({});
    expect(state.produtosDiscutidos).toEqual([]);
    expect(state.orcamentoEnviado).toBeUndefined();
    expect(state.cliente).toEqual({ nome: "Ana", tipo: "PJ", email: "ana@x.com" });
    expect(state.pedidosAnteriores).toEqual([
      expect.objectContaining({ ocasiao: "natal", quantidade: 200, produtos: ["Caneca"], total_estimado: 2000 }),
    ]);
  });

  it("chamada repetida sem nada apurado não abre outro ciclo", async () => {
    const state = createInitialState("5583999990000");
    await iniciarNovoPedidoHandler({}, state, cliente);
    const r = await iniciarNovoPedidoHandler({}, state, cliente);
    expect(r.status).toBe("ja_em_novo_pedido");
    expect(state.ciclo).toBe(1);
  });
});

describe("cliente_da_loja no prompt", () => {
  const pedidos: PedidoDoCliente[] = [
    { codigo: "PED-0001", descricao: "200 canecas", etapa_atual: "Entregue", entregue: true, criado_em: "2026-09-01T12:00:00.000Z" },
    { codigo: "PED-0004", descricao: "50 cadernos", etapa_atual: "Em produção", entregue: false, criado_em: "2026-10-20T12:00:00.000Z" },
  ];

  it("separa os pedidos em andamento dos entregues", () => {
    expect(clienteDaLoja(pedidos, undefined)).toEqual({
      ja_cliente: true,
      pedidos_em_andamento: [{ codigo: "PED-0004", descricao: "50 cadernos", etapa_atual: "Em produção" }],
      pedidos_entregues: [{ codigo: "PED-0001", descricao: "200 canecas" }],
      novo_pedido_em_qualificacao: false,
    });
  });

  it("pedido novo aberto depois do último pedido do quadro está em qualificação; antes dele, não", () => {
    expect(clienteDaLoja(pedidos, "2026-11-01T00:00:00.000Z").novo_pedido_em_qualificacao).toBe(true);
    expect(clienteDaLoja(pedidos, "2026-10-01T00:00:00.000Z").novo_pedido_em_qualificacao).toBe(false);
  });

  it("CRM fora do ar: indisponível, não 'nunca comprou'", () => {
    expect(clienteDaLoja(null, undefined)).toEqual({ historico_de_pedidos: "indisponivel" });
  });

  describe("no turno", () => {
    const original = { ...config.crm };
    beforeEach(() => {
      config.crm.url = "http://crm.local";
      config.crm.segredo = "segredo-de-teste-123456";
      setBuscarHistoricoCliente(async () => pedidos);
    });
    afterEach(() => {
      Object.assign(config.crm, original);
      setBuscarHistoricoCliente(async () => {
        throw new Error("CRM desligado nos testes");
      });
    });

    it("o estado do prompt traz os pedidos do cliente", async () => {
      let system = "";
      const llm: LLMProvider = {
        async chat(params: { system: string }): Promise<LLMResponse> {
          system = params.system;
          return endTurn("Oi, Ana!");
        },
      } as LLMProvider;
      await runTurn("oi", createInitialState("5583999990000"), llm, new MockBrindeMeClient(), new Logger("t-ctx"));
      expect(system).toContain('"ja_cliente": true');
      expect(system).toContain("PED-0004");
    });

    it("pedido novo já enviado à equipe não está mais em qualificação: o próximo 'novo pedido' abre outro (dogfooding 03/12)", async () => {
      setBuscarHistoricoCliente(async () => []);
      let system = "";
      const llm = { async chat(p: { system: string }) { system = p.system; return endTurn("Bora!"); } } as unknown as LLMProvider;
      const state = createInitialState("5583999990000");
      state.novoPedidoIniciadoEm = "2026-12-03T03:50:56.393Z";
      state.orcamentoEnviado = { tipo: "PF", nome: "Ana", itens: [], total_estimado: 100 } as never;
      await runTurn("quero fazer um novo pedido", state, llm, new MockBrindeMeClient(), new Logger("t-novo"));
      expect(system).toContain('"novo_pedido_em_qualificacao": false');
    });

    it("o último pedido da conversa vem à parte: 'igual ao último' detalhava os dois mais recentes (SP-28 de 03/12)", async () => {
      setBuscarHistoricoCliente(async () => []);
      let system = "";
      const llm = { async chat(p: { system: string }) { system = p.system; return endTurn("Bora!"); } } as unknown as LLMProvider;
      const state = createInitialState("5583999990000");
      const item = (nome: string) => ({ subproduto_id: `sub-${nome}`, nome_produto: nome, cor: "Branco", quantidade: 50 });
      state.pedidosAnteriores = [
        { encerrado_em: "2026-12-03T05:00:00Z", produtos: ["Caneca fosca"], itens: [item("Caneca fosca")] },
        { encerrado_em: "2026-12-03T12:54:00Z", produtos: ["Caneca esmalte"], itens: [item("Caneca esmalte")] },
      ];
      await runTurn("igual ao último, mas 80", state, llm, new MockBrindeMeClient(), new Logger("t-ultimo"));
      const ultimo = system.slice(system.indexOf('"ultimo_pedido_desta_conversa"'));
      expect(ultimo).toContain("Caneca esmalte");
      expect(ultimo.slice(0, ultimo.indexOf("}"))).not.toContain("Caneca fosca");
    });

    it("pedido que parou sem estimativa não é 'o último': vale o último com itens (revalidação da SP-28 de 03/12)", async () => {
      setBuscarHistoricoCliente(async () => []);
      let system = "";
      const llm = { async chat(p: { system: string }) { system = p.system; return endTurn("Bora!"); } } as unknown as LLMProvider;
      const state = createInitialState("5583999990000");
      const item = (nome: string) => ({ subproduto_id: `sub-${nome}`, nome_produto: nome, cor: "Branco", quantidade: 50 });
      state.pedidosAnteriores = [
        { encerrado_em: "2026-12-03T12:54:00Z", produtos: ["Caneca esmalte"], itens: [item("Caneca esmalte")] },
        { encerrado_em: "2026-12-03T13:04:00Z", produtos: ["Caneca esmalte", "Caneca fosca"] },
      ];
      await runTurn("igual ao último, mas 80", state, llm, new MockBrindeMeClient(), new Logger("t-ultimo2"));
      const ultimo = system.slice(system.indexOf('"ultimo_pedido_desta_conversa"'));
      expect(ultimo.slice(0, ultimo.indexOf("]\n    }"))).not.toContain("Caneca fosca");
      expect(ultimo).toContain("sub-Caneca esmalte");
    });
  });
});

describe("perguntas de design no fim do turno", () => {
  const original = { ...config.crm };
  const SINAL = "camisas com a logo da escola";
  const turno = (
    llm: LLMProvider = new ScriptedLLM([endTurn("Anotei!")]),
    state = createInitialState("5583999990000"),
    mensagem = SINAL,
    logger = new Logger("t-design")
  ) => runTurn(mensagem, state, llm, new MockBrindeMeClient(), logger);

  beforeEach(() => {
    config.crm.url = "http://crm.local";
    config.crm.segredo = "segredo-de-teste-123456";
    setBuscarHistoricoCliente(async () => []);
    setBuscarScoreDoLead(async () => 60);
  });
  afterEach(() => {
    Object.assign(config.crm, original);
    const desligado = async () => {
      throw new Error("CRM desligado nos testes");
    };
    setBuscarHistoricoCliente(desligado);
    setBuscarScoreDoLead(desligado);
  });

  it("trava aberta e sinal: a resposta termina com a pergunta e o ciclo fica marcado", async () => {
    const state = createInitialState("5583999990000");
    const r = await turno(undefined, state);
    expect(r.response).toBe(`Anotei!\n\n${PERGUNTA_DE_DESIGN}`);
    expect(state.perguntasDesignNoCiclo).toBe(state.ciclo ?? 0);
    expect(state.historico.at(-1)?.content).toContain(PERGUNTA_DE_DESIGN);
  });

  const comPedidoAnterior = () => {
    const state = createInitialState("5583999990000");
    const t = new Date(Date.now() - 60_000).toISOString();
    state.historico.push({ role: "user", content: "50 canecas", timestamp: t }, { role: "assistant", content: "Separei estas opções.", timestamp: t });
    state.necessidade.quantidade = 50;
    return state;
  };


  it("turno em que o modelo abre o pedido novo: sem a pergunta", async () => {
    const state = comPedidoAnterior();
    const llm = new ScriptedLLM([toolUse("iniciar_novo_pedido", {}), endTurn("Vamos lá! Quantas camisas?")]);
    const r = await turno(llm, state, "agora quero camisas com a logo da escola");
    expect(state.ciclo).toBe(1);
    expect(r.response).not.toContain(PERGUNTA_DE_DESIGN);
  });

  it("atendente assume durante a classificação: o turno é cancelado, a resposta não sai", async () => {
    const controle = new AbortController();
    setClassificarArte(async () => {
      controle.abort(new Error("atendente assumiu"));
      return true;
    });
    const state = createInitialState("5583999990000");
    await expect(
      runTurn(SINAL, state, new ScriptedLLM([endTurn("Anotei!")]), new MockBrindeMeClient(), new Logger("t-design"), { signal: controle.signal })
    ).rejects.toThrow();
    setClassificarArte(async () => true);
  });

  it("segundo turno não repete a pergunta", async () => {
    const state = createInitialState("5583999990000");
    await turno(undefined, state);
    const r = await turno(new ScriptedLLM([endTurn("Certo!")]), state, "são 80, pra 15/12");
    expect(r.response).toBe("Certo!");
  });

  it("o modelo já pediu a arte: sem a frase, mas o ciclo é marcado", async () => {
    const state = createInitialState("5583999990000");
    const r = await turno(new ScriptedLLM([endTurn("Você tem a identidade visual da escola?")]), state);
    expect(r.response).toBe("Você tem a identidade visual da escola?");
    expect(state.perguntasDesignNoCiclo).toBe(state.ciclo ?? 0);
  });

  it("turno com cartão: sem a frase e sem marca", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([toolUse("buscar_produtos", { consulta: "caneca", quantidade: 50 }), endTurn("Qual te agrada?")]);
    const r = await turno(llm, state);
    expect(r.cartoes?.length).toBeGreaterThan(0);
    expect(r.response).not.toContain(PERGUNTA_DE_DESIGN);
    expect(state.perguntasDesignNoCiclo).toBeUndefined();
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("orçamento antes da pergunta: a ferramenta segura o resumo e a pergunta sai primeiro (fumaça de 30/11, passo 6)", async () => {
    const state = createInitialState("5583999990000");
    semearMapaSubprodutos(state);
    const preparar = toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", email: "ana@x.com", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] });
    const llm = new ScriptedLLM([preparar, endTurn("Antes de fechar, uma pergunta.")]);
    const r = await turno(llm, state, "50 canecas brancas com a logo da escola, PF, Ana, ana@x.com");
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("pergunte_a_arte_antes");
    expect(state.fichaPedido).toBeUndefined();
    expect(r.response).toContain(PERGUNTA_DE_DESIGN);
    expect(state.perguntasDesignNoCiclo).toBe(state.ciclo ?? 0);

    const depois = new ScriptedLLM([preparar, endTurn("Segue o resumo. Posso enviar para a equipe?")]);
    const r2 = await turno(depois, state, "tenho a logo sim, mando depois");
    expect(state.fichaPedido).toBeDefined();
    expect(r2.response).not.toContain(PERGUNTA_DE_DESIGN);
  });

  it("turno que encaminha ao design: sem a frase, e o ciclo é marcado", async () => {
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([toolUse("encaminhar_design", { motivo: "criacao_de_arte" }), endTurn("Recebi! Vou passar para o design.")]);
    const r = await turno(llm, state, "não temos logo, vocês criam a logo da escola?");
    expect(r.response).not.toContain(PERGUNTA_DE_DESIGN);
    expect(state.perguntasDesignNoCiclo).toBe(state.ciclo ?? 0);
  });

  it("score 50: sem a frase", async () => {
    setBuscarScoreDoLead(async () => 50);
    expect((await turno()).response).toBe("Anotei!");
  });

  it("sem sinal: sem a frase", async () => {
    expect((await turno(undefined, undefined, "canecas pra equipe")).response).toBe("Anotei!");
  });

  it("turno que transfere: sem a frase", async () => {
    const llm = new ScriptedLLM([toolUse("transferir_humano", { motivo: "pedido_cliente", prioridade: "normal" }), endTurn("Já te passo.")]);
    const r = await turno(llm);
    expect(r.transferred).toBe(true);
    expect(r.response ?? "").not.toContain(PERGUNTA_DE_DESIGN);
  });

  it("o prompt não traz o score nem a trava", async () => {
    const llm = new ScriptedLLM([endTurn("Anotei!")]);
    await turno(llm);
    expect(llm.sistemas[0]).not.toContain("perguntas_de_design");
    expect(llm.sistemas[0]).not.toMatch(/\b60\b/);
  });

  it("CRM fora: sem a frase e log crm_score_indisponivel", async () => {
    setBuscarScoreDoLead(async () => {
      throw new Error("fora");
    });
    const logger = new Logger("t-design");
    const log = vi.spyOn(logger, "log");
    const r = await turno(undefined, undefined, SINAL, logger);
    expect(log).toHaveBeenCalledWith({ type: "crm_score_indisponivel" });
    expect(r.response).toBe("Anotei!");
  });

  it("lead sem score: sem log", async () => {
    setBuscarScoreDoLead(async () => null);
    const logger = new Logger("t-design");
    const log = vi.spyOn(logger, "log");
    await turno(undefined, undefined, SINAL, logger);
    expect(log).not.toHaveBeenCalledWith({ type: "crm_score_indisponivel" });
  });

  it("conversa com humano não consulta o score", async () => {
    const buscar = vi.fn(async () => 60);
    setBuscarScoreDoLead(buscar);
    const state = createInitialState("5583999990000");
    state.modo = "humano";
    await turno(undefined, state);
    expect(buscar).not.toHaveBeenCalled();
  });
});
