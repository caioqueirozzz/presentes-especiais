# Vetorização automática no Módulo Design: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** toda imagem de referência de um job de design é vetorizada em segundo plano pela v2 do Dudu, e o detalhe do job mostra cada SVG com nota, classe e download.

**Architecture:** quando a ficha termina, o job ganha `vetor_status = 'PENDENTE'`. Um worker próprio (`npm run design:vetor`) pega um job por vez, chama `python vetorizar_job.py` num processo filho (abordagem A), valida o JSON e grava os SVGs em `design_assets`. A tela lê os assets `SVG` que o `detalharJob` já devolve.

**Tech Stack:** Python 3.13 (torch CPU, Florence-2, Real-ESRGAN, vtracer, já instalados no `.venv` do checkout principal), Next 16 + Postgres (`pg`), vitest, zod.

**Spec:** `docs/superpowers/specs/2026-12-01-vetorizacao-automatica-design.md` (aprovada pelo João em 02/12). Leia antes de cada tarefa a seção indicada.

## Global Constraints

- Repo GitHub público: nenhum telefone, e-mail real ou arte de cliente em commit, teste ou fixture. Fixtures são imagens sintéticas geradas no teste.
- Sem push nem PR. Um commit por tarefa, mensagem em português no estilo `feat(design): ...`, terminando com `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Sem dependência nova, em Python ou no CRM.
- Vitest sempre com `--maxWorkers=1 --minWorkers=1` (PC de 7,8 GB).
- Python no Windows: `python -I -X utf8`.
- Migration é a `009_vetorizacao.sql`; a 008 é da sessão da prévia.
- Mudanças em `worker.ts` e `DesignJobView.tsx` pequenas e aditivas (outra sessão mexe nesses arquivos).
- Não subir outra cópia do CRM, agente ou workers; não rodar `sync:pedidos`; não tocar no Neon.
- Valores fixos da spec: até 4 ORIGINAIS png/jpeg/webp, mais recentes; corte da imagem inteira acima de **400** caminhos; timeout do Python **5 min**; aluguel **10 min**; espera entre tentativas **60 s**; **2** tentativas; nota 0–100; classe A ≥ 75, B 55–74, C < 55.

## Review Focus

1. **Reprocessar IA durante uma vetorização longa** (rodada nova já pega, mesmo número de tentativas): o resultado velho é descartado. Teste na Tarefa 3.
2. **SVG malicioso vindo do resultado** (`<SCRIPT`, `foreignObject`, `xlink:href`, `<!DOCTYPE`, `onload=` em maiúsculas): o elemento cai, os outros entram. Teste na Tarefa 3.
3. **Processo Python morto no meio** (aluguel vencido): o job volta à fila e a morte conta como tentativa. Teste na Tarefa 3.
4. **Job cancelado com vetorização pendente:** não é pego, e a etapa do job nunca muda por causa da vetorização. Teste na Tarefa 3.
5. **Duas referências com o mesmo nome de arquivo no job:** o `extrair.processar` usa o nome do arquivo como pasta; os arquivos temporários levam o id do asset, então não colidem. Teste na Tarefa 1 (duas imagens no mesmo job).

---

### Task 1: núcleo Python `vetorizar_job.py`

Spec: seções 6 e 7.1.

**Files:**
- Create: `benchmark-vetorizacao/vetorizar_job.py`
- Create: `benchmark-vetorizacao/teste_vetorizar_job.py`
- Modify: `benchmark-vetorizacao/extrair.py:37` (linha do `DISPOSITIVO`)

**Interfaces:**
- Produces: `vetorizar(imagens: list[tuple[str, Path]], pasta: Path) -> dict` no formato da seção 6; CLI `python -I -X utf8 vetorizar_job.py --saida <arquivo.json> <id>=<caminho> ...`, sai com 0 quando gravou o JSON, com 1 quando nada pôde rodar (import ou modelo ausente).

- [ ] **Step 1: preparar o worktree para rodar o Python.** O `.venv` e `modelos/` existem só no checkout principal e são ignorados pelo git. Crie uma junção, sem copiar:

```powershell
cmd /c mklink /J "benchmark-vetorizacao\modelos" "..\..\..\benchmark-vetorizacao\modelos"
```
Confira: `Test-Path benchmark-vetorizacao\modelos\hf` dá `True` e `git status` não lista `modelos`. O Python é `..\..\..\benchmark-vetorizacao\.venv\Scripts\python.exe` (caminhos relativos à raiz do worktree).

- [ ] **Step 2: escrever o teste manual `teste_vetorizar_job.py`.** Script com `assert`, sem pytest (não está instalado). Gera em pasta temporária:
  - `logo.png`: 900×600 branco, elipse `#1f6feb` em (330,80,570,320), quadrado branco em (410,160,490,240), texto "ACME BRINDES" `#d12d2d` em arialbd 70 em (250,380) (o mesmo desenho do `medir.py`);
  - `quebrada.png`: 20 bytes aleatórios;
  - `copia/logo.png`: a mesma logo em outra pasta (mesmo nome de arquivo).

  Chama `vetorizar([("a", logo), ("b", quebrada), ("c", copia)], pasta)` e confere:

