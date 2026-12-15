import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GET as arquivo } from "@/app/api/design/arquivo/route";
import { armazem, assinar, chaveSegura, conferirAssinatura, detectarAudio, detectarTipo } from "@/lib/arquivos";

const b = (...x: number[]) => Uint8Array.from(x);
const txt = (s: string) => new TextEncoder().encode(s);

describe("detectarTipo", () => {
  it("reconhece cada tipo pelos primeiros bytes", () => {
    expect(detectarTipo(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a))).toBe("png");
    expect(detectarTipo(b(0xff, 0xd8, 0xff, 0xe0))).toBe("jpeg");
    expect(detectarTipo(txt("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(detectarTipo(txt("%PDF-1.7"))).toBe("pdf");
    expect(detectarTipo(txt("  <svg xmlns='http://www.w3.org/2000/svg'/>"))).toBe("svg");
    expect(detectarTipo(txt('<?xml version="1.0"?>\n<svg/>'))).toBe("svg");
  });
  it("recusa vazio, extensão mentirosa e texto qualquer", () => {
    expect(detectarTipo(b())).toBeNull();
    expect(detectarTipo(txt("MZ\x90\0"))).toBeNull();
    expect(detectarTipo(txt("<html><svg/></html>"))).toBeNull();
    // Exportado por Illustrator / Inkscape / Corel: comentário e DOCTYPE antes do <svg>
    expect(
      detectarTipo(txt(['<?xml version="1.0"?>', "<!-- Generator: Adobe Illustrator -->", '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">', "<svg/>"].join("\n")))
    ).toBe("svg");
    // PDF com bytes antes do cabeçalho
    expect(detectarTipo(txt(["", "", "%PDF-1.7"].join("\n")))).toBe("pdf");
    expect(detectarTipo(txt("RIFF\0\0\0\0WAVE"))).toBeNull();
  });
});

describe("assinatura do modo disco", () => {
  it("vale até expirar e não aceita adulteração", () => {
    const exp = 2_000_000_000;
    const sig = assinar("design/a/b.png", exp);
    expect(conferirAssinatura("design/a/b.png", exp, sig, exp * 1000 - 1)).toBe(true);
    expect(conferirAssinatura("design/a/b.png", exp, sig, exp * 1000 + 1)).toBe(false);
    expect(conferirAssinatura("design/a/c.png", exp, sig, 0)).toBe(false);
    expect(conferirAssinatura("design/a/b.png", exp + 1, sig, 0)).toBe(false);
  });
});

describe("armazém em disco", () => {
  beforeAll(() => {
    process.env.ARQUIVOS_DIR = mkdtempSync(join(tmpdir(), "arq-"));
    delete process.env.R2_BUCKET;
  });
  it("salva e lê", async () => {
    await armazem().salvar("design/j1/original-1.png", Buffer.from("abc"), "image/png");
    expect((await armazem().ler("design/j1/original-1.png")).toString()).toBe("abc");
  });
  it("recusa chave com .. ou barra invertida", async () => {
    await expect(armazem().salvar("design/../x.png", Buffer.from("a"), "image/png")).rejects.toThrow();
    await expect(armazem().ler(`design${String.fromCharCode(92)}x.png`)).rejects.toThrow();
  });
  it("url temporária aponta para a rota assinada", async () => {
    const url = await armazem().urlTemporaria("design/j1/original-1.png");
    expect(url).toMatch(/^\/api\/design\/arquivo\?chave=design%2Fj1%2Foriginal-1\.png&exp=\d+&sig=/);
  });
  it("o SVG baixa com o nome pedido, saneado", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>');
    await armazem().salvar("design/j1/svg-1.svg", svg, "image/svg+xml");
    const url = await armazem().urlTemporaria("design/j1/svg-1.svg", 600, 'AGRONOMÍA "x"\r\nSet-Cookie: a-80.svg');
    const res = await arquivo(new Request(`http://local${url}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="AGRONOM_A _x_Set-Cookie_ a-80.svg"');
  });
});

describe("detectarAudio", () => {
  const b = (...partes: Array<string | number[]>) => Buffer.concat(partes.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));
  it("reconhece ogg, mp3 (ID3 e frame sync) e m4a pelos primeiros bytes", () => {
    expect(detectarAudio(b("OggS", [0, 0, 0, 0]))).toBe("ogg");
    expect(detectarAudio(b("ID3", [3, 0, 0]))).toBe("mp3");
    expect(detectarAudio(b([0xff, 0xfb, 0x90, 0x00]))).toBe("mp3");
    expect(detectarAudio(b([0, 0, 0, 0x20], "ftypM4A "))).toBe("m4a");
  });
  it("reconhece wav e webm (o Whisper aceita os dois); AMR não", () => {
    expect(detectarAudio(b("RIFF", [0x24, 0, 0, 0], "WAVEfmt "))).toBe("wav");
    expect(detectarAudio(b([0x1a, 0x45, 0xdf, 0xa3, 0x9f]))).toBe("webm");
    expect(detectarAudio(b("#!AMR", [0x0a, 0, 0]))).toBeNull();
    expect(detectarAudio(b("RIFF", [0, 0, 0, 0], "WEBPVP8 "))).toBeNull();
  });
  it("PNG e JPEG não são áudio, e áudio não é imagem para o design", () => {
    expect(detectarAudio(b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBeNull();
    expect(detectarAudio(b([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(detectarTipo(b("OggS", [0, 0, 0, 0]))).toBeNull();
  });
  it("chaveSegura aceita audios/ e continua recusando ..", () => {
    expect(chaveSegura("audios/lead/msg.ogg")).toBe(true);
    expect(chaveSegura("audios/../x")).toBe(false);
    expect(chaveSegura("outra/x.ogg")).toBe(false);
  });
});
