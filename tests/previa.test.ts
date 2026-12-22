import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialState, type ArquivoRecebido, type ConversationState } from "../src/agent/state.js";
import { FRASE_PREVIA, arteParaPrevia, coresPendentes, pedidoRef, pedirPreviaNoFimDoTurno, produtosParaPrevia } from "../src/agent/previa.js";
import { setPreviaCrm, type PedidoPrevia, type PreviaCrm } from "../src/integrations/crm/previa.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";

const TEL = "5583999990000";
const LOGO: ArquivoRecebido = { nome: "logo.png", caminho: "data/artes/x/logo.png", mime: "image/png", bytes: 2048 };
const PDF: ArquivoRecebido = { nome: "logo.pdf", caminho: "data/artes/x/logo.pdf", mime: "application/pdf", bytes: 2048 };

function estado(): ConversationState {
  const s = createInitialState(TEL);
  s.canal = "whatsapp";
  s.arquivosRecebidos = [LOGO];
  s.artes = [{ ref: "arte-1", arquivo: LOGO.caminho, posicao: "peito" }];
  s.produtosDetalhados = [{ id: "prod-001", nome: "Caneca de Porcelana Personalizada", cores: [] }];
  return s;
}
type ItemFicha = { subproduto_id: string; cor: string; nome_produto: string };
const item = (i: ItemFicha) => ({ ...i, quantidade: 50, preco_unitario: 1, subtotal: 50 });
const RESUMO = { tipo: "PJ" as const, nome: "Ana", email: "ana@exemplo.com", telefone: TEL, total_estimado: 0, arte_refs: [] };
function ficha(s: ConversationState, itens: ItemFicha[]) {
  s.fichaPedido = { mensagemDoResumo: "x", resumo: { ...RESUMO, itens: itens.map(item) } };
}

function caixaEm3Cores(): ConversationState {
  const s = estado();
  s.produtosDetalhados = [];
  s.subprodutoParaProduto = { p: "prod-002", s: "prod-002", v: "prod-002" };
  ficha(s, [
    { subproduto_id: "p", cor: "Preto", nome_produto: "Caixa de Som" },
    { subproduto_id: "s", cor: "Prata", nome_produto: "Caixa de Som" },
    { subproduto_id: "v", cor: "Vermelho", nome_produto: "Caixa de Som" },
  ]);
  return s;
}

let pedidos: PedidoPrevia[] = [];
let fora = false;
const falso: PreviaCrm = {
  async pedir(p) {
    if (fora) throw new Error("CRM fora");
    pedidos.push(p);
    return { previaId: `pv-${pedidos.length}`, versao: 1, status: "PENDENTE" };
  },
  async ajustar() {
    throw new Error("não usado");
  },
};
beforeEach(() => {
  pedidos = [];
  fora = false;
  setPreviaCrm(falso);
});
afterEach(() => setPreviaCrm(null));
const log = () => new Logger("teste-previa");

