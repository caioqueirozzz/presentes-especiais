import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addMessage, createInitialState, type ConversationState } from "../src/agent/state.js";
import { MemoryProductIndexStore, sincronizarCatalogo } from "../src/catalogo/indice.js";
import { MemoryOccasionTagStore } from "../src/catalogo/ocasioes.js";
import { MotorSemantico } from "../src/catalogo/semantica.js";
import { canonizarTipo, MemoryTipoStore } from "../src/catalogo/tipos.js";
import { MemoryVectorStore } from "../src/catalogo/vetores.js";
import { buscarProdutosHandler, setMotorSemantico, setOccasionTagStore, setProductIndexStore } from "../src/tools/buscarProdutos.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { ClienteCatalogoFalso, produto, sub } from "./helpers/produtos.js";

/*
 * Conversa real de 04/12: os bonés estavam sem estoque, a Lia ofereceu "outras opções", o cliente aceitou e ela repetiu
 * a busca do boné, depois buscou o tipo "brinde" e disse que a loja não trabalha com brinde.
 */
type Saida = Record<string, any>;

describe("buscar_produtos: outras opções depois da falta de estoque", () => {
  let client: ClienteCatalogoFalso;
  let state: ConversationState;

  beforeEach(async () => {
    client = new ClienteCatalogoFalso([
      produto({ id: "bone", nome: "Boné Trucker", min: 10, subprodutos: [sub("b-az", "Azul", 0, [[10, 999, 20]])] }),
      produto({ id: "caneca", nome: "Caneca de Porcelana", min: 10, subprodutos: [sub("c-bco", "Branco", 300, [[10, 999, 15]])] }),
      produto({ id: "caderno", nome: "Caderno de Anotações", min: 10, subprodutos: [sub("d-pto", "Preto", 40, [[10, 999, 9]])] }),
    ]);
    const index = new MemoryProductIndexStore();
    await sincronizarCatalogo(client, index);
    setProductIndexStore(index);
    setOccasionTagStore(new MemoryOccasionTagStore());
    setMotorSemantico(null);
    state = createInitialState("5583999990000");
  });
  afterEach(() => {
    setMotorSemantico(null);
    setProductIndexStore(null);
    setOccasionTagStore(null);
  });

  const buscar = (input: Parameters<typeof buscarProdutosHandler>[0]) => buscarProdutosHandler(input, state, client) as Promise<Saida>;
  const ids = (r: Saida) => (r.produtos ?? []).map((p: { id: string }) => p.id);

  /** Cada produto num eixo próprio; texto que não é nome de tipo ("brindes") não lembra nenhum deles (cosseno 0). */
  async function ligarMotor(): Promise<void> {
    const eixo = (i: number) => Array.from({ length: 4 }, (_, k) => (k === i ? 1 : 0));
    const eixos: Record<string, number[]> = { bone: eixo(0), caneca: eixo(1), caderno: eixo(2) };
    const nomes = Object.keys(eixos);
    const partes = { modelo: "teste", dimensao: 4, gerado_em: "", ids: nomes, origem: {}, matriz: Float32Array.from(nomes.flatMap((n) => eixos[n])) };
    const vetoresProduto = new MemoryVectorStore();
    const vetoresTipo = new MemoryVectorStore();
    await vetoresProduto.salvar(partes);
    await vetoresTipo.salvar(partes);
    const tipos = new MemoryTipoStore();
    await tipos.salvar({ ...(await tipos.carregar()), produtos: Object.fromEntries(nomes.map((n) => [n, { tipo: n, hash: "" }])) } as never);
    const embeddings = { embeddings: { create: async (b: { input: string[] }) => ({ data: b.input.map((t) => ({ embedding: eixos[canonizarTipo(t)] ?? eixo(3) })) }) } };
    setMotorSemantico(new MotorSemantico({ vetoresProduto, vetoresTipo, tipos, embeddings, modelo: "teste" }));
  }

  it.each(["brinde", "Brindes", "presente", "produtos"])("(a) tipo_produto genérico (%s) não filtra", async (tipo) => {
    await ligarMotor();
    const r = await buscar({ consulta: "caneca", tipo_produto: tipo, quantidade: 20 });
    expect(r.resultado).toBe("produtos_encontrados");
    expect(ids(r)).toEqual(["caneca"]);
  });

  it("(b) a mesma busca com o mesmo tipo é recusada, com a instrução de buscar sem o tipo", async () => {
    expect((await buscar({ consulta: "boné", tipo_produto: "boné" })).motivo).toBe("regras_nao_fecham");
    const r = await buscar({ consulta: "boné trucker", tipo_produto: "Bonés" });
    expect(r.resultado).toBe("busca_repetida");
    expect(r.instrucao_ao_agente).toMatch(/sem tipo_produto/);
  });

  it("(b) repetir só a consulta, sem o tipo, também é recusado", async () => {
    await buscar({ consulta: "boné", tipo_produto: "boné" });
    expect((await buscar({ consulta: "bonés" })).resultado).toBe("busca_repetida");
  });

  it("(b) outra quantidade, outro tipo e pedido novo não são repetição", async () => {
    await buscar({ consulta: "caderno", tipo_produto: "caderno", quantidade: 100 });
    expect(ids(await buscar({ consulta: "caderno", tipo_produto: "caderno", quantidade: 40 }))).toEqual(["caderno"]);

    await buscar({ consulta: "boné", tipo_produto: "boné" });
    expect(ids(await buscar({ consulta: "caneca", tipo_produto: "caneca" }))).toEqual(["caneca"]);

    await buscar({ consulta: "boné", tipo_produto: "boné" });
    await iniciarNovoPedidoHandler({}, state, client);
    expect((await buscar({ consulta: "boné", tipo_produto: "boné" })).resultado).not.toBe("busca_repetida");
  });

  it("(b) depois de 1 h o estoque pode ter mudado: busca de novo", async () => {
    await buscar({ consulta: "boné", tipo_produto: "boné" });
    state.buscaSemEstoque!.em = new Date(Date.now() - 61 * 60_000).toISOString();
    expect((await buscar({ consulta: "boné", tipo_produto: "boné" })).resultado).toBe("nenhum_produto_encontrado");
  });

  it("aceitou outras opções: a busca ampla traz produtos, mesmo com o motor semântico ligado", async () => {
    await ligarMotor();
    expect((await buscar({ consulta: "boné", tipo_produto: "boné" })).motivo).toBe("regras_nao_fecham");
    const r = await buscar({ consulta: "brindes", tipo_produto: "brinde" });
    expect(r.resultado).toBe("produtos_encontrados");
    expect(ids(r).sort()).toEqual(["caderno", "caneca"]);
  });

  it("(c) sem quantidade do cliente, nada fala em 'essa quantidade'", async () => {
    const r = await buscar({ consulta: "boné", tipo_produto: "boné" });
    expect(`${r.razao} ${r.instrucao_ao_agente}`).not.toMatch(/essa quantidade/i);
  });

  it("(c) com quantidade, fala", async () => {
    addMessage(state, "user", "preciso de 100 cadernos");
    const r = await buscar({ consulta: "caderno", tipo_produto: "caderno", quantidade: 100 });
    expect(r.instrucao_ao_agente).toMatch(/para essa quantidade/);
  });
});
