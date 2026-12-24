import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { createInitialState, type ConversationState } from "../src/agent/state.js";
import { runTurn } from "../src/agent/runTurn.js";
import { MENSAGEM_AJUSTE, ajustarPreviaHandler, previaAjusteLigada } from "../src/tools/ajustarPrevia.js";
import { MENSAGEM_ENCAMINHADO } from "../src/tools/encaminharDesign.js";
import { setPreviaCrm, type PedidoAjuste } from "../src/integrations/crm/previa.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { Logger } from "../src/logging/logger.js";
import type { LLMMessage, LLMResponse } from "../src/llm/types.js";
import { ScriptedLLM, endTurn } from "./helpers/llmRoteirizado.js";

const TEL = "5583999990000";
const LINHA =
  "Se o cliente pedir mudança na prévia que recebeu (logo maior, outra posição, um detalhe do produto), chame ajustar_previa com uma mudança por item. Para ver o produto em outra cor, chame previa_outras_cores. Para ver a logo em outro produto ou modelo, chame previa_outro_produto: não é ajuste nem caso de transferir.";

function estado(pedidas = 1): ConversationState {
  const s = createInitialState(TEL);
  s.canal = "whatsapp";
  s.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas, ultimaId: `pv-${pedidas}` }];
  return s;
}

let ajustes: PedidoAjuste[] = [];
let fora = false;
beforeEach(() => {
  ajustes = [];
  fora = false;
  setPreviaCrm({
    async pedir() {
      throw new Error("não usado");
    },
    async ajustar(p) {
      if (fora) throw new Error("CRM fora");
      ajustes.push(p);
      return p.escalar ? { jobId: "job-1" } : { previaId: `pv-${ajustes.length + 1}`, versao: 2 };
    },
  });
});
const chave = process.env.PREVIA_AJUSTE;
afterEach(() => {
  setPreviaCrm(null);
  if (chave === undefined) delete process.env.PREVIA_AJUSTE;
  else process.env.PREVIA_AJUSTE = chave;
});

describe("ajustarPreviaHandler", () => {
  const cliente = new MockBrindeMeClient();

  it("sem prévia devolve sem_previa", async () => {
    const r = await ajustarPreviaHandler({ instrucao: "logo maior" }, createInitialState(TEL), cliente);
    expect(r.status).toBe("sem_previa");
    expect(ajustes).toHaveLength(0);
  });

  it("com pedidas 1 pede o ajuste a partir da última prévia e atualiza o par", async () => {
    const s = estado(1);
    const r = await ajustarPreviaHandler({ instrucao: "logo maior" }, s, cliente);
    expect(r).toEqual({ status: "ajuste_pedido", mensagem: MENSAGEM_AJUSTE });
    expect(MENSAGEM_AJUSTE).toBe("Vou ajustar e te mando a nova prévia aqui em instantes.");
    expect(ajustes[0]).toEqual({
      telefone: TEL,
      baseId: "pv-1",
      idempotencia: `${s.conversaId}:arte-1:prod-001:v2`,
      instrucao: "logo maior",
    });
    expect(s.previas![0]).toMatchObject({ pedidas: 2, ultimaId: "pv-2" });
  });

  it("com pedidas 3 escala: marca escalada e devolve a mensagem do encaminhamento", async () => {
    const s = estado(3);
    const r = await ajustarPreviaHandler({ instrucao: "nas costas" }, s, cliente);
    expect(r).toEqual({ status: "encaminhado", mensagem: MENSAGEM_ENCAMINHADO });
    expect(ajustes[0]).toMatchObject({ baseId: "pv-3", escalar: true, instrucao: "nas costas", idempotencia: `${s.conversaId}:arte-1:prod-001:escalar` });
    expect(s.previas![0].escalada).toBe(true);
  });

  it("depois de escalar não pede de novo", async () => {
    const s = estado(3);
    s.previas![0].escalada = true;
    const r = await ajustarPreviaHandler({ instrucao: "maior" }, s, cliente);
    expect(r.status).toBe("encaminhado");
    expect(ajustes).toHaveLength(0);
  });

  it("CRM fora devolve erro com instrução de transferir", async () => {
    fora = true;
    const s = estado(1);
    const r = await ajustarPreviaHandler({ instrucao: "maior" }, s, cliente);
    expect(r.status).toBe("erro");
    expect(r.instrucao).toContain("transferir_humano");
    expect(s.previas![0].pedidas).toBe(1);
  });
});

class LLMQueVeFerramentas extends ScriptedLLM {
  ferramentas: string[][] = [];
  override async chat(params: { messages: LLMMessage[]; system?: string; tools?: Array<{ name: string }> }): Promise<LLMResponse> {
    this.ferramentas.push((params.tools ?? []).map((t) => t.name));
    return super.chat(params);
  }
}

describe("chave PREVIA_AJUSTE", () => {
  const turno = async () => {
    const s = createInitialState(TEL);
    const llm = new LLMQueVeFerramentas([endTurn("ok")]);
    await runTurn("oi", s, llm, new MockBrindeMeClient(), new Logger(s.conversaId));
    return llm;
  };

  it("desligada: o modelo não recebe ajustar_previa e o prompt não tem a linha nem marcador", async () => {
    delete process.env.PREVIA_AJUSTE;
    expect(previaAjusteLigada()).toBe(false);
    const llm = await turno();
    expect(llm.ferramentas[0]).not.toContain("ajustar_previa");
    expect(llm.ferramentas[0]).toContain("registrar_arte");
    expect(llm.sistemas[0]).not.toContain("ajustar_previa");
    expect(llm.sistemas[0]).not.toContain("{{");
  });

  it("desligada: o prompt fica igual ao system.md de antes, sem o marcador", () => {
    const md = readFileSync(join(__dirname, "../src/agent/prompt/system.md"), "utf-8");
    expect(md.match(/\{\{LINHA_PREVIA\}\}/g)).toHaveLength(1);
    expect(md).toMatch(/mesmo que o cliente também mande a logo dele\.\{\{LINHA_PREVIA\}\}\r?\n/);
  });

  it("ligada: recebe a ferramenta e a linha", async () => {
    process.env.PREVIA_AJUSTE = "1";
    const llm = await turno();
    expect(llm.ferramentas[0]).toContain("ajustar_previa");
    expect(llm.sistemas[0]).toContain(`mesmo que o cliente também mande a logo dele. ${LINHA}`);
  });
});

describe("cenários de eval da prévia", () => {
  it("59 a 61 existem, têm o campo previa_enviada_antes_da_mensagem e só esperam ferramentas", () => {
    const dir = join(__dirname, "../evals/scenarios");
    const nomes = readdirSync(dir).filter((f) => /^(59|60|61)_previa/.test(f));
    expect(nomes).toHaveLength(3);
    for (const n of nomes) {
      const c = JSON.parse(readFileSync(join(dir, n), "utf-8"));
      expect(Number.isInteger(c.previa_enviada_antes_da_mensagem)).toBe(true);
      expect(c.previa_enviada_antes_da_mensagem).toBeLessThan(c.mensagens.length);
      expect(c.expectativas.length).toBeGreaterThan(0);
    }
  });
});
