/**
 * Tipo público de `NfeError.outcomeUnknown` (issue #62).
 *
 * O campo é a única mudança de API da 6.0.3: opcional, só leitura, e herdado por todas as classes de
 * erro. O SDK só atribui `true`; nos outros casos, o campo fica ausente. Se alguém mudar o tipo (por
 * exemplo, para um enum de fases), este teste quebra.
 */

import { describe, it, expectTypeOf } from 'vitest';
import {
  NfeError,
  ServerError,
  TimeoutError,
  ConnectionError,
  InvoiceProcessingError,
} from '../../src/index.js';

describe('NfeError.outcomeUnknown: tipo público', () => {
  it('é boolean | undefined', () => {
    expectTypeOf<NfeError['outcomeUnknown']>().toEqualTypeOf<boolean | undefined>();
  });

  it('as classes de erro herdam o campo', () => {
    expectTypeOf<ServerError['outcomeUnknown']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<TimeoutError['outcomeUnknown']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<ConnectionError['outcomeUnknown']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<InvoiceProcessingError['outcomeUnknown']>().toEqualTypeOf<boolean | undefined>();
  });

  it('é só leitura para o chamador', () => {
    const error = new NfeError('x');
    // @ts-expect-error o campo é readonly
    error.outcomeUnknown = true;
  });

  it('toJSON traz o campo só como true', () => {
    expectTypeOf<ReturnType<NfeError['toJSON']>['outcomeUnknown']>().toEqualTypeOf<true | undefined>();
  });
});