```python
r = vetorizar([("a", logo), ("b", quebrada), ("c", copia)], tmp / "job")
assert r["ferramenta"] == "v2" and r["dispositivo"] in ("cpu", "cuda", "mps") and r["ms"] > 0
a, b, c = r["imagens"]
assert [a["id"], b["id"], c["id"]] == ["a", "b", "c"]
assert b["erro"] and b["elementos"] == []
inteira = [e for e in a["elementos"] if e["origem"] == "imagem_inteira"]
assert len(inteira) == 1 and inteira[0]["classe"] in ("A", "B") and inteira[0]["tipo"] == "imagem inteira"
for e in a["elementos"] + c["elementos"]:
    assert e["svg"].lstrip().startswith(("<?xml", "<svg")) and 0 <= e["nota"] <= 100 and e["classe"] in "ABC"
    assert set(e) == {"origem", "texto", "tipo", "ocorrencias", "recorte_px", "cores", "caminhos", "nota", "classe", "svg"}
assert len(c["elementos"]) == len(a["elementos"])  # mesmo nome de arquivo não colide
```
  Depois roda a CLI com `subprocess` (`--saida`), lê o JSON e confere que tem as 3 imagens; e roda a CLI com um caminho inexistente e confere código de saída 0 com `erro` nessa imagem.

- [ ] **Step 3: rodar e ver falhar.**
Run: `..\..\..\benchmark-vetorizacao\.venv\Scripts\python.exe -I -X utf8 benchmark-vetorizacao\teste_vetorizar_job.py`
Expected: `ModuleNotFoundError: No module named 'vetorizar_job'`.

- [ ] **Step 4: implementar `vetorizar_job.py`.**
  - `sys.path.insert(0, str(Path(__file__).resolve().parent))` e `sys.stdout.reconfigure(encoding="utf-8")` no topo: com `-I` o diretório do script não entra no `sys.path`.
  - Para cada `(id, caminho)`: copie a imagem para `pasta / f"{id}{sufixo}"` e aponte `extrair.SAIDA = pasta` antes de `extrair.processar` (o `processar` usa o `stem` como subpasta; com o id no nome, não há colisão).
  - Nota de cada elemento: mesma conta do `qualificar.main` (`desenhar_svg` do SVG, `fidelidade` contra `<id>-recorte.png`, `nota_resolucao(*recorte_px)`, `nota_limpeza(diagonais)`, `round(100 * (0.5*fid + 0.3*res + 0.2*limp))`, `classe`). Função própria `nota(recorte: Image, svg: Path, w: int, h: int) -> int` usada pelos dois caminhos.
  - Imagem inteira: o caminho do `inteira.py` medido em 01/12 — `vetorizar.limitar(vetorizar.abrir(c), vetorizar.LADO_MAX)`, `vetorizar.limpar(base, 4)`, `vetorizar.tracar(...)`, nota contra `base`. Descartada se `caminhos > 400`. `texto: ""`, `tipo: "imagem inteira"`, `ocorrencias: 1`, `recorte_px: list(base.size)`.
  - `try/except Exception` por imagem → `{"id", "erro": str(e)[:200], "elementos": []}`.
  - CLI com `argparse`; o JSON gravado com `ensure_ascii=False` e `encoding="utf-8"`. Imports de `extrair`, `qualificar` e `vetorizar` no topo.
  - Falha que impede tudo (import, Florence ausente): o `main` deixa a exceção subir, código de saída 1, mensagem no stderr.

