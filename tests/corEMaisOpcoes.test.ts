import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { addMessage, createInitialState, type ConversationState } from "../src/agent/state.js";
import { corCasa, corDaConsulta } from "../src/catalogo/cores.js";
import { MemoryProductIndexStore, sincronizarCatalogo } from "../src/catalogo/indice.js";
import { MemoryOccasionTagStore } from "../src/catalogo/ocasioes.js";
import { MotorSemantico } from "../src/catalogo/semantica.js";
import { linkDaCategoria } from "../src/catalogo/site.js";
import { MemoryTipoStore } from "../src/catalogo/tipos.js";
import { MemoryVectorStore, normalizar } from "../src/catalogo/vetores.js";
import { buscarProdutosHandler, setMotorSemantico, setOccasionTagStore, setProductIndexStore } from "../src/tools/buscarProdutos.js";
import { textoDosCartoes, type ApresentacaoDaBusca, type Cartao } from "../src/tools/cartao.js";
import { detalharProdutoHandler } from "../src/tools/detalharProduto.js";
import { iniciarNovoPedidoHandler } from "../src/tools/iniciarNovoPedido.js";
import { Logger } from "../src/logging/logger.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";
import { ClienteCatalogoFalso, produto, sub } from "./helpers/produtos.js";

/** Reunião de 22/12: cor pedida, total encontrado, "não gostei" e link da categoria. */
const FAIXA: [number, number, number][] = [[1, 99999, 30]];
const vetor = (texto: string) => (/guarda/i.test(texto) ? [1, 0] : [0, 1]);

function catalogo() {
  const pretos = [1, 2, 3, 4, 5].map((i) =>
    produto({
      id: `gc-${i}`,
      nome: `Guarda-chuva modelo ${i}`,
      categoria: "Guarda-chuvas",
      subprodutos: [
        { ...sub(`gc-${i}-preto`, "Preto", 500, FAIXA), image_url: `https://cdn.teste/preto-${i}.jpg` },
        { ...sub(`gc-${i}-azul`, "Azul escuro", 500, FAIXA), image_url: `https://cdn.teste/azul-${i}.jpg` },
      ],
    })
  );
  return [
    ...pretos,
    produto({ id: "gc-verde", nome: "Guarda-chuva infantil", categoria: "Guarda-chuvas", subprodutos: [sub("gc-verde-v", "Verde", 10, FAIXA)] }),
    produto({ id: "caneca", nome: "Caneca", categoria: "Canecas" }),
  ];
}

type Saida = { resultado: string; cartoes?: Cartao[]; apresentacao?: ApresentacaoDaBusca; produtos?: { nome: string; outras_cores?: string[] }[]; instrucao_ao_agente?: string; link_do_site?: string };
let client: ClienteCatalogoFalso;
let state: ConversationState;

beforeEach(async () => {
  client = new ClienteCatalogoFalso(catalogo());
  state = createInitialState("5583999990000");
  const store = new MemoryProductIndexStore();
  await sincronizarCatalogo(client, store);
  setProductIndexStore(store);
  setOccasionTagStore(new MemoryOccasionTagStore());
  const { produtos } = await store.carregar();
  const guardar = async (textos: [string, string][]) => {
    const v = new MemoryVectorStore();
    const matriz = new Float32Array(textos.length * 2);
    textos.forEach(([, t], i) => matriz.set(normalizar(vetor(t)), i * 2));
    await v.salvar({ modelo: "falso", dimensao: 2, gerado_em: "", ids: textos.map(([id]) => id), origem: {}, matriz });
    return v;
  };
  setMotorSemantico(
    new MotorSemantico({
      vetoresProduto: await guardar(produtos.map((p) => [p.id, p.nome])),
      vetoresTipo: await guardar([["guarda-chuva", "guarda-chuva"], ["caneca", "caneca"]]),
      tipos: new MemoryTipoStore({ versao: 1, produtos: Object.fromEntries(produtos.map((p) => [p.id, { tipo: p.id === "caneca" ? "caneca" : "guarda-chuva", atualizado_em: "" }])) }),
      embeddings: { embeddings: { create: async (b: { input: string[] }) => ({ data: b.input.map((t) => ({ embedding: vetor(t) })) }) } } as never,
      modelo: "falso",
      piso: 0.6,
    })
  );
});
afterEach(() => {
  setMotorSemantico(null);
  setProductIndexStore(null);
  setOccasionTagStore(null);
});

