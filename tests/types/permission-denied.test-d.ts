/**
 * Tipo público de `PermissionDeniedError` (issue #66).
 */

import { describe, it, expectTypeOf } from 'vitest';
import {
  NfeError,
  PermissionDeniedError,
  ValidationError,
  isPermissionDeniedError,
  type MissingPermission,
} from '../../src/index.js';

describe('PermissionDeniedError: tipo público', () => {
  it('herda de NfeError, e não de ValidationError', () => {
    expectTypeOf<PermissionDeniedError>().toMatchTypeOf<NfeError>();
    expectTypeOf<PermissionDeniedError>().not.toMatchTypeOf<ValidationError>();
  });

  it('expõe os campos do problem+json como opcionais', () => {
    expectTypeOf<PermissionDeniedError['problemType']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PermissionDeniedError['title']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PermissionDeniedError['detail']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PermissionDeniedError['reason']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PermissionDeniedError['missingPermission']>().toEqualTypeOf<
      MissingPermission | undefined
    >();
    expectTypeOf<MissingPermission['key']>().toEqualTypeOf<string>();
  });

  it('isPermissionDeniedError estreita o tipo', () => {
    const value: unknown = undefined;
    if (isPermissionDeniedError(value)) {
      expectTypeOf(value).toEqualTypeOf<PermissionDeniedError>();
    }
  });
});
