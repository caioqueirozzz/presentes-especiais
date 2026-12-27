import { afterEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { buscarProdutosHandler, setOccasionTagStore, setProductIndexStore } from "../src/tools/buscarProdutos.js";
import { modeloQueNaoTemos, palavrasDoModelo, textoDosCartoes } from "../src/tools/cartao.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const cartao = (legenda: string) => ({ produto_id: "p", imagem_url: null, legenda });
const DRY_FIT = [cartao("*Camisa Dry Fit Personalizada*\nCores: Azul royal, Preta\nR$ 29,90/un para 40 un.")];
const CANECAS = [cartao("*Caneca de Porcelana Personalizada*\nCores: Branco"), cartao("*Caneca Mágica Personalizada*\nCores: Preta")];

describe("modeloQueNaoTemos: o modelo pedido que a loja não tem, dito pela IA", () => {
  // Frases reais da Luna em 15/12, que o texto fixo apagava
  it.each([
    ["Olá! Sou a Lia. Não encontramos camisa polo, mas há uma opção de camisa dry fit.", "quero 40 camisas polo com a logo", DRY_FIT, "camisa polo"],
    ["Não encontramos camisa polo entre as opções; apareceu uma camisa dry fit.", "quero 40 camisas polo", DRY_FIT, "camisa polo"],
    ["Não encontrei canecas térmicas com tampa entre as opções disponíveis; os cartões mostram duas.", "preciso de 50 canecas térmicas com tampa", CANECAS, "canecas térmicas com tampa"],
    ["Não temos a camisa polo no momento. Que tal esta?", "camisas polo", DRY_FIT, "camisa polo"],
    ["Não trabalhamos com camisa polo, mas temos a dry fit.", "camisa polo", DRY_FIT, "camisa polo"],
  ])("%s", (texto, cliente, cartoes, esperado) => {
    expect(modeloQueNaoTemos(texto, cliente, cartoes)).toBe(esperado);
  });

  it.each([
    ["não fala de ausência", "Encontrei uma opção de camisa dry fit.", "quero 40 camisas dry fit", DRY_FIT],
    ["nega o produto que está no cartão", "Não encontrei camisa dry fit, mas separei esta.", "quero 40 camisas dry fit", DRY_FIT],
    ["nega a cor que está no cartão", "Não temos camisa preta, só azul.", "quero camisa preta", DRY_FIT],
    ["nega algo que o cliente não pediu", "Não temos camisa regata, mas temos esta.", "quero 40 camisas", DRY_FIT],
    ["fala de quantidade", "Não temos 40 camisas polo em estoque.", "quero 40 camisas polo", DRY_FIT],
    ["fala de informação", "Não tenho o prazo da camisa polo.", "qual o prazo da camisa polo?", DRY_FIT],
    ["nega a cor do cartão em outro gênero", "Não encontrei camisa azul clara, só preto.", "quero camisa preta azul clara", [cartao("*Camisa*\nCores: Azul Claro")]],
    ["nega o mesmo nome com outra grafia", "Não temos camiseta dry fit, mas temos esta.", "quero 40 camisetas dry fit", [cartao("*Camisa Dray Fit*")]],
    ["vaza jargão", "Não encontrei cartões de camisa polo.", "camisa polo", DRY_FIT],
  ])("nada quando a IA %s", (_caso, texto, cliente, cartoes) => {
    expect(modeloQueNaoTemos(texto, cliente, cartoes)).toBeUndefined();
  });
});

describe("palavrasDoModelo: plural e gênero não separam o pedido do catálogo", () => {
  it.each([
    ["canetas azuis", "Caneta Azul"],
    ["canecas vermelhas", "caneca Vermelho"],
    ["caixas portáteis", "Caixa Portátil"],
    ["copos infantis", "Copo Infantil"],
    ["mochilas dobráveis", "Mochila Dobrável"],
    ["lençóis", "lençol"],
    ["botões marrons", "Botão Marrom"],
  ])("%s = %s", (a, b) => expect(palavrasDoModelo(a)).toEqual(palavrasDoModelo(b)));
});

describe("textoDosCartoes com o modelo que não temos", () => {
  it("diz primeiro que não tem e oferece a alternativa", () => {
    expect(textoDosCartoes(1, undefined, "camisa polo")).toBe("Não temos camisa polo, mas separei esta opção para você. Te agrada?");
    expect(textoDosCartoes(2, "Olá!", "camisa polo")).toBe("Olá! Não temos camisa polo, mas separei estas opções para você. Qual te agrada?");
  });
});

describe("no turno", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });
  const turno = async (cliente: string, consulta: string, resposta: string) => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    const llm = new ScriptedLLM([toolUse("buscar_produtos", { consulta, quantidade: 40 }), endTurn(resposta)]);
    return runTurn(cliente, state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
  };

  it.each([
    ["camisa polo", "camisa", true],
    ["camisa dry fit", "camisa", false],
  ])("busca por %s: aviso_modelo só quando o catálogo não tem", async (consulta, tipo_produto, avisa) => {
    await usarIndiceDoMock();
    const r = await buscarProdutosHandler({ consulta, tipo_produto, quantidade: 40 }, createInitialState("5583999990000"), new MockBrindeMeClient());
    expect(r).toMatchObject({ resultado: "produtos_encontrados" });
    expect("aviso_modelo" in (r as object)).toBe(avisa);
  });

  it("40 camisas polo: o cliente lê que não temos polo, junto do cartão da Dry Fit", async () => {
    const r = await turno("quero 40 camisas polo", "camisa dry fit", "Não encontramos camisa polo, mas há esta. O cartão foi enviado.");
    expect(r.cartoes!.map((c) => c.legenda).join()).toContain("Camisa Dry Fit");
    expect(r.response).toMatch(/Não temos camisa polo, mas separei est/);
    expect(r.response).not.toMatch(/cartão/i);
  });

  it("o catálogo tem, só não veio entre as mostradas: não diz que não temos", async () => {
    const r = await turno("quero 40 garrafas térmicas pretas", "caneca", "Não encontrei garrafas térmicas pretas entre as opções, mas há canecas.");
    expect(r.cartoes!.map((c) => c.legenda).join()).not.toContain("Garrafa");
    expect(r.response).toMatch(/😊 Separei est/);
  });

  it("produto que temos: a frase fixa segue igual", async () => {
    const r = await turno("quero 40 camisas dry fit", "camisa dry fit", "Encontrei a camisa dry fit.");
    expect(r.response).toMatch(/😊 Separei est/);
  });
});
