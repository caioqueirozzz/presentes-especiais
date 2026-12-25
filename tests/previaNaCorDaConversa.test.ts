import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prometePrevia } from "../src/agent/promessas.js";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState } from "../src/agent/state.js";
import { setEncaminharParaDesign } from "../src/integrations/crm/design.js";
import { setPreviaCrm, type PedidoPrevia } from "../src/integrations/crm/previa.js";
import { Logger } from "../src/logging/logger.js";
import { detalharProdutoHandler } from "../src/tools/detalharProduto.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { ClienteCatalogoFalso, produto, sub } from "./helpers/produtos.js";

/** Teste no WhatsApp em 23/12: pediu em preto, a prévia veio em vinho, e "me mostra em preto" não gerou nada. */
const ARQ = "arquivo-CF25264A.jpg";
const FAIXA: [number, number, number][] = [[1, 999, 46]];
const client = new ClienteCatalogoFalso([
  produto({ id: "porta", nome: "Porta-Garrafas", subprodutos: [sub("pv", "Vermelho", 500, FAIXA), sub("pp", "Preto", 500, FAIXA), sub("pz", "Azul", 0, FAIXA)] }),
]);

let pedidos: PedidoPrevia[] = [];
beforeEach(() => {
  pedidos = [];
  setEncaminharParaDesign(async () => ({ jobId: "j", imagens: 1 }) as never);
  setPreviaCrm({
    async pedir(p) {
      pedidos.push(p);
      return { previaId: `pv-${pedidos.length}`, versao: 1, status: "PENDENTE" };
    },
    async ajustar() {
      return {};
    },
  });
});
afterEach(() => {
  setPreviaCrm(null);
  setEncaminharParaDesign(null);
});

function conversa(): ConversationState {
  const s = createInitialState("5583999990000");
  s.canal = "whatsapp";
  s.ultimasOpcoes = [{ id: "porta", nome: "Porta-Garrafas" }];
  return s;
}
const turno = (s: ConversationState, msg: string, llm: ScriptedLLM) => runTurn(msg, s, llm, client, new Logger(s.conversaId));
const cores = () => pedidos.map((p) => p.produto.cor);

