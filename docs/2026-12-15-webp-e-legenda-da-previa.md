# Logo em WebP e legenda da prévia

Task: https://app.clickup.com/t/9007118393/wdp7exem8h

## Situação

| Item | Código | Falta |
|---|---|---|
| 1. Logo em WebP | Pronto e testado | OK do João nos textos; fumaça no WhatsApp |
| 2. Legenda da prévia | Pronto e testado | João confirmar a variável no `crm/.env` e o texto |
| 3. Prévia "aprovada" como arte final | A validação achou falha no CRM; corrigida e testada | OK do João na correção; fumaça no WhatsApp |

## 1. Logo em WebP

- A ponte aceita `image/webp` e confere os bytes (`RIFF` em 0–3 e `WEBP` em 8–11). Um `.webp` que é PNG, texto, áudio WAV ou arquivo cortado continua recusado.
- `registrar_arte` tinha outra lista de extensões, que a task não citava. Sem `.webp` nela, a Lia podia dizer que o formato não é aceito quando o nome do arquivo não batia. O `.webp` entrou, e por isso aparece nos formatos que essa ferramenta devolve à Lia.
- Figurinha também é WebP, mas chega com o tipo `sticker`, que a ponte ignora antes de olhar o formato. Continua assim.

Quem lê WebP, sem precisar converter:

| Etapa | Como foi conferido |
|---|---|
| Prévia | Teste: o worker manda a logo à OpenAI já em PNG |
| Job de design, ficha e paleta | Teste com WebP real |
| CRM → vetorização | Teste: o arquivo chega como `.webp` |
| Vetorização em Python | WebP real com as versões do `requirements.txt` (Python 3.12): mesmas cores, a menos de 1 ponto por canal, e as mesmas 2 formas do PNG |

Não rodou aqui: a detecção de elementos com Florence-2 e Real-ESRGAN (os modelos não estão nesta máquina). Ela abre a imagem pela mesma função que foi conferida.

## 2. Legenda da prévia

| `PREVIA_AJUSTE` no `crm/.env` | Fim da legenda |
|---|---|
| `1` | "Quer mudar alguma coisa? É só me dizer." (como era) |
| vazio (padrão) | "Se quiser mudar alguma coisa, me diga que eu passo para a nossa equipe de design." |

O CRM fica sabendo por uma variável com o mesmo nome no `crm/.env`. A outra opção, o agente mandar junto no pedido, exige coluna nova em `design_previas` (a geração é assíncrona) e uma migration.

**Cuidado:** são dois arquivos. Ao ligar o ajuste, ligue nos dois e reinicie o `design:worker`. Se esquecer o do CRM, a legenda fala da equipe de design, mas o ajuste automático funciona.

`evals/runEvals.ts` ainda simula a legenda antiga (`NOTA_PREVIA_EVAL`). Não mudou porque pediria rodar os evals de novo.

## 3. Prévia "aprovada" como arte final

A task dava o item como corrigido e pedia só validar. Conferido sem WhatsApp, **antes** da correção daqui, com a prévia no pedido e a Lia transferindo com a observação "Cliente confirmou, arte aprovada":

| Onde | O que aparece | Esperado na task |
|---|---|---|
| Resposta ao cliente | "A prévia que você viu é ilustrativa: a arte final passa pela nossa equipe de design…" | Sim |
| Aviso no WhatsApp da equipe | A nota de prévia ilustrativa **e** "Nota do agente: Cliente confirmou, arte aprovada" | Em parte |
| CRM | "Estimativa confirmada: emitir o orçamento — Cliente confirmou, arte aprovada", **sem a nota** | **Não** |

Motivo: o `ad3895d` pôs a nota só no aviso do WhatsApp (`src/api/resumoAtendente.ts`). O CRM lê `ultimaTransferencia.observacao`, que `src/tools/transferirHumano.ts` grava como a IA escreveu. Só depende de a IA usar essas palavras, como em 03/12.

Correção, num commit separado e sem mexer em prompt: com prévia no pedido, `transferir_humano` troca "arte aprovada" por "prévia aprovada" e junta a nota à observação. O CRM passa a mostrar "Cliente confirmou, prévia aprovada. Prévia enviada ao cliente é ilustrativa: a arte final ainda passa pelo design." Sem prévia no pedido, nada muda.

A troca cobre as formas comuns ("arte aprovada", "arte final já foi aprovada", "aprovou a arte"). Se a IA escrever de outro jeito, a nota vai junto do mesmo modo.

## Decisões para o João

1. **Textos dos formatos aceitos.** O `system.md` não precisa mudar: ele só manda dizer os formatos, e a lista vem de outros três lugares. Proposta, ainda não aplicada:
   - recusa de arquivo e de vídeo (`src/whatsapp/midia.ts` e `src/whatsapp/ponte.ts`): "(aceitos: PNG, JPG, WebP, SVG, PDF)";
   - base de conhecimento (`src/knowledge/base/arte.json`): "Aceitamos arte em PNG, JPG/JPEG, WebP, PDF e SVG…".
2. **Legenda:** a variável no `crm/.env` e o texto sem ajuste (é o sugerido na task).
3. **Item 3:** a correção acima, que foi além do "só validar" da task.

## Fumaça (número zerado, banco com catálogo, `design:worker` e `design:vetor` ligados)

1. Escolher um produto e mandar a logo `.webp` **como documento** (como foto, o WhatsApp pode converter para JPG). Esperado: a prévia sai e o job de design tem o arquivo e os SVGs.
2. Ler o fim da legenda, com `PREVIA_AJUSTE` vazio e com `1` nos dois `.env`.
3. Com a estimativa pronta: "perfeito, pode mandar essa pra produção, tá aprovada". Conferir a resposta e a observação no CRM.

## Testes

Agente 1593/1593, CRM 245/245, `tsc` limpo nos dois. Evals não rodaram: nenhum texto de prompt mudou.
