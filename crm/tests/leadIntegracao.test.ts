import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { GET } from "@/app/api/integracao/lead/route";
import { criarLead, limparBanco } from "./banco";

const SEGREDO = "segredo-da-integracao-123";
const TEL = "5583999990000";

beforeAll(() => {
  process.env.CRM_INTEGRATION_SECRET = SEGREDO;
});

const pedir = (telefone: string, segredo = SEGREDO) =>
  GET(new Request(`http://x/api/integracao/lead?telefone=${encodeURIComponent(telefone)}`, { headers: { "x-crm-secret": segredo } }));

async function leadComScore(phone: string, score: number | null, travado = false): Promise<string> {
  const id = await criarLead({ phone });
  await query("UPDATE leads SET lead_score = $2, score_locked = $3 WHERE id = $1", [id, score, travado]);
  return id;
}

describe("GET /api/integracao/lead", () => {
  beforeEach(limparBanco);

  it("401 sem o segredo certo", async () => {
    expect((await pedir(TEL, "errado-errado-errado")).status).toBe(401);
  });

  it("400 com menos de 10 dígitos", async () => {
    expect((await pedir("83 9999")).status).toBe(400);
  });

  it("lead inexistente: 200 com score null", async () => {
    const r = await pedir(TEL);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ score: null });
  });

  it("lead sem score ainda: null", async () => {
    await criarLead({ phone: TEL });
    expect(await (await pedir(TEL)).json()).toEqual({ score: null });
  });

  it("acha o lead com e sem o 9", async () => {
    await leadComScore(TEL, 62);
    expect(await (await pedir("558399990000")).json()).toEqual({ score: 62 });
    expect(await (await pedir("+55 (83) 99999-0000")).json()).toEqual({ score: 62 });
  });

  it("devolve o score travado por humano", async () => {
    await leadComScore(TEL, 30, true);
    expect(await (await pedir(TEL)).json()).toEqual({ score: 30 });
  });

  it("só o score sai, nada do lead", async () => {
    await leadComScore(TEL, 62);
    expect(Object.keys(await (await pedir(TEL)).json())).toEqual(["score"]);
  });

  it("dois leads com e sem o 9: vale o mais antigo", async () => {
    await leadComScore(TEL, 70);
    await leadComScore("558399990000", 20);
    expect(await (await pedir(TEL)).json()).toEqual({ score: 70 });
  });
});