describe("prévia antes da estimativa", () => {
  it("a conversa de 23/12: sai em preto, e o texto não diz que vai ao design", async () => {
    const s = conversa();
    await turno(s, "Gostei desse, tem em preto?", new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "porta", quantidade: 50, cor: "Preto" }), endTurn("Sim, temos em preto.")]));
    s.arquivosRecebidos = [{ nome: ARQ, caminho: `data/artes/x/${ARQ}`, mime: "image/jpeg", bytes: 2048 }];
    const r = await turno(
      s,
      `[ARQUIVO recebido: ${ARQ} (image/jpeg, 2 KB)]\nFaz uma prévia com essa logo`,
      new ScriptedLLM([
        toolUse("registrar_arte", { descricao_arquivo: ARQ, posicao: "a definir" }),
        endTurn("A logo foi registrada. Para fazer a prévia, preciso encaminhar a criação do mockup para a equipe de design. Você quer a logo em qual posição?"),
      ])
    );
    expect(cores()).toEqual(["Preto"]);
    expect(r.response).toBe("A logo foi registrada. Você quer a logo em qual posição?\n\nVou montar uma prévia com a sua logo no produto Porta-Garrafas e te mando aqui em instantes.");
  });

  it("logo registrada de novo com outra posição: a troca de cor continua funcionando", async () => {
    const s = conversa();
    s.arquivosRecebidos = [{ nome: ARQ, caminho: `data/artes/x/${ARQ}`, mime: "image/jpeg", bytes: 2048 }];
    s.artes = [{ ref: "arte-1", arquivo: `data/artes/x/${ARQ}`, posicao: "a definir" }];
    s.produtosDetalhados = [{ id: "porta", nome: "Porta-Garrafas", cores: [] }];
    s.previas = [{ arteRef: "arte-1", produtoId: "porta", produtoNome: "Porta-Garrafas", pedidas: 1, ultimaId: "pv-0" }];
    const r = await turno(
      s,
      "Veio em vinho, me mostra em preto",
      new ScriptedLLM([toolUse("registrar_arte", { descricao_arquivo: ARQ, posicao: "frente" }), toolUse("previa_outras_cores", { cores: ["Preto"] }), endTurn("Vou verificar a prévia em preto para você.")])
    );
    expect(cores()).toEqual(["Preto"]);
    expect(r.response).toMatch(/^Vou montar uma prévia com a sua logo no produto Porta-Garrafas na cor Preto/);
  });

  it("detalhado de novo sem cor, a escolhida fica; cor sem estoque não entra", async () => {
    const s = conversa();
    await detalharProdutoHandler({ produto_id: "porta", quantidade: 50, cor: "preta" }, s, client);
    await detalharProdutoHandler({ produto_id: "porta", quantidade: 50 }, s, client);
    await detalharProdutoHandler({ produto_id: "porta", quantidade: 50, cor: "azul" }, s, client);
    expect(s.produtosDetalhados![0].corPedida).toBe("Preto");
  });

  it("cor apontada sem o nome sai; em 'outra cor' a Lia pergunta qual", async () => {
    const s = conversa();
    s.arquivosRecebidos = [{ nome: ARQ, caminho: `data/artes/x/${ARQ}`, mime: "image/jpeg", bytes: 2048 }];
    s.artes = [{ ref: "arte-1", arquivo: `data/artes/x/${ARQ}` }];
    s.produtosDetalhados = [{ id: "porta", nome: "Porta-Garrafas", cores: [], corPedida: "Vermelho" }];
    s.previas = [{ arteRef: "arte-1", produtoId: "porta", produtoNome: "Porta-Garrafas", cor: "Vermelho", pedidas: 1, ultimaId: "pv-0" }];
    const roteiro = () => new ScriptedLLM([toolUse("previa_outras_cores", { cores: ["Preto"] }), endTurn("Temos em preto e azul. Qual você quer ver?")]);
    await turno(s, "me mostra em outra cor", roteiro());
    expect(cores()).toEqual([]);
    await turno(s, "a primeira que você falou", roteiro());
    expect(cores()).toEqual(["Preto"]);
  });

  it("'vou verificar a prévia' é promessa", () => {
    expect(prometePrevia("Vou verificar a prévia em preto para você.", "me mostra em preto", false)).toBe(true);
    expect(prometePrevia("Vou verificar o prazo para você.", "e a prévia?", false)).toBe(false);
  });
});

/** Fumaça de 24/12: "e tem em dourado?" respondia que não e mandava mais uma prévia, que ninguém pediu. */
describe("perguntar de uma cor que não existe não gera prévia", () => {
  const LOGO = { nome: ARQ, caminho: `data/artes/x/${ARQ}`, mime: "image/jpeg", bytes: 2048 };
  const comLogo = () => Object.assign(conversa(), { arquivosRecebidos: [LOGO], artes: [{ ref: "arte-1", arquivo: LOGO.caminho }] });
  const dourado = () => new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "porta", quantidade: 50, cor: "Dourado" }), endTurn("Esse não tem em dourado.")]);

  it("com a prévia em preto já enviada", async () => {
    const s = comLogo();
    s.previas = [{ arteRef: "arte-1", produtoId: "porta", produtoNome: "Porta-Garrafas", cor: "Preto", pedidas: 1, ultimaId: "pv-0" }];
    const r = await turno(s, "e tem em dourado?", dourado());
    expect(pedidos).toHaveLength(0);
    expect(r.response).not.toMatch(/Vou montar/);
  });

  it("sem prévia nenhuma ainda; dita uma cor que existe, ela sai", async () => {
    const s = comLogo();
    await turno(s, "e tem em dourado?", dourado());
    expect(pedidos).toHaveLength(0);
    await turno(s, "então em preto", new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "porta", quantidade: 50, cor: "Preto" }), endTurn("Temos.")]));
    expect(cores()).toEqual(["Preto"]);
  });

  it("detalhar de novo sem cor não repete a prévia que saiu em preto", async () => {
    const s = comLogo();
    s.previas = [{ arteRef: "arte-1", produtoId: "porta", produtoNome: "Porta-Garrafas", cor: "Preto", pedidas: 1, ultimaId: "pv-0" }];
    await turno(s, "me fala mais dele", new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "porta", quantidade: 50 }), endTurn("Claro.")]));
    expect(pedidos).toHaveLength(0);
  });
});
