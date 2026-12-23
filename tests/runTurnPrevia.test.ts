import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState } from "../src/agent/state.js";
import { FRASE_PREVIA } from "../src/agent/previa.js";
import { AVISO_ESTIMATIVA } from "../src/tools/prepararOrcamento.js";
import { setPreviaCrm, type PedidoPrevia } from "../src/integrations/crm/previa.js";
import { setEncaminharParaDesign } from "../src/integrations/crm/design.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const TEL = "5583999990000";
const MSG_LOGO = "[ARQUIVO recebido: logo.png (image/png, 2 KB)]\nessa é a logo";
const FRASE = FRASE_PREVIA("Caneca de Porcelana Personalizada");

function estado(): ConversationState {
  const s = createInitialState(TEL);
  s.canal = "whatsapp";
  s.arquivosRecebidos = [{ nome: "logo.png", caminho: "data/artes/x/logo.png", mime: "image/png", bytes: 2048 }];
  s.produtosDetalhados = [{ id: "prod-001", nome: "Caneca de Porcelana Personalizada", cores: [] }];
  return s;
}

let pedidos: PedidoPrevia[] = [];
beforeEach(() => {
  pedidos = [];
  setPreviaCrm({
    async pedir(p) {
      pedidos.push(p);
      return { previaId: "pv-1", versao: 1, status: "PENDENTE" };
    },
    async ajustar() {
      return {};
    },
  });
  setEncaminharParaDesign(async () => ({ jobId: "j1", imagens: 1 }));
});
afterEach(() => {
  setPreviaCrm(null);
  setEncaminharParaDesign(null);
});

const turno = (s: ConversationState, llm: ScriptedLLM) => runTurn(MSG_LOGO, s, llm, new MockBrindeMeClient(), new Logger(s.conversaId));

describe("prévia no fim do turno", () => {
  it("turno com registrar_arte e 1 produto detalhado acrescenta a frase depois do texto do modelo", async () => {
    const s = estado();
    const r = await turno(s, new ScriptedLLM([toolUse("registrar_arte", { descricao_arquivo: "logo.png" }), endTurn("Recebi a logo!")]));
    expect(r.response).toBe(`Recebi a logo!\n\n${FRASE}`);
    expect(pedidos).toHaveLength(1);
    expect(s.historico.at(-1)?.content).toContain(FRASE);
  });

  it("turno da estimativa com a logo já registrada acrescenta a frase depois do resumo (SP-21 de 02/12)", async () => {
    const s = estado();
    s.artes = [{ ref: "arte-1", arquivo: "data/artes/x/logo.png" }];
    s.subprodutoParaProduto = { "sub-001-branco": "prod-001" };
    const r = await runTurn(
      "PF, Ana",
      s,
      new ScriptedLLM([
        toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] }),
        endTurn("Resumo. Me passa o e-mail?"),
      ]),
      new MockBrindeMeClient(),
      new Logger(s.conversaId)
    );
    // O aviso de preço entra antes da frase da prévia (SP-27 de 03/12)
    expect(r.response).toBe(`Resumo. Me passa o e-mail?\n\n_${AVISO_ESTIMATIVA}_\n\n${FRASE}`);
    expect(pedidos).toHaveLength(1);
  });

  it("logo antes do nome: a prévia sai na cor escolhida, e a ficha na mesma cor não a repete (teste ao vivo de 21/12)", async () => {
    const s = estado();
    s.produtosDetalhados![0].cores = [{ subproduto_id: "sub-001-branco", cor: "Branco" }];
    s.subprodutoParaProduto = { "sub-001-branco": "prod-001" };
    const orcar = (nome: string) => toolUse("preparar_orcamento", { tipo: "PF", nome, itens: [{ subproduto_id: "sub-001-branco", cor: "Branco", quantidade: 50 }] });
    await turno(s, new ScriptedLLM([toolUse("registrar_arte", { descricao_arquivo: "logo.png" }), orcar("Fulano"), endTurn("Qual nome devo usar?")]));
    expect(s.fichaPedido).toBeUndefined();
    expect(pedidos.map((p) => p.produto.cor)).toEqual(["Branco"]);

    await runTurn("PF, Ana", s, new ScriptedLLM([orcar("Ana"), endTurn("Resumo. Me passa o e-mail?")]), new MockBrindeMeClient(), new Logger(s.conversaId));
    expect(s.fichaPedido?.resumo.itens[0].cor).toBe("Branco");
    expect(pedidos).toHaveLength(1);
  });

  it("turno que transferiu não acrescenta", async () => {
    const s = estado();
    const r = await turno(
      s,
      new ScriptedLLM([
        toolUse("registrar_arte", { descricao_arquivo: "logo.png" }),
        toolUse("transferir_humano", { motivo: "outro", prioridade: "normal" }),
        endTurn("Vou chamar a equipe."),
      ])
    );
    expect(r.response).not.toContain(FRASE);
    expect(pedidos).toHaveLength(0);
  });

  it("turno com encaminhar_design não acrescenta", async () => {
    const s = estado();
    s.artes = [{ ref: "arte-1", arquivo: "data/artes/x/logo.png" }];
    const r = await turno(s, new ScriptedLLM([toolUse("encaminhar_design", { motivo: "criacao_de_arte" }), endTurn("Recebi!")]));
    expect(r.response).not.toContain(FRASE);
    expect(pedidos).toHaveLength(0);
  });

  it("sem arte registrada não acrescenta", async () => {
    const s = estado();
    // Mensagem sem arquivo: com arquivo e sem ferramenta, o turno cobraria o modelo de novo
    const r = await runTurn("quero 50 canecas", s, new ScriptedLLM([endTurn("Que legal!")]), new MockBrindeMeClient(), new Logger(s.conversaId));
    expect(r.response).toBe("Que legal!");
    expect(pedidos).toHaveLength(0);
  });
});

describe("ajuste da prévia escalado ao designer", () => {
  it("a resposta é a frase fixa do encaminhamento: o modelo dizia 'Ajustei o tamanho da logo' (SP-25 de 03/12)", async () => {
    const { MENSAGEM_ENCAMINHADO } = await import("../src/tools/encaminharDesign.js");
    const s = estado();
    s.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas: 3, ultimaId: "pv-3", escalada: true }];
    const r = await runTurn(
      "deixa a logo um pouco menor",
      s,
      new ScriptedLLM([toolUse("ajustar_previa", { instrucao: "logo menor" }), endTurn("Ajustei o tamanho da logo e enviei para a equipe de design!")]),
      new MockBrindeMeClient(),
      new Logger(s.conversaId)
    );
    expect(r.response).toBe(MENSAGEM_ENCAMINHADO);
  });
});
