import { describe, expect, it } from "vitest";
import { createInitialState } from "../src/agent/state.js";
import { formatarAvisoTransferencia } from "../src/api/resumoAtendente.js";
import type { BrindeMeClient } from "../src/integrations/brindeme/client.js";
import { PREVIA_ILUSTRATIVA_ATENDENTE, transferirHumanoHandler, type ResumoTransferencia } from "../src/tools/transferirHumano.js";

const client = { listAdmins: async () => [] } as unknown as BrindeMeClient;

async function transferir(observacao: string | undefined, comPrevia = true) {
  const s = createInitialState("5583999990000");
  if (comPrevia) s.previas = [{ arteRef: "arte-1", produtoId: "prod-001", produtoNome: "Caneca", pedidas: 1, ultimaId: "pv-1" }];
  const r = await transferirHumanoHandler({ motivo: "outro", prioridade: "normal", observacao }, s, client);
  const resumo = (r as { resumo_para_atendente: ResumoTransferencia }).resumo_para_atendente;
  return { noEstado: s.ultimaTransferencia!.observacao, noResumo: resumo.observacao, aviso: formatarAvisoTransferencia("5583999990000", resumo) };
}

/** O CRM mostra a observação do resumo pendente ou a do estado (crm/src/lib/ingest.ts): as duas precisam estar certas. */
describe("prévia aprovada não vira arte aprovada na transferência (SP-26)", () => {
  it.each([
    ["Cliente confirmou, arte aprovada", "Cliente confirmou, prévia aprovada."],
    ["Arte aprovada pelo cliente.", "Prévia aprovada pelo cliente."],
    ["arte final já foi aprovada", "prévia já foi aprovada."],
    ["A arte está aprovada; 50 canecas", "A prévia está aprovada; 50 canecas."],
    ["O cliente aprovou a arte final e quer produção", "O cliente aprovou a prévia e quer produção."],
  ])("%s", async (escrita, esperada) => {
    const r = await transferir(escrita);
    expect(r.noEstado).toBe(`${esperada} ${PREVIA_ILUSTRATIVA_ATENDENTE}`);
    expect(r.noResumo).toBe(r.noEstado);
    expect(r.aviso).not.toMatch(/arte (final )?aprovada/i);
  });

  it("sem observação da Lia, a nota vai sozinha", async () => {
    expect((await transferir(undefined)).noEstado).toBe(PREVIA_ILUSTRATIVA_ATENDENTE);
  });

  it("o aviso da equipe traz a nota uma vez só", async () => {
    expect((await transferir("arte aprovada")).aviso.split(PREVIA_ILUSTRATIVA_ATENDENTE)).toHaveLength(2);
  });

  it("arte ainda não aprovada continua como a Lia escreveu", async () => {
    expect((await transferir("arte não aprovada, quer mudar a cor")).noEstado).toContain("arte não aprovada, quer mudar a cor.");
  });

  it("sem prévia no pedido, a observação não muda", async () => {
    const r = await transferir("arte aprovada", false);
    expect(r.noEstado).toBe("arte aprovada");
    expect(r.noResumo).toBe("arte aprovada");
    expect((await transferir(undefined, false)).noEstado).toBeUndefined();
  });
});
