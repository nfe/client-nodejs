---
title: Tratamento de erros no SDK Node.js da NFE.io
sidebar_label: Erros
sidebar_position: 8
slug: erros
description: Hierarquia de erros (NfeError), type guards, mapeamento de status HTTP, política de retry por método e resultado incerto (outcomeUnknown).
tags: [nodejs, erro, referencia]
integration: [sdk]
---

# Erros

Todos os erros do SDK herdam de **`NfeError`**. Cada classe mapeia um tipo de
falha; use `instanceof` ou os **type guards** para ramificar.

## Hierarquia

| Classe | Quando ocorre |
|---|---|
| `NfeError` | Base de todos os erros do SDK. |
| `ValidationError` | 400, 422 e os outros 4xx sem classe própria (com o status real da resposta) / validação local (inputs inválidos) — lançado **antes** do HTTP quando possível. |
| `AuthenticationError` | 401 (chave inválida/ausente). |
| `PermissionDeniedError` | 403 (a chave é válida, mas não tem a permissão). Expõe o problem+json da API. |
| `NotFoundError` | 404. |
| `ConflictError` | 409. |
| `RateLimitError` | 429 (limite de requisições excedido). |
| `TimeoutError` | Timeout da requisição. |
| `ConnectionError` | Falha de rede/conexão. |
| `ServerError` / `InternalServerError` | 5xx. |
| `InvoiceProcessingError` | Emissão/cancelamento falhou (`IssueFailed`/`CancelFailed`) ou 202 sem `Location`. |
| `PollingTimeoutError` | Polling excedeu o `timeout` sem atingir estado terminal. |
| `ConfigurationError` | Configuração inválida (ex.: recurso sem chave). |

## Type guards

```typescript
import {
  isNfeError, isValidationError, isAuthenticationError,
  isNotFoundError, isTimeoutError, isConnectionError, isPollingTimeoutError,
  isPermissionDeniedError,
} from 'nfe-io';

try {
  await nfe.serviceInvoices.createAndWait(companyId, data);
} catch (err) {
  if (isValidationError(err)) {
    // erro de dados — corrija o payload
  } else if (isPermissionDeniedError(err)) {
    // 403 — falta permissão à chave; veja a seção abaixo
  } else if (isPollingTimeoutError(err)) {
    // ainda processando — reconsulte depois com retrieve()
  } else if (isNfeError(err)) {
    console.error(err.message);
  } else {
    throw err;
  }
}
```

## Recusa de permissão (403)

O 403 vira `PermissionDeniedError`, com `status` 403. Até a 6.0.3, ele chegava como
`ValidationError` com `status` 400.

Quando a API responde `application/problem+json`, o erro expõe o corpo em propriedades:

| Propriedade | Origem no corpo | Exemplo |
|---|---|---|
| `problemType` | `type` | `https://nfe.io/problems/token/permission-not-granted` |
| `title` | `title` | `Permission not granted` |
| `detail` | `detail` | texto do motivo |
| `reason` | `reason` | `token.permission_not_granted`, `token.resource_out_of_scope` |
| `missingPermission` | `missingPermission` | `{ key: 'taxpayer:read', ... }` |

O campo `type` do erro continua sendo o nome da classe (`'PermissionDeniedError'`), como em todo
`NfeError`. Por isso o `type` do corpo se chama `problemType`. A `message` usa o `detail` e,
sem ele, o `title`. O corpo inteiro fica em `details`.

```typescript
import { isPermissionDeniedError } from 'nfe-io';

try {
  await nfe.companies.list();
} catch (err) {
  if (isPermissionDeniedError(err)) {
    console.error(err.reason, err.missingPermission?.key);
  } else {
    throw err;
  }
}
```

Sem corpo (um `HEAD`, como em `companies.exists`), as propriedades do problem+json ficam ausentes,
e a `message` é `Access forbidden`. O SDK não repete um 403.

Os outros 4xx sem classe própria, como o 422, continuam `ValidationError`, agora com o `status`
real da resposta.

## Retry

O cliente HTTP repete algumas falhas sozinho. A regra depende do método HTTP e
da fase em que a falha aconteceu:

| Método | 429 | 5xx | Conexão não abriu | Pedido talvez enviado |
|---|---|---|---|---|
| `GET`, `HEAD`, `PUT`, `DELETE` | repete | repete | repete | repete |
| `POST`, `PATCH` | não repete | não repete | repete | não repete |

- **Conexão não abriu:** a conexão foi recusada, não completou ou o nome do
  host não foi resolvido. Nenhum pedido chegou à API.
- **Pedido talvez enviado:** timeout, conexão que caiu depois do envio ou
  resposta 2xx com corpo ilegível. O pedido pode ter chegado à API.
- Nenhum método repete as outras respostas 4xx nem um erro do próprio SDK ao
  montar o pedido.

