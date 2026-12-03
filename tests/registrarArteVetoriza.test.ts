import { describe, it, expect, afterEach } from "vitest";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { registrarArteHandler } from "../src/tools/registrarArte.js";
import { addMessage, createInitialState } from "../src/agent/state.js";
import { setEncaminharParaDesign, type PedidoDesign } from "../src/integrations/crm/design.js";

// Task Módulo Design (24/11): "ao o usuário ir enviando as peças, a ferramenta de vetorização vai vetorizando"
function comArquivo(mime: string, nome = "logo.png") {
  const s = createInitialState("5583999990000");
  s.canal = "whatsapp";
  s.arquivosRecebidos = [{ nome, caminho: `data/artes/x/${nome}`, mime, bytes: 2048 }];
  addMessage(s, "user", `[ARQUIVO recebido: ${nome} (${mime}, 2 KB)]`);
  return s;
}

describe("logo registrada vai ao job de design para vetorizar", () => {
  let enviados: PedidoDesign[] = [];
  afterEach(() => setEncaminharParaDesign(null));
  const capturar = () => {
    enviados = [];
    setEncaminharParaDesign(async (p) => (enviados.push(p), { jobId: "j1", imagens: p.arquivos.length }));
  };

  it("imagem registrada: manda só ela ao CRM, origem LIA, e a resposta segue igual", async () => {
    capturar();
    const s = comArquivo("image/png");
    const r = await registrarArteHandler({ descricao_arquivo: "logo.png" }, s, new MockBrindeMeClient());
    await new Promise((ok) => setImmediate(ok));
    expect(r).toMatchObject({ status: "arte_registrada" });
    expect(enviados).toHaveLength(1);
    expect(enviados[0]).toMatchObject({ telefone: "5583999990000", origem: "LIA", pedidoRef: s.conversaId });
    expect(enviados[0].arquivos.map((a) => a.nome)).toEqual(["logo.png"]);
  });

  it("registrar a mesma arte de novo não reenvia", async () => {
    capturar();
    const s = comArquivo("image/png");
    await registrarArteHandler({ descricao_arquivo: "logo.png" }, s, new MockBrindeMeClient());
    await registrarArteHandler({ descricao_arquivo: "logo.png" }, s, new MockBrindeMeClient());
    await new Promise((ok) => setImmediate(ok));
    expect(enviados).toHaveLength(1);
  });

  it("PDF não vai (o vetorizador lê imagem)", async () => {
    capturar();
    const s = comArquivo("application/pdf", "logo.pdf");
    await registrarArteHandler({ descricao_arquivo: "logo.pdf" }, s, new MockBrindeMeClient());
    await new Promise((ok) => setImmediate(ok));
    expect(enviados).toHaveLength(0);
  });

  it("CRM fora do ar não derruba o registro", async () => {
    setEncaminharParaDesign(async () => {
      throw new Error("CRM respondeu 500");
    });
    const s = comArquivo("image/jpeg", "logo.jpg");
    const r = await registrarArteHandler({ descricao_arquivo: "logo.jpg" }, s, new MockBrindeMeClient());
    await new Promise((ok) => setImmediate(ok));
    expect(r).toMatchObject({ status: "arte_registrada" });
  });
});
