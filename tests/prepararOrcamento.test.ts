import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Cotacao } from "../src/catalogo/cotacao.js";
import { setSobDemanda } from "../src/catalogo/sobDemanda.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { AVISO_ESTIMATIVA, prepararOrcamentoHandler } from "../src/tools/prepararOrcamento.js";
import { transferirHumanoHandler } from "../src/tools/transferirHumano.js";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { semearMapaSubprodutos } from "./helpers/mapaSubprodutos.js";

const validInput = {
  tipo: "PF" as const,
  nome: "João Silva",
  telefone: "5583999990000",
  email: "joao@teste.com",
  itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }],
};

describe("prepararOrcamento", () => {
  let client: MockBrindeMeClient;
  let state: ReturnType<typeof createInitialState>;

  beforeEach(() => {
    client = new MockBrindeMeClient();
    state = createInitialState("5583999990000");
    semearMapaSubprodutos(state);
  });

  it("estoque insuficiente diz a cor e as cores do produto que atendem (conversa real de 25/10: o modelo chutou a cor)", async () => {
    const r = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-003-branca", quantidade: 100 }] },
      state,
      client
    );
    expect(r).toMatchObject({
      erro: "estoque_insuficiente",
      cor: "Branca",
      estoque_disponivel: 80,
      cores_que_atendem: [{ subproduto_id: "sub-003-preta", cor: "Preta" }],
    });
  });

  it("cor em texto vence o subproduto_id copiado errado (teste de 19/11: pediu preto, veio o id do verde)", async () => {
    const r = await prepararOrcamentoHandler({ ...validInput, itens: [{ subproduto_id: "sub-001-branco", cor: "preto", quantidade: 50 }] }, state, client);
    expect(r).toMatchObject({ status: "estimativa_pronta", resumo: { itens: [{ subproduto_id: "sub-001-preto", cor: "Preto" }] } });
  });

  it("produto sem variação de cor: a cor citada (parte do nome) não trava (teste real de 03/12: 'brim preto')", async () => {
    const original = await client.getProduct("prod-001");
    const unico = { ...original, subproducts: [{ ...original.subproducts.find((x) => x.id === "sub-001-branco")!, color: "" }] };
    vi.spyOn(client, "getProduct").mockResolvedValue(unico);
    const r = await prepararOrcamentoHandler({ ...validInput, itens: [{ subproduto_id: "sub-001-branco", cor: "Preto", quantidade: 50 }] }, state, client);
    expect(r).toMatchObject({ status: "estimativa_pronta", resumo: { itens: [{ subproduto_id: "sub-001-branco" }] } });
  });

  it("cor que o produto não tem: erro com as cores disponíveis, sem orçamento", async () => {
    const r = await prepararOrcamentoHandler({ ...validInput, itens: [{ subproduto_id: "sub-001-branco", cor: "Roxo", quantidade: 50 }] }, state, client);
    expect(r).toMatchObject({ erro: "cor_nao_encontrada", cores_disponiveis: ["Branco", "Preto"] });
  });

  it("retorna a estimativa com o aviso de que a equipe confirma personalização, frete e prazo", async () => {
    const result = await prepararOrcamentoHandler(validInput, state, client) as {
      status: string;
      aviso: string;
      instrucao: string;
      resumo: { total_estimado: number };
    };
    expect(result.status).toBe("estimativa_pronta");
    expect(result.aviso).toMatch(/personalização fora do padrão, frete e prazo/i);
    expect(result.instrucao).toMatch(/orcamento_para_emitir/);
    expect(JSON.stringify(result)).not.toMatch(/token|criar_orcamento/);
    // 50 * 18.90 em float dá 944.9999999999999; o total é arredondado em
    // centavos justamente para esse número não chegar ao cliente.
    expect(result.resumo.total_estimado).toBe(945);
  });

  it("[#26] traz o resumo pronto para o cliente: produto, cor, valores e o aviso literal", async () => {
    const result = (await prepararOrcamentoHandler(validInput, state, client)) as {
      resumo_para_cliente: string;
      instrucao: string;
    };
    // toLocaleString separa "R$" do valor com espaço inquebrável.
    expect(result.resumo_para_cliente.replace(/ /g, " ")).toBe(
      [
        "• 50× Caneca de Porcelana Personalizada (Branco) — R$ 18,90 cada = R$ 945,00",
        "Total estimado: R$ 945,00",
        `_${AVISO_ESTIMATIVA}_`,
      ].join("\n")
    );
    expect(result.instrucao).toMatch(/resumo_para_cliente/);
  });

  it("telefone do orçamento é o da conversa, não o que o modelo mandar (#12)", async () => {
    const ditadoPeloModelo = { ...validInput, telefone: "5511888887777" };
    await prepararOrcamentoHandler(ditadoPeloModelo, state, client);
    expect(state.fichaPedido?.resumo.telefone).toBe("5583999990000");
  });

  it("o modelo nem recebe o campo telefone para preencher", async () => {
    const { tools } = await import("../src/tools/index.js");
    const schema = tools.find((t) => t.name === "preparar_orcamento")!.inputSchema as { properties: object };
    expect(Object.keys(schema.properties)).not.toContain("telefone");
  });

  it("não pede CPF, CNPJ nem endereço: ficam com quem emite (decisão de 25/10)", async () => {
    const { tools } = await import("../src/tools/index.js");
    const schema = tools.find((t) => t.name === "preparar_orcamento")!.inputSchema as { properties: object };
    expect(Object.keys(schema.properties).join(",")).not.toMatch(/cpf|cnpj|endereco/i);
  });

  it("prazo desejado e personalização vão para a ficha", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00-03:00"), toFake: ["Date"] }); // 10/12 ainda no futuro
    await prepararOrcamentoHandler({ ...validInput, prazo_desejado: "até 10/12", personalizacao: "tem arte, 2 cores" }, state, client);
    expect(state.fichaPedido?.resumo).toMatchObject({ prazo_desejado: "até 10/12", personalizacao: "tem arte, 2 cores" });
    vi.useRealTimers();
  });

  it("id do produto e só uma cor cobre a quantidade: usa essa cor, sem perguntar (loop do dogfooding de 09/11)", async () => {
    const limpo = createInitialState("5583999990000");
    limpo.produtosDiscutidos.push("prod-001");
    const r = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "prod-001", quantidade: 250 }] },
      limpo,
      client
    );
    expect(r).toMatchObject({ status: "estimativa_pronta" });
    expect(JSON.stringify(r)).toContain("Branco");
  });

  it("id do produto no lugar do subproduto: devolve as cores com o id certo (eval 05)", async () => {
    const limpo = createInitialState("5583999990000");
    limpo.produtosDiscutidos.push("prod-001");
    const r = (await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "prod-001", quantidade: 50 }] },
      limpo,
      client
    )) as { erro: string; opcoes: Array<{ subproduto_id: string; cor: string }>; instrucao: string };
    expect(r.erro).toBe("informe_a_cor");
    expect(r.opcoes).toContainEqual(expect.objectContaining({ subproduto_id: "sub-001-branco" }));
    expect(r.instrucao).toMatch(/preparar_orcamento de novo/);
    // Resultado de ferramenta some no turno seguinte: sem isto, o "Aceito" do cliente voltava ao id do produto (#28).
    expect(limpo.produtosDetalhados?.[0]).toMatchObject({
      id: "prod-001",
      cores: expect.arrayContaining([expect.objectContaining({ subproduto_id: "sub-001-branco" })]),
    });
    const segunda = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }] },
      limpo,
      client
    );
    expect(segunda).toMatchObject({ status: "estimativa_pronta" });
  });

  it("guarda a ficha no estado", async () => {
    await prepararOrcamentoHandler(validInput, state, client);
    expect(state.fichaPedido?.resumo.itens).toHaveLength(1);
  });

  it("recusa quantidade abaixo do mínimo", async () => {
    const result = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-001-branco", quantidade: 5 }] },
      state,
      client
    ) as { erro: string; min_quantity: number };
    expect(result.erro).toBe("abaixo_do_minimo");
    expect(result.min_quantity).toBe(25);
  });

  it("recusa subproduto inativo", async () => {
    // prod-008 está inativo no mock (e isso agora barra antes, com produto_inativo): aqui o produto
    // fica ativo para exercitar só a cor inativa.
    const produtoAtivo = new (class extends MockBrindeMeClient {
      async getProduct(id: string) {
        return { ...(await super.getProduct(id)), status: true };
      }
    })();
    const result = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-008-branca", quantidade: 25 }] },
      state,
      produtoAtivo
    ) as { erro: string };
    expect(result.erro).toBe("subproduto_inativo");
  });

  it("[Fase 6] recusa produto desativado na loja", async () => {
    const result = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-008-branca", quantidade: 25 }] },
      state,
      client
    ) as { erro: string };
    expect(result.erro).toBe("produto_inativo");
  });

  it("recusa subproduto inexistente", async () => {
    const result = await prepararOrcamentoHandler(
      { ...validInput, itens: [{ subproduto_id: "sub-naoexiste", quantidade: 25 }] },
      state,
      client
    ) as { erro: string };
    // Subproduto que nunca passou por buscar/detalhar: a listagem da API não
    // traz subprodutos, então não há como resolvê-lo.
    expect(result.erro).toBe("subproduto_desconhecido");
  });

  it("inclui arte_refs no resumo quando há artes registradas", async () => {
    state.artes = [{ ref: "arte-abc123", arquivo: "logo.png" }];
    const result = await prepararOrcamentoHandler(validInput, state, client) as {
      resumo: { arte_refs: string[] };
    };
    expect(result.resumo.arte_refs).toContain("arte-abc123");
  });
});

