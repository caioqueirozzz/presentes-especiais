import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { addMessage, createInitialState, type ConversationState } from "../src/agent/state.js";
import { pedirPreviaNoFimDoTurno } from "../src/agent/previa.js";
import { setPreviaCrm, type PedidoPrevia } from "../src/integrations/crm/previa.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import { previaOutrasCoresHandler } from "../src/tools/previaOutrasCores.js";
import { ScriptedLLM, endTurn, toolUse } from "./helpers/llmRoteirizado.js";

const TEL = "5583999990000";
const LOGO = { nome: "logo.png", caminho: "data/artes/x/logo.png", mime: "image/png", bytes: 2048 };
const item = (subproduto_id: string, cor: string) => ({ subproduto_id, cor, nome_produto: "Caixa de Som", quantidade: 20, preco_unitario: 1, subtotal: 20 });

function caixaEm3Cores(): ConversationState {
  const s = createInitialState(TEL);
  s.canal = "whatsapp";
  s.arquivosRecebidos = [LOGO];
  s.artes = [{ ref: "arte-1", arquivo: LOGO.caminho }];
  s.subprodutoParaProduto = { p: "prod-002", s: "prod-002", v: "prod-002" };
  s.fichaPedido = {
    mensagemDoResumo: "x",
    resumo: { tipo: "PF", nome: "Ana", email: "", telefone: TEL, total_estimado: 0, arte_refs: [], itens: [item("p", "Preto"), item("s", "Prata"), item("v", "Vermelho")] },
  };
  return s;
}

let pedidos: PedidoPrevia[] = [];
beforeEach(() => {
  pedidos = [];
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
afterEach(() => setPreviaCrm(null));

async function comPrimeiraPrevia(quantasCores = 3) {
  const s = caixaEm3Cores();
  s.fichaPedido!.resumo.itens.splice(quantasCores);
  await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), new Logger("t"));
  return s;
}
/** O catálogo com a caixa de som nessas cores; "Azul:0" é cor sem estoque. */
function comCores(...cores: string[]): MockBrindeMeClient {
  const client = new MockBrindeMeClient();
  const original = client.getProduct.bind(client);
  client.getProduct = async (id) => {
    const p = await original(id);
    const subproducts = cores.map((c, i) => ({ ...p.subproducts[0], id: `x${i}`, color: c.split(":")[0], stock: c.endsWith(":0") ? 0 : 500, status: true }));
    return { ...p, subproducts };
  };
  return client;
}
const chamar = (s: ConversationState, cores?: string[], client = new MockBrindeMeClient()) => previaOutrasCoresHandler(cores ? { cores } : {}, s, client);

describe("previa_outras_cores", () => {
  it("sem cores: marca todas as que faltam", async () => {
    const s = await comPrimeiraPrevia();
    expect(await chamar(s)).toEqual({ status: "previas_pedidas", cores: ["Prata", "Vermelho"] });
    expect(s.coresPedidasNaPrevia).toEqual(["Prata", "Vermelho"]);
  });

  it("cor escrita diferente vale com a grafia da ficha", async () => {
    const s = await comPrimeiraPrevia();
    expect(await chamar(s, [" prata"])).toEqual({ status: "previas_pedidas", cores: ["Prata"] });
  });

  it("cor do produto que não está no pedido, citada pelo cliente: gera a prévia nela, sem mexer no pedido", async () => {
    const s = await comPrimeiraPrevia();
    addMessage(s, "user", "e em verde, como fica?");
    expect(await chamar(s, ["verde"], comCores("Preto", "Prata", "Vermelho", "Verde"))).toEqual({ status: "previas_pedidas", cores: ["Verde"] });
    expect(s.coresExtrasNaPrevia).toEqual([{ produtoId: "prod-002", cor: "Verde" }]);
    expect(s.fichaPedido!.resumo.itens.map((i) => i.cor)).toEqual(["Preto", "Prata", "Vermelho"]);
  });

  it("pedido de uma cor só também vale: não precisa haver cor pendente", async () => {
    const s = await comPrimeiraPrevia(1);
    addMessage(s, "user", "queria ver ela amarela");
    expect(await chamar(s, ["Amarelo"], comCores("Preto", "Amarelo"))).toMatchObject({ status: "previas_pedidas", cores: ["Amarelo"] });
  });

  it("cor que o produto não tem, ou sem estoque: nada marcado, com as cores que há", async () => {
    const s = await comPrimeiraPrevia();
    addMessage(s, "user", "e em azul, como fica?");
    expect(await chamar(s, ["Azul"], comCores("Preto", "Verde"))).toMatchObject({ status: "cor_indisponivel", cores_do_produto: ["Preto", "Verde"] });
    expect(await chamar(s, ["Azul"], comCores("Preto", "Azul:0"))).toMatchObject({ status: "cor_indisponivel", cores_do_produto: ["Preto"] });
    expect(s.coresPedidasNaPrevia).toBeUndefined();
    expect(s.coresExtrasNaPrevia).toBeUndefined();
  });

  it("o cliente citou verde e o modelo mandou azul: não gera cor que ele não pediu", async () => {
    const s = await comPrimeiraPrevia();
    addMessage(s, "user", "e em verde?");
    expect(await chamar(s, ["Azul"], comCores("Preto", "Azul", "Verde"))).toMatchObject({ status: "cor_indisponivel" });
  });

  it("'outras cores' num pedido de uma cor só: pergunta qual, não gera o catálogo todo", async () => {
    const s = await comPrimeiraPrevia(1);
    addMessage(s, "user", "quero ver em outras cores");
    expect(await chamar(s, ["Azul", "Verde"], comCores("Preto", "Azul", "Verde"))).toMatchObject({ status: "sem_cores_pendentes", cores_do_produto: ["Azul", "Verde"] });
    expect(s.coresExtrasNaPrevia).toBeUndefined();
  });

  it("uma do pedido e uma só do produto: gera as duas; a que o produto não tem é avisada", async () => {
    const s = await comPrimeiraPrevia();
    addMessage(s, "user", "quero ver em prata, verde e azul");
    expect(await chamar(s, ["Prata", "Verde", "Azul"], comCores("Preto", "Prata", "Verde"))).toEqual({
      status: "previas_pedidas",
      cores: ["Prata", "Verde"],
      cores_indisponiveis: ["Azul"],
    });
  });

  it("nenhuma válida e o cliente só disse 'outras cores': usa todas as que faltam", async () => {
    const s = await comPrimeiraPrevia();
    addMessage(s, "user", "quero ver em outras cores");
    expect(await chamar(s, ["Azul", "Verde"])).toMatchObject({ status: "previas_pedidas", cores: ["Prata", "Vermelho"] });
    expect(s.coresPedidasNaPrevia).toEqual(["Prata", "Vermelho"]);
  });

  it("sem prévia ou sem cor pendente: nada a fazer", async () => {
    expect(await chamar(caixaEm3Cores())).toMatchObject({ status: "sem_cores_pendentes" });
  });
});

