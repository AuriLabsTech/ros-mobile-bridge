// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Benjamín Arratia

import { describe, it, expect, vi } from 'vitest';
import { safeLogger } from '../src/safeLogger';

describe('safeLogger', () => {
  it('passes every call through with its arguments', () => {
    const inner = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = safeLogger(inner);
    const err = new Error('x');
    logger.log('a', 1);
    logger.warn('b');
    logger.error('c', err);
    expect(inner.log).toHaveBeenCalledWith('a', 1);
    expect(inner.warn).toHaveBeenCalledWith('b');
    expect(inner.error).toHaveBeenCalledWith('c', err);
  });

  it('swallows a throw from any method', () => {
    const boom = (): never => {
      throw new Error('logger down');
    };
    const logger = safeLogger({ log: boom, warn: boom, error: boom });
    expect(() => logger.log('a')).not.toThrow();
    expect(() => logger.warn('a')).not.toThrow();
    expect(() => logger.error('a')).not.toThrow();
  });

  it('is silent when no logger is given', () => {
    const logger = safeLogger(undefined);
    expect(() => logger.log('a')).not.toThrow();
  });
});
