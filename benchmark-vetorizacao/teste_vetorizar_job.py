"""Teste manual do núcleo (carrega os modelos, ~1 min em CPU).

Uso: .venv/Scripts/python.exe -I -X utf8 teste_vetorizar_job.py
"""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
RAIZ = Path(__file__).resolve().parent
sys.path.insert(0, str(RAIZ))

from PIL import Image, ImageDraw, ImageFont

from vetorizar_job import vetorizar


def logo(caminho: Path) -> Path:
    caminho.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", (900, 600), "white")
    d = ImageDraw.Draw(im)
    d.ellipse((330, 80, 570, 320), fill="#1f6feb")
    d.rectangle((410, 160, 490, 240), fill="white")
    d.text((250, 380), "ACME BRINDES", fill="#d12d2d", font=ImageFont.truetype("arialbd.ttf", 70))
    im.save(caminho)
    return caminho


tmp = Path(tempfile.mkdtemp(prefix="teste-vetor-"))
a_img = logo(tmp / "logo.png")
c_img = logo(tmp / "copia" / "logo.png")
quebrada = tmp / "quebrada.png"
quebrada.write_bytes(os.urandom(20))

r = vetorizar([("a", a_img), ("b", quebrada), ("c", c_img)], tmp / "job")
assert r["ferramenta"] == "v2" and r["dispositivo"] in ("cpu", "cuda", "mps") and r["ms"] > 0
a, b, c = r["imagens"]
assert [a["id"], b["id"], c["id"]] == ["a", "b", "c"]
assert b["erro"] and b["elementos"] == []
inteira = [e for e in a["elementos"] if e["origem"] == "imagem_inteira"]
assert len(inteira) == 1 and inteira[0]["classe"] in ("A", "B") and inteira[0]["tipo"] == "imagem inteira", inteira
for e in a["elementos"] + c["elementos"]:
    assert e["svg"].lstrip().startswith(("<?xml", "<svg")) and 0 <= e["nota"] <= 100 and e["classe"] in "ABC"
    assert set(e) == {"origem", "texto", "tipo", "ocorrencias", "recorte_px", "cores", "caminhos", "nota", "classe", "svg"}, set(e)
assert len(c["elementos"]) == len(a["elementos"])  # mesmo nome de arquivo não colide
print("núcleo:", [(e["origem"], e["texto"], e["nota"], e["classe"]) for e in a["elementos"]])

# CLI: grava o JSON e sai com 0 mesmo com uma imagem inexistente
saida = tmp / "resultado.json"
p = subprocess.run(
    [sys.executable, "-I", "-X", "utf8", str(RAIZ / "vetorizar_job.py"), "--saida", str(saida), f"a={a_img}", f"x={tmp / 'nao-existe.png'}"],
    capture_output=True, text=True, encoding="utf-8",
)
assert p.returncode == 0, p.stderr
cli = json.loads(saida.read_text(encoding="utf-8"))
assert [i["id"] for i in cli["imagens"]] == ["a", "x"]
assert cli["imagens"][1]["erro"] and cli["imagens"][0]["elementos"]
print("OK")