const buscar = async (input: Record<string, unknown> = {}) =>
  (await buscarProdutosHandler({ consulta: "guarda-chuva", tipo_produto: "guarda-chuva", quantidade: 100, ...input } as never, state, client)) as Saida;
const texto = (r: Saida) => textoDosCartoes(r.cartoes!.length, undefined, undefined, r.apresentacao);
const nomes = (r: Saida) => r.produtos!.map((p) => p.nome);

describe("cor pedida", () => {
  it("guarda-chuva preto: só pretos, com a foto da cor, o total, quantas mostra e o link da categoria", async () => {
    const r = await buscar({ cor: "preto" });
    expect(r.cartoes).toHaveLength(3);
    for (const c of r.cartoes!) {
      expect(c.legenda).toContain("Cores: Preto\n");
      expect(c.imagem_url).toContain("/preto-");
    }
    expect(texto(r)).toBe(
      "Temos 5 opções de guarda-chuva na cor preta para 100 unidades. Separei 3 para te mostrar. Qual te agrada? Se não gostar, é só me dizer que mostro outras.\n\n" +
        "Você também pode ver a categoria Guarda-chuvas no nosso site: https://presentesespeciais.com.br/brindes/guarda-chuvas"
    );
  });

  it("a cor só na consulta também filtra, e as outras cores do modelo continuam escolhíveis", async () => {
    const r = await buscar({ consulta: "guarda-chuva preto" });
    expect(r.cartoes!.every((c) => c.legenda.includes("Cores: Preto\n"))).toBe(true);
    expect(r.produtos![0]!.outras_cores).toEqual(["Azul escuro"]);
    expect(state.ultimasOpcoes![0].cores!.map((c) => c.cor)).toEqual(["Preto", "Azul escuro"]);
  });

  it("nenhum na cor: diz que não temos e mostra em outra cor", async () => {
    const r = await buscar({ cor: "dourado" });
    expect(texto(r)).toMatch(/^Não temos guarda-chuva na cor dourada, mas separei estas opções em outra cor\./);
  });

  it("existe na cor, mas não para a quantidade: diz que é para o pedido dele", async () => {
    const r = await buscar({ cor: "verde" });
    expect(texto(r)).toMatch(/^Não temos guarda-chuva na cor verde para o seu pedido, mas separei/);
  });

  it("foto que o site não tem na cor: cartão sem imagem de outra cor", async () => {
    for (const p of client.produtos) for (const s of p.subproducts) if (s.color === "Preto") delete s.image_url;
    const r = await buscar({ cor: "preto" });
    expect(r.cartoes![0].imagem_url).toBeNull();
    expect(r.cartoes![0].legenda).toContain("Não tenho foto na cor preto.");
  });

  it.each([
    ["preta", "Preto", true],
    ["azul", "Azul escuro", true],
    ["azul claro", "Azul escuro", false],
    ["azul marinho", "Azul Escuro", true],
    ["preto", "Cinza com preto", false],
    ["preto ou azul", "Azul", true],
    ["prata", "Preto", false],
  ])("corCasa(%j, %j) = %j", (pedida, doProduto, casa) => {
    expect(corCasa(pedida, doProduto)).toBe(casa);
  });

  it("corDaConsulta não confunde objeto com cor", () => {
    expect(corDaConsulta("guarda-chuva preto")).toBe("preto");
    expect(corDaConsulta("caneta azul marinho")).toBe("azul marinho");
    expect(corDaConsulta("taça de vinho")).toBeUndefined();
    expect(corDaConsulta("espremedor de laranja")).toBeUndefined();
  });
});

