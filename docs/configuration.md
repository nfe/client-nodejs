---
title: Configuração do SDK Node.js da NFE.io
sidebar_label: Configuração
sidebar_position: 2
slug: configuracao
description: Chaves de API (apiKey e dataApiKey), ambiente, timeout, retry e reconfiguração em runtime do NfeClient.
tags: [nodejs, autenticacao, referencia]
integration: [sdk]
---

# Configuração

O `NfeClient` recebe um objeto `NfeConfig`. Todos os campos são opcionais, mas
ao menos uma chave de API é necessária para a maioria dos recursos.

```typescript
import { NfeClient } from 'nfe-io';

const nfe = new NfeClient({
  apiKey: process.env.NFE_API_KEY,        // chave principal (emissão, empresas, ...)
  dataApiKey: process.env.NFE_DATA_API_KEY, // chave de dados/consulta (opcional)
  environment: 'production',                // 'production' | 'development'
  timeout: 30000,                           // ms
  retryConfig: { maxRetries: 3, baseDelay: 1000, maxDelay: 5000, backoffMultiplier: 2 },
});
```

## Campos

| Campo | Tipo | Descrição |
|---|---|---|
| `apiKey` | `string` | Chave principal: emissão (NFS-e/NF-e/NFC-e), empresas, webhooks, tax-codes. |
| `dataApiKey` | `string` | Chave de dados/consulta: CEP, CNPJ, CPF, CT-e. Faz fallback para `apiKey`. |
| `environment` | `'production' \| 'development'` | Seleciona homologação vs produção. |
| `baseUrl` | `string` | Sobrescreve o host padrão (uso avançado/testes). |
| `timeout` | `number` | Timeout por requisição, em ms. |
| `retryConfig` | `RetryConfig` | `maxRetries`, `baseDelay`, `maxDelay?`, `backoffMultiplier?`. |

O `retryConfig` controla quantas vezes o SDK repete e quanto ele espera. Ele não
muda quais métodos repetem: `POST` e `PATCH` só repetem quando a conexão não
abriu. Veja a regra completa em [Erros](./errors.md#retry).

:::info Duas chaves, dois escopos
Recursos de **dados/consulta** (endereço, CNPJ, CPF) usam `dataApiKey` (com
fallback para `apiKey`). Os demais usam `apiKey`. Veja
[Roteamento multi-host / multi-chave](./multi-host-routing.md).
:::

:::note Chave de API v2 (`brs_` e `brg_`)
A chave v2 vai no mesmo lugar da chave v1. O SDK envia a chave no cabeçalho
`Authorization`, sem prefixo, que serve para as duas. Até a 6.0.3, o SDK enviava
a chave no cabeçalho `X-NFE-APIKEY`.

Crie a chave para **uma assinatura só** (prefixo `brs_`). A chave `brg_`, criada
para a conta inteira ou para mais de uma assinatura, não alcança as rotas do SDK:
a API responde 403 `token.resource_out_of_scope` nas rotas de notas e 404
`token.subscription_unresolved` nos webhooks da conta.

Marque as permissões das operações que você usa. Ler empresas com `nfe.companies`
exige **Consultar emitente** (`taxpayer:read`): sem ela, a API responde 403
`token.permission_not_granted`. A leitura do certificado digital não está
disponível para a chave v2.

Veja [Criar uma chave de API](https://nfe.io/docs/documentacao/nossa-plataforma/chaves-de-api/criar-chave-de-api/).
:::

## A partir do ambiente

```typescript
import { createClientFromEnv } from 'nfe-io';
// lê NFE_API_KEY (e NFE_DATA_API_KEY, se houver)
const nfe = createClientFromEnv('production');
```

## Reconfigurar em runtime

`updateConfig` reaplica a configuração e **invalida todos os caches** de
recursos e clientes HTTP — nenhuma instância retém host/chave/timeout antigos.

```typescript
nfe.updateConfig({ timeout: 60000 });
```

## Próximos passos

- [Roteamento multi-host / multi-chave](./multi-host-routing.md)
- [Erros](./errors.md) e política de retry
- [Primeiros passos](./getting-started.md)
