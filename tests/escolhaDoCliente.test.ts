import { describe, it, expect } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { addMessage, createInitialState, marcaUltimaMensagemCliente } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { buscarProdutosHandler } from "../src/tools/buscarProdutos.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";

const preparar = (escolha?: string) =>
  toolUse("preparar_orcamento", {
    tipo: "PF",
    nome: "Ana",
    itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }],
    ...(escolha ? { escolha_do_cliente: escolha } : {}),
  });

/** Duas opções mostradas depois de "50 canecas brancas, PF, Ana" (SP-21 de 02/12). */
function comDuasOpcoes() {
  const s = createInitialState("5583999990000");
  s.subprodutoParaProduto = { "sub-001-branco": "prod-001" };
  addMessage(s, "user", "50 canecas brancas, PF, Ana");
  s.ultimasOpcoes = [
    { id: "prod-001", nome: "Caneca Branca", cores: [{ subproduto_id: "sub-001-branco", cor: "Branco" }] },
    { id: "prod-002", nome: "Caneca Branca", cores: [{ subproduto_id: "sub-002-branco", cor: "Branco" }] },
  ];
  s.ultimasOpcoesApos = marcaUltimaMensagemCliente(s);
  addMessage(s, "assistant", "Separei estas opções. Qual te agrada?");
  return s;
}

const turno = (s: ReturnType<typeof comDuasOpcoes>, msg: string, llm: ScriptedLLM) =>
  runTurn(msg, s, llm, new MockBrindeMeClient(), new Logger(s.conversaId));

describe("estimativa só com o produto que o cliente escolheu (SP-21 de 02/12)", () => {
  it("duas opções e nenhuma escolha citada: recusa e manda perguntar qual", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), endTurn("Qual das duas?")]);
    await turno(s, "me passa o orçamento", llm);
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("escolha_nao_informada");
    expect(s.fichaPedido).toBeUndefined();
  });

  it("a recusa manda perguntar pelo nome da opção, sem jargão ao cliente (SP-30 de 03/12: pediu 'o trecho')", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), endTurn("Qual das duas?")]);
    await turno(s, "me passa o orçamento", llm);
    const instrucao = JSON.stringify(llm.seen[1].at(-1));
    expect(instrucao).toContain("pelo nome");
    expect(instrucao).toContain("Nunca peça ao cliente");
  });

  it("recusada a escolha, iniciar_novo_pedido no mesmo turno não zera as opções (dogfooding 03/12)", async () => {
    const s = comDuasOpcoes();
    s.novoPedidoIniciadoEm = new Date(0).toISOString();
    const llm = new ScriptedLLM([preparar(), toolUse("iniciar_novo_pedido", {}), endTurn("Qual das duas?")]);
    await turno(s, "[ARQUIVO recebido: logo.jpg (image/jpeg, 9 KB)]", llm);
    expect(JSON.stringify(llm.seen[2].at(-1))).toContain("pedido_em_andamento");
    expect(s.ultimasOpcoes).toHaveLength(2);
    expect(s.ciclo ?? 0).toBe(0);
  });

  it("escolha citada de mensagem anterior à lista não vale", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar("50 canecas brancas"), endTurn("Qual das duas?")]);
    await turno(s, "me passa o orçamento", llm);
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("escolha_nao_informada");
    expect(s.fichaPedido).toBeUndefined();
  });

  it("escolha escrita pelo cliente depois da lista: estima", async () => {
    const s = comDuasOpcoes();
    await turno(s, "quero a primeira", new ScriptedLLM([preparar("a primeira"), endTurn("Resumo.")]));
    expect(s.fichaPedido?.resumo.itens[0].subproduto_id).toBe("sub-001-branco");
  });

  it("escolha parafraseada pelo modelo (a maioria das palavras do cliente): estima (SP-21 de 03/12)", async () => {
    const s = comDuasOpcoes();
    await turno(s, "quero a caneca de vidro com fosco", new ScriptedLLM([preparar("Quero a caneca de vidro com efeito fosco."), endTurn("Resumo.")]));
    expect(s.fichaPedido).toBeDefined();
  });

  it("recusada uma vez, o mesmo item no turno seguinte passa: a trava não prende em loop (SP-21 de 03/12)", async () => {
    const s = comDuasOpcoes();
    await turno(s, "quero a de vidro fosco", new ScriptedLLM([preparar(), endTurn("Confirma a de vidro fosco?")]));
    expect(s.fichaPedido).toBeUndefined();
    await turno(s, "sim", new ScriptedLLM([preparar(), endTurn("Resumo.")]));
    expect(s.fichaPedido).toBeDefined();
  });

  it("recusada num palpite, a resposta seguinte do cliente passa com outro item: não prende em loop (SP-29 de 03/12)", async () => {
    const s = comDuasOpcoes();
    s.ultimasOpcoes![1].cores = [{ subproduto_id: "sub-002-prata", cor: "Prata" }];
    s.subprodutoParaProduto["sub-002-prata"] = "prod-002";
    await turno(s, "PF, Carla Teste", new ScriptedLLM([preparar(), endTurn("Qual das duas?")]));
    expect(s.fichaPedido).toBeUndefined();
    const outra = toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: "sub-002-prata", quantidade: 50 }] });
    await turno(s, "a segunda", new ScriptedLLM([outra, endTurn("Resumo.")]));
    expect(s.fichaPedido?.resumo.itens[0].subproduto_id).toBe("sub-002-prata");
  });

  it("recusada, repetir o mesmo item no mesmo turno continua recusado", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), preparar(), endTurn("Qual das duas?")]);
    await turno(s, "me passa o orçamento", llm);
    expect(JSON.stringify(llm.seen[2].at(-1))).toContain("escolha_nao_informada");
    expect(s.fichaPedido).toBeUndefined();
  });

  it("recusada e o modelo pede confirmação: é cobrado uma vez com a mensagem do cliente (testes ao vivo de 03/12)", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), endTurn("Me confirme a escolha da caneca?"), endTurn("Qual das duas?")]);
    await turno(s, "quero 50 da primeira", llm);
    expect(llm.seen).toHaveLength(3);
    const cobranca = JSON.stringify(llm.seen[2].at(-1));
    expect(cobranca).toContain("faltou escolha_do_cliente");
    expect(cobranca).toContain("quero 50 da primeira");
    expect(cobranca).toContain("Não peça ao cliente para confirmar");
  });

  it("cobrado, o modelo chama com a escolha: estima no mesmo turno", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), endTurn("Me confirme a escolha?"), preparar("da primeira"), endTurn("Resumo.")]);
    await turno(s, "quero 50 da primeira", llm);
    expect(s.fichaPedido?.resumo.itens[0].subproduto_id).toBe("sub-001-branco");
  });

  it("ignorada a cobrança, não há segunda: a resposta segue", async () => {
    const s = comDuasOpcoes();
    const llm = new ScriptedLLM([preparar(), endTurn("Confirma?"), endTurn("Qual das duas opções?")]);
    const r = await turno(s, "me passa o orçamento", llm);
    expect(llm.seen).toHaveLength(3);
    expect(r.response).toBe("Qual das duas opções?");
  });

  it("uma opção só: estima sem citar a escolha", async () => {
    const s = comDuasOpcoes();
    s.ultimasOpcoes = s.ultimasOpcoes!.slice(0, 1);
    await turno(s, "me passa o orçamento", new ScriptedLLM([preparar(), endTurn("Resumo.")]));
    expect(s.fichaPedido).toBeDefined();
  });

  it("recusa de uma lista antiga não libera a lista nova nem o pedido novo (dogfooding 03/12: a logo sozinha estimou)", async () => {
    await usarIndiceDoMock();
    const s = comDuasOpcoes();
    await turno(s, "me passa o orçamento", new ScriptedLLM([preparar(), endTurn("Qual das duas?")]));
    expect(s.escolhaRecusada).toBeDefined();
    await buscarProdutosHandler({ consulta: "caneca", quantidade: 50 }, s, new MockBrindeMeClient());
    expect(s.escolhaRecusada).toBeUndefined();

    s.escolhaRecusada = { itens: "x", mensagem: "y" };
    await iniciarNovoPedidoHandler({}, s, new MockBrindeMeClient());
    expect(s.escolhaRecusada).toBeUndefined();
  });
});