- [ ] **Step 5: `extrair.py`, só a linha do dispositivo:**

```python
DISPOSITIVO = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
```

- [ ] **Step 6: rodar o teste e ver passar.** Mesmo comando do Step 3. Expected: termina sem `AssertionError` em ~1 min, imprime o resultado da logo (nota da imagem inteira perto de 95).

- [ ] **Step 7: commit.**

```bash
git add benchmark-vetorizacao/vetorizar_job.py benchmark-vetorizacao/teste_vetorizar_job.py benchmark-vetorizacao/extrair.py
git commit -m "feat(vetorizacao): núcleo vetorizar() e CLI por job sobre a v2"
```

---

### Task 2: migration 009 e o gancho no worker da ficha

Spec: seções 5, 7.2 e o primeiro parágrafo da 7.3.

**Files:**
- Create: `crm/db/migrations/009_vetorizacao.sql` (SQL exato da seção 7.2)
- Modify: `crm/src/lib/designIa/worker.ts` (dois `comGuarda` que levam a `NA_FILA` depois de ler imagem: o da ficha OK e o da ficha FALHOU)
- Test: `crm/tests/worker.test.ts`

**Interfaces:**
- Produces: colunas `design_jobs.vetor_status`, `vetor_rodada`, `vetor_tentativas`, `vetor_proxima_tentativa_em`; a cada ficha terminada com imagem, `vetor_status = 'PENDENTE'`, `vetor_rodada` + 1, `vetor_tentativas = 0`, `vetor_proxima_tentativa_em = NULL`.

- [ ] **Step 1: deps do worktree.** `cd crm; npm ci` (uma vez). Confira como a suíte aplica migrations (`vitest.config`/setup) para garantir que a 009 entra.

- [ ] **Step 2: testes que falham, em `worker.test.ts`** (acrescente `vetor_status: string | null; vetor_rodada: number; vetor_tentativas: number` ao tipo `Job`):
  - `"ficha OK põe a vetorização em PENDENTE"`: depois do `processarJob` com `ok()`, `vetor_status === "PENDENTE"`, `vetor_rodada === 1`, `vetor_tentativas === 0`.
  - `"ficha FALHOU também põe em PENDENTE"`: falha definitiva (`status(401)`), `vetor_status === "PENDENTE"`.
  - `"sem imagem não pede vetorização"`: job só com PDF (ou sem ORIGINAL de imagem), `vetor_status === null`, `vetor_rodada === 0`.
  - `"reprocessar sobe a rodada"`: duas fichas OK seguidas no mesmo job (volta a `PROCESSANDO_IA` com `mudarEtapa` entre elas), `vetor_rodada === 2`.

- [ ] **Step 3: rodar e ver falhar.**
Run: `cd crm; npx vitest run tests/worker.test.ts --maxWorkers=1 --minWorkers=1`
Expected: FAIL (coluna `vetor_status` não existe).

- [ ] **Step 4: criar a 009 e acrescentar ao `sets` dos dois `comGuarda`:** a constante `const PEDIR_VETOR = "vetor_status = 'PENDENTE', vetor_rodada = vetor_rodada + 1, vetor_tentativas = 0, vetor_proxima_tentativa_em = NULL";` concatenada nos dois. O de `SEM_IMAGEM` e o de nova tentativa não mudam.

- [ ] **Step 5: rodar e ver passar.** Mesmo comando. Expected: PASS, sem quebrar os testes antigos do arquivo.

- [ ] **Step 6: commit.**

```bash
git add crm/db/migrations/009_vetorizacao.sql crm/src/lib/designIa/worker.ts crm/tests/worker.test.ts
git commit -m "feat(design): fila da vetorização quando a ficha termina (migration 009)"
```

---

### Task 3: worker da vetorização

Spec: seção 7.3 inteira e a primeira linha da 7.2 sobre `design_assets`.