describe("transferir_humano com orcamento_para_emitir (R5: o agente estima, pessoa emite)", () => {
  let client: MockBrindeMeClient;
  let state: ReturnType<typeof createInitialState>;
  const enviar = () => transferirHumanoHandler({ motivo: "orcamento_para_emitir", prioridade: "normal" }, state, client);

  beforeEach(() => {
    client = new MockBrindeMeClient();
    state = createInitialState("5583999990000");
    semearMapaSubprodutos(state);
    addMessage(state, "user", "quero 50 canecas brancas");
  });

  it("sem estimativa, recusa e manda preparar antes", async () => {
    expect(await enviar()).toMatchObject({ erro: "sem_estimativa" });
    expect(state.modo).toBe("ia");
  });

  it("no mesmo turno do resumo, recusa: o cliente ainda não confirmou", async () => {
    await prepararOrcamentoHandler(validInput, state, client);
    expect(await enviar()).toMatchObject({ erro: "aguardando_confirmacao" });
    expect(state.modo).toBe("ia");
  });

  it("depois da confirmação, transfere com a ficha e limpa a pendência", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00-03:00"), toFake: ["Date"] }); // 10/12 ainda no futuro
    await prepararOrcamentoHandler({ ...validInput, prazo_desejado: "até 10/12" }, state, client);
    addMessage(state, "user", "pode enviar");
    const r = await enviar();
    expect(r.status).toBe("transferido");
    expect(r.resumo_para_atendente?.ficha_pedido).toMatchObject({
      email: "joao@teste.com",
      total_estimado: 945,
      prazo_desejado: "até 10/12",
    });
    expect(state.modo).toBe("humano");
    expect(state.fichaPedido).toBeUndefined();
    vi.useRealTimers();
  });

  it("preparar de novo a mesma ficha no turno da confirmação não apaga a confirmação (eval 05, 25/10)", async () => {
    await prepararOrcamentoHandler(validInput, state, client);
    addMessage(state, "user", "pode enviar");
    await prepararOrcamentoHandler({ ...validInput, observacoes: "reescrita pelo modelo" }, state, client);
    expect((await enviar()).status).toBe("transferido");
  });

  it("mesma ficha preparada de novo não manda pedir confirmação outra vez (conversa real de 25/10: laço no 'pode enviar')", async () => {
    await prepararOrcamentoHandler(validInput, state, client);
    addMessage(state, "user", "pode enviar");
    const r = await prepararOrcamentoHandler(validInput, state, client);
    expect(r).toMatchObject({ status: "ficha_ja_apresentada" });
    expect(JSON.stringify(r)).not.toMatch(/pergunte se pode enviar/);
  });

  it("id da cor corrigido pela cor em texto: o 'pode enviar' com o mesmo id errado ainda é a mesma ficha", async () => {
    const corrigido = { ...validInput, itens: [{ subproduto_id: "sub-001-branco", cor: "Preto", quantidade: 50 }] };
    await prepararOrcamentoHandler(corrigido, state, client);
    addMessage(state, "user", "pode enviar");
    expect(await prepararOrcamentoHandler(corrigido, state, client)).toMatchObject({ status: "ficha_ja_apresentada" });
  });

  it("a ficha que vai à equipe é a que o cliente viu, não a reescrita pelo modelo (prazo 20/11 virou 2023-11-20)", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-01T12:00:00-03:00"), toFake: ["Date"] }); // 20/11 ainda no futuro
    await prepararOrcamentoHandler({ ...validInput, prazo_desejado: "20/11" }, state, client);
    addMessage(state, "user", "pode enviar");
    await prepararOrcamentoHandler({ ...validInput, prazo_desejado: "2023-11-20" }, state, client);
    expect(state.fichaPedido?.resumo.prazo_desejado).toBe("20/11");
    vi.useRealTimers();
  });

  it("ficha diferente no turno da confirmação precisa de confirmação nova", async () => {
    await prepararOrcamentoHandler(validInput, state, client);
    addMessage(state, "user", "na verdade quero 80");
    await prepararOrcamentoHandler({ ...validInput, itens: [{ subproduto_id: "sub-001-branco", quantidade: 80 }] }, state, client);
    expect(await enviar()).toMatchObject({ erro: "aguardando_confirmacao" });
  });

  it("outro motivo não exige ficha", async () => {
    const r = await transferirHumanoHandler({ motivo: "desconto", prioridade: "normal" }, state, client);
    expect(r.status).toBe("transferido");
  });
});

