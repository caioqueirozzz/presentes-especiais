import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTurn } from "../src/agent/runTurn.js";
import { createInitialState, type ConversationState } from "../src/agent/state.js";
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

async function comPrimeiraPrevia() {
  const s = caixaEm3Cores();
  await pedirPreviaNoFimDoTurno(s, new MockBrindeMeClient(), new Logger("t"));
  return s;
}
const chamar = (s: ConversationState, cores?: string[]) => previaOutrasCoresHandler(cores ? { cores } : {}, s, new MockBrindeMeClient());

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

  it("cor fora do pedido: erro com as cores válidas, nada marcado", async () => {
    const s = await comPrimeiraPrevia();
    expect(await chamar(s, ["Azul"])).toMatchObject({ status: "cor_fora_do_pedido", cores_validas: ["Prata", "Vermelho"] });
    expect(s.coresPedidasNaPrevia).toBeUndefined();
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