**Files:**
- Create: `crm/src/lib/designIa/vetorizacao.ts`
- Create: `crm/scripts/vetorWorker.ts` (cópia do laço de `designWorker.ts`, chamando `vetorizarUmaVez`, mensagens "vetor worker: ...")
- Modify: `crm/package.json` (script `"design:vetor": "tsx --env-file-if-exists=.env scripts/vetorWorker.ts"`)
- Modify: `crm/src/lib/design.ts` (`salvarAsset`: o `img` aceita `meta?: Record<string, unknown>`, mesclado ao JSON do `meta`)
- Test: `crm/tests/vetorizacao.test.ts`

**Interfaces:**
- Consumes: colunas da Tarefa 2; `salvarAsset(tx, jobId, "SVG", { bytes, nome, tipo: "svg", meta }, versao)`; `registrarEvento`; `armazem().ler`; `detectarTipo`, `LIMITE_BYTES`.
- Produces:
  - `type JobVetor = { id: string; rodada: number; tentativa: number }`
  - `type ResultadoVetor` = tipo inferido do schema zod da seção 6 (`imagens[].elementos[]` com `origem: "elemento" | "imagem_inteira"`).
  - `type DepsVetor = { executar?: (imagens: { id: string; caminho: string }[]) => Promise<ResultadoVetor> }`
  - `pegarProximoVetor(): Promise<JobVetor | null>`
  - `processarVetor(job: JobVetor, deps?: DepsVetor): Promise<"ok" | "vazio" | "nova_tentativa" | "falhou" | "descartado">`
  - `vetorizarUmaVez(deps?: DepsVetor): Promise<boolean>`
  - `vetorizarArte(imagens: { id: string; caminho: string }[]): Promise<ResultadoVetor>` (o limite que vira `fetch` no Modal)
  - `svgSeguro(svg: string): boolean` (exportada para teste)
  - `class PythonAusente extends Error` (falha definitiva: `FALHOU` direto)
  - Meta do asset SVG: `{ nome, origem, texto, tipo_elemento, nota, classe, ocorrencias, cores, caminhos, recorte_px, original }`; `nome` = `"<texto ou tipo>-<nota>.svg"`.

- [ ] **Step 1: testes que falham, `tests/vetorizacao.test.ts`.** Mesmo esqueleto do `worker.test.ts` (`ARQUIVOS_DIR` em `mkdtemp`, `limparBanco`, `png` sintético com `sharp`). Helper `jobPendente()` = `jobComImagem()` + `processarJob` com ficha OK (deixa `PENDENTE`, rodada 1). `deps.executar` falso devolve um `ResultadoVetor` montado no teste, com `SVG_OK = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M0 0L10 10" fill="#000"/></svg>'`. Testes:
  - `"sucesso grava SVGs, evento vetor_ok e OK"`: dois elementos (A 80 e C 40) + um `imagem_inteira`. Depois: `vetor_status === "OK"`, 3 assets `tipo = 'SVG'`, `mime = 'image/svg+xml'`, `versao = 1`, `meta.nota`, `meta.classe`, `meta.origem`, `meta.original` = id do ORIGINAL; evento `vetor_ok` com `dados.elementos === 3`; `stage` continua `NA_FILA`.
  - `"segunda rodada grava versão 2"`: reprocessa (ficha de novo) e vetoriza de novo; maior `versao` SVG é 2 e as de versão 1 continuam lá.
  - `"sem elementos vira SEM_ELEMENTOS"`: `elementos: []` em todas as imagens → `SEM_ELEMENTOS`, evento `vetor_vazio`.
  - `"SVG perigoso é descartado"`, `it.each` com `<SCRIPT>alert(1)</SCRIPT>` dentro do svg, `<foreignObject>`, `<path xlink:href="x"/>`, `<!DOCTYPE svg>` no início, `<path ONLOAD="x"/>`, `<use href="#a"/>`, `<style>`: o perigoso some, o `SVG_OK` do lado entra. E `svgSeguro(SVG_OK) === true`.
  - `"JSON fora do formato conta como falha"`: `executar` devolve `{ imagens: "x" }` → `nova_tentativa`.
  - `"1ª falha espera ~60 s, 2ª vira FALHOU"`: `executar` lança `Error("morreu")`; depois da 1ª, `vetor_proxima_tentativa_em - NOW()` entre 50 e 70 s (medido no banco, como `esperaNoBanco`); adianta; 2ª → `FALHOU`, evento `vetor_falhou` com `motivo`.
  - `"todas as imagens com erro conta como falha"`: `imagens: [{ id, erro: "corrompida", elementos: [] }]` → `nova_tentativa`.
  - `"Python ausente vira FALHOU direto"`: `executar` lança `new PythonAusente("...")` → `FALHOU` na 1ª tentativa.
  - `"guarda: reprocessar no meio descarta o resultado"`: dentro de `executar`, reprocessa o job (ficha de novo, rodada 2) **e** pega a rodada nova com `pegarProximoVetor` (mesma tentativa 1); o resultado devolvido é `descartado`, nenhum SVG gravado, `vetor_status` continua `PENDENTE` da rodada 2.
  - `"cancelado não é pego"`: `mudarEtapa(job, "CANCELADO")` → `pegarProximoVetor()` é `null`.
  - `"aluguel vencido volta à fila e conta tentativa"`: `pegarProximoVetor` (tentativa 1), sem processar; `vetor_proxima_tentativa_em` fica ~10 min à frente (590–610 s); adianta; `pegarProximoVetor` devolve o mesmo job com `tentativa === 2`.
  - `"só imagens entram"`: com um PDF e duas imagens no job, `executar` recebe 2 caminhos, que existem no disco durante a chamada e não existem depois.

