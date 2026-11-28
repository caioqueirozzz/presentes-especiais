import { describe, expect, it } from "vitest";
import { createInitialState, type ArquivoRecebido } from "../src/agent/state.js";
import { perguntasDeDesignLiberadas, temSinalDeArte } from "../src/agent/perguntasDeDesign.js";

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

  it("arquivo sem recebidoEm: não", () => {
    const s = base();
    s.novoPedidoIniciadoEm = INICIO;
    s.arquivosRecebidos = [arquivo()];
    expect(perguntasDeDesignLiberadas(s, 60)).toBe(false);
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

describe("temSinalDeArte", () => {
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
  ]) {
    it(`conta: "${frase}"`, () => expect(temSinalDeArte(comMensagem(frase))).toBe(true));
  }
  for (const frase of [
    "quanto custa camisa personalizada?",
    "vocês têm caneca personalizada? queria umas 50",
    "canecas pra equipe",
    "preciso disso logo, é pra sexta",
  ]) {
    it(`não conta: "${frase}"`, () => expect(temSinalDeArte(comMensagem(frase))).toBe(false));
  }
  it("sinal dito só pela Lia não conta", () =>
    expect(temSinalDeArte(comMensagem("com a logo da escola", "assistant"))).toBe(false));
});