describe("preparar_orcamento com o preço exato do site", () => {
  const entrada = (quantidade = 50) => ({ tipo: "PF" as const, nome: "João Silva", email: "joao@teste.com", itens: [{ subproduto_id: "sub-001-branco", quantidade }] });
  const comMapa = () => {
    const state = createInitialState("5583999990000");
    state.subprodutoParaProduto["sub-001-branco"] = "prod-001";
    return state;
  };
  afterEach(() => setSobDemanda(null));

  it("reaproveita a cotação válida da conversa sem chamar o site de novo", async () => {
    const client = new MockBrindeMeClient();
    const espiao = vi.spyOn(client, "precoVenda");
    const state = comMapa();
    state.cotacoes = { "sub-001-branco:50": { subproduto_id: "sub-001-branco", quantidade: 50, centavos: 2000, fonte: "site", em: new Date().toISOString() } };
    const r = (await prepararOrcamentoHandler(entrada(), state, client)) as { resumo: { itens: Array<{ preco_unitario: number; subtotal: number }> } };
    expect(espiao).not.toHaveBeenCalled();
    expect(r.resumo.itens[0]).toMatchObject({ preco_unitario: 20, subtotal: 1000 });
  });

  it("cota de novo com mais de 1 h, com outra quantidade ou com fonte que não é site", async () => {
    const client = new MockBrindeMeClient();
    const espiao = vi.spyOn(client, "precoVenda");
    const velha = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const casos: Array<Record<string, Cotacao>> = [
      { "sub-001-branco:50": { subproduto_id: "sub-001-branco", quantidade: 50, centavos: 1, fonte: "site" as const, em: velha } },
      { "sub-001-branco:60": { subproduto_id: "sub-001-branco", quantidade: 60, centavos: 1, fonte: "site" as const, em: new Date().toISOString() } },
      { "sub-001-branco:50": { subproduto_id: "sub-001-branco", quantidade: 50, centavos: 1, fonte: "indice" as "site", em: new Date().toISOString() } },
    ];
    for (const cotacoes of casos) {
      const state = comMapa();
      state.cotacoes = cotacoes;
      const r = (await prepararOrcamentoHandler(entrada(), state, client)) as { resumo: { itens: Array<{ preco_unitario: number }> } };
      expect(r.resumo.itens[0].preco_unitario).toBe(18.9);
    }
    expect(espiao).toHaveBeenCalledTimes(3);
  });

  it("sem preço (rota fora ou 'a consultar'): preco_indisponivel com a instrução de transferir", async () => {
    const fora = new MockBrindeMeClient();
    fora.falharPrecoVenda = true;
    const r1 = await prepararOrcamentoHandler(entrada(), comMapa(), fora);
    expect(r1).toMatchObject({ erro: "preco_indisponivel", instrucao: "transferir", motivo_sugerido: "outro" });

    const semLimite = new (class extends MockBrindeMeClient {
      async getProduct(id: string) {
        const p = await super.getProduct(id);
        return { ...p, subproducts: p.subproducts.map((s) => ({ ...s, stock: 100_000 })) };
      }
    })();
    const r2 = await prepararOrcamentoHandler(entrada(10_000), comMapa(), semLimite);
    expect(r2).toMatchObject({ erro: "preco_indisponivel" });
  });

  it("sob demanda passa sem estoque; sem estoque em nenhuma cor oferece o humano", async () => {
    const client = new MockBrindeMeClient();
    const state = createInitialState("5583999990000");
    state.subprodutoParaProduto["sub-006-cristal"] = "prod-006";
    const item = { tipo: "PF" as const, nome: "João Silva", email: "joao@teste.com", itens: [{ subproduto_id: "sub-006-cristal", quantidade: 1500 }] };
    const sem = (await prepararOrcamentoHandler(item, state, client)) as { erro: string; instrucao: string };
    expect(sem.erro).toBe("estoque_insuficiente");
    expect(sem.instrucao).toMatch(/não tem no estoque/);
    setSobDemanda(["prod-006"]);
    expect(await prepararOrcamentoHandler(item, state, client)).toMatchObject({ status: "estimativa_pronta" });
  });
});

describe("prazo que já passou (fumaça de 30/11, passo 6)", () => {
  const HOJE = new Date("2026-11-30T15:00:00-03:00");
  beforeEach(() => vi.useFakeTimers({ now: HOJE, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());
  const preparar = (prazo: string) => {
    const state = createInitialState("5583999990000");
    semearMapaSubprodutos(state);
    return prepararOrcamentoHandler({ ...validInput, prazo_desejado: prazo }, state, new MockBrindeMeClient());
  };

  for (const prazo of ["20/11", "até 20/11", "pra 29/11/2026", "dia 1/10"]) {
    it(`"${prazo}": confirma a data com o cliente`, async () => expect(await preparar(prazo)).toMatchObject({ erro: "prazo_no_passado" }));
  }
  for (const prazo of ["15/12", "30/11", "15/01", "até 10/01/2027", "fim do ano", "urgente"]) {
    it(`"${prazo}": segue`, async () => expect(await preparar(prazo)).toMatchObject({ status: "estimativa_pronta" }));
  }
});
