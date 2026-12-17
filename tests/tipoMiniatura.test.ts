import { describe, expect, it } from "vitest";
import { tipoComObjeto } from "../src/tools/buscarProdutos.js";

/**
 * Evals 44 a 46 em 15/12: com "o objeto sem o complemento" a IA mandava tipo_produto "miniatura" para "miniatura de
 * empilhadeira", e sem estoque da empilhadeira a busca oferecia o Fusca. Miniatura não diz o objeto: o complemento diz.
 */
describe("tipoComObjeto", () => {
  it.each([
    ["miniatura", "miniaturas de empilhadeira", "miniatura de empilhadeira"],
    ["Miniaturas", "200 miniaturas de empilhadeira amarela", "miniatura de empilhadeira amarela"],
    ["miniatura", "miniatura empilhadeira para brinde", "miniatura de empilhadeira"],
    ["miniatura", "empilhadeira em miniatura", "miniatura de empilhadeira"],
  ])("%s + %s", (tipo, consulta, esperado) => expect(tipoComObjeto(tipo, consulta)).toBe(esperado));

  it.each([
    ["camisa", "camisa polo", "camisa"],
    ["cadeira", "cadeira de praia", "cadeira"],
    ["miniatura", "miniaturas", "miniatura"],
    ["miniatura de carro", "miniatura de carro", "miniatura de carro"],
    [undefined, "miniatura de empilhadeira", undefined],
  ])("não mexe: %s + %s", (tipo, consulta, esperado) => expect(tipoComObjeto(tipo, consulta)).toBe(esperado));
});
