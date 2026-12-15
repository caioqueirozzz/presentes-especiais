import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { prometeBuscar, prometePrevia } from "../src/agent/promessas.js";
import { addMessage, createInitialState, type ConversationState } from "../src/agent/state.js";
import { setEncaminharParaDesign, type PedidoDesign } from "../src/integrations/crm/design.js";
import { setPreviaCrm, type PedidoAjuste } from "../src/integrations/crm/previa.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { MENSAGEM_TRANSFERENCIA } from "../src/tools/transferirHumano.js";
import { setOccasionTagStore, setProductIndexStore } from "../src/tools/buscarProdutos.js";
import { usarIndiceDoMock } from "./helpers/catalogo.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const TEL = "5583999990000";
const turno = (msg: string, state: ConversationState, llm: ScriptedLLM) => runTurn(msg, state, llm, new MockBrindeMeClient(), new Logger(state.conversaId));
const cobrancas = (llm: ScriptedLLM) =>
  (llm.seen.at(-1) ?? []).filter((m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[aviso do sistema")).map((m) => String(m.content));

beforeEach(async () => {
  await usarIndiceDoMock();
});
afterEach(() => {
  setProductIndexStore(null);
  setOccasionTagStore(null);
  setEncaminharParaDesign(null);
  setPreviaCrm(null);
});

describe("defeito 3: promete buscar e não busca", () => {
  it.each([
    "Vou buscar opções de canecas para você!",
    "Perfeito! Vou verificar as opções disponíveis e já te mostro.",
    "Estou buscando canecas para 50 pessoas, um momento.",
    "Deixa eu procurar aqui para você.",
    "Já busco outras opções pra você 😊",
  ])("detecta: %s", (t) => expect(prometeBuscar(t)).toBe(true));

  it.each([
    "Quer que eu busque outras opções?",
    "Posso buscar outras opções para você. Para quantas pessoas?",
    "Assim que você me disser a quantidade, vou buscar as opções.",
    "Me diga a quantidade e vou buscar as melhores opções.",
    "Vou verificar com a equipe se essa opção está disponível.",
    "Vou consultar o status do seu pedido.",
    "Separei estas opções para você. Qual te agrada?",
  ])("não confunde: %s", (t) => expect(prometeBuscar(t)).toBe(false));

  it("cobra uma vez e os cartões saem no mesmo turno", async () => {
    const llm = new ScriptedLLM([
      endTurn("Vou buscar opções de canecas para você!"),
      toolUse("buscar_produtos", { consulta: "caneca", tipo_produto: "caneca", quantidade: 50 }),
      endTurn("Aqui estão."),
    ]);
    const r = await turno("quero 50 canecas", createInitialState(TEL), llm);
    expect(cobrancas(llm)[0]).toContain("buscar_produtos");
    expect(r.cartoes?.length).toBeGreaterThan(0);
  });

  it("insistindo, cobra só uma vez e responde", async () => {
    const llm = new ScriptedLLM([endTurn("Vou buscar opções!"), endTurn("Vou buscar opções!")]);
    await turno("quero canecas", createInitialState(TEL), llm);
    expect(llm.seen).toHaveLength(2);
  });

  it("a busca do turno voltou vazia e ela promete outra: cobra também", async () => {
    const llm = new ScriptedLLM([
      toolUse("buscar_produtos", { consulta: "caneca", tipo_produto: "caneca", quantidade: 10000 }),
      endTurn("Não temos no estoque. Vou verificar outras opções para você!"),
      toolUse("buscar_produtos", { consulta: "garrafa" }),
      endTurn("Separei."),
    ]);
    const r = await turno("quero 10000 canecas, ou outra opção", createInitialState(TEL), llm);
    expect(cobrancas(llm)[0]).toContain("buscar_produtos");
    expect(r.cartoes?.length).toBeGreaterThan(0);
  });

  it("com a busca feita no turno, não cobra", async () => {
    const llm = new ScriptedLLM([toolUse("buscar_produtos", { consulta: "caneca", quantidade: 50 }), endTurn("Vou buscar opções!")]);
    await turno("quero 50 canecas", createInitialState(TEL), llm);
    expect(llm.seen).toHaveLength(2);
  });
});

describe("defeito 4: opções redigitadas de memória", () => {
  const REDIGITADO = "Temos estas:\n\n*Garrafa Térmica Inox*\nR$ 45,90/un para 50 un.\n\nCores disponíveis: Preto, Azul";

  it("o resto do cartão não vai ao cliente: cobra a busca e os cartões saem", async () => {
    const state = createInitialState(TEL);
    addMessage(state, "assistant", "Oi! O que você procura?");
    const llm = new ScriptedLLM([endTurn(REDIGITADO), toolUse("buscar_produtos", { consulta: "garrafa", quantidade: 50 }), endTurn("Qual te agrada?")]);
    const r = await turno("50 garrafas ou copos térmicos", state, llm);
    expect(cobrancas(llm)[0]).toContain("buscar_produtos");
    expect(r.cartoes?.length).toBeGreaterThan(0);
    expect(r.response).not.toContain("Cores disponíveis");
  });

  it("com detalhar_produto no turno, só limpa, sem cobrar", async () => {
    const llm = new ScriptedLLM([toolUse("detalhar_produto", { produto_id: "prod-003", quantidade: 50 }), endTurn("Essa é a garrafa.\n- **Preço:** a confirmar")]);
    const r = await turno("me fala da garrafa, 50", createInitialState(TEL), llm);
    expect(llm.seen).toHaveLength(2);
    expect(r.response).toBe("Essa é a garrafa.");
  });

  it("lista que não é de produto (dados do cliente) não é cobrada", async () => {
    const llm = new ScriptedLLM([endTurn("Anotei:\n- Quantidade: 50\nPosso seguir?")]);
    await turno("são 50", createInitialState(TEL), llm);
    expect(llm.seen).toHaveLength(1);
  });
});

describe("defeito 7b: diz que ajustou a prévia e não ajustou", () => {
  let ajustes: PedidoAjuste[] = [];
  let jobs: PedidoDesign[] = [];
  const chave = process.env.PREVIA_AJUSTE;

  beforeEach(() => {
    ajustes = [];
    jobs = [];
    process.env.PREVIA_AJUSTE = "1";
    setPreviaCrm({
      async pedir() {
        throw new Error("não usado");
      },
      async ajustar(p) {
        ajustes.push(p);
        return { previaId: "pv-2", versao: 2 };
      },
    });
    setEncaminharParaDesign(async (p) => {
      jobs.push(p);
      return { jobId: "job-1", imagens: 0 };
    });
  });
  afterEach(() => {
    if (chave === undefined) delete process.env.PREVIA_AJUSTE;
    else process.env.PREVIA_AJUSTE = chave;
  });

  function comPrevia(entregue = true): ConversationState {
    const s = createInitialState(TEL);
    s.canal = "whatsapp";
    s.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas: 1, ultimaId: "pv-1" }];
    if (entregue) addMessage(s, "assistant", "[Prévia enviada ao cliente: Caneca, versão 1.]");
    return s;
  }

  const HONESTA = "Vou passar seu pedido de ajuste para a equipe de design, que vai te chamar por aqui.";

  it.each(["A prévia já foi ajustada!", "Ajustei a logo, ficou menor.", "Em breve te envio a nova prévia.", "Vou ajustar o tamanho da logo e te mando."])(
    "detecta: %s",
    (t) => expect(prometePrevia(t, "deixa a logo um pouco menor", false)).toBe(true)
  );
  it.each([
    "Quer que eu ajuste a logo?",
    "Se quiser mudar algo na prévia, é só me dizer.",
    "Vou ajustar a quantidade para 50 unidades.",
    "Logo te envio o orçamento.",
    "Que bom que gostou da prévia!",
  ])("não confunde: %s", (t) => expect(prometePrevia(t, "ok", false)).toBe(false));
  it("prévia ainda em produção: 'em breve te envio a prévia' é verdade; 'já foi ajustada' não", () => {
    expect(prometePrevia("Em breve te envio a prévia!", "ok", true)).toBe(false);
    expect(prometePrevia("A prévia já foi ajustada!", "ok", true)).toBe(true);
  });

  it("cobrado, o modelo chama ajustar_previa", async () => {
    const llm = new ScriptedLLM([
      endTurn("A prévia já foi ajustada, em breve te envio."),
      toolUse("ajustar_previa", { instrucao: "logo um pouco menor" }),
      endTurn("Vou ajustar e te mando a nova prévia aqui em instantes."),
    ]);
    const r = await turno("deixa a logo um pouco menor", comPrevia(), llm);
    expect(cobrancas(llm)[0]).toContain("ajustar_previa");
    expect(ajustes).toHaveLength(1);
    expect(jobs).toHaveLength(0);
    expect(r.response).toBe("Vou ajustar e te mando a nova prévia aqui em instantes.");
  });

  it("insistindo, o código passa ao designer e manda a frase honesta", async () => {
    const llm = new ScriptedLLM([endTurn("Já ajustei a prévia!"), endTurn("A prévia foi ajustada, em breve te envio.")]);
    const r = await turno("agora muda pra cor branca", comPrevia(), llm);
    expect(llm.seen).toHaveLength(2);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ motivo: "ajuste_de_arte", observacao: expect.stringContaining("muda pra cor branca") });
    expect(r.response).toBe(HONESTA);
  });

  it("SP-25: depois da cobrança da anotação, a promessa já vai direto ao designer", async () => {
    const llm = new ScriptedLLM([endTurn("[Prévia enviada ao cliente: Caneca, versão 2]"), endTurn("A prévia já foi ajustada, em breve te envio.")]);
    const r = await turno("agora muda pra cor branca", comPrevia(), llm);
    expect(llm.seen).toHaveLength(2);
    expect(jobs).toHaveLength(1);
    expect(r.response).toBe(HONESTA);
  });

  it("design fora do ar: transfere para uma pessoa, sem promessa falsa", async () => {
    setEncaminharParaDesign(async () => {
      throw new Error("CRM fora");
    });
    const r = await turno("logo menor", comPrevia(), new ScriptedLLM([endTurn("Já ajustei a prévia!"), endTurn("Já ajustei a prévia!")]));
    expect(r.transferred).toBe(true);
    expect(r.response).toBe(MENSAGEM_TRANSFERENCIA);
  });

  it("com PREVIA_AJUSTE desligada, a cobrança não cita a ferramenta que não existe", async () => {
    delete process.env.PREVIA_AJUSTE;
    const llm = new ScriptedLLM([endTurn("Já ajustei a prévia!"), toolUse("encaminhar_design", { motivo: "ajuste_de_arte" }), endTurn("Passei ao design.")]);
    await turno("logo menor", comPrevia(), llm);
    expect(cobrancas(llm)[0]).toContain("encaminhar_design");
    expect(cobrancas(llm)[0]).not.toContain("ajustar_previa");
    expect(jobs).toHaveLength(1);
  });

  it("outro produto no pedido: a prévia dele sai pelo código no fim do turno, então a promessa é verdade", async () => {
    const pedidas: string[] = [];
    setPreviaCrm({
      async pedir(p) {
        pedidas.push(p.produto.id);
        return { previaId: "pv-9", versao: 1, status: "PENDENTE" };
      },
      async ajustar() {
        return {};
      },
    });
    const s = comPrevia();
    s.arquivosRecebidos = [{ nome: "logo.png", caminho: "data/artes/x/logo.png", mime: "image/png", bytes: 2048 }];
    s.artes = [{ ref: "arte-1", arquivo: "data/artes/x/logo.png" }];
    s.produtosDetalhados = [{ id: "prod-003", nome: "Garrafa", cores: [] }];
    const llm = new ScriptedLLM([endTurn("Vou montar a prévia da garrafa para você!")]);
    await turno("quero ver a logo na garrafa", s, llm);
    expect(llm.seen).toHaveLength(1);
    expect(jobs).toHaveLength(0);
    expect(pedidas).toEqual(["prod-003"]);
  });

  it("sem prévia na conversa, não cobra", async () => {
    const llm = new ScriptedLLM([endTurn("Ajustei a logo!")]);
    await turno("logo menor", createInitialState(TEL), llm);
    expect(llm.seen).toHaveLength(1);
  });
});
