import { describe, it, expect, afterEach } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { setProductIndexStore, setOccasionTagStore } from "../src/tools/buscarProdutos.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";
import { AVISO_ESTIMATIVA } from "../src/tools/prepararOrcamento.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const preparar = (email: string) =>
  toolUse("preparar_orcamento", { tipo: "PF", nome: "Cliente", email, itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] });

describe("preparar_orcamento só com o e-mail que o cliente deu (eval 39; desde 02/12 a estimativa sai sem ele)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("e-mail que o cliente não escreveu: sai da chamada, a estimativa sai sem ele e pede o e-mail (SP-01 de 01/12)", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("cliente@example.com"),
      endTurn("Me passa seu nome e e-mail?"),
    ]);
    await runTurn("Quero orçamento de 50 canecas brancas, PF", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    const resultado = JSON.stringify(llm.seen[2].at(-1));
    expect(resultado).toContain("estimativa_pronta");
    expect(resultado).toContain("e-mail");
    expect(state.fichaPedido?.resumo.email).toBe("");
    expect(state.cliente.email).toBeUndefined();
  });

  it("e-mail que só aparece dentro de outro (ana@x.com em banana@x.com): não conta", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("ana@x.com"),
      endTurn("Me passa seu e-mail?"),
    ]);
    await runTurn("50 canecas brancas, PF, Banana, banana@x.com", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido?.resumo.email).toBe("");
  });

  it("e-mail escrito pelo cliente (em qualquer mensagem, sem caixa): prepara", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("joao@teste.com"),
      endTurn("Resumo. Posso enviar?"),
    ]);
    await runTurn("50 canecas brancas, PF, João, JOAO@teste.com", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido).toBeDefined();
    expect(state.cliente.email).toBe("joao@teste.com");
  });

  it("e-mail seguido de pontuação (ana@x.com? / [ana@x.com]!): conta", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("ana@x.com"),
      endTurn("Resumo. Posso enviar?"),
    ]);
    await runTurn("50 canecas brancas, PF, Ana, [ana@x.com]! serve ana@x.com?", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido).toBeDefined();
  });

  it("confirmação sem e-mail não envia: transferir pede o e-mail", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, Ana", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar(""),
      endTurn("Resumo. Me passa o e-mail para enviar?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const llm = new ScriptedLLM([toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" }), endTurn("Me passa o e-mail?")]);
    await runTurn("pode enviar", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("sem_email");
    // Teste ao vivo de 03/12: a Lia disse "a equipe não conseguiu enviar o orçamento"
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("Não diga que a equipe tentou enviar nem que algo falhou");
    expect(state.modo).toBe("ia");
  });

  it("e-mail na mensagem seguinte completa a mesma ficha e manda enviar", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, Ana", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar(""),
      endTurn("Resumo. Me passa o e-mail para enviar?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const llm = new ScriptedLLM([preparar("ana@exemplo.com"), endTurn("Anotado!")]);
    await runTurn("ana@exemplo.com", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    const r = JSON.stringify(llm.seen[1].at(-1));
    expect(r).toContain("ficha_ja_apresentada");
    expect(r).toContain("orcamento_para_emitir");
    expect(state.fichaPedido?.resumo.email).toBe("ana@exemplo.com");
    expect(state.cliente.email).toBe("ana@exemplo.com");
  });

  it("ficha já mostrada e o modelo reescreve o resumo: é cobrado e manda não repetir nem pedir o e-mail (teste ao vivo de 03/12)", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, Ana", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar(""),
      endTurn("Resumo. Me passa o e-mail?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const llm = new ScriptedLLM([
      preparar(""),
      endTurn("Logo registrada! 50× Caneca. Total estimado: R$ 500,00. Agora só falta o seu e-mail."),
      endTurn("Logo registrada!"),
    ]);
    const r = await runTurn("segue a logo", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("ficha_ja_apresentada");
    expect(llm.seen).toHaveLength(3);
    expect(JSON.stringify(llm.seen[2].at(-1))).toContain("não o repita nem peça o e-mail de novo");
    expect(r.response).toBe("Logo registrada!");
  });

  it("a ficha já mostrada não manda mostrar o resumo nem pedir o e-mail de novo", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, Ana", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar(""),
      endTurn("Resumo."),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const llm = new ScriptedLLM([preparar(""), endTurn("Certo!")]);
    await runTurn("segue a logo", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("sem mostrar o resumo de novo nem pedir o e-mail de novo");
  });

  it("sem o campo, usa o e-mail que o cliente já deu na conversa (replay de 02/12)", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    state.cliente.email = "ana@exemplo.com";
    await runTurn("50 canecas brancas, PF, Ana", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] }),
      endTurn("Resumo. Posso enviar?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(state.fichaPedido?.resumo.email).toBe("ana@exemplo.com");
  });
});

