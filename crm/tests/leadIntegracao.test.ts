import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { POST } from "@/app/api/integracao/lead/route";
import { POST as DESIGN } from "@/app/api/integracao/design/route";
import { POST as PEDIDOS } from "@/app/api/integracao/pedidos/route";
import { criarLead, limparBanco } from "./banco";

const SEGREDO = "segredo-da-integracao-123";
const TEL = "5583999990000";

beforeAll(() => {
  process.env.CRM_INTEGRATION_SECRET = SEGREDO;
});

const pedir = (telefone: string, segredo = SEGREDO) =>
  POST(
    new Request("http://x/api/integracao/lead", {
      method: "POST",
      headers: { "x-crm-secret": segredo, "content-type": "application/json" },
      body: JSON.stringify({ telefone }),
    })
  );

async function leadComScore(phone: string, score: number | null, travado = false): Promise<string> {
  const id = await criarLead({ phone });
  await query("UPDATE leads SET lead_score = $2, score_locked = $3 WHERE id = $1", [id, score, travado]);
  return id;
}

describe("POST /api/integracao/lead", () => {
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

  it("dois leads com e sem o 9: vale o do número exato da conversa", async () => {
    await leadComScore(TEL, 70);
    await leadComScore("558399990000", 20);
    expect(await (await pedir(TEL)).json()).toEqual({ score: 70 });
    expect(await (await pedir("558399990000")).json()).toEqual({ score: 20 });
  });


  it("telefone no corpo, nunca na URL", async () => {
    await leadComScore(TEL, 62);
    const r = await POST(new Request(`http://x/api/integracao/lead?telefone=${TEL}`, { method: "POST", headers: { "x-crm-secret": SEGREDO } }));
    expect(r.status).toBe(400);
  });
});

describe("POST /api/integracao/design escolhe o lead da conversa", () => {
  beforeEach(limparBanco);

  it("dois leads com e sem o 9: o job abre no do número exato", async () => {
    await criarLead({ phone: TEL });
    const doNumero = await criarLead({ phone: "558399990000" });
    const form = new FormData();
    form.set("telefone", "558399990000");
    form.set("origem", "LIA");
    const r = await DESIGN(new Request("http://x/api/integracao/design", { method: "POST", headers: { "x-crm-secret": SEGREDO }, body: form }));
    expect(r.status).toBe(200);
    const jobs = await query<{ lead_id: string }>("SELECT lead_id FROM design_jobs");
    expect(jobs.map((j) => j.lead_id)).toEqual([doNumero]);
  });

  it("pedido_ref do agente separa os jobs por pedido", async () => {
    await criarLead({ phone: TEL });
    for (const ref of ["pedido-a", "pedido-b", "pedido-a"]) {
      const form = new FormData();
      form.set("telefone", TEL);
      form.set("origem", "LIA");
      form.set("pedido_ref", ref);
      expect((await DESIGN(new Request("http://x/api/integracao/design", { method: "POST", headers: { "x-crm-secret": SEGREDO }, body: form }))).status).toBe(200);
    }
    const jobs = await query<{ pedido_ref: string }>("SELECT pedido_ref FROM design_jobs ORDER BY created_at");
    expect(jobs.map((j) => j.pedido_ref)).toEqual(["pedido-a", "pedido-b"]);
  });
});

describe("POST /api/integracao/pedidos", () => {
  beforeEach(limparBanco);
  const pedidos = (corpo: unknown, url = "http://x/api/integracao/pedidos") =>
    PEDIDOS(new Request(url, { method: "POST", headers: { "x-crm-secret": SEGREDO, "content-type": "application/json" }, body: JSON.stringify(corpo) }));

  it("telefone e contexto no corpo", async () => {
    const r = await pedidos({ telefone: TEL, contexto: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ pedidos: [] });
  });

  it("telefone só na URL: 400", async () => {
    expect((await pedidos({}, `http://x/api/integracao/pedidos?telefone=${TEL}`)).status).toBe(400);
  });
});