describe("não gostei / mais opções", () => {
  it("traz as que faltam, avisa quando acabaram e depois não repete", async () => {
    const primeira = nomes(await buscar({ cor: "preto" }));
    const segunda = await buscar({ cor: "preto", mais_opcoes: true });
    expect(nomes(segunda)).toHaveLength(2);
    expect(nomes(segunda).some((n) => primeira.includes(n))).toBe(false);
    expect(texto(segunda)).toMatch(/^Separei mais 2 das 5 opções de guarda-chuva na cor preta para 100 unidades\. Com estas, você já viu todas\. Qual te agrada\?\n/);
    const terceira = await buscar({ cor: "preto", mais_opcoes: true });
    expect(terceira.resultado).toBe("sem_mais_opcoes");
    expect(terceira.cartoes).toBeUndefined();
    expect(terceira.link_do_site).toBe("https://presentesespeciais.com.br/brindes/guarda-chuvas");
  });

  it.each(["não gostei dessas", "tem outras opções?", "me mostra mais", "quero ver outros modelos", "mostra o resto"])("%j vale mesmo sem mais_opcoes", async (fala) => {
    const primeira = nomes(await buscar());
    addMessage(state, "user", fala);
    expect(nomes(await buscar()).some((n) => primeira.includes(n))).toBe(false);
  });

  it("mudança de quantidade não é pedido de outras: as mesmas voltam", async () => {
    const primeira = nomes(await buscar());
    addMessage(state, "user", "e se forem 200?");
    expect(nomes(await buscar({ quantidade: 200 }))).toEqual(primeira);
  });

  it("pedido novo esquece o que já foi mostrado", async () => {
    await buscar();
    expect(state.produtosMostrados).toHaveLength(3);
    await iniciarNovoPedidoHandler({} as never, state, client);
    expect(state.produtosMostrados).toBeUndefined();
  });
});

it("busca sem tipo não informa total nem categoria errada", async () => {
  const r = await buscar({ tipo_produto: undefined });
  expect(r.apresentacao!.total).toBeUndefined();
  expect(texto(r)).toMatch(/^Separei est/);
  expect(texto(r)).toContain("https://presentesespeciais.com.br");
});

describe("modelo escolhido em outra cor", () => {
  const detalhar = async (cor: string, quantidade = 100) =>
    (await detalharProdutoHandler({ produto_id: "gc-1", quantidade, cor }, state, client)) as unknown as { cartoes: Cartao[]; aviso_cor?: string };

  it("cor que o modelo não tem: aviso ao modelo e no cartão", async () => {
    const r = await detalhar("verde");
    expect(r.aviso_cor).toContain('não existe na cor "verde"');
    expect(r.cartoes[0].legenda).toContain("Este modelo não tem na cor verde.");
    expect(r.cartoes[0].imagem_url).toBeNull();
  });

  it("'azul' com Azul escuro no modelo não é cor inexistente", async () => {
    const r = await detalhar("azul");
    expect(r.cartoes[0].imagem_url).toContain("/azul-1");
    expect(r.cartoes[0].legenda).not.toContain("não tem na cor");
  });

  it("cor sem estoque para a quantidade: avisa", async () => {
    client.alterar("gc-1", (p) => {
      p.subproducts[0].stock = 5;
    });
    expect((await detalhar("preto")).aviso_cor).toContain("sem estoque para 100 un.");
  });
});

it("no turno: o prompt leva site e categorias, o cliente recebe o texto com o total, e o modelo não vê o texto pronto", async () => {
  const llm = new ScriptedLLM([toolUse("buscar_produtos", { consulta: "guarda-chuva", tipo_produto: "guarda-chuva", cor: "preto", quantidade: 100 }), endTurn("Qual te agrada?")]);
  addMessage(state, "user", "quero 100 guarda-chuvas pretos");
  const r = await runTurn("quero 100 guarda-chuvas pretos", state, llm, client, new Logger(state.conversaId));
  expect(r.response).toContain("Temos 5 opções de guarda-chuva na cor preta para 100 unidades. Separei 3 para te mostrar.");
  expect(llm.sistemas[0]).toContain("https://presentesespeciais.com.br");
  expect(llm.sistemas[0]).toContain("canecas, garrafas e copos");
  expect(llm.sistemas[0]).not.toMatch(/\{\{(SITE|CATEGORIAS)\}\}/);
  expect(JSON.stringify(llm.seen[1])).not.toContain("apresentacao");
});

it("categoria sem página conhecida cai na página inicial", () => {
  expect(linkDaCategoria("Categoria inventada")).toEqual({ link: "https://presentesespeciais.com.br" });
  expect(linkDaCategoria("Canetas").link).toBe("https://presentesespeciais.com.br/brindes/canetas-5");
});