- [ ] **Step 2: rodar e ver falhar.**
Run: `cd crm; npx vitest run tests/vetorizacao.test.ts --maxWorkers=1 --minWorkers=1`
Expected: FAIL (`vetorizacao` não existe).

- [ ] **Step 3: implementar `vetorizacao.ts`.**
  - `pegarProximoVetor`: espelho do `pegarProximo` com `vetor_status = 'PENDENTE' AND stage NOT IN ('APROVADO','CANCELADO') AND (vetor_proxima_tentativa_em IS NULL OR vetor_proxima_tentativa_em <= NOW())`; o `UPDATE` faz `vetor_tentativas + 1` e `vetor_proxima_tentativa_em = NOW() + interval '10 minutes'`, `RETURNING vetor_tentativas, vetor_rodada`.
  - Guarda própria (não reusar o `comGuarda` da ficha, que exige `PROCESSANDO_IA`): `WHERE id = $1 AND vetor_status = 'PENDENTE' AND vetor_rodada = $2 AND vetor_tentativas = $3`.
  - Imagens: a mesma consulta do `processarJob` (`ORIGINAL`, png/jpeg/webp, `created_at DESC LIMIT 4`) trazendo também `id` e `mime`; grava em `mkdtemp(join(tmpdir(), "vetor-"))` como `<id>.<extensão>`; `rm(..., { recursive: true, force: true })` no `finally`.
  - `svgSeguro`: `detectarTipo === "svg"`, bytes ≤ `LIMITE_BYTES`, sem `<!`; toda tag aberta (`/<\s*([a-zA-Z][\w:-]*)/g`) em `{svg, path}` (a declaração `<?xml` não casa com o regex); sem `/href/i` nem `/\son\w+\s*=/i`.
  - Falha da rodada: exceção do `executar`, `safeParse` falso, ou todas as imagens com `erro`. `PythonAusente` ou `tentativa >= 2` → `FALHOU`; senão `vetor_proxima_tentativa_em = NOW() + interval '60 seconds'` (guardado).
  - Versão: `COALESCE(MAX(versao), 0) + 1` dos assets `SVG` do job, lida dentro da transação da guarda.
  - `vetorizarArte`: `execFile(python, ["-I", "-X", "utf8", script, "--saida", arquivo, ...imagens.map(i => `${i.id}=${i.caminho}`)], { timeout: 300_000, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 10 MB })`; `script = resolve(process.cwd(), "../benchmark-vetorizacao/vetorizar_job.py")`; `python = process.env.VETORIZACAO_PYTHON ?? .venv/Scripts/python.exe | .venv/bin/python` ao lado do script. Se o Python ou o script não existem (`existsSync`), lança `PythonAusente`. O JSON de saída vai para um arquivo na mesma pasta temporária; devolve `JSON.parse` dele (a validação zod fica no `processarVetor`, para valer também para o `executar` dos testes).
  - `PythonAusente` imprime o aviso destacado no console, como o da OpenAI sem chave (`*** vetor worker: Python da vetorização não encontrado (...). Confira VETORIZACAO_PYTHON. ***`).
  - Log de uma linha JSON por job: `{ job, etapa, ms, elementos }`.

