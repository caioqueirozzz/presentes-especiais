import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { createInitialState } from "../src/agent/state.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { itensDosCartoes, semRepetirCartoes, temProdutoRedigitado, type Cartao } from "../src/tools/cartao.js";
import { detalharProdutoHandler } from "../src/tools/detalharProduto.js";

const FOTO_BRANCA = "https://cdn.exemplo/branca.webp";

/** prod-003 (Preta e Branca) com foto própria só na Branca. */
class ComFotoDaBranca extends MockBrindeMeClient {
  async getProduct(id: string) {
    const p = await super.getProduct(id);
    return { ...p, images: [{ url: "https://cdn.exemplo/capa.webp" }], subproducts: p.subproducts.map((s) => (s.color === "Branca" ? { ...s, image_url: FOTO_BRANCA } : s)) };
  }
}

const detalhar = async (cor?: string) =>
  (await detalharProdutoHandler({ produto_id: "prod-003", ...(cor ? { cor } : {}) }, createInitialState("5583999990000"), new ComFotoDaBranca())) as unknown as {
    cartoes: Cartao[];
    aviso_foto?: string;
    aviso_cor?: string;
  };

describe("foto na cor pedida", () => {
  it.each(["Branca", "branco"])("'%s': o cartão sai com a foto dela", async (cor) => {
    expect((await detalhar(cor)).cartoes[0].imagem_url).toBe(FOTO_BRANCA);
  });

  it("cor sem foto própria: sai sem imagem e o cartão diz isso", async () => {
    const r = await detalhar("preta");
    expect(itensDosCartoes(r.cartoes)[0]).toContain("Não tenho foto na cor Preta.");
    expect(r.aviso_foto).toBeTruthy();
  });

  it("cor que o produto não tem: sem foto de outra cor, com aviso", async () => {
    const r = await detalhar("verde");
    expect(r.cartoes[0].imagem_url).toBeNull();
    expect(r.aviso_cor).toContain("verde");
  });

  it("sem cor pedida: a capa, como antes", async () => {
    expect((await detalhar()).cartoes[0].imagem_url).toBe("https://cdn.exemplo/capa.webp");
  });
});

it("a abertura do prompt passa inteira pela trava de cartão redigitado", () => {
  const prompt = readFileSync("src/agent/prompt/system.md", "utf-8").replace(/\r\n/g, "\n");
  const abertura = prompt.slice(prompt.indexOf("   Olá, Ana! Sou a"), prompt.indexOf("\n4. Apresentar-se")).trim();
  expect(abertura).toContain("O que você está procurando?");
  expect(semRepetirCartoes(abertura)).toBe(abertura);
  expect(temProdutoRedigitado(abertura)).toBe(false);
});
