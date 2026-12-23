import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { criarServidorAgente, type OpcoesServidor } from "../src/contrato/servidorHttp.js";
import { AgenteEco } from "../src/duble/eco.js";
import { criarClienteHttp, pedirEsquecimento } from "../src/whatsapp/agenteHttp.js";
import { derrubarServidor, pedido } from "./helpers/bateriaContrato.js";

const SEGREDO = "segredo-de-teste-123";
const TEL = "5583999990000";

async function comServidor(opcoes: OpcoesServidor, fn: (base: string, esquecidos: string[]) => Promise<void>) {
  const esquecidos: string[] = [];
  const agente = Object.assign(new AgenteEco(), { esquecer: async (t: string) => void esquecidos.push(t) });
  const servidor = criarServidorAgente(agente, () => {}, opcoes);
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(servidor.address() as AddressInfo).port}`, esquecidos);
  } finally {
    await derrubarServidor(servidor);
  }
}

describe("segredo entre a ponte e o agente", () => {
  it("sem ele ou com outro: 401; com ele: ok; a saúde fica aberta", () =>
    comServidor({ segredo: SEGREDO }, async (base) => {
      expect(await criarClienteHttp(base, 2_000).enviarLote(pedido(TEL, ["a1"]))).toMatchObject({ tipo: "falha", motivo: expect.stringContaining("http_401") });
      expect((await criarClienteHttp(base, 2_000, "outro-segredo-qualquer").enviarLote(pedido(TEL, ["a1"]))).tipo).toBe("falha");
      expect((await criarClienteHttp(base, 2_000, SEGREDO).enviarLote(pedido(TEL, ["a1"]))).tipo).toBe("ok");
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
    }));

  it("evento com segredo errado é falha a repetir, não recusa definitiva", () =>
    comServidor({ segredo: SEGREDO }, async (base) => {
      const r = await criarClienteHttp(base, 2_000).enviarEvento({ tipo: "devolver", telefone: TEL });
      expect(r).toEqual({ tipo: "falha", motivo: "http_401" });
    }));

  it("esquecer: exige o segredo, repassa o telefone, e agente desligado é 'fora'", async () => {
    // Servidor que sobe e desce sem receber nada: sobra uma porta fechada, sem conexão antiga a reaproveitar
    let fechada = "";
    await comServidor({}, async (base) => void (fechada = base));
    await comServidor({ segredo: SEGREDO }, async (base, esquecidos) => {
      expect(await pedirEsquecimento(base, "", TEL)).toBe("http_401");
      expect(await pedirEsquecimento(base, SEGREDO, TEL)).toBe("ok");
      expect(esquecidos).toEqual([TEL]);
    });
    expect(await pedirEsquecimento(fechada, SEGREDO, TEL)).toBe("fora");
  });
});

describe("arquivo do pedido", () => {
  it("só de dentro da pasta de artes", async () => {
    const raiz = mkdtempSync(join(tmpdir(), "artes-"));
    const artes = join(raiz, "artes");
    mkdirSync(join(artes, TEL), { recursive: true });
    const dentro = join(artes, TEL, "logo.png");
    const fora = join(raiz, ".env");
    writeFileSync(dentro, "x");
    writeFileSync(fora, "x");
    await comServidor({ artesDir: artes }, async (base) => {
      const enviar = async (id: string, caminho: string) => {
        const p = pedido(TEL, [id]);
        p.mensagens[0].arquivo = { caminho, mime: "image/png", bytes: 1, nome: "logo.png" };
        return criarClienteHttp(base, 2_000).enviarLote(p);
      };
      expect((await enviar("b1", dentro)).tipo).toBe("ok");
      expect((await enviar("b2", join(artes, TEL, "ja-apagado.png"))).tipo).toBe("ok");
      for (const [id, c] of [["b3", fora], ["b4", join(artes, "..", ".env")], ["b5", `${artes}-outra/x.png`]]) {
        expect(await enviar(id, c)).toMatchObject({ tipo: "falha", motivo: expect.stringContaining("http_400") });
      }
    });
  });
});
