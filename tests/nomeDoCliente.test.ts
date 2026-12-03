import { describe, it, expect, afterEach } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { setProductIndexStore, setOccasionTagStore } from "../src/tools/buscarProdutos.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const preparar = (nome: string) =>
  toolUse("preparar_orcamento", { tipo: "PF", nome, itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] });

function comPerfil() {
  const state = createInitialState("5583999990000");
  state.cliente.nomeWhatsapp = "Perfil Zap";
  return state;
}

describe("nome do orçamento tem de vir do cliente (SP-21 de 02/12)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("nome do perfil do WhatsApp que o cliente não escreveu: não prepara e manda pedir o nome", async () => {
    await usarIndiceDoMock();
    const state = comPerfil();
    const llm = new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }), preparar("Perfil Zap"), endTurn("Qual o seu nome?")]);
    await runTurn("50 canecas brancas, PF", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[2].at(-1))).toContain("nome_nao_informado");
    expect(state.fichaPedido).toBeUndefined();
    expect(state.cliente.nome).toBeUndefined();
  });

  it("nome escrito pelo cliente, sem caixa nem acento: prepara com ele", async () => {
    await usarIndiceDoMock();
    const state = comPerfil();
    const llm = new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }), preparar("Ana Lúcia"), endTurn("Resumo.")]);
    await runTurn("50 canecas brancas, PF, ana lucia", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido?.resumo.nome).toBe("Ana Lúcia");
    expect(state.cliente.nome).toBe("Ana Lúcia");
  });

  it("nome dentro de outra palavra (Ana em Banana) não conta", async () => {
    await usarIndiceDoMock();
    const state = comPerfil();
    const llm = new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }), preparar("Ana"), endTurn("Qual o seu nome?")]);
    await runTurn("50 canecas brancas sabor banana, PF", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido).toBeUndefined();
  });

  it("ficha já apresentada: o nome que o cliente corrige junto com o e-mail entra na ficha", async () => {
    await usarIndiceDoMock();
    const state = comPerfil();
    state.cliente.nome = "Nome Antigo";
    await runTurn("50 canecas brancas, PF", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("Nome Antigo"),
      endTurn("Resumo. Me passa o e-mail?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const llm = new ScriptedLLM([
      toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana Teste", email: "ana@exemplo.com", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] }),
      endTurn("Anotado!"),
    ]);
    await runTurn("é Ana Teste, ana@exemplo.com", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("ficha_ja_apresentada");
    expect(state.fichaPedido?.resumo.nome).toBe("Ana Teste");
    expect(state.cliente.nome).toBe("Ana Teste");
  });

  it("registrar_contexto com o nome do perfil: o nome sai, o resto fica", async () => {
    const state = comPerfil();
    const llm = new ScriptedLLM([toolUse("registrar_contexto", { tipo_cliente: "PF", nome: "Perfil Zap" }), endTurn("Certo!")]);
    await runTurn("sou pessoa física", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.cliente.tipo).toBe("PF");
    expect(state.cliente.nome).toBeUndefined();
  });
});

describe("uma estimativa por turno (SP-21 de 02/12)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("segunda estimativa com outro produto no mesmo turno: recusada, fica a primeira", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    const outro = (sub: string) => toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: sub, quantidade: 50 }] });
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      outro("sub-001-branco"),
      outro("sub-001-preto"),
      endTurn("Qual das duas?"),
    ]);
    await runTurn("50 canecas, PF, Ana", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[3].at(-1))).toContain("uma_estimativa_por_vez");
    expect(state.fichaPedido?.resumo.itens[0].subproduto_id).toBe("sub-001-branco");
  });
});
