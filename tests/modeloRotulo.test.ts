import { afterEach, describe, it, expect } from "vitest";
import { config } from "../src/config.js";
import {
  MODELO_ROTULO_PADRAO,
  modeloRotulo,
  problemaModeloRotulo,
  rotularEmLote,
  rotularProduto,
  type ClienteRotulo,
} from "../src/llm/rotulador.js";
import { classificarComModelo } from "../src/agent/perguntasDeDesign.js";
import { verificarAmbiente, type FatosAmbiente } from "../src/operacao/verificacaoAmbiente.js";

type Body = Parameters<ClienteRotulo["chat"]["completions"]["create"]>[0];

function clienteFalso(conteudo: string) {
  const bodies: Body[] = [];
  const cliente: ClienteRotulo = {
    chat: { completions: { create: async (b) => (bodies.push(b), { choices: [{ message: { content: conteudo } }] }) } },
  };
  return { cliente, bodies };
}

const CANECA = { id: "p1", nome: "Caneca de Porcelana 325ml", categorias: ["Canecas"], descricao: "" };

describe("LLM_MODEL_ROTULO", () => {
  const original = config.llmModelRotulo;
  afterEach(() => {
    config.llmModelRotulo = original;
  });

  it("vazia vale o gpt-5.6-luna; preenchida vale o valor, sem espaços nas pontas", () => {
    expect(modeloRotulo("")).toBe(MODELO_ROTULO_PADRAO);
    expect(modeloRotulo(undefined)).toBe("gpt-5.6-luna");
    expect(modeloRotulo(" gpt-6-luna ")).toBe("gpt-6-luna");
    expect(modeloRotulo("ft:gpt-4o-mini:loja::abc123")).toBe("ft:gpt-4o-mini:loja::abc123");
  });

  it("valor que não é id de modelo lança com a explicação", () => {
    for (const ruim of ["gpt 6 luna", "gpt-6-luna,gpt-4o-mini", '"gpt-6-luna"']) {
      expect(problemaModeloRotulo(ruim)).toMatch(/LLM_MODEL_ROTULO=.*não é um id de modelo/);
      expect(() => modeloRotulo(ruim)).toThrow(/LLM_MODEL_ROTULO/);
    }
  });

  it("rotulagem em lote com a variável inválida para antes de chamar a OpenAI, em vez de falhar produto a produto", async () => {
    config.llmModelRotulo = "gpt 6";
    const { cliente, bodies } = clienteFalso('{"tipo":"caneca"}');
    await expect(rotularEmLote(cliente, [CANECA])).rejects.toThrow(/LLM_MODEL_ROTULO/);
    expect(bodies).toHaveLength(0);
  });

  it("rotulagem usa o modelo da variável", async () => {
    config.llmModelRotulo = "gpt-6-luna";
    const { cliente, bodies } = clienteFalso('{"tipo":"caneca"}');
    const r = await rotularEmLote(cliente, [CANECA]);
    expect(r.tipos.get("p1")).toBe("caneca");
    expect(bodies[0].model).toBe("gpt-6-luna");
  });
});

describe("corpo da chamada curta conforme o modelo", () => {
  it("gpt-4o-mini: como antes (sem reasoning_effort); o classificador de arte mantém temperature 0", async () => {
    const rotulo = clienteFalso('{"tipo":"caneca"}');
    await rotularProduto(rotulo.cliente, CANECA, [], "gpt-4o-mini");
    expect(rotulo.bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(rotulo.bodies[0]).not.toHaveProperty("temperature");

    const arte = clienteFalso('{"tem_arte":true}');
    expect(await classificarComModelo(arte.cliente, ["quero com a logo da empresa"], "gpt-4o-mini")).toBe(true);
    expect(arte.bodies[0]).toMatchObject({ model: "gpt-4o-mini", temperature: 0, max_completion_tokens: 20 });
    expect(arte.bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("modelo de raciocínio: reasoning_effort none e sem temperature (que ele recusa)", async () => {
    const rotulo = clienteFalso('{"tipo":"caneca"}');
    await rotularProduto(rotulo.cliente, CANECA, [], "gpt-6-luna");
    expect(rotulo.bodies[0]).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none" });

    const arte = clienteFalso('{"tem_arte":false}');
    expect(await classificarComModelo(arte.cliente, ["não tenho logo"], "gpt-6-luna")).toBe(false);
    expect(arte.bodies[0]).toMatchObject({ reasoning_effort: "none" });
    expect(arte.bodies[0]).not.toHaveProperty("temperature");
  });
});

describe("verificar:env com LLM_MODEL_ROTULO", () => {
  const FATOS: FatosAmbiente = { temArquivoEnv: true, produtosNoIndice: 10, itensAprovados: 1, suspenso: false, ferramentasDesligadasRuntime: [] };
  const ENV = { OPENAI_API_KEY: "sk-proj-abc", LLM_MODEL: "gpt-6-luna", LLM_REASONING: "none" };
  const doRotulo = (env: Record<string, string>) =>
    verificarAmbiente(env, FATOS, { producao: false }).filter((a) => a.item === "LLM_MODEL_ROTULO");

  it("vazia ou igual ao padrão: nada a dizer", () => {
    expect(doRotulo(ENV)).toEqual([]);
    expect(doRotulo({ ...ENV, LLM_MODEL_ROTULO: "gpt-5.6-luna" })).toEqual([]);
  });

  it("inválida é ERRO (barra a partida)", () => {
    expect(doRotulo({ ...ENV, LLM_MODEL_ROTULO: "gpt 6" }).map((a) => a.gravidade)).toEqual(["erro"]);
  });

  it("outro modelo é aviso: a busca muda para os produtos novos", () => {
    const [a] = doRotulo({ ...ENV, LLM_MODEL_ROTULO: "gpt-6-luna" });
    expect(a).toMatchObject({ gravidade: "aviso" });
    expect(a.mensagem).toMatch(/compare a busca/);
  });
});
