"""Vetoriza as referências de um job de design: a v2 (extrair.py) com a nota do qualificar.py, mais a imagem inteira.

O núcleo `vetorizar()` é o mesmo que a CLI chama agora e que um endpoint no Modal chamaria depois.

Uso: python -I -X utf8 vetorizar_job.py --saida resultado.json <id>=<caminho> [<id>=<caminho> ...]
Sai com 0 quando gravou o JSON (mesmo com erro numa imagem); a falha de uma imagem vai no campo `erro` dela.
"""

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, str(Path(__file__).resolve().parent))  # com -I o diretório do script não entra no path

from PIL import Image

import extrair
import qualificar
import vetorizar as v1

MAX_CAMINHOS_INTEIRA = 400  # acima disso a imagem é foto, não arte (selfie medida: 1242; pior camisa: 121)


def nota(recorte: Image.Image, svg: Path, w: int, h: int) -> int:
    """Mesma fórmula do qualificar.main: 50% fidelidade, 30% resolução, 20% limpeza."""
    render, diagonais = qualificar.desenhar_svg(svg)
    fid = qualificar.fidelidade(recorte, render)["fidelidade"]
    limp, _ = qualificar.nota_limpeza(diagonais)
    return round(100 * (0.5 * fid + 0.3 * qualificar.nota_resolucao(w, h) + 0.2 * limp))


def item(origem: str, texto: str, tipo: str, ocorrencias: int, recorte_px: list[int], cores: list[str], caminhos: int, n: int, svg: Path) -> dict:
    return {"origem": origem, "texto": texto, "tipo": tipo, "ocorrencias": ocorrencias, "recorte_px": recorte_px, "cores": cores,
            "caminhos": caminhos, "nota": n, "classe": qualificar.classe(n), "svg": svg.read_text(encoding="utf-8")}


def uma_imagem(id_: str, caminho: Path, pasta: Path) -> list[dict]:
    copia = pasta / f"{id_}{caminho.suffix.lower()}"  # nome pelo id: dois arquivos com o mesmo nome não colidem
    shutil.copyfile(caminho, copia)
    extrair.SAIDA = pasta
    r = extrair.processar(copia)
    sub = pasta / r["pasta"]
    elementos = []
    for e in r["elementos"]:
        n = nota(Image.open(sub / f"{e['id']}-recorte.png"), sub / f"{e['id']}.svg", *e["recorte_px"])
        elementos.append(item("elemento", e["texto"], e["tipo"], e["ocorrencias"], e["recorte_px"], e["cores"], e["caminhos"], n, sub / f"{e['id']}.svg"))

    # imagem inteira pelo caminho da v1: resolve a logo solta em fundo branco, que a detecção por contraste perde
    base = v1.limitar(v1.abrir(copia), v1.LADO_MAX)
    limpo, cores, _ = v1.limpar(base, 4)
    limpo.save(sub / "_inteira-limpo.png")
    info = v1.tracar(sub / "_inteira-limpo.png", sub / "_inteira.svg")
    if info["caminhos"] <= MAX_CAMINHOS_INTEIRA:
        n = nota(base, sub / "_inteira.svg", *base.size)
        elementos.append(item("imagem_inteira", "", "imagem inteira", 1, list(base.size), cores, info["caminhos"], n, sub / "_inteira.svg"))
    return elementos


def vetorizar(imagens: list[tuple[str, Path]], pasta: Path) -> dict:
    inicio = time.perf_counter()
    pasta.mkdir(parents=True, exist_ok=True)
    saida = []
    for id_, caminho in imagens:
        try:
            saida.append({"id": id_, "erro": None, "elementos": uma_imagem(id_, Path(caminho), pasta)})
        except Exception as e:  # uma imagem quebrada não derruba as outras
            saida.append({"id": id_, "erro": f"{type(e).__name__}: {e}"[:200], "elementos": []})
    return {"ferramenta": "v2", "dispositivo": extrair.DISPOSITIVO, "ms": round((time.perf_counter() - inicio) * 1000), "imagens": saida}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--saida", required=True, type=Path)
    ap.add_argument("imagens", nargs="+", help="<id>=<caminho>")
    args = ap.parse_args()
    imagens = [tuple(a.split("=", 1)) for a in args.imagens]
    extrair.florence()  # modelo ausente falha aqui, antes de qualquer imagem: código de saída 1
    with tempfile.TemporaryDirectory(prefix="vetor-") as tmp:
        resultado = vetorizar(imagens, Path(tmp))
    args.saida.write_text(json.dumps(resultado, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
