import { describe, expect, it } from "vitest";
import { query } from "@/lib/db";
import { phoneVariants } from "@/lib/orders";

describe("variantes do telefone", () => {
  it("celular: com e sem o nono dígito", () => {
    expect(phoneVariants("5583987654321").sort()).toEqual(["558387654321", "5583987654321"]);
    expect(phoneVariants("558387654321").sort()).toEqual(["558387654321", "5583987654321"]);
  });

  it("fixo não vira celular de outra pessoa, nem o contrário", () => {
    expect(phoneVariants("558332221111")).toEqual(["558332221111"]);
    expect(phoneVariants("5583932221111")).toEqual(["5583932221111"]);
  });
});

it("banco fora na primeira consulta: a seguinte tenta de novo", async () => {
  const g = globalThis as unknown as { __crmDriver?: Promise<unknown> };
  const [driver, url, migrar] = [g.__crmDriver, process.env.DATABASE_URL, process.env.MIGRAR_NA_PARTIDA];
  g.__crmDriver = undefined;
  process.env.DATABASE_URL = "postgres://x:x@127.0.0.1:1/x";
  process.env.MIGRAR_NA_PARTIDA = "1";
  try {
    await expect(query("SELECT 1")).rejects.toThrow();
    expect(g.__crmDriver).toBeUndefined();
  } finally {
    g.__crmDriver = driver;
    process.env.DATABASE_URL = url;
    if (migrar === undefined) delete process.env.MIGRAR_NA_PARTIDA;
    else process.env.MIGRAR_NA_PARTIDA = migrar;
  }
});
