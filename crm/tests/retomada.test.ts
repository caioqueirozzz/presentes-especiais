import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ponte = vi.hoisted(() => ({
  chamadas: [] as Array<{ path: string; body?: Record<string, unknown> }>,
  estado: "CONECTADO",
  lia: { modo: "ligada", numerosTeste: [] as string[] },
  envio: null as null | { ok: false; status: number; error: string; offline: boolean },
}));
vi.mock("@/lib/whatsapp", () => ({
  callPonte: async (path: string, body?: Record<string, unknown>) => {
    ponte.chamadas.push({ path, body });
    if (path === "/status") return { ok: true, data: { estado: ponte.estado } };
    if (path === "/lia") return { ok: true, data: ponte.lia };
    return ponte.envio ?? { ok: true, data: { ok: true } };
  },
}));

import { one, query } from "@/lib/db";
import { horarioComercial, retomarUmLead, TEXTO_RETOMADA, zerarIntervalo } from "@/lib/retomada";
import { criarLead, limparBanco } from "./banco";

// Quarta, 14h de Brasília
const AGORA = new Date("2026-12-23T17:00:00Z");

async function leadParado(p: { score?: number | null; horas?: number; doCliente?: boolean; phone?: string; agentMode?: "ia" | "humano"; extra?: string } = {}): Promise<string> {
  const id = await criarLead({ phone: p.phone, agentMode: p.agentMode });
  const horas = p.horas ?? 25;
  await query(
    `UPDATE leads SET lead_score = $2, last_message_from_client = $3,
       last_message_at = NOW() - make_interval(hours => $4)${p.extra ? `, ${p.extra}` : ""} WHERE id = $1`,
    [id, p.score === undefined ? 50 : p.score, p.doCliente ?? false, horas]
  );
  await query(
    "INSERT INTO messages (lead_id, external_id, author, body, sent_at) VALUES ($1, 'c1', 'CLIENTE', 'oi', NOW() - make_interval(hours => $2))",
    [id, horas + 1]
  );
  return id;
}
const envios = () => ponte.chamadas.filter((c) => c.path === "/enviar-previa");
const rodar = () => {
  zerarIntervalo();
  return retomarUmLead(AGORA);
};
const evento = (id: string) => one<{ data: { resultado: string } }>("SELECT data FROM lead_events WHERE lead_id = $1 AND type = 'RETOMADA'", [id]);

beforeEach(async () => {
  await limparBanco();
  Object.assign(ponte, { chamadas: [], estado: "CONECTADO", lia: { modo: "ligada", numerosTeste: [] }, envio: null });
  process.env.RETOMADA_LIGADA = "1";
});
afterEach(() => {
  delete process.env.RETOMADA_LIGADA;
});

describe("retomada de leads parados", () => {
  it("desligada por padrão: nem consulta a ponte", async () => {
    delete process.env.RETOMADA_LIGADA;
    await leadParado();
    expect(await rodar()).toBe(false);
    expect(ponte.chamadas).toEqual([]);
  });

  it.each([["morno", 40], ["frio", 10], ["frio sem ponto", 0]])("%s (%i) há 25 h sem responder recebe a mensagem, e o histórico registra", async (_n, score) => {
    const id = await leadParado({ score, phone: "5583999990000" });
    expect(await rodar()).toBe(true);
    expect(envios()[0].body).toMatchObject({ telefone: "5583999990000", legenda: TEXTO_RETOMADA, nota: TEXTO_RETOMADA });
    expect(envios()[0].body).not.toHaveProperty("url");
    expect((await evento(id))?.data.resultado).toBe("enviada");
  });

  it.each<[string, Parameters<typeof leadParado>[0]]>([
    ["quente", { score: 70 }],
    ["sem temperatura", { score: null }],
    ["há 23 h", { horas: 23 }],
    ["parado há mais de 4 dias", { horas: 97 }],
    ["a última mensagem é do cliente", { doCliente: true }],
    ["com atendente", { agentMode: "humano" }],
    ["esperando a equipe", { extra: "needs_attention = true" }],
    ["desqualificado", { extra: "qualification_status = 'DISQUALIFIED'" }],
    ["em orçamento", { extra: "stage = 'ORCAMENTO'" }],
  ])("não envia: %s", async (_n, p) => {
    await leadParado(p);
    expect(await rodar()).toBe(false);
    expect(envios()).toEqual([]);
  });

  it("com pedido em andamento não envia; com pedido entregue envia", async () => {
    const id = await leadParado();
    await query("INSERT INTO orders (lead_id, phone, title, stage) VALUES ($1, '5583999990000', 'canecas', 'PRODUCAO')", [id]);
    expect(await rodar()).toBe(false);
    await query("UPDATE orders SET stage = 'ENTREGUE'");
    expect(await rodar()).toBe(true);
  });

  it("uma tentativa por silêncio: só volta a valer se o cliente escrever de novo", async () => {
    const id = await leadParado();
    await rodar();
    expect(await rodar()).toBe(false);
    // O cliente respondeu e sumiu outra vez por 25 h
    await query("UPDATE lead_events SET created_at = NOW() - INTERVAL '50 hours' WHERE lead_id = $1", [id]);
    expect(await rodar()).toBe(true);
    expect(envios()).toHaveLength(2);
  });

  it("um lead por minuto", async () => {
    await leadParado();
    await leadParado();
    zerarIntervalo();
    expect(await retomarUmLead(AGORA)).toBe(true);
    expect(await retomarUmLead(new Date(AGORA.getTime() + 30_000))).toBe(false);
    expect(await retomarUmLead(new Date(AGORA.getTime() + 61_000))).toBe(true);
  });

  it.each(["WhatsApp fora do ar", "Lia desligada"])("%s: não gasta a tentativa do cliente", async (caso) => {
    const id = await leadParado();
    if (caso === "Lia desligada") ponte.lia.modo = "desligada";
    else ponte.estado = "RECONECTANDO";
    expect(await rodar()).toBe(false);
    expect(await evento(id)).toBeNull();
  });

  it("modo teste: só os números de teste", async () => {
    ponte.lia = { modo: "teste", numerosTeste: ["5583999990001"] };
    await leadParado({ phone: "5583999990000", horas: 30 });
    await leadParado({ phone: "5583999990001" });
    expect(await rodar()).toBe(true);
    expect(envios().map((e) => e.body!.telefone)).toEqual(["5583999990001"]);
    expect(await rodar()).toBe(false);
  });

  it.each([
    ["atendente", { ok: false as const, status: 409, error: "atendente", offline: false }],
    ["falhou", { ok: false as const, status: 502, error: "A prévia não saiu pelo WhatsApp.", offline: false }],
  ])("ponte recusa (%s): fica registrado e não tenta de novo", async (resultado, envio) => {
    const id = await leadParado();
    ponte.envio = envio;
    await rodar();
    expect((await evento(id))?.data.resultado).toBe(resultado);
    expect(await rodar()).toBe(false);
  });

  it.each([
    ["2026-12-23T12:00:00Z", true], // quarta 9h
    ["2026-12-23T11:59:00Z", false], // quarta 8h59
    ["2026-12-23T21:00:00Z", false], // quarta 18h
    ["2026-12-26T15:00:00Z", false], // sábado
  ])("horário comercial em %s: %j", (quando, vale) => {
    expect(horarioComercial(new Date(quando))).toBe(vale);
  });
});
