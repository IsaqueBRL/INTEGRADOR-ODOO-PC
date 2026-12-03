# INTEGRADOR-ODOO-PC

Integrador com o Odoo para uso em PC (versão desktop), publicado como site/PWA.

## Estrutura

- `index.html` – aplicação principal
- `api/` – funções de API
- `manifest.json` e `service-worker.js` – configuração do PWA

## Promoções de preço com data

Menu inicial > PROMOÇÕES: criar, ver, editar, duplicar e cancelar promoções (também dá para criar pela tela de Produtos, marcando produtos e usando "Agendar promoção"). O preço muda no 1º dia e volta ao original sozinho.
- As promoções ficam no Odoo (parâmetro do sistema `deuris.promocoes`).
- `vercel.json` agenda uma tarefa diária (04:05 UTC = 00:05 em Manaus) que chama `/api/odoo?cron=promocoes`. Fuso: variável opcional `PROMO_TZ` (padrão America/Manaus). Opcional: defina `CRON_SECRET` na Vercel para proteger a chamada.
- Abrir a lista de "Promoções" também confere as datas, como reforço.
- Preço editado direto no cadastro durante a promoção vira o novo original e não é sobrescrito no fim.
