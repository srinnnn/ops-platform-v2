import {describe, expect, it} from 'vitest';
import {decimalFen} from './protocol';

describe('price entry', () => {
  it('uses exact fen', () => { expect(decimalFen('280')).toBe(28000); expect(decimalFen('19.90')).toBe(1990); });
  it('rejects ambiguous or rounded values', () => {
    for (const value of ['280/290','280.001','¥280','1e2','01','-1']) expect(decimalFen(value)).toBeNull();
  });
});
