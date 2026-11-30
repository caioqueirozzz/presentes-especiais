import { beforeEach, describe, expect, it } from "vitest";
import { one, query } from "@/lib/db";
import { ingestConversation } from "@/lib/ingest";
import { criarLead, criarUsuario, limparBanco } from "./banco";

const TEL = "5583999990000";
const conversa = (ciclo: number) => ({
  estado: { telefone: TEL, ciclo, historico: [{ role: "user", content: "oi, gostaria de fazer um novo pedido", timestamp: new Date().toISOString() }] },
});
const avisos = async () => (await query<{ n: number }>("SELECT COUNT(*)::int AS n FROM notifications WHERE title = 'Cliente voltou para um novo pedido'"))[0].n;

describe("ciclo novo vindo da Lia", () => {
  beforeEach(async () => {
    await limparBanco();
    await criarUsuario({ role: "ADMIN" });
  });

  it("lead que nunca fechou um ciclo: só anota o ciclo, sem reiniciar nem avisar", async () => {
    const id = await criarLead({ phone: TEL });
    await query("UPDATE leads SET stage = 'ORCAMENTO', estimated_value = 500 WHERE id = $1", [id]);
    await ingestConversation(conversa(1) as never);
    const lead = await one<{ stage: string; purchase_cycle: number }>("SELECT stage, purchase_cycle FROM leads WHERE id = $1", [id]);
    expect(lead).toEqual({ stage: "ORCAMENTO", purchase_cycle: 1 });
    expect(await avisos()).toBe(0);
  });

  it("cliente que já ganhou: volta para NOVO, guarda a venda e avisa", async () => {
    const id = await criarLead({ phone: TEL });
    await query("UPDATE leads SET stage = 'GANHO', won_value = 900, won_at = NOW() WHERE id = $1", [id]);
    await ingestConversation(conversa(1) as never);
    const lead = await one<{ stage: string; purchase_cycle: number }>("SELECT stage, purchase_cycle FROM leads WHERE id = $1", [id]);
    expect(lead).toEqual({ stage: "NOVO", purchase_cycle: 1 });
    expect((await query("SELECT 1 FROM lead_sales WHERE lead_id = $1", [id])).length).toBe(1);
    expect(await avisos()).toBe(1);
  });

  it("lead perdido: volta para NOVO e avisa", async () => {
    const id = await criarLead({ phone: TEL });
    await query("UPDATE leads SET stage = 'PERDIDO', lost_at = NOW() WHERE id = $1", [id]);
    await ingestConversation(conversa(1) as never);
    expect((await one<{ stage: string }>("SELECT stage FROM leads WHERE id = $1", [id]))?.stage).toBe("NOVO");
    expect(await avisos()).toBe(1);
  });
});