describe("produtosParaPrevia", () => {
  it("ficha de 1 item com cor", () => {
    const s = estado();
    s.subprodutoParaProduto = { "sub-9": "prod-002" };
    ficha(s, [{ subproduto_id: "sub-9", cor: "Prata", nome_produto: "Squeeze" }]);
    expect(produtosParaPrevia(s)).toEqual([{ id: "prod-002", nome: "Squeeze", cor: "Prata" }]);
  });

  it("orçamento enviado de 1 item", () => {
    const s = estado();
    s.produtosDetalhados = [];
    s.subprodutoParaProduto = { "sub-9": "prod-002" };
    s.orcamentoEnviado = { ...RESUMO, enviado_em: "2026-12-02T10:00:00.000Z", itens: [item({ subproduto_id: "sub-9", cor: "Azul", nome_produto: "Squeeze" })] };
    expect(produtosParaPrevia(s)).toEqual([{ id: "prod-002", nome: "Squeeze", cor: "Azul" }]);
  });

  it("1 detalhado sem cor", () => {
    expect(produtosParaPrevia(estado())).toEqual([{ id: "prod-001", nome: "Caneca de Porcelana Personalizada" }]);
  });

  it("sem ficha, vale a escolha guardada; a cor em texto vence o id vizinho (teste ao vivo de 21/12)", () => {
    const s = estado();
    s.produtosDetalhados![0].cores = [{ subproduto_id: "sub-b", cor: "Branco" }, { subproduto_id: "sub-a", cor: "Azul" }];
    s.escolhidosSemFicha = [{ subproduto_id: "sub-a" }];
    expect(produtosParaPrevia(s)).toEqual([{ id: "prod-001", nome: "Caneca de Porcelana Personalizada", cor: "Azul" }]);
    s.escolhidosSemFicha = [{ subproduto_id: "sub-b", cor: "azul" }];
    expect(produtosParaPrevia(s)[0].cor).toBe("Azul");
  });

  it("a ficha vence a escolha guardada", () => {
    const s = estado();
    s.produtosDetalhados![0].cores = [{ subproduto_id: "sub-a", cor: "Azul" }];
    s.escolhidosSemFicha = [{ subproduto_id: "sub-a" }];
    s.subprodutoParaProduto = { "sub-b": "prod-001" };
    ficha(s, [{ subproduto_id: "sub-b", cor: "Branco", nome_produto: "Caneca" }]);
    expect(produtosParaPrevia(s)).toEqual([{ id: "prod-001", nome: "Caneca", cor: "Branco" }]);
  });

  it("2 detalhados sem orçamento dá null", () => {
    const s = estado();
    s.produtosDetalhados!.push({ id: "prod-002", nome: "Squeeze", cores: [] });
    expect(produtosParaPrevia(s)).toEqual([]);
  });

  it("ficha de 2 produtos diferentes: um de cada", () => {
    const s = estado();
    s.subprodutoParaProduto = { a: "prod-002", b: "prod-003" };
    ficha(s, [
      { subproduto_id: "a", cor: "Azul", nome_produto: "A" },
      { subproduto_id: "b", cor: "Azul", nome_produto: "B" },
    ]);
    expect(produtosParaPrevia(s)).toEqual([
      { id: "prod-002", nome: "A", cor: "Azul" },
      { id: "prod-003", nome: "B", cor: "Azul" },
    ]);
  });

  it("item com subproduto sem produto conhecido dá null", () => {
    const s = estado();
    s.produtosDetalhados = [];
    ficha(s, [{ subproduto_id: "sem-mapa", cor: "Azul", nome_produto: "X" }]);
    expect(produtosParaPrevia(s)).toEqual([]);
  });

  it("busca nova cuja lista não traz o produto da ficha: null (teste real de 03/12: prévia saiu na caneca do pedido anterior)", () => {
    const s = estado();
    s.produtosDetalhados = [];
    s.subprodutoParaProduto = { "sub-9": "prod-002" };
    ficha(s, [{ subproduto_id: "sub-9", cor: "Branco", nome_produto: "Caneca" }]);
    s.ultimasOpcoes = [
      { id: "prod-av1", nome: "Avental Brim", cores: [] },
      { id: "prod-av2", nome: "Avental Infantil", cores: [] },
    ];
    expect(produtosParaPrevia(s)).toEqual([]);
  });

  it("ficha de um produto da lista atual segue valendo", () => {
    const s = estado();
    s.subprodutoParaProduto = { "sub-9": "prod-002" };
    ficha(s, [{ subproduto_id: "sub-9", cor: "Prata", nome_produto: "Squeeze" }]);
    s.ultimasOpcoes = [{ id: "prod-002", nome: "Squeeze", cores: [] }, { id: "prod-003", nome: "Garrafa", cores: [] }];
    expect(produtosParaPrevia(s).map((p) => p.id)).toEqual(["prod-002"]);
  });

  it("mesmo produto em 3 cores: só a 1ª cor citada (teste real de 03/12)", () => {
    expect(produtosParaPrevia(caixaEm3Cores())).toEqual([{ id: "prod-002", nome: "Caixa de Som", cor: "Preto" }]);
  });

  it("cores pedidas depois entram junto com a 1ª", () => {
    const s = caixaEm3Cores();
    s.coresPedidasNaPrevia = ["Vermelho"];
    expect(produtosParaPrevia(s).map((p) => p.cor)).toEqual(["Preto", "Vermelho"]);
  });
});

describe("arteParaPrevia", () => {
  it("PNG sim", () => expect(arteParaPrevia(estado())).toMatchObject({ arteRef: "arte-1", arquivo: LOGO, posicao: "peito" }));

  it("PDF não", () => {
    const s = estado();
    s.arquivosRecebidos = [PDF];
    s.artes = [{ ref: "arte-p", arquivo: PDF.caminho }];
    expect(arteParaPrevia(s)).toBeNull();
  });

  it("arte sem arquivo recebido (CLI) não", () => {
    const s = estado();
    s.arquivosRecebidos = [];
    expect(arteParaPrevia(s)).toBeNull();
  });

  it("com duas, vale a última", () => {
    const s = estado();
    const outra = { ...LOGO, nome: "logo2.webp", caminho: "data/artes/x/logo2.webp", mime: "image/webp" };
    s.arquivosRecebidos!.push(outra);
    s.artes.push({ ref: "arte-2", arquivo: outra.caminho });
    expect(arteParaPrevia(s)?.arteRef).toBe("arte-2");
  });
});