- [ ] **Step 4: `salvarAsset` aceita `meta`.** Só o spread de `img.meta` no objeto do `JSON.stringify`. Os chamadores atuais não mudam.

- [ ] **Step 5: `scripts/vetorWorker.ts` e o script `design:vetor`.**

- [ ] **Step 6: rodar e ver passar.** Mesmo comando do Step 2, e depois `tests/worker.test.ts` e `tests/design.test.ts` (o `salvarAsset` mudou). Expected: PASS.

- [ ] **Step 7: prova com o Python de verdade, sem banco.** Script descartável no scratchpad (fora do repo) que chama `vetorizarArte([{ id: "a", caminho: <logo sintética da Tarefa 1> }])` com `VETORIZACAO_PYTHON` apontando para o `.venv` do checkout principal, rodado com `npx tsx` de dentro de `crm/`. Expected: JSON com um item `imagem_inteira` A ou B, e o `safeParse` do schema passa.

- [ ] **Step 8: commit.**

```bash
git add crm/src/lib/designIa/vetorizacao.ts crm/scripts/vetorWorker.ts crm/package.json crm/src/lib/design.ts crm/tests/vetorizacao.test.ts
git commit -m "feat(design): worker da vetorização (design:vetor) com guarda por rodada e lista branca de SVG"
```

---

### Task 4: card "Vetores" no detalhe do job

Spec: seções 7.4 e 7.5.

**Files:**
- Modify: `crm/src/lib/design.ts` (`AssetDetalhe` ganha `vetor?: MetaVetor`; o `map` do `detalharJob` põe `vetor: a.meta` quando `a.tipo === "SVG"`, e o `nome` já vem do `meta.nome`)
- Create: `crm/src/components/design/vetores.ts` (regras puras)
- Create: `crm/src/components/design/VetoresDoJob.tsx`
- Modify: `crm/src/components/design/DesignJobView.tsx` (uma linha que monta o card abaixo da grade de três colunas)
- Test: `crm/tests/vetores.test.ts`, e um caso a mais em `crm/tests/designLeituras.test.ts`

**Interfaces:**
- Consumes: `AssetDetalhe` com `vetor`; `job.vetor_status` (vem no `j.*`); o detalhe já recarrega a cada 4 s pelo `useApi(..., 4_000)`, então não há polling novo.
- Produces:
  - `type MetaVetor = { origem: "elemento" | "imagem_inteira"; texto: string; tipo_elemento: string; nota: number; classe: "A" | "B" | "C"; cores: string[]; caminhos: number; ocorrencias: number; recorte_px: [number, number]; original: string; nome: string }`
  - `organizarVetores(assets: AssetDetalhe[]): { elementos: AssetDetalhe[]; baixos: AssetDetalhe[]; inteiras: AssetDetalhe[]; inteirasNoTopo: boolean; contagem: { total: number; A: number; B: number; C: number }; versao: number }` em `vetores.ts`.
  - `VetoresDoJob({ status, assets }: { status: string | null; assets: AssetDetalhe[] })`.

