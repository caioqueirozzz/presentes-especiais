import { describe, expect, it } from "vitest";
import { runMigrations } from "@/lib/db";

function alvo(falhaEm?: RegExp) {
  const chamadas: string[] = [];
  return {
    chamadas,
    target: {
      query: async (text: string) => {
        chamadas.push(text.split("(")[0].trim());
        return [];
      },
      exec: async (text: string) => {
        if (falhaEm?.test(text)) throw new Error("migration quebrada");
        chamadas.push(/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) ? text : "exec");
      },
    },
  };
}

describe("trava das migrations", () => {
  it("com trava: transação com advisory lock, fechada com COMMIT", async () => {
    const { chamadas, target } = alvo();
    const aplicadas = await runMigrations(target, { trava: true });
    expect(aplicadas.length).toBeGreaterThan(0);
    expect(chamadas.slice(0, 2)).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock"]);
    expect(chamadas.at(-1)).toBe("COMMIT");
  });

  it("migration que falha: o lote inteiro é desfeito", async () => {
    const { chamadas, target } = alvo(/design_jobs/);
    await expect(runMigrations(target, { trava: true })).rejects.toThrow("migration quebrada");
    expect(chamadas.at(-1)).toBe("ROLLBACK");
    expect(chamadas).not.toContain("COMMIT");
  });

  it("sem trava (pglite): sem transação nem advisory lock", async () => {
    const { chamadas, target } = alvo();
    await runMigrations(target);
    expect(chamadas.some((c) => /advisory|BEGIN|COMMIT/.test(c))).toBe(false);
  });
});
