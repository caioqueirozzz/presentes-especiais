import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState } from "../src/agent/state.js";
import { setEncaminharParaDesign, type PedidoDesign } from "../src/integrations/crm/design.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { MENSAGEM_ENCAMINHADO } from "../src/tools/encaminharDesign.js";
import { MENSAGEM_TRANSFERENCIA } from "../src/tools/transferirHumano.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { pedeReferencia, registrarArteHandler } from "../src/tools/registrarArte.js";

const FOTO = "[ARQUIVO recebido: arquivo-231107EB.jpg (image/jpeg, 36 KB)]\nquero igual a essa, com a nossa logo";
const LOGO_PRONTA = "[ARQUIVO recebido: arquivo-231107EB.jpg (image/jpeg, 36 KB)]\ntenho a logo sim, é só gravar ela";

function estadoComFoto() {
  const s = createInitialState("5583999990000");
  s.canal = "whatsapp";
  s.arquivosRecebidos = [{ nome: "arquivo-231107EB.jpg", caminho: "/tmp/a.jpg", mime: "image/jpeg", bytes: 36_000, recebidoEm: new Date().toISOString() }];
  return s;
}

const pedidos: PedidoDesign[] = [];
const turno = (llm: ScriptedLLM, state = estadoComFoto(), mensagem = FOTO) =>
  runTurn(mensagem, state, llm, new MockBrindeMeClient(), new Logger("t-foto"));

describe("foto sem ferramenta de arte no turno", () => {
  beforeEach(() =>
    setEncaminharParaDesign(async (p) => {
      pedidos.push(p);
      return { jobId: "job-1", imagens: p.arquivos.length };
    })
  );
  afterEach(() => {
    pedidos.length = 0;
    setEncaminharParaDesign(null);
  });

  it("o modelo diz que registrou sem chamar: é cobrado uma vez e encaminha", async () => {
    const llm = new ScriptedLLM([
      endTurn("A arte com a sua logo foi registrada!"),
      toolUse("encaminhar_design", { motivo: "referencia_uniforme" }),
      endTurn("Recebi! Vou passar para o design."),
    ]);
    const r = await turno(llm);
    expect(llm.seen).toHaveLength(3);
    expect(JSON.stringify(llm.seen[1].at(-1))).toContain("arquivo-231107EB.jpg");
    expect(pedidos).toHaveLength(1);
    expect(r.response).not.toContain("registrada");
  });

  it("o modelo ignora a cobrança: o código encaminha e troca o texto", async () => {
    const llm = new ScriptedLLM([endTurn("A arte foi registrada!"), endTurn("Arte registrada, sigo com o orçamento.")]);
    const state = estadoComFoto();
    const r = await turno(llm, state);
    expect(llm.seen).toHaveLength(2);
    expect(pedidos).toHaveLength(1);
    expect(pedidos[0].motivo).toBe("referencia_uniforme");
    expect(r.response).toBe(MENSAGEM_ENCAMINHADO);
    expect(state.historico.at(-1)?.content).toBe(MENSAGEM_ENCAMINHADO);
  });

  it("arquivo que não é arte e o modelo não diz que registrou: segue a resposta, sem job", async () => {
    const llm = new ScriptedLLM([endTurn("Recebi o comprovante, obrigado!"), endTurn("Recebi o comprovante, obrigado!")]);
    const r = await turno(llm, estadoComFoto(), "[ARQUIVO recebido: arquivo-231107EB.jpg (image/jpeg, 36 KB)]\nsegue o comprovante do pix");
    expect(llm.seen).toHaveLength(2);
    expect(pedidos).toHaveLength(0);
    expect(r.response).toBe("Recebi o comprovante, obrigado!");
  });

  it("o encaminhamento forçado falha: transfere para a equipe", async () => {
    setEncaminharParaDesign(async () => {
      throw new Error("CRM fora");
    });
    const llm = new ScriptedLLM([endTurn("Registrada!"), endTurn("Registrada!")]);
    const r = await turno(llm);
    expect(r.response).toBe(MENSAGEM_TRANSFERENCIA);
  });

  it("o modelo registra a arte: sem cobrança", async () => {
    const llm = new ScriptedLLM([toolUse("registrar_arte", { descricao_arquivo: "arquivo-231107EB.jpg" }), endTurn("Arte registrada!")]);
    const r = await turno(llm, estadoComFoto(), LOGO_PRONTA);
    expect(llm.seen).toHaveLength(2);
    // Só a logo vai vetorizar (task Módulo Design); o encaminhamento forçado da cobrança não sai
    expect(pedidos.map((p) => p.motivo)).toEqual(["logo_do_cliente"]);
    expect(r.response).toBe("Arte registrada!");
  });

  it("registra a logo e depois abre pedido novo no mesmo turno: a logo vai com o pedido novo (teste ao vivo de 03/12)", async () => {
    const llm = new ScriptedLLM([
      toolUse("registrar_arte", { descricao_arquivo: "arquivo-231107EB.jpg" }),
      toolUse("iniciar_novo_pedido", {}),
      endTurn("Abri um pedido novo com a sua logo."),
    ]);
    const s = estadoComFoto();
    s.produtosDiscutidos = ["p-antigo"];
    await turno(llm, s, LOGO_PRONTA);
    await new Promise((ok) => setImmediate(ok));
    expect(pedidos.map((p) => p.motivo)).toEqual(["logo_do_cliente"]);
    expect(pedidos[0].pedidoRef).toBe(s.novoPedidoIniciadoEm);
  });

  it("mensagem sem arquivo: sem cobrança", async () => {
    const llm = new ScriptedLLM([endTurn("Certo!")]);
    const r = await turno(llm, estadoComFoto(), "são 80, pra 15/12");
    expect(llm.seen).toHaveLength(1);
    expect(r.response).toBe("Certo!");
  });

  it("o modelo registra a foto de referência e ignora a recusa: o código encaminha (eval 55)", async () => {
    const llm = new ScriptedLLM([
      toolUse("registrar_arte", { descricao_arquivo: "arquivo-231107EB.jpg" }),
      endTurn("A arte da referência foi registrada!"),
      endTurn("Arte registrada, sigo com o orçamento."),
    ]);
    const state = estadoComFoto();
    const r = await turno(llm, state);
    expect(state.artes).toHaveLength(0);
    expect(pedidos).toHaveLength(1);
    expect(r.response).toBe(MENSAGEM_ENCAMINHADO);
  });
});

