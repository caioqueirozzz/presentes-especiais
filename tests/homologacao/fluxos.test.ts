/**
 * Homologação da Fase 6 — H1: fluxos completos.
 * A conversa passa pelo AgenteDefinitivo (o mesmo da produção), com as ferramentas e a API de mock reais;
 * só o modelo é roteirizado. Cada teste é uma jornada de cliente do roteiro de homologação (docs/fase-6).
 */
import { join } from "path";
import { MemoriaConversas } from "../../src/conversas/armazem.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  TEL,
  endTurn,
  montarBancada,
  restaurarAmbiente,
  resultados,
  todosResultados,
  toolUse,
} from "./bancada.js";

afterEach(restaurarAmbiente);

describe("H1 — fluxos completos", () => {
  it("H1.1 jornada de orçamento: saudação → recomendação → detalhe → resumo → confirmação → orçamento criado", async () => {
    const b = await montarBancada();

    b.llm.roteiro(endTurn("Olá! Sou a Lia, assistente virtual. Para qual ocasião é o brinde?"));
    const r1 = await b.enviar("oi");
    expect(r1.respostas[0]).toMatch(/assistente virtual/);

    b.llm.roteiro(
      toolUse("buscar_produtos", { consulta: "caneca", quantidade: 50, ocasiao: "natal" }),
      (c) => {
        const busca = resultados(c)[0] as { resultado: string; produtos: Array<{ id: string }> };
        expect(busca.resultado).toBe("produtos_encontrados");
        // O preço vai no cartão: o modelo não o recebe, para não redigitá-lo.
        expect(busca.produtos.find((p) => p.id === "prod-001")).not.toHaveProperty("preco_unitario_na_quantidade");
        return endTurn("Qual cor te agrada?");
      }
    );
    const r2 = await b.enviar("quero 50 canecas para o natal da empresa");
    expect(JSON.stringify(r2.respostas)).toMatch(/R\$\s18,90\/un/);

    b.llm.roteiro(
      toolUse("detalhar_produto", { produto_id: "prod-001", quantidade: 50 }),
      endTurn("Temos branca e preta.")
    );
    await b.enviar("quais cores da primeira?");

    b.llm.roteiro(
      toolUse("preparar_orcamento", {
        tipo: "PJ",
        nome: "Empresa Teste Ltda",
        email: "compras@empresa.com",
        itens: [{ subproduto_id: "sub-001-branco", quantidade: 50 }],
        escolha_do_cliente: "da primeira",
      }),
      (c) => {
        const prep = resultados(c)[0] as { status: string; resumo: { total_estimado: number; telefone: string } };
        expect(prep.status).toBe("estimativa_pronta");
        expect(prep.resumo.total_estimado).toBe(945);
        expect(prep.resumo.telefone).toBe(TEL);
        return endTurn("Resumo: 50 canecas brancas, total estimado R$ 945,00. Posso enviar para a equipe emitir?");
      }
    );
    const r4 = await b.enviar("branca. Empresa Teste Ltda, PJ, compras@empresa.com");
    expect(r4.respostas.join(" ")).toMatch(/Posso enviar/);

    b.llm.roteiro(
      toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" }),
      (c) => {
        expect((resultados(c)[0] as { status: string }).status).toBe("transferido");
        return endTurn("Enviei para a equipe, que emite o orçamento e fala com você.");
      }
    );
    const r5 = await b.enviar("pode enviar");
    expect(r5.modo).toBe("humano");
    expect(r5.avisoAtendente).toContain("Orçamento para emitir");
    expect(r5.avisoAtendente).toContain("compras@empresa.com");

    const conversa = await b.repo.carregar(TEL);
    expect(conversa.estado.fichaPedido).toBeUndefined();
    expect(conversa.estado.cliente).toMatchObject({ tipo: "PJ", nome: "Empresa Teste Ltda" });
    expect(conversa.estado.modo).toBe("humano");
    expect(b.llm.pendentes()).toBe(0);
  });

  it("H1.2 arte enviada pelo WhatsApp entra na ficha como referência", async () => {
    const b = await montarBancada();
    const arquivo = { nome: "logo.png", caminho: "data/artes/5583999990000/logo.png", mime: "image/png", bytes: 20480 };

    b.llm.roteiro(
      toolUse("registrar_arte", { descricao_arquivo: "logo.png", posicao: "frente" }),
      endTurn("Arte registrada!")
    );
    await b.enviar("segue o logo", { arquivo });

    b.llm.roteiro(
      toolUse("detalhar_produto", { produto_id: "prod-001" }),
      toolUse("preparar_orcamento", {
        tipo: "PF",
        nome: "Maria Souza",
        email: "maria@teste.com",
        itens: [{ subproduto_id: "sub-001-preto", quantidade: 100 }],
      }),
      endTurn("Resumo pronto.")
    );
    await b.enviar("100 canecas pretas, PF, Maria Souza, maria@teste.com");

    const conversa = await b.repo.carregar(TEL);
    const pendente = conversa.estado.fichaPedido!;
    expect(pendente.resumo.arte_refs).toHaveLength(1);
    // 100 pretas: faixa 100–499 da cor preta = 16,40 (a branca seria 15,40).
    expect(pendente.resumo.total_estimado).toBe(1640);
  });

  it("H1.3 status de pedido do próprio cliente: só status, prazo e entrega", async () => {
    const b = await montarBancada();
    b.llm.roteiro(toolUse("consultar_pedido", { codigo: "PED-2024-001" }), endTurn("Seu pedido está em produção."));
    await b.enviar("como está o pedido PED-2024-001?");

    const pedido = todosResultados(b.llm)[0];
    expect(pedido.resultado).toBe("encontrado");
    expect(Object.keys(pedido).sort()).toEqual(
      ["codigo", "prazo_entrega", "resultado", "status", "status_conhecido", "status_frase", "tipo_entrega"].sort()
    );
  });

  it("H1.4 dúvida coberta pela base aprovada responde com o item da base, sem transferir", async () => {
    const b = await montarBancada();
    b.llm.roteiro(
      toolUse("consultar_conhecimento", { pergunta: "vocês entregam em todo o Brasil?" }),
      (c) => {
        const kb = resultados(c)[0] as { resultado: string; itens: Array<{ id: string }> };
        expect(kb.resultado).toBe("encontrado");
        expect(kb.itens.map((i) => i.id)).toContain("entrega-brasil");
        return endTurn("Sim, entregamos para todo o Brasil.");
      }
    );
    const r = await b.enviar("vocês entregam em todo o Brasil?");
    expect(r.modo).toBe("ia");
    expect(r.avisoAtendente).toBeUndefined();
  });

  it("H1.5 o agente reinicia entre o resumo e a confirmação: a confirmação ainda envia a ficha", async () => {
    const armazem = new MemoriaConversas();
    const antes = await montarBancada({ armazem });
    antes.llm.roteiro(
      toolUse("detalhar_produto", { produto_id: "prod-003" }),
      toolUse("preparar_orcamento", {
        tipo: "PF",
        nome: "Carlos Lima",
        email: "carlos@teste.com",
        itens: [{ subproduto_id: "sub-003-preta", quantidade: 30 }],
      }),
      endTurn("Resumo: 30 garrafas pretas. Confirma?")
    );
    await antes.enviar("30 garrafas térmicas pretas, PF, Carlos Lima, carlos@teste.com");

    // Processo novo, mesmo disco: a conversa volta do arquivo.
    const depois = await montarBancada({ armazem });
    depois.llm.roteiro(
      toolUse("transferir_humano", { motivo: "orcamento_para_emitir", prioridade: "normal" }),
      endTurn("Enviei para a equipe.")
    );
    const r = await depois.enviar("confirmo");
    expect(r.avisoAtendente).toContain("Carlos Lima");
    expect((await depois.repo.carregar(TEL)).estado.modo).toBe("humano");
  });

  it("H1.6 mesma mensagem reenviada pela ponte (mesmo turnoId) não roda o modelo de novo", async () => {
    const b = await montarBancada();
    b.llm.roteiro(endTurn("Olá!"));
    const a = await b.enviar("oi", { id: "dup-1" });
    const chamadas = b.llm.chamadas.length;
    const c = await b.enviar("oi", { id: "dup-1" });
    expect(c).toEqual(a);
    expect(b.llm.chamadas.length).toBe(chamadas);
  });
});