`POST` e `PATCH` criam ou alteram recursos, e a API não deduplica a emissão.
Se o pedido chegou à API e a resposta se perdeu, um reenvio pode emitir uma
segunda nota. Por isso, o SDK só repete esses métodos quando nenhum pedido saiu.

O `retryConfig` (`maxRetries`, `baseDelay`, `maxDelay?`, `backoffMultiplier?`)
controla quantas vezes o SDK repete e quanto ele espera entre as tentativas.
Ele não muda quais métodos repetem.

## Resultado incerto (`outcomeUnknown`)

Quando um `POST` ou `PATCH` falha e o pedido pode ter chegado à API, o erro traz
`outcomeUnknown: true`. O documento pode ter sido criado. O campo vale `true`
nestes casos:

- timeout;
- conexão que caiu depois do envio;
- resposta 5xx;
- resposta 2xx com corpo ilegível;
- emissão de NFS-e aceita (202) sem o header `Location`.

Nos outros erros, o campo fica ausente. Ele não muda a classe do erro: um
timeout continua `TimeoutError`, e um 503 continua `ServerError`.

Antes de reenviar, confira se o documento existe. A consulta precisa de uma
chave que você conhece antes do envio. O `retrieve` não serve: ele exige o id da
nota, e esse id chega na resposta que se perdeu.

### NFS-e: consulte pelo `externalId`

Mande um `externalId` em toda emissão de NFS-e. Depois de um resultado incerto,
consulte por `retrieveByExternalId` com o mesmo valor. O método devolve a nota.
Quando nenhuma nota tem esse `externalId`, ele lança `NotFoundError`:

```typescript
import { isNfeError, isNotFoundError } from 'nfe-io';

const externalId = `pedido-${pedido.id}`; // valor seu, único por nota

try {
  await nfe.serviceInvoices.create(companyId, { ...dadosDaNota, externalId });
} catch (err) {
  if (!isNfeError(err) || err.outcomeUnknown !== true) throw err;

  // Resultado incerto: confira antes de reenviar.
  try {
    const nota = await nfe.serviceInvoices.retrieveByExternalId(companyId, externalId);
    console.log('A nota existe:', nota.id, nota.flowStatus);
  } catch (consulta) {
    if (!isNotFoundError(consulta)) throw consulta;
    // A nota não apareceu. O pedido pode ainda estar em processamento na API:
    // repita a consulta depois de um intervalo antes de reenviar.
  }
}
```

### NF-e e NFC-e: consulte pela série e pelo número

Quando você informa `serie` e `number` na emissão, consulte a listagem com o
filtro `q`. Escreva os valores sem aspas:

```typescript
const { productInvoices } = await nfe.productInvoices.list(companyId, {
  environment: 'Production',
  q: `serie:${serie} AND number:${numero}`,
});
```

Na NFC-e, use `nfe.consumerInvoices.list` com o mesmo filtro. O resultado vem
em `consumerInvoices`.

### Sem chave de consulta

Sem `externalId` na NFS-e, ou sem série e número na NF-e e na NFC-e, você não
tem uma chave para conferir. Quem deixa a numeração para a API só conhece a
série e o número na resposta. Nesse caso, um reenvio pode emitir o documento
duas vezes. Mande a chave em toda emissão para ter como conferir.

## Versões anteriores à 6.0.3

:::warning O SDK repete POST e PATCH até a 6.0.2
Até a 6.0.2, o SDK repete `POST` e `PATCH` em timeout, falha de rede, 429 e
5xx. Uma emissão sem resposta pode sair mais de uma vez. Atualize para a 6.0.3
ou posterior.

Se você ainda não pode atualizar, crie um cliente só para emissão, sem retry:

```typescript
import { NfeClient } from 'nfe-io';

const emissao = new NfeClient({
  apiKey: process.env.NFE_API_KEY,
  retryConfig: { maxRetries: 0, baseDelay: 1000 },
});
```

Use esse cliente só nas chamadas que emitem. Mantenha o cliente padrão nas
consultas. Informe o `baseDelay`: ele é obrigatório em `RetryConfig`, e o
TypeScript recusa `{ maxRetries: 0 }` sozinho.
:::

:::warning `retrieveByExternalId` até a 6.0.2
Até a 6.0.2, `retrieveByExternalId` devolve a resposta da API sem tratar: um
objeto com a lista `serviceInvoices`. O tipo de retorno declara uma nota, mas o
valor é esse objeto. Quando nenhuma nota tem o `externalId`, a lista vem vazia,
e o método não lança `NotFoundError`. Nessas versões, leia a lista: vazia quer
dizer que a nota não apareceu.
:::

## Próximos passos

- [Configuração](./configuration.md) (retry/timeout)
- [Assíncrono e polling](./async-and-polling.md)