describe("pedeReferencia", () => {
  for (const frase of ["quero igual a essa da foto", "tenho sim, quero igual essa com a logo", "nesse modelo, com a nossa logo", "parecida com a da foto", "do mesmo modelo dessa", "quero tipo essa", "faz uma assim pra gente", "igualzinha a essa"]) {
    it(`conta: "${frase}"`, () => expect(pedeReferencia(frase)).toBe(true));
  }
  for (const frase of ["tenho a logo sim, é só gravar ela nas camisas", "segue a logo", "quero na frente"]) {
    it(`não conta: "${frase}"`, () => expect(pedeReferencia(frase)).toBe(false));
  }
});

describe("registrar_arte com foto de referência", () => {
  it("não registra e manda encaminhar ao design", async () => {
    const state = estadoComFoto();
    state.historico.push({ role: "user", content: FOTO, timestamp: new Date().toISOString() });
    const o = await registrarArteHandler({ descricao_arquivo: "arquivo-231107EB.jpg" }, state, new MockBrindeMeClient());
    expect(o.status).toBe("e_referencia");
    expect(state.artes).toHaveLength(0);
  });

  it("logo pronta segue registrada", async () => {
    const state = estadoComFoto();
    state.historico.push({ role: "user", content: LOGO_PRONTA, timestamp: new Date().toISOString() });
    const o = await registrarArteHandler({ descricao_arquivo: "arquivo-231107EB.jpg" }, state, new MockBrindeMeClient());
    expect(o.status).toBe("arte_registrada");
  });
});
