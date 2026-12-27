import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialState, type ArquivoRecebido } from "../src/agent/state.js";
import { PEDIU_A_ARTE, PERGUNTA_DE_DESIGN, candidatosDeArte, classificarComModelo, perguntasDeDesignLiberadas, setClassificarArte, temSinalDeArte } from "../src/agent/perguntasDeDesign.js";

const base = () => createInitialState("5583999990000");
const arquivo = (recebidoEm?: string): ArquivoRecebido => ({ nome: "logo.png", caminho: "x/logo.png", mime: "image/png", bytes: 10, recebidoEm });
const INICIO = "2026-11-20T10:00:00.000Z";

describe("perguntasDeDesignLiberadas", () => {
  it("libera com score 55, modo ia, sem perguntar e sem arquivo", () => {
    expect(perguntasDeDesignLiberadas(base(), 55)).toBe(true);
  });

  it("score 54: não", () => expect(perguntasDeDesignLiberadas(base(), 54)).toBe(false));

  it("score null: não", () => expect(perguntasDeDesignLiberadas(base(), null)).toBe(false));

  it("já perguntou neste ciclo: não", () => {
    const s = base();
    s.ciclo = 2;
    s.perguntasDesignNoCiclo = 2;
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("perguntou no ciclo anterior: libera", () => {
    const s = base();
    s.ciclo = 2;
    s.perguntasDesignNoCiclo = 1;
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(true);
  });

  it("estado antigo sem ciclo: libera; marcado com 0, não", () => {
    const s = base();
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(true);
    s.perguntasDesignNoCiclo = 0;
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("arte registrada no pedido: não", () => {
    const s = base();
    s.artes = [{ ref: "arte-1", arquivo: "logo.png" }];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("arquivo da mensagem que abriu o pedido (recebido no início dele): não", () => {
    const s = base();
    s.novoPedidoIniciadoEm = INICIO;
    s.arquivosRecebidos = [arquivo(INICIO)];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });
  it("arquivo recebido depois do início do pedido: não", () => {
    const s = base();
    s.novoPedidoIniciadoEm = INICIO;
    s.arquivosRecebidos = [arquivo("2026-11-20T11:00:00.000Z")];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("arquivo de pedido anterior: libera", () => {
    const s = base();
    s.novoPedidoIniciadoEm = INICIO;
    s.arquivosRecebidos = [arquivo("2026-11-19T10:00:00.000Z")];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(true);
  });

  it("arquivo sem recebidoEm e pedido nunca reiniciado: não", () => {
    const s = base();
    s.arquivosRecebidos = [arquivo()];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("arquivo sem recebidoEm depois de um pedido novo: libera", () => {
    const s = base();
    s.novoPedidoIniciadoEm = INICIO;
    s.arquivosRecebidos = [arquivo()];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(true);
  });

  it("sem novoPedidoIniciadoEm, qualquer arquivo: não", () => {
    const s = base();
    s.arquivosRecebidos = [arquivo("2026-11-19T10:00:00.000Z")];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });

  it("arquivosRecebidos ausente (estado antigo): libera", () => {
    const s = base();
    delete s.arquivosRecebidos;
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(true);
  });

  it("modo humano: não", () => {
    const s = base();
    s.modo = "humano";
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
  });
});

describe("candidatosDeArte (pré-filtro do sinal)", () => {
  const comMensagem = (content: string, role: "user" | "assistant" = "user") => {
    const s = base();
    s.historico.push({ role, content, timestamp: new Date().toISOString() });
    return s;
  };
  for (const frase of [
    "com a logo da escola",
    "nossa logomarca",
    "a nossa arte já está pronta",
    "com o nome da empresa",
    "igual ao uniforme do time",
    "com o brasão do clube",
    "COM A LOGO",
    "o logo da empresa",
    "nosso logo",
    "com o logo",
    "50 uniformes pro time",
    "nossas logos",
    "logomarcas",
  ]) {
    it(`conta: "${frase}"`, () => expect(candidatosDeArte(comMensagem(frase))).toEqual([frase]));
  }
  for (const frase of [
    "quanto custa camisa personalizada?",
    "vocês têm caneca personalizada? queria umas 50",
    "canecas pra equipe",
    "preciso disso logo, é pra sexta",
  ]) {
    it(`não conta: "${frase}"`, () => expect(candidatosDeArte(comMensagem(frase))).toEqual([]));
  }
  it("sinal dito só pela Lia não conta", () =>
    expect(candidatosDeArte(comMensagem("com a logo da escola", "assistant"))).toEqual([]));
});

describe("temSinalDeArte (o modelo confirma o candidato)", () => {
  const comMensagem = (content: string) => {
    const s = base();
    s.historico.push({ role: "user", content, timestamp: new Date().toISOString() });
    return s;
  };
  afterEach(() => setClassificarArte(async () => true));

  it("o modelo diz que não tem arte: sem sinal", async () => {
    setClassificarArte(async () => false);
    expect(await temSinalDeArte(comMensagem("não tem a logo ainda"))).toBe(false);
  });

  it("o modelo confirma: sinal", async () => {
    setClassificarArte(async () => true);
    expect(await temSinalDeArte(comMensagem("com a logo da escola"))).toBe(true);
  });

  it("o modelo falha: vale o pré-filtro", async () => {
    setClassificarArte(async () => {
      throw new Error("fora");
    });
    expect(await temSinalDeArte(comMensagem("com a logo da escola"))).toBe(true);
  });

  it("sem candidato: o modelo nem é chamado", async () => {
    const classificar = vi.fn(async () => true);
    setClassificarArte(classificar);
    expect(await temSinalDeArte(comMensagem("canecas pra equipe"))).toBe(false);
    expect(classificar).not.toHaveBeenCalled();
  });

  it("o veredito fica guardado no pedido: o modelo não é chamado de novo com os mesmos candidatos", async () => {
    const classificar = vi.fn(async () => false);
    setClassificarArte(classificar);
    const s = comMensagem("ainda não temos a logo");
    expect(await temSinalDeArte(s)).toBe(false);
    expect(await temSinalDeArte(s)).toBe(false);
    expect(classificar).toHaveBeenCalledTimes(1);
    s.historico.push({ role: "user", content: "agora temos a logo, já mando", timestamp: new Date().toISOString() });
    expect(await temSinalDeArte(s)).toBe(false);
    expect(classificar).toHaveBeenCalledTimes(2);
  });

  it("falha do modelo não fica guardada", async () => {
    const classificar = vi.fn(async () => {
      throw new Error("fora");
    });
    setClassificarArte(classificar);
    const s = comMensagem("com a logo da escola");
    await temSinalDeArte(s);
    await temSinalDeArte(s);
    expect(classificar).toHaveBeenCalledTimes(2);
  });

  it("o modelo recebe só os candidatos", async () => {
    const classificar = vi.fn(async () => true);
    setClassificarArte(classificar);
    const s = comMensagem("canecas pra equipe");
    s.historico.push({ role: "user", content: "com o brasão do clube", timestamp: new Date().toISOString() });
    await temSinalDeArte(s);
    expect(classificar).toHaveBeenCalledWith(["com o brasão do clube"]);
  });
});

describe("classificarComModelo", () => {
  const cliente = (content: string | null) => ({ chat: { completions: { create: vi.fn(async (_corpo: unknown) => ({ choices: [{ message: { content } }] })) } } });

  it("lê tem_arte do JSON", async () => {
    expect(await classificarComModelo(cliente('{"tem_arte": false}'), ["não tem a logo ainda"])).toBe(false);
    expect(await classificarComModelo(cliente('{"tem_arte": true}'), ["com a logo"])).toBe(true);
  });

  it("JSON sem booleano: erro (o chamador cai no pré-filtro)", async () => {
    await expect(classificarComModelo(cliente('{"tem_arte": "talvez"}'), ["x"])).rejects.toThrow();
    await expect(classificarComModelo(cliente("não é json"), ["x"])).rejects.toThrow();
  });

  it("modelo padrão: sem raciocínio e sem temperature, que ele recusa", async () => {
    const c = cliente('{"tem_arte": true}');
    await classificarComModelo(c, ["com a logo"]);
    expect(c.chat.completions.create.mock.calls[0][0]).toMatchObject({ reasoning_effort: "none" });
    expect(c.chat.completions.create.mock.calls[0][0]).not.toHaveProperty("temperature");
  });

  it("as mensagens vão numeradas para o modelo", async () => {
    const c = cliente('{"tem_arte": true}');
    await classificarComModelo(c, ["a", "b"]);
    expect(JSON.stringify(c.chat.completions.create.mock.calls[0])).toContain("1. a");
  });
});

describe("PEDIU_A_ARTE", () => {
  for (const t of [PERGUNTA_DE_DESIGN, "Tem algum design de referência?", "me manda uma foto de referência", "uma peça gerada por IA serve"]) {
    it(`reconhece: "${t.slice(0, 40)}"`, () => expect(PEDIU_A_ARTE.test(t)).toBe(true));
  }
  for (const t of ["Qual a referência de cor que você quer?", "o código de referência do produto é 123"]) {
    it(`não reconhece: "${t}"`, () => expect(PEDIU_A_ARTE.test(t)).toBe(false));
  }
});
