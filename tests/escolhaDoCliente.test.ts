import { describe, it, expect } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { addMessage, createInitialState, marcaUltimaMensagemCliente } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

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

  it("uma opção só: estima sem citar a escolha", async () => {
    const s = comDuasOpcoes();
    s.ultimasOpcoes = s.ultimasOpcoes!.slice(0, 1);
    await turno(s, "me passa o orçamento", new ScriptedLLM([preparar(), endTurn("Resumo.")]));
    expect(s.fichaPedido).toBeDefined();
  });
});
