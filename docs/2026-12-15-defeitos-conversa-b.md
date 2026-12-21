# Defeitos da conversa B: o que ficou pendente (15/12/2026)

Os defeitos 1, 3, 4, 6 e 7 estão corrigidos em código, com teste. Os defeitos 2 e 5 **não foram alterados**: dependem de decisão ou de cadastro.

## ⚠️ Defeito 2: busca traz produto errado ou vazio

| Consulta | Situação | Próximo passo |
|---|---|---|
| "30 camisetas" | Cadastro. A Camisa Dray Fit, a única camisa no índice de 16/11, só tem preço para 10–18, 19 e 51–100 un. (API, 15/12). De 20 a 50 não há faixa, e a busca devolve `regras_nao_fecham`. | A loja completa a tabela de preços |
| "caneca mágica" | Cadastro. A Caneca Mágica existe, mas está com estoque zero em todas as cores (API, 15/12). | A loja atualiza o estoque |
| "caixinhas de som" | Não medido. O índice de 16/11 tem 60 produtos do tipo, 53 atendem 30 un. | Medir a busca com o catálogo e os vetores atuais |
| "camisa" | Não medido. | Idem |

Nenhum limiar foi mudado. Mudança de admissão ou limiar pede o OK do João e a suíte de evals inteira, antes e depois.

## ⚠️ Defeito 5: foto de outra cor apresentada como a cor pedida

**O defeito continua acontecendo.** A API liga a foto à cor em `subproducts[].image` e `subproducts[].product_image_id`; o nosso mapper descarta os dois campos. No Guarda-Chuva Manual, as 7 cores têm foto própria. A Camisa Dray Fit e a Caneca Mágica não têm nenhuma.

- **Opção A (sugerida):** `detalhar_produto` recebe a cor e o cartão usa a foto dela. Sem foto da cor, a Lia diz que não tem.
- **Opção B:** o cartão continua com a 1ª foto, sem dizer a cor, e a Lia diz que não tem a foto naquela cor.

## Para o João confirmar no que já foi feito

- **Defeito 6:** "e em verde?" gera a prévia em verde se o produto tem a cor em estoque, e a mensagem avisa que o pedido não mudou.
- **Defeito 7a:** o prompt de revisão (`montarPrompt`), a descrição de `ajustar_previa` e de `previa_outras_cores` e a linha da prévia no prompt da Lia mudaram. São textos de instrução.
- **Qualidade da prévia:** no teste de 15/12, `low` (US$ 0,042) e `medium` (US$ 0,061) cumpriram "inox prateado + logo maior". Não há motivo para sair de `low`. A v1 do teste foi montada à mão, com logo fictícia, e o prompt antigo não foi rodado para comparar.

## Falta validar

Evals 42 e 43 (3/3), suíte de evals inteira e fumaça com os roteiros do guarda-chuva e da garrafa térmica, número zerado.