describe("produto de pedido anterior que não foi mostrado neste pedido (03/12: busca falhou e estimou a caneca do último pedido)", () => {
  const anterior = () => {
    const s = createInitialState("5583999990000");
    s.subprodutoParaProduto = { "sub-001-branco": "prod-001" };
    s.pedidosAnteriores = [
      { encerrado_em: "2026-12-03T13:00:00Z", produtos: ["Caneca Branca"], itens: [{ produto_id: "prod-001", subproduto_id: "sub-001-branco", nome_produto: "Caneca Branca", cor: "Branco", quantidade: 80 }] },
    ];
    addMessage(s, "user", "PF, Ana");
    s.novoPedidoIniciadoEm = "2026-12-03T13:51:00Z";
    return s;
  };

  it("estimar sem mostrar o produto neste pedido: recusa e manda buscar ou detalhar", async () => {
    const s = anterior();
    const llm = new ScriptedLLM([preparar(), endTurn("Qual caneca você quer?")]);
    await turno(s as ReturnType<typeof comDuasOpcoes>, "[ARQUIVO recebido: logo.jpg (image/jpeg, 9 KB)]", llm);
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("produto_de_pedido_anterior");
    expect(s.fichaPedido).toBeUndefined();
  });

  it("detalhado neste pedido ('igual ao último'): estima", async () => {
    const s = anterior();
    s.produtosDetalhados = [{ id: "prod-001", nome: "Caneca Branca", cores: [{ subproduto_id: "sub-001-branco", cor: "Branco" }] }] as never;
    await turno(s as ReturnType<typeof comDuasOpcoes>, "igual ao último, mas 50", new ScriptedLLM([preparar(), endTurn("Resumo.")]));
    expect(s.fichaPedido).toBeDefined();
  });
});