describe("previa_outras_cores no turno", () => {
  const turno = (s: ConversationState, llm: ScriptedLLM, msg = "quero ver nas outras cores também") =>
    runTurn(msg, s, llm, new MockBrindeMeClient(), new Logger(s.conversaId));

  it("fica fora da lista de ferramentas sem prévia enviada", async () => {
    const llm = new ScriptedLLM([endTurn("Certo!")]);
    await turno(caixaEm3Cores(), llm, "oi");
    expect(llm.ferramentas[0]).not.toContain("previa_outras_cores");
  });

  it("o modelo chama e as prévias das outras cores saem no fim do mesmo turno", async () => {
    const s = await comPrimeiraPrevia();
    const llm = new ScriptedLLM([toolUse("previa_outras_cores", {}), endTurn("Claro!")]);
    const r = await turno(s, llm);
    expect(llm.ferramentas[0]).toContain("previa_outras_cores");
    expect(pedidos.map((p) => p.produto.cor)).toEqual(["Preto", "Prata", "Vermelho"]);
    expect(r.response).toBe(FRASE_OUTRAS);
  });

  it("'e em verde?': a prévia sai na cor pedida, e a frase diz que o pedido não mudou (defeito 6)", async () => {
    const s = await comPrimeiraPrevia(1);
    const llm = new ScriptedLLM([toolUse("previa_outras_cores", { cores: ["Verde"] }), endTurn("Claro!")]);
    const r = await runTurn("e em verde?", s, llm, comCores("Preto", "Verde"), new Logger(s.conversaId));
    expect(llm.ferramentas[0]).toContain("previa_outras_cores");
    expect(pedidos.map((p) => p.produto.cor)).toEqual(["Preto", "Verde"]);
    expect(pedidos[1].idempotencia).not.toBe(pedidos[0].idempotencia);
    expect(r.response).toBe(
      "Vou montar uma prévia com a sua logo no produto Caixa de Som na cor Verde e te mando aqui em instantes. É só uma prévia, o pedido continua igual: se quiser incluir ou trocar a cor, me avise."
    );
  });

  it("o texto do modelo que descreve as prévias antes de elas existirem é trocado pela frase (teste ao vivo de 03/12)", async () => {
    const s = await comPrimeiraPrevia();
    const inventado = "Aqui estão as prévias:\n- **Caixa de Som (Prata)**: [Prévia ilustrativa da sua logo no produto Caixa de Som na cor Prata.]";
    const r = await turno(s, new ScriptedLLM([toolUse("previa_outras_cores", {}), endTurn(inventado)]));
    expect(r.response).toBe(FRASE_OUTRAS);
  });

  it("CRM fora: nenhuma prévia pedida e segue o texto do modelo", async () => {
    const s = await comPrimeiraPrevia();
    setPreviaCrm({
      async pedir() {
        throw new Error("CRM fora");
      },
      async ajustar() {
        return {};
      },
    });
    const r = await turno(s, new ScriptedLLM([toolUse("previa_outras_cores", {}), endTurn("Já peço as outras cores.")]));
    expect(r.response).toBe("Já peço as outras cores.");
  });
});

const FRASE_OUTRAS = "Vou montar as prévias do produto Caixa de Som nas cores Prata e Vermelho e te mando aqui em instantes.";