describe("envio do orçamento à equipe: frase fixa (SP-21 de 02/12)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("transferir com orcamento_para_emitir: o cliente recebe a frase fixa, não a do modelo", async () => {
    await usarIndiceDoMock();
    const { MENSAGEM_ORCAMENTO_PARA_EMITIR } = await import("../src/tools/transferirHumano.js");
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, ana@exemplo.com", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("ana@exemplo.com"),
      endTurn("Resumo. Posso enviar?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    const r = await runTurn("pode enviar", state, new ScriptedLLM([
      toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" }),
      endTurn("O orçamento foi enviado para o seu e-mail!"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(r.response).toBe(MENSAGEM_ORCAMENTO_PARA_EMITIR);
  });
});

describe("resumo reescrito pelo modelo sem o aviso de preço (SP-27 de 03/12)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("estimativa no turno e texto sem o aviso: o aviso entra no fim", async () => {
    await usarIndiceDoMock();
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    const llm = new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      toolUse("preparar_orcamento", { tipo: "PF", nome: "Cliente", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] }),
      endTurn("Resumo: 50 canecas. Prazo desejado: 20/12. Me passa seu e-mail?"),
    ]);
    const r = await runTurn("Quero orçamento de 50 canecas brancas, PF, sou Cliente", state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(r.response).toContain(AVISO_ESTIMATIVA);
  });
});

describe("prévia aprovada como arte final (SP-26 de 03/12)", () => {
  afterEach(() => {
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  it("orçamento enviado com prévia no pedido: o cliente ouve que a prévia é ilustrativa e o atendente também", async () => {
    await usarIndiceDoMock();
    const { MENSAGEM_ORCAMENTO_PARA_EMITIR, PREVIA_ILUSTRATIVA_CLIENTE, PREVIA_ILUSTRATIVA_ATENDENTE } = await import("../src/tools/transferirHumano.js");
    const { formatarAvisoTransferencia } = await import("../src/api/resumoAtendente.js");
    const state = createInitialState("5583999990000");
    state.cliente.nome = "Cliente";
    await runTurn("50 canecas brancas, PF, ana@exemplo.com", state, new ScriptedLLM([
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      preparar("ana@exemplo.com"),
      endTurn("Resumo. Posso enviar?"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    state.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas: 2, ultimaId: "pv-2" }];
    const r = await runTurn("perfeito, manda pra produção, tá aprovada", state, new ScriptedLLM([
      toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal", observacao: "arte aprovada" }),
      endTurn("Arte aprovada!"),
    ]), new MockBrindeMeClient(), new Logger(state.conversaId));
    expect(r.response).toBe(`${MENSAGEM_ORCAMENTO_PARA_EMITIR} ${PREVIA_ILUSTRATIVA_CLIENTE}`);
    const aviso = formatarAvisoTransferencia("5583999990000", r.transferencia!);
    expect(aviso).toContain(PREVIA_ILUSTRATIVA_ATENDENTE);
    expect(aviso).not.toContain("arte aprovada");
    // É o que o CRM mostra ao atendente
    expect(state.ultimaTransferencia!.observacao).toBe(`prévia aprovada. ${PREVIA_ILUSTRATIVA_ATENDENTE}`);
  });
});
