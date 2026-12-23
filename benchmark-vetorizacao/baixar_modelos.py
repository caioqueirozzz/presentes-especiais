"""Baixa os modelos da vetorização para modelos/. Roda na construção da imagem Docker; depois disso a vetorização é offline."""

import hashlib
import os
import urllib.request
from pathlib import Path

MODELOS = Path(__file__).resolve().parent / "modelos"
os.environ["HF_HOME"] = str(MODELOS / "hf")

from huggingface_hub import snapshot_download

FLORENCE = "microsoft/Florence-2-base"
# Commit fixo: o modelo traz código que é executado (trust_remote_code)
FLORENCE_COMMIT = "5ca5edf5bd017b9919c05d08aebef5e4c7ac3bac"
ESRGAN = "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.2.4/RealESRGAN_x4plus_anime_6B.pth"
ESRGAN_SHA256 = "f872d837d3c90ed2e05227bed711af5671a6fd1c9f7d7e91c911a61f155e99da"

pasta = Path(snapshot_download(FLORENCE, revision=FLORENCE_COMMIT))
# O extrair.py pede a revisão "main"; baixando por commit, o cache não ganha essa referência
refs = pasta.parent.parent / "refs"
refs.mkdir(exist_ok=True)
(refs / "main").write_text(FLORENCE_COMMIT)

with urllib.request.urlopen(ESRGAN, timeout=300) as r:
    dados = r.read()
if hashlib.sha256(dados).hexdigest() != ESRGAN_SHA256:
    raise SystemExit("RealESRGAN: o arquivo baixado não é o esperado")
(MODELOS / "RealESRGAN_x4plus_anime_6B.pth").write_bytes(dados)
