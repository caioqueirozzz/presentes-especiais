import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERTA_SESSAO_RECRIADA, MSG_AUDIO_FALHOU, Ponte, VARREDURAS_MORTAS_MAX, type OpcoesPonte } from "../src/whatsapp/ponte.js";
import { AgenteFalso } from "./helpers/agenteFalso.js";
import { WhatsAppFalso } from "./helpers/whatsappFalso.js";

const CLIENTE = "5583999990000@c.us";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]).toString("base64");

function montar(opcoes: Partial<OpcoesPonte> = {}) {
  const canal = new WhatsAppFalso();
  const agente = new AgenteFalso();
  const ponte = new Ponte(canal, agente, {
    artesDir: mkdtempSync(join(tmpdir(), "artes-")),
    liberados: [],
    lote: { silencioMs: 5_000, maxMs: 30_000, maxMensagens: 10 },
    avisoInstabilidadeMs: 600_000,
    enviosPorMinuto: 20,
    ...opcoes,
  });
  canal.aoMensagem((m) => void ponte.receber(m));
  return { canal, agente, ponte };
}

describe("ponte: falha não trava a conversa", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("disco que não grava: o agente recebe a recusa e a conversa segue", async () => {
    // Um arquivo no lugar da pasta: o mkdir lança
    const artesDir = join(mkdtempSync(join(tmpdir(), "artes-")), "ocupado");
    writeFileSync(artesDir, "x");
    const { canal, agente, ponte } = montar({ artesDir });
    await ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "minha logo", tipo: "midia", baixarMidia: async () => ({ mime: "image/png", base64: PNG }) }));
    await ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "recebeu?" }));
    await vi.runAllTimersAsync();
    expect(agente.lotes[0].mensagens.map((m) => m.texto)).toEqual([expect.stringMatching(/falha nossa ao baixar[\s\S]*minha logo/), "recebeu?"]);
  });

  it("transcritor que lança: sai o pedido de texto e a conversa segue", async () => {
    const { canal, agente, ponte } = montar({ transcritor: { transcrever: async () => Promise.reject(new Error("caiu")) } });
    const ouvindo = ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "", tipo: "audio", baixarMidia: async () => ({ mime: "audio/ogg", base64: PNG }) }));
    await ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "oi" }));
    await vi.runAllTimersAsync();
    await ouvindo;
    expect(canal.enviadas.map((e) => e.texto)).toContain(MSG_AUDIO_FALHOU);
    expect(agente.lotes[0].mensagens.map((m) => m.texto)).toEqual(["oi"]);
  });
});

describe("ponte: página do WhatsApp morta", () => {
  function comPaginaMorta(erro: string) {
    const m = montar();
    const recriadas: string[] = [];
    Object.assign(m.canal, { recriarSessao: async (motivo: string) => void recriadas.push(motivo) });
    const pendentes = vi.spyOn(m.canal, "pendentes").mockRejectedValue(new Error(erro));
    return { ...m, recriadas, pendentes };
  }

  it("só na 3ª varredura seguida recria a sessão, uma vez, e avisa quando volta", async () => {
    const { canal, ponte, recriadas, pendentes } = comPaginaMorta("Attempted to use detached Frame 'ABC'.");
    for (let i = 1; i < VARREDURAS_MORTAS_MAX; i++) await ponte.varrer();
    expect(recriadas).toHaveLength(0);
    await ponte.varrer();
    expect(recriadas).toHaveLength(1);
    pendentes.mockResolvedValue([]);
    await ponte.varrer();
    expect(canal.enviadas.map((e) => e.texto)).toContain(ALERTA_SESSAO_RECRIADA);
    await ponte.salvarAgora();
  });

  it("outro erro não conta", async () => {
    const { ponte, recriadas } = comPaginaMorta("timeout");
    for (let i = 0; i < 5; i++) await ponte.varrer();
    expect(recriadas).toHaveLength(0);
  });
});
