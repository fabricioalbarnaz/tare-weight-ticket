import { describe, expect, it } from 'vitest';
import { loadLoggingConfig } from './config.js';

describe('loadLoggingConfig', () => {
  it('falls back to the default when no env var is set', () => {
    expect(loadLoggingConfig({})).toEqual({ logDir: './data/logs' });
  });

  it('reads LOG_DIR from the given env', () => {
    expect(loadLoggingConfig({ LOG_DIR: '/app/data/logs' })).toEqual({
      logDir: '/app/data/logs',
    });
  });
});
