import { describe, it, expect, beforeEach } from "vitest";
import {
  buscarProdutosHandler,
  setProductIndexStore,
  setOccasionTagStore,
  OBSERVACAO_PRECOS,
} from "../src/tools/buscarProdutos.js";
import { MemoryProductIndexStore, sincronizarCatalogo } from "../src/catalogo/indice.js";
import { MemoryOccasionTagStore } from "../src/catalogo/ocasioes.js";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { ApiError, isFalhaApi, exigeTransferenciaImediata } from "../src/integrations/brindeme/errors.js";
import { ClienteCatalogoFalso, produto, sub } from "./helpers/produtos.js";
import { formatarAvisoTransferencia, resumoDoEstado } from "../src/api/resumoAtendente.js";

const catalogo = () => [
  produto({
    id: "caneca",
    nome: "Caneca de Porcelana",
    min: 25,
    destaque: true,
    etiquetas: ["natal"],
    subprodutos: [
      sub("c-bco", "Branco", 300, [[25, 99, 18.9], [100, 499, 15.4]]),
      sub("c-pto", "Preto", 200, [[25, 99, 19.9], [100, 499, 16.4]]),
    ],
  }),
  produto({ id: "squeeze", nome: "Squeeze de Alumínio", min: 50, subprodutos: [sub("s-az", "Azul", 150, [[50, 999, 12]])] }),
];

type Saida = Record<string, any>;

