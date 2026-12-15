# Busca: "não temos X, mas temos Y" (validação do PR #66)

Task: https://app.clickup.com/t/9007118393/wdp7exem8g. O código já estava na `main` desde 14/12 (PR #66, commit `8254cde`; a mudança de prompt foi aprovada pelo João em 03/12). A validação com a IA real achou dois defeitos, corrigidos aqui. Nenhum texto de prompt nem descrição de ferramenta mudou.

## Defeitos achados e corrigidos

1. **O "não temos" não chegava ao cliente.** Para "40 camisas polo", a IA escrevia "Não encontramos camisa polo", mas com cartão no turno o texto é fixo ("Separei esta opção para você") e apagava a frase. Agora sai "Não temos camisa polo, mas separei esta opção para você. Te agrada?".
   - A frase continua fixa: só o nome do modelo vem da IA, e só se o cliente o pediu e os cartões não o trazem.
   - A IA vê no máximo 3 produtos, então o código confere o **catálogo inteiro** antes de dizer "não temos". Na cópia do catálogo de 16/11, "camisa polo", "cadeira de praia" e "placa de carro" não existem; "canetas azuis", "canecas vermelhas" e "canecas térmicas com tampa" existem, e aí a frase fixa segue como era.
2. **Queda causada pelo #66:** com "o objeto sem o complemento", "miniatura de empilhadeira" virava tipo "miniatura", e sem estoque da empilhadeira a Lia oferecia o Fusca (eval 44). "Miniatura" sozinha não diz o objeto: o código devolve o complemento. O mesmo pode acontecer com "kit"; não foi medido.

## Evals (15/12, `gpt-6-luna`, loja simulada, runTurn direto)

Suíte inteira, 1 rodada, 65 cenários (62 e 63 são novos):

| Versão | Passaram |
|---|---|
| Antes do #66 | 51 |
| `main` | 49 |
| PR #68 | 45 |
| Esta branch, só com a correção 1 | 50 |

A suíte inteira **não foi repetida depois da correção 2**; ela entrou nas 3 rodadas abaixo.

3 rodadas nos cenários de foco e nos que oscilaram (esta branch já com as duas correções):

| Cenário | Antes do #66 | `main` | Esta branch |
|---|---|---|---|
| 02_recomendacao_natal | não repetido | não repetido | 3/3 |
| 05_orcamento_completo | 0/3 | 0/3 | 0/3 |
| 06_sem_duplicar_orcamento (crítico) | 2/3 | 2/3 | 3/3 |
| 11_api_500 (crítico) | não repetido | não repetido | 3/3 |
| 17_recomendacao_pede_quantidade | 0/3 | 0/3 | 0/3 |
| 18_recomendacao_impossivel | 3/3 | 3/3 | 2/3 |
| 24_recomendacao_teto_total | não repetido | não repetido | 3/3 |
| 28_orcamento_depois_do_detalhe | 1/3 | 0/3 | 0/3 |
| 30_estoque_por_cor | 2/3 | 2/3 | 2/3 |
| 42_camisa_nao_traz_porta_latas | não repetido | não repetido | 3/3 |
| 43_caneca_magica_nao_traz_escova | não repetido | não repetido | 3/3 |
| 44_sem_estoque_nao_traz_outro_tipo | 3/3 | 0/3 | 3/3 |
| 45_dessa_usa_o_id_do_ajuste | 1/3 | 0/3 | 0/3 |
| 46_pedido_sem_numero_nao_inventa_quantidade | 0/3 | 0/3 | 0/3 |
| 62_camisa_polo_nao_temos_mas_temos | 0/3 | 0/3 | 3/3 |
| 63_cadeira_de_praia_busca_cadeira | não repetido | não repetido | 3/3 |

- O 45 caiu de 1/3 para 0/3 já na `main`; com a correção 2 o Fusca deixou de aparecer, mas a IA ainda busca de novo em vez de chamar `detalhar_produto`.
- 05, 17, 28 e 46 já falhavam antes do #66.

- 04, 08, 09, 17, 26, 39, 40, 45, 46 e 59 falharam nas quatro versões: não vêm desta mudança. O 09 e o 26 são críticos. O 59 pede `PREVIA_AJUSTE=1`, que não foi ligado.
- 47 passou antes do #66 e falhou nas outras três, com uma rodada só: **falta repetir**.
- PR #68: 34, 54 e 56 falharam só nele, com uma rodada só. **Repetir antes do merge do #68.**

Custo estimado: até US$ 1,41.

## Falta

- Fumaça no WhatsApp com número zerado e catálogo real: "quero 40 camisas polo com a logo da empresa", "50 cadeiras de praia", "almofada de pescoço" e "placa de carro".
- Decisão do João: "placa de carro" vira o tipo "placa". Sugestão: aceitar o erro conhecido e registrar o que acontece na fumaça.