describe("pedirPreviaNoFimDoTurno", () => {
  it("CRM devolve prévia já enviada: sem frase, e o par entra com a versão e o id dela", async () => {
    setPreviaCrm({ ...falso, pedir: async () => ({ previaId: "pv-v2", versao: 2, status: "ENVIADA" }) });
    const s = estado();
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
    expect(s.previas).toEqual([{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca de Porcelana Personalizada", pedidas: 2, ultimaId: "pv-v2" }]);
  });

  it("dispara e devolve a frase exata", async () => {
    const s = estado();
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBe(
      "Vou montar uma prévia com a sua logo no produto Caneca de Porcelana Personalizada e te mando aqui em instantes."
    );
    expect(FRASE_PREVIA("X")).toBe("Vou montar uma prévia com a sua logo no produto X e te mando aqui em instantes.");
    expect(s.previas).toEqual([{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca de Porcelana Personalizada", pedidas: 1, ultimaId: "pv-1" }]);
  });

  it("o pedido leva pedidoRef, idempotência v1, URL da foto e cor", async () => {
    const s = estado();
    s.subprodutoParaProduto = { "sub-1": "prod-001" };
    ficha(s, [{ subproduto_id: "sub-1", cor: "Branca", nome_produto: "Caneca de Porcelana Personalizada" }]);
    await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    expect(pedidos[0]).toMatchObject({
      telefone: TEL,
      pedidoRef: s.conversaId,
      idempotencia: `${s.conversaId}:arte-1:prod-001:Branca:v1`,
      arteRef: "arte-1",
      logo: LOGO,
      posicao: "peito",
      produto: { id: "prod-001", nome: "Caneca de Porcelana Personalizada", cor: "Branca", imagemUrl: "https://cdn.brindeme.com/caneca-porcelana-branca.jpg" },
    });
  });

  it("pedidoRef usa o início do pedido novo quando existe", () => {
    const s = estado();
    s.novoPedidoIniciadoEm = "2026-12-02T10:00:00.000Z";
    expect(pedidoRef(s)).toBe("2026-12-02T10:00:00.000Z");
  });

  it("mesmo par não dispara de novo; produto novo dispara", async () => {
    const s = estado();
    await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
    s.produtosDetalhados = [{ id: "prod-002", nome: "Squeeze de Alumínio Personalizado", cores: [] }];
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toContain("Squeeze");
    expect(pedidos).toHaveLength(2);
  });

  it("CRM fora: null e o par não entra no estado", async () => {
    fora = true;
    const s = estado();
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
    expect(s.previas ?? []).toEqual([]);
  });

  it("produto sem foto: null, sem chamar o CRM", async () => {
    const client = new MockBrindeMeClient();
    const produto = await client.getProduct("prod-001");
    vi.spyOn(client, "getProduct").mockResolvedValue({ ...produto, images: [] });
    expect(await pedirPreviaNoFimDoTurno(estado(), client, log())).toBeNull();
    expect(pedidos).toHaveLength(0);
  });

  it("usa a foto da cor pedida; cor sem foto própria fica com a de capa", async () => {
    const client = new MockBrindeMeClient();
    const produto = await client.getProduct("prod-001");
    const [branco, preto] = produto.subproducts;
    vi.spyOn(client, "getProduct").mockResolvedValue({ ...produto, subproducts: [{ ...branco, image_url: undefined }, { ...preto, image_url: "https://cdn.brinde.me/preto.webp" }] });
    const s = estado();
    s.produtosDetalhados![0].cores = [{ subproduto_id: preto.id, cor: "Preto" }, { subproduto_id: branco.id, cor: "Branco" }];
    s.escolhidosSemFicha = [{ subproduto_id: preto.id, cor: "Preto" }, { subproduto_id: branco.id, cor: "Branco" }];
    s.coresPedidasNaPrevia = ["Branco"];
    await pedirPreviaNoFimDoTurno(s, client, log());
    expect(pedidos.map((p) => [p.produto.cor, p.produto.imagemUrl])).toEqual([
      ["Preto", "https://cdn.brinde.me/preto.webp"],
      ["Branco", produto.images[0].url],
    ]);
  });

  it("catálogo fora: null", async () => {
    const client = new MockBrindeMeClient();
    vi.spyOn(client, "getProduct").mockRejectedValue(new Error("fora"));
    expect(await pedirPreviaNoFimDoTurno(estado(), client, log())).toBeNull();
  });

  it("modo humano: null", async () => {
    const s = estado();
    s.modo = "humano";
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
  });

  it("canal ausente (CLI): null", async () => {
    const s = estado();
    delete s.canal;
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
  });
});

describe("prévia por cor", () => {
  const PRIMEIRA =
    "Vou montar uma prévia com a sua logo no produto Caixa de Som na cor Preto e te mando aqui em instantes. Se quiser ver nas outras cores (Prata e Vermelho), é só pedir.";

  it("mesmo produto em 3 cores: só a 1ª sai, e a frase oferece as outras", async () => {
    const s = caixaEm3Cores();
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBe(PRIMEIRA);
    expect(pedidos.map((p) => p.produto.cor)).toEqual(["Preto"]);
    expect(pedidos[0].idempotencia).toBe(`${s.conversaId}:arte-1:prod-002:Preto:v1`);
    expect(s.previas?.[0]).toMatchObject({ produtoId: "prod-002", cor: "Preto" });
    expect(coresPendentes(s)).toEqual([{ id: "prod-002", nome: "Caixa de Som", cores: ["Prata", "Vermelho"] }]);
  });

  it("sem pedido do cliente, o turno seguinte não gera outra", async () => {
    const s = caixaEm3Cores();
    await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBeNull();
    expect(pedidos).toHaveLength(1);
  });

  it("o cliente pede as outras: saem só as que faltam", async () => {
    const s = caixaEm3Cores();
    await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    s.coresPedidasNaPrevia = ["Prata", "Vermelho"];
    expect(await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log())).toBe(
      "Vou montar as prévias do produto Caixa de Som nas cores Prata e Vermelho e te mando aqui em instantes."
    );
    expect(pedidos.map((p) => p.produto.cor)).toEqual(["Preto", "Prata", "Vermelho"]);
    expect(new Set(pedidos.map((p) => p.idempotencia)).size).toBe(3);
    expect(coresPendentes(s)).toEqual([]);
  });

  it("produtos diferentes: uma prévia de cada, sem teto", async () => {
    const s = estado();
    s.produtosDetalhados = [];
    s.subprodutoParaProduto = { a: "prod-001", b: "prod-002", c: "prod-003", d: "prod-004" };
    ficha(s, ["a", "b", "c", "d"].map((x) => ({ subproduto_id: x, cor: "Branco", nome_produto: `P-${x}` })));
    await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    expect(pedidos.map((p) => p.produto.id)).toEqual(["prod-001", "prod-002", "prod-003", "prod-004"]);
  });

  it("um item falha no CRM: os outros saem e a frase cita só eles", async () => {
    setPreviaCrm({
      ...falso,
      async pedir(p) {
        if (p.produto.id === "prod-001") throw new Error("CRM fora");
        pedidos.push(p);
        return { previaId: `pv-${pedidos.length}`, versao: 1, status: "PENDENTE" };
      },
    });
    const s = estado();
    s.produtosDetalhados = [];
    s.subprodutoParaProduto = { a: "prod-001", b: "prod-002" };
    ficha(s, [
      { subproduto_id: "a", cor: "Branco", nome_produto: "Caneca" },
      { subproduto_id: "b", cor: "Prata", nome_produto: "Squeeze" },
    ]);
    const frase = await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), log());
    expect(frase).toBe(FRASE_PREVIA("Squeeze"));
    expect(s.previas?.map((p) => p.produtoId)).toEqual(["prod-002"]);
  });
});

describe("iniciar_novo_pedido", () => {
  it("zera as cores pedidas na prévia", async () => {
    const s = estado();
    s.coresPedidasNaPrevia = ["Prata"];
    await iniciarNovoPedidoHandler({}, s, new MockBrindeMeClient());
    expect(s.coresPedidasNaPrevia).toBeUndefined();
  });

  it("zera a escolha guardada sem ficha", async () => {
    const s = estado();
    s.escolhidosSemFicha = [{ subproduto_id: "sub-a", cor: "Azul" }];
    await iniciarNovoPedidoHandler({}, s, new MockBrindeMeClient());
    expect(s.escolhidosSemFicha).toBeUndefined();
  });

  it("zera previas", async () => {
    const s = estado();
    s.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "C", pedidas: 1, ultimaId: "pv" }];
    await iniciarNovoPedidoHandler({}, s, new MockBrindeMeClient());
    expect(s.previas).toBeUndefined();
  });
});

describe("marcadores da prévia no histórico", () => {
  it("são uma linha entre colchetes e batem com o texto que o worker do CRM grava", async () => {
    const { MARCADOR_PREVIA, MARCADOR_PREVIA_FALHOU } = await import("../src/agent/previa.js");
    const { readFileSync } = await import("fs");
    const worker = readFileSync(new URL("../crm/src/lib/designIa/previa.ts", import.meta.url), "utf-8");
    expect(MARCADOR_PREVIA).toBe("[Prévia enviada ao cliente:");
    expect(MARCADOR_PREVIA_FALHOU).toBe("[Não foi possível gerar a prévia; o caso foi para a equipe de design]");
    expect(worker).toContain("`[Prévia enviada ao cliente: ${");
    expect(worker).toContain(`"${MARCADOR_PREVIA_FALHOU}"`);
  });
});