describe("buscar_produtos (ferramenta)", () => {
  let client: ClienteCatalogoFalso;
  let state: ReturnType<typeof createInitialState>;

  beforeEach(async () => {
    client = new ClienteCatalogoFalso(catalogo());
    const index = new MemoryProductIndexStore();
    await sincronizarCatalogo(client, index);
    setProductIndexStore(index);
    setOccasionTagStore(new MemoryOccasionTagStore());
    state = createInitialState("5583999990000");
  });

  const buscar = (input: Parameters<typeof buscarProdutosHandler>[0]) =>
    buscarProdutosHandler(input, state, client) as Promise<Saida>;

  it("busca depois do orçamento enviado à equipe abre o pedido novo: a prévia não sai no produto antigo (SP-23 de 03/12)", async () => {
    state.orcamentoEnviado = { tipo: "PF", nome: "Ana", itens: [], total_estimado: 100 } as never;
    state.artes = [{ ref: "arte-velha", arquivo: "data/artes/x/velha.jpg" }] as never;
    addMessage(state, "user", "30 squeezes e 50 canecas pra 20/12");
    await buscar({ consulta: "caneca", quantidade: 50 });
    expect(state.orcamentoEnviado).toBeUndefined();
    expect(state.artes).toEqual([]);
    expect(state.ciclo).toBe(1);
    expect(state.necessidade.quantidade).toBe(50);
  });

  it("com quantidade: preço da faixa, total estimado e cores", async () => {
    const r = await buscar({ consulta: "caneca", quantidade: 100 });
    expect(r.resultado).toBe("produtos_encontrados");
    expect(r.quantidade_considerada).toBe(100);
    expect(r.observacao_precos).toBe(OBSERVACAO_PRECOS);
    expect(r.aviso).toBeUndefined();
    expect(r.produtos[0]).toMatchObject({
      id: "caneca",
      nome: "Caneca de Porcelana",
      preco_unitario_na_quantidade: 15.4,
      total_estimado: 1540,
      min_quantity: 25,
      cores_disponiveis: ["Branco", "Preto"],
      subprodutos: [
        { subproduto_id: "c-bco", cor: "Branco" },
        { subproduto_id: "c-pto", cor: "Preto" },
      ],
    });
  });

  it("produto sem cor (color vazio na API) não devolve cor vazia", async () => {
    client = new ClienteCatalogoFalso([
      produto({ id: "porta-talher", nome: "Porta Talher", min: 20, subprodutos: [sub("pt-1", "", 500, [[20, 999, 6.52]])] }),
    ]);
    const index = new MemoryProductIndexStore();
    await sincronizarCatalogo(client, index);
    setProductIndexStore(index);

    const r = await buscar({ consulta: "porta talher", quantidade: 100 });
    expect(r.produtos[0].cores_disponiveis).toEqual([]);
    expect(r.produtos[0].subprodutos).toEqual([{ subproduto_id: "pt-1" }]);
  });

  it("sem quantidade: preço do pedido mínimo, nenhum total, e manda perguntar (eval 17)", async () => {
    const r = await buscar({ consulta: "caneca" });
    expect(r.aviso).toMatch(/pergunte quantas unidades/i);
    expect(r.produtos[0]).toMatchObject({ nome: "Caneca de Porcelana", min_quantity: 25 });
    // Spec §4.4: o preço do pedido mínimo passa a ir. Sem nenhum preço, o modelo
    // preenchia o vazio com valor inventado ou "a confirmar" (dogfooding de 09/11).
    expect(r.produtos[0].preco_unitario_no_pedido_minimo).toBe(18.9);
    // O total continua fora: o cliente ainda não disse quantas unidades quer.
    expect(JSON.stringify(r.produtos)).not.toMatch(/total_estimado|preco_unitario_na_quantidade/);
  });

  it("não expõe estoque nem dado interno ao modelo; o id da cor só aparece em subprodutos", async () => {
    const r = await buscar({ consulta: "caneca", quantidade: 100 });
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/estoque|"stock"|cost/);
    const { subprodutos: _ids, ...resto } = r.produtos[0];
    expect(JSON.stringify(resto)).not.toMatch(/c-bco|c-pto/);
  });

  it("orcamento_total sem quantidade é dado faltando, não busca vazia", async () => {
    const r = await buscar({ consulta: "caneca", orcamento_total: 500 });
    expect(r).toMatchObject({ resultado: "faltam_dados", faltando: ["quantidade"] });
  });

  it("orcamento_total com quantidade vira teto por unidade", async () => {
    expect((await buscar({ consulta: "caneca", quantidade: 100, orcamento_total: 1500 })).resultado).toBe(
      "nenhum_produto_encontrado"
    );
    expect((await buscar({ consulta: "caneca", quantidade: 100, orcamento_total: 1600 })).resultado).toBe(
      "produtos_encontrados"
    );
  });

  it("indica a ocasião só quando o produto está etiquetado com ela", async () => {
    const r = await buscar({ consulta: "brinde", quantidade: 100, ocasiao: "natal" });
    expect(r.ocasioes_consideradas).toEqual(["Natal"]);
    expect(r.produtos.map((p: Saida) => p.id)).toEqual(["caneca"]); // squeeze não é de natal e "brinde" é genérico
    expect(r.produtos[0].indicado_para_a_ocasiao).toBe(true);
  });

  it("sem ocasião no pedido, o campo não aparece (o modelo não tem o que afirmar)", async () => {
    const r = await buscar({ consulta: "caneca", quantidade: 100 });
    expect(r.produtos[0]).not.toHaveProperty("indicado_para_a_ocasiao");
  });

  it("guarda o mapa subproduto → produto para preparar_orcamento, inclusive cores não ofertadas", async () => {
    await buscar({ consulta: "caneca", quantidade: 250 }); // preto (200) não cobre; branco sim
    expect(state.subprodutoParaProduto["c-bco"]).toBe("caneca");
    expect(state.subprodutoParaProduto["c-pto"]).toBe("caneca");
    expect(state.produtosDiscutidos).toContain("caneca");
  });

  it("guarda as opções apresentadas, na ordem, e a busca seguinte as substitui ('a primeira opção')", async () => {
    const r = await buscar({ consulta: "caneca", quantidade: 100 });
    expect(state.ultimasOpcoes?.map(({ id, nome }) => ({ id, nome }))).toEqual(r.produtos.map((p: Saida) => ({ id: p.id, nome: p.nome })));

    await buscar({ consulta: "squeeze", quantidade: 100 });
    expect(state.ultimasOpcoes?.map(({ id, nome }) => ({ id, nome }))).toEqual([{ id: "squeeze", nome: "Squeeze de Alumínio" }]);
    expect(state.produtosDiscutidos).toEqual(expect.arrayContaining(["caneca", "squeeze"]));
  });

  it("[#28] as opções guardadas levam o subproduto_id de cada cor para o turno seguinte", async () => {
    const r = await buscar({ consulta: "caneca", quantidade: 100 });
    expect(state.ultimasOpcoes?.[0].cores).toEqual(
      r.produtos[0].subprodutos.map((s: { subproduto_id: string; cor?: string }) => ({ subproduto_id: s.subproduto_id, cor: s.cor ?? "" }))
    );
    expect(state.ultimasOpcoes?.[0].cores?.length).toBeGreaterThan(0);
  });

  it("[#26] produto de uma busca anterior sai pelo nome na ficha, não pelo id", async () => {
    await buscar({ consulta: "caneca", quantidade: 100 });
    await buscar({ consulta: "squeeze", quantidade: 100 });
    const texto = formatarAvisoTransferencia(state.telefone, resumoDoEstado(state, "desconto"));
    expect(texto).toContain("Produtos: Caneca de Porcelana, Squeeze de Alumínio");
  });

  it("guarda a necessidade do cliente no estado", async () => {
    await buscar({ consulta: "caneca", quantidade: 100, preco_max_unitario: 20, orcamento_total: 2000, ocasiao: "natal" });
    expect(state.necessidade).toMatchObject({
      quantidade: 100,
      precoMaxUnitario: 20,
      orcamentoTotal: 2000,
      ocasiao: "natal",
    });
  });

  describe("sem resultado", () => {
    it("explica o que não fechou e traz ajuste verificável", async () => {
      const r = await buscar({ consulta: "squeeze", quantidade: 20 });
      expect(r.resultado).toBe("nenhum_produto_encontrado");
      expect(r.motivo).toBe("regras_nao_fecham");
      expect(r.razao).toMatch(/pedido mínimo/);
      expect(r.ajustes_sugeridos).toEqual([
        { tipo: "aumentar_quantidade", produto_id: "squeeze", nome: "Squeeze de Alumínio", quantidade: 50, preco_unitario: 12, total_estimado: 600, cor: "Azul", subproduto_id: "s-az" },
      ]);
      expect(r.instrucao_ao_agente).toMatch(/Não cite produto/);
    });

    it("camisa sem faixa para a quantidade: manda dizer que não temos o modelo pedido e que a equipe confirma o valor (camisa polo de 03/12)", async () => {
      client = new ClienteCatalogoFalso([
        produto({ id: "dray", nome: "Camisa Dray Fit", min: 10, subprodutos: [sub("dray-bc", "Branca", 500, [[10, 30, 42.41]])] }),
      ]);
      const index = new MemoryProductIndexStore();
      await sincronizarCatalogo(client, index);
      setProductIndexStore(index);

      const r = await buscar({ consulta: "camisa", quantidade: 40 });
      expect(r.ajustes_sugeridos[0]).toMatchObject({ tipo: "valor_com_equipe", produto_id: "dray" });
      expect(r.instrucao_ao_agente).toContain("não temos esse modelo");
      expect(r.instrucao_ao_agente).toContain("a equipe confirma");
      expect(state.ultimasOpcoes?.map((o) => o.id)).toEqual(["dray"]);
    });

    it("sem correspondência no catálogo", async () => {
      const r = await buscar({ consulta: "carro elétrico", quantidade: 5 });
      expect(r).toMatchObject({ resultado: "nenhum_produto_encontrado", motivo: "sem_correspondencia", ajustes_sugeridos: [] });
      expect(r.razao).toContain("carro elétrico");
    });
  });

  describe("falhas de infraestrutura", () => {
    it("API fora na conferência: devolve falha de API (que o runTurn conta), não 'nenhum produto'", async () => {
      client.falhaNoDetalhe.set("caneca", new ApiError(500, {}));
      const r = await buscar({ consulta: "caneca", quantidade: 100 });
      expect(isFalhaApi(r)).toBe(true);
      expect(r.erro.erro).toBe("instabilidade");
    });

    it("401 na conferência exige transferência imediata", async () => {
      client.falhaNoDetalhe.set("caneca", new ApiError(401, {}));
      const r = await buscar({ consulta: "caneca", quantidade: 100 });
      expect(exigeTransferenciaImediata(r)).toBe(true);
    });

    it("índice vazio: falha de sistema com a instrução de como resolver, transferindo", async () => {
      setProductIndexStore(new MemoryProductIndexStore());
      const r = await buscar({ consulta: "caneca" });
      expect(isFalhaApi(r)).toBe(true);
      expect(r.erro).toMatchObject({ erro: "indice_indisponivel", transferir_imediato: true, alerta: true });
      expect(r.erro.detalhes).toMatch(/sync:catalogo/);
    });
  });
  describe("quantidade que o cliente não disse (SP-16 de 01/12)", () => {
    it("número fora da mensagem do cliente: busca sem quantidade e manda perguntar", async () => {
      addMessage(state, "user", "só squeezes pra 15/12");
      const r = await buscar({ consulta: "squeeze", quantidade: 10 });
      expect(r.quantidade_ignorada).toBe(10);
      expect(r.instrucao_quantidade).toMatch(/pergunte/i);
      expect(state.necessidade.quantidade).toBeUndefined();
    });

    it("o dia da data não vale como quantidade", async () => {
      addMessage(state, "user", "só squeezes pra 15/12");
      expect((await buscar({ consulta: "squeeze", quantidade: 15 })).quantidade_ignorada).toBe(15);
    });

    it("número que o cliente escreveu vale, também com ponto de milhar", async () => {
      addMessage(state, "user", "quero 1.000 canecas pra 20/12");
      const r = await buscar({ consulta: "caneca", quantidade: 1000 });
      expect(r.quantidade_ignorada).toBeUndefined();
      expect(state.necessidade.quantidade).toBe(1000);
    });

    it("quantidade de um turno anterior do pedido vale", async () => {
      addMessage(state, "user", "100 canecas");
      addMessage(state, "assistant", "Separei estas opções.");
      addMessage(state, "user", "tem de outra cor?");
      expect((await buscar({ consulta: "caneca", quantidade: 100 })).quantidade_ignorada).toBeUndefined();
    });

    it("a quantidade de um pedido anterior não vale no pedido novo (SP-30 de 03/12: 'umas canecas' virou 50)", async () => {
      state.pedidosAnteriores = [{ encerrado_em: "2026-12-03T05:00:00.000Z", quantidade: 50, produtos: ["Caneca"] }];
      addMessage(state, "user", "quero umas canecas com minha logo");
      expect((await buscar({ consulta: "caneca", quantidade: 50 })).quantidade_ignorada).toBe(50);
    });

    it("sem mensagem do cliente no estado (chamada direta): não confere", async () => {
      expect((await buscar({ consulta: "caneca", quantidade: 100 })).quantidade_ignorada).toBeUndefined();
    });
  });
});
