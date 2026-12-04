import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { scoreDoLead, setBuscarScoreDoLead } from "../src/integrations/crm/lead.js";

const TEL = "5583999990000";
const original = { ...config.crm };

function responder(status: number, corpo: unknown) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(corpo), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  setBuscarScoreDoLead(null);
  config.crm.url = "http://crm.local";
  config.crm.segredo = "segredo-de-teste-123456";
});

afterEach(() => {
  Object.assign(config.crm, original);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setBuscarScoreDoLead(async () => {
    throw new Error("CRM desligado nos testes");
  });
});

describe("scoreDoLead", () => {
  it("sem CRM_URL: null e não chama a rede", async () => {
    config.crm.url = "";
    const fetch = responder(200, { score: 60 });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("segredo com menos de 16 caracteres: null e não chama a rede", async () => {
    config.crm.segredo = "curto";
    const fetch = responder(200, { score: 60 });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("chama a rota com o segredo e o telefone no corpo, nunca na URL", async () => {
    const fetch = responder(200, { score: 60 });
    await scoreDoLead(TEL);
    expect(fetch).toHaveBeenCalledWith(
      "http://crm.local/api/integracao/lead",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-crm-secret": "segredo-de-teste-123456" }),
        body: JSON.stringify({ telefone: TEL }),
      })
    );
  });

  it("200 com score: devolve o valor", async () => {
    responder(200, { score: 62 });
    expect(await scoreDoLead(TEL)).toEqual({ score: 62, indisponivel: false });
  });

  it("200 com score null: lead sem score, não é falha", async () => {
    responder(200, { score: null });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: false });
  });

  it.each([401, 404, 500])("HTTP %i: indisponível", async (status) => {
    responder(status, { erro: "x" });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: true });
  });

  it("prazo estourado: indisponível", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new DOMException("t", "TimeoutError"))));
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: true });
  });

  it("JSON inválido: indisponível", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: true });
  });

  it.each([[150], [-1], [55.5], ["60"], [undefined]])("score %s fora do contrato: indisponível", async (v) => {
    responder(200, v === undefined ? {} : { score: v });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: true });
  });

  it("guarda por 15 s, inclusive a falha", async () => {
    vi.useFakeTimers();
    const fetch = responder(500, {});
    await scoreDoLead(TEL);
    await scoreDoLead(TEL);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_001);
    await scoreDoLead(TEL);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("o cache é por telefone", async () => {
    setBuscarScoreDoLead(async (t) => {
      if (t === TEL) throw new Error("fora");
      return 70;
    });
    expect((await scoreDoLead(TEL)).indisponivel).toBe(true);
    expect(await scoreDoLead("5583988880000")).toEqual({ score: 70, indisponivel: false });
  });

  it("setBuscarScoreDoLead injeta e limpa o cache", async () => {
    config.crm.url = "";
    setBuscarScoreDoLead(async () => 80);
    expect((await scoreDoLead(TEL)).score).toBe(80);
    setBuscarScoreDoLead(async () => 40);
    expect((await scoreDoLead(TEL)).score).toBe(40);
  });

  it("função injetada que lança: indisponível", async () => {
    setBuscarScoreDoLead(async () => {
      throw new Error("fora");
    });
    expect(await scoreDoLead(TEL)).toEqual({ score: null, indisponivel: true });
  });
});
