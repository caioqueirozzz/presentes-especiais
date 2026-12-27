import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pedirPreviaNoFimDoTurno } from "../src/agent/previa.js";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState } from "../src/agent/state.js";
import { setPreviaCrm, type PedidoPrevia } from "../src/integrations/crm/previa.js";
import { Logger } from "../src/logging/logger.js";
import { previaOutroProdutoHandler } from "../src/tools/previaOutroProduto.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { ClienteCatalogoFalso, produto, sub } from "./helpers/produtos.js";

/** Reunião de 22/12: pedir a prévia de outro guarda-chuva transferia para o atendente. */
const LOGO = { nome: "logo.png", caminho: "data/artes/x/logo.png", mime: "image/png", bytes: 2048 };
const FAIXA: [number, number, number][] = [[1, 999, 30]];
const client = new ClienteCatalogoFalso([
  produto({ id: "gc-1", nome: "Guarda-chuva 1", subprodutos: [sub("1p", "Preto", 500, FAIXA)] }),
  produto({ id: "gc-2", nome: "Guarda-chuva 2", subprodutos: [sub("2p", "Preto", 500, FAIXA), sub("2a", "Azul escuro", 500, FAIXA), sub("2v", "Verde", 0, FAIXA)] }),
  produto({ id: "garrafa", nome: "Garrafa", subprodutos: [sub("gi", "Inox", 500, FAIXA)] }),
]);

let pedidos: PedidoPrevia[] = [];
let crmFora = false;
beforeEach(() => {
  pedidos = [];
  crmFora = false;
  setPreviaCrm({
    async pedir(p) {
      if (crmFora) throw new Error("fora");
      pedidos.push(p);
      return { previaId: `pv-${pedidos.length}`, versao: 1, status: "PENDENTE" };
    },
    async ajustar() {
      return {};
    },
  });
});
afterEach(() => setPreviaCrm(null));

const fim = (s: ConversationState) => pedirPreviaNoFimDoTurno(s, client, new Logger("t"));

/** O cliente escolheu o guarda-chuva 1 preto e já recebeu a prévia dele. */
async function comPrevia(): Promise<ConversationState> {
  const s = createInitialState("5583999990000");
  s.canal = "whatsapp";
  s.arquivosRecebidos = [LOGO];
  s.artes = [{ ref: "arte-1", arquivo: LOGO.caminho }];
  s.subprodutoParaProduto = { "1p": "gc-1", "2p": "gc-2", gi: "garrafa" };
  s.fichaPedido = {
    mensagemDoResumo: "x",
    resumo: { tipo: "PF", nome: "Ana", email: "", telefone: s.telefone, total_estimado: 0, arte_refs: [], itens: [{ subproduto_id: "1p", cor: "Preto", nome_produto: "Guarda-chuva 1", quantidade: 50, preco_unitario: 30, subtotal: 1500 }] },
  };
  await fim(s);
  return s;
}

describe("previa_outro_produto", () => {
  it("gera a prévia no outro produto, na cor da anterior, sem mexer no pedido", async () => {
    const s = await comPrevia();
    expect(await previaOutroProdutoHandler({ produto_id: "gc-2" }, s, client)).toEqual({ status: "previas_pedidas", produto: "Guarda-chuva 2", cor: "Preto" });
    expect(await fim(s)).toBe(
      "Vou montar uma prévia com a sua logo no produto Guarda-chuva 2 na cor Preto e te mando aqui em instantes. É só uma prévia, o pedido continua igual: se quiser trocar ou incluir este produto, me avise."
    );
    expect(pedidos.map((p) => p.produto.id)).toEqual(["gc-1", "gc-2"]);
    expect(s.fichaPedido!.resumo.itens.map((i) => i.subproduto_id)).toEqual(["1p"]);
  });

  it("produto que não tem a cor anterior: sai sem cor, pela foto do produto", async () => {
    const s = await comPrevia();
    await previaOutroProdutoHandler({ produto_id: "garrafa" }, s, client);
    expect(await fim(s)).toMatch(/no produto Garrafa e te mando aqui/);
    expect(pedidos[1].produto).not.toHaveProperty("cor");
  });

  it("cor citada: 'azul' vale Azul escuro; sem estoque ou inexistente, nada é pedido", async () => {
    const s = await comPrevia();
    expect(await previaOutroProdutoHandler({ produto_id: "gc-2", cor: "azul" }, s, client)).toMatchObject({ status: "previas_pedidas", cor: "Azul escuro" });
    for (const cor of ["verde", "rosa"]) {
      expect(await previaOutroProdutoHandler({ produto_id: "gc-2", cor }, s, client)).toMatchObject({ status: "cor_indisponivel", cores_do_produto: ["Preto", "Azul escuro"] });
    }
  });

  it("não repete a que já saiu, e id que a Lia não mostrou é recusado", async () => {
    const s = await comPrevia();
    expect((await previaOutroProdutoHandler({ produto_id: "gc-1" }, s, client)).status).toBe("ja_enviada");
    expect((await previaOutroProdutoHandler({ produto_id: "inventado" }, s, client)).status).toBe("produto_desconhecido");
    expect(s.produtosExtrasNaPrevia).toBeUndefined();
  });

  it("vale uma vez: a logo nova refaz só a prévia do pedido", async () => {
    const s = await comPrevia();
    await previaOutroProdutoHandler({ produto_id: "gc-2" }, s, client);
    await fim(s);
    const nova = { ...LOGO, nome: "nova.png", caminho: "data/artes/x/nova.png" };
    s.arquivosRecebidos!.push(nova);
    s.artes.push({ ref: "arte-2", arquivo: nova.caminho });
    await fim(s);
    expect(pedidos.map((p) => p.produto.id)).toEqual(["gc-1", "gc-2", "gc-1"]);
  });
});