- [ ] **Step 1: testes que falham.**
  - `tests/vetores.test.ts` (padrão do `botoesDaEtapa.test.ts`), com assets montados à mão:
    - `"só a maior versão"`: SVGs de versão 1 e 2 → só os de 2, `versao === 2`.
    - `"elementos por nota decrescente, C à parte"`: notas 60 B, 80 A, 40 C → `elementos` = [80, 60], `baixos` = [40], `contagem` = `{ total: 3, A: 1, B: 1, C: 1 }`.
    - `"imagem inteira fora dos elementos e da contagem"`: um `imagem_inteira` 90 A não entra em `elementos` nem em `contagem`, entra em `inteiras`.
    - `"imagem inteira sobe quando não há A nem B"`: só elementos C + uma inteira → `inteirasNoTopo === true`; com um B → `false`.
    - `"ignora assets que não são SVG"`.
  - `designLeituras.test.ts`: `"detalharJob devolve o meta do SVG em vetor"`: grava um asset `SVG` com `salvarAsset(..., { meta: { nota: 80, classe: "A", origem: "elemento" } })`; o asset do detalhe tem `vetor.nota === 80` e `download === true`; um ORIGINAL não tem `vetor`.

- [ ] **Step 2: rodar e ver falhar.**
Run: `cd crm; npx vitest run tests/vetores.test.ts tests/designLeituras.test.ts --maxWorkers=1 --minWorkers=1`
Expected: FAIL.

- [ ] **Step 3: `detalharJob`, `vetores.ts` e `VetoresDoJob.tsx`.** Layout, textos e estados exatamente como a seção 7.5 da spec:
  - cabeçalho "Vetores" + "N elementos · x A · y B" (+ "Atualizando os vetores…" quando `PENDENTE` com SVG);
  - grade de cartões: prévia `<img src={url} alt={texto ou tipo}>` sobre fundo xadrez (CSS `conic-gradient`, sem imagem nova), texto ou tipo, selo `classe · nota` com `title` "Pronto para uso" / "Precisa de retoque" / "Refazer / redesenhar", bolinhas das `cores`, link "Baixar SVG" com `download={vetor.nome}`;
  - linha "Imagem inteira vetorizada" (acima dos elementos quando `inteirasNoTopo`);
  - botão "Mostrar N com nota baixa (C)" que abre os `baixos`;
  - estados vazios com os textos da 7.5.
  Siga as classes Tailwind e os ícones `material-symbols-outlined` já usados no `DesignJobView` (ex.: o link de download da linha 61). Sem componente de biblioteca novo.

- [ ] **Step 4: montar no `DesignJobView.tsx`.** Uma linha logo depois do fechamento da grade de três colunas: `<VetoresDoJob status={job.vetor_status as string | null} assets={data.assets} />` (ajuste os nomes ao que o arquivo usa) e o import.

- [ ] **Step 5: rodar os testes e o typecheck.**
Run: `cd crm; npx vitest run tests/vetores.test.ts tests/designLeituras.test.ts --maxWorkers=1 --minWorkers=1; npm run typecheck`
Expected: PASS e `tsc` sem erro.

- [ ] **Step 6: commit.**

```bash
git add crm/src/lib/design.ts crm/src/components/design/vetores.ts crm/src/components/design/VetoresDoJob.tsx crm/src/components/design/DesignJobView.tsx crm/tests/vetores.test.ts crm/tests/designLeituras.test.ts
git commit -m "feat(design): card Vetores no detalhe do job, com nota, classe e download"
```

---

### Task 5: verificação final e preparo da demo

**Files:** nenhum no repo (só a nota do cofre no fim).

- [ ] **Step 1: suíte inteira e typecheck.**
Run: `cd crm; npx vitest run --maxWorkers=1 --minWorkers=1; npm run typecheck`
Expected: todos os testes verdes, `tsc` limpo. Falha que não é desta branch: anotar, não consertar.

- [ ] **Step 2: revisão da branch inteira** (um revisor novo, contra a spec e o Review Focus).

- [ ] **Step 3: combinar a demo com o João.** O CRM e os workers rodam do checkout principal: perguntar se junta esta branch na `modulo-design-v2` ou roda a partir do worktree (spec, seção 9). Não juntar nem subir nada sem a resposta. Na demo: `npm run db:migrate`, `npm run design:vetor`, "Reprocessar IA" num job com a polo, conferir o card em ~1 min.

- [ ] **Step 4: cofre.** Atualizar a nota `Presentes Especiais - Agente de Atendimento.md` ("Onde paramos", decisões V1–V12 resumidas, pendência: deploy no Modal) e o Kanban do projeto; avisar em uma linha quais notas mudaram.