describe("no turno", () => {
  const turno = async (s: ConversationState, llm: ScriptedLLM) => runTurn("me mostra a prévia no segundo", s, llm, client, new Logger(s.conversaId));
  const roteiro = () => new ScriptedLLM([toolUse("previa_outro_produto", { produto_id: "gc-2" }), endTurn("A prévia foi enviada!")]);

  it("o cliente lê só a frase da prévia que vai sair, sem transferir", async () => {
    const r = await turno(await comPrevia(), roteiro());
    expect(r.response).toMatch(/^Vou montar uma prévia com a sua logo no produto Guarda-chuva 2/);
    expect(r.transferred).toBe(false);
    expect(pedidos).toHaveLength(2);
  });

  it("CRM fora ou limite do dia: não promete prévia que não vem", async () => {
    const s = await comPrevia();
    crmFora = true;
    expect((await turno(s, roteiro())).response).toMatch(/^Não consegui montar essa prévia agora/);
  });

  it("sem logo recebida, a ferramenta não aparece", async () => {
    const s = createInitialState("5583999990000");
    s.canal = "whatsapp";
    const llm = new ScriptedLLM([endTurn("Oi!")]);
    await turno(s, llm);
    expect(llm.ferramentas[0]).not.toContain("previa_outro_produto");
  });
});

/** Fumaça de 24/12: visto o guarda-chuva e depois a garrafa, "vou ficar com o guarda-chuva mesmo" estimou outro guarda-chuva. */
describe("o produto da prévia continua conhecido depois de outra busca", () => {
  async function vistoEDepoisGarrafa(): Promise<ConversationState> {
    const s = createInitialState("5583999990000");
    s.canal = "whatsapp";
    s.cliente = { ...s.cliente, nome: "Ana", tipo: "PF" };
    s.arquivosRecebidos = [LOGO];
    s.artes = [{ ref: "arte-1", arquivo: LOGO.caminho }];
    s.produtosMostrados = ["gc-1", "gc-2"];
    s.produtosDiscutidos = ["gc-1", "gc-2"];
    s.nomesProdutos = { "gc-1": "Guarda-chuva 1", "gc-2": "Guarda-chuva 2" };
    await previaOutroProdutoHandler({ produto_id: "gc-2", cor: "Preto" }, s, client);
    await fim(s);
    s.ultimasOpcoes = [{ id: "garrafa", nome: "Garrafa", cores: [{ subproduto_id: "gi", cor: "Inox" }] }];
    return s;
  }
  const estimar = (id: string) => toolUse("preparar_orcamento", { tipo: "PF", nome: "Ana", itens: [{ subproduto_id: id, cor: "Preto", quantidade: 50 }] });
  const detalhar = (id: string) => toolUse("detalhar_produto", { produto_id: id, quantidade: 50, cor: "Preto" });
  const fechar = (s: ConversationState, llm: ScriptedLLM) => runTurn("vou ficar com o guarda-chuva mesmo, os 50", s, llm, client, new Logger(s.conversaId));

  it("a cor da prévia pode ir direto ao orçamento, e o modelo lê nome e código dela", async () => {
    const s = await vistoEDepoisGarrafa();
    const llm = new ScriptedLLM([estimar("2p"), endTurn("Segue a estimativa.")]);
    await fechar(s, llm);
    expect(s.fichaPedido?.resumo.itens.map((i) => i.nome_produto)).toEqual(["Guarda-chuva 2"]);
    expect(llm.sistemas[0]).toMatch(/"previas_ja_pedidas": \[\s*\{\s*"produto_id": "gc-2",\s*"nome": "Guarda-chuva 2",\s*"cor": "Preto",\s*"subproduto_id": "2p"/);
    expect(llm.sistemas[0]).toMatch(/"id": "gc-1",\s*"nome": "Guarda-chuva 1"/);
  });

  it("estimar um que não é o da prévia é barrado uma vez, com os da prévia na mão", async () => {
    const s = await vistoEDepoisGarrafa();
    await fechar(s, new ScriptedLLM([detalhar("gc-1"), estimar("1p"), estimar("2p"), endTurn("Segue a estimativa.")]));
    expect(s.fichaPedido?.resumo.itens.map((i) => i.nome_produto)).toEqual(["Guarda-chuva 2"]);
  });

  it("se é mesmo o outro que ele quer, a segunda chamada passa", async () => {
    const s = await vistoEDepoisGarrafa();
    await fechar(s, new ScriptedLLM([detalhar("gc-1"), estimar("1p"), estimar("1p"), endTurn("Segue a estimativa.")]));
    expect(s.fichaPedido?.resumo.itens.map((i) => i.nome_produto)).toEqual(["Guarda-chuva 1"]);
  });
});
