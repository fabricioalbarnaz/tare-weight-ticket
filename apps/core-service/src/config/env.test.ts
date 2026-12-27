import { describe, expect, it } from 'vitest';
import { parseBoolean, parseOptionalUrl, parsePositiveInt, parseRequiredSecret, parseTimeOfDay } from './env.js';

describe('parsePositiveInt', () => {
  it('returns the fallback when the value is undefined', () => {
    expect(parsePositiveInt('X', undefined, 42)).toBe(42);
  });

  it('parses a valid positive integer string', () => {
    expect(parsePositiveInt('X', '10', 42)).toBe(10);
  });

  it('throws on a non-numeric value', () => {
    expect(() => parsePositiveInt('X', 'abc', 42)).toThrow(/X/);
  });

  it('throws on an empty string', () => {
    expect(() => parsePositiveInt('X', '', 42)).toThrow(/X/);
  });

  it('throws on zero or a negative value', () => {
    expect(() => parsePositiveInt('X', '0', 42)).toThrow(/X/);
    expect(() => parsePositiveInt('X', '-1', 42)).toThrow(/X/);
  });

  it('throws on a non-integer value', () => {
    expect(() => parsePositiveInt('X', '1.5', 42)).toThrow(/X/);
  });
});

describe('parseBoolean', () => {
  it('returns the fallback when the value is undefined', () => {
    expect(parseBoolean('X', undefined, true)).toBe(true);
    expect(parseBoolean('X', undefined, false)).toBe(false);
  });

  it('parses "true" and "false"', () => {
    expect(parseBoolean('X', 'true', false)).toBe(true);
    expect(parseBoolean('X', 'false', true)).toBe(false);
  });

  it('throws on any other value', () => {
    expect(() => parseBoolean('X', 'yes', true)).toThrow(/X/);
    expect(() => parseBoolean('X', '1', true)).toThrow(/X/);
    expect(() => parseBoolean('X', '', true)).toThrow(/X/);
  });
});

describe('parseOptionalUrl', () => {
  it('returns undefined when the value is unset', () => {
    expect(parseOptionalUrl('X', undefined)).toBeUndefined();
  });

  it('returns undefined when the value is an empty string', () => {
    expect(parseOptionalUrl('X', '')).toBeUndefined();
  });

  it('returns the value when it is a valid URL', () => {
    expect(parseOptionalUrl('X', 'http://127.0.0.1:8080/relay')).toBe('http://127.0.0.1:8080/relay');
  });

  it('throws when the value is not a valid URL', () => {
    expect(() => parseOptionalUrl('X', 'not a url')).toThrow(/X/);
  });
});

describe('parseRequiredSecret', () => {
  it('returns the value when it meets the minimum length', () => {
    expect(parseRequiredSecret('X', 'a'.repeat(32), 32)).toBe('a'.repeat(32));
  });

  it('throws when the value is unset', () => {
    expect(() => parseRequiredSecret('X', undefined, 32)).toThrow(/X/);
  });

  it('throws when the value is shorter than the minimum length', () => {
    expect(() => parseRequiredSecret('X', 'short', 32)).toThrow(/X/);
  });
});

describe('parseTimeOfDay', () => {
  it('returns the fallback when the value is undefined', () => {
    expect(parseTimeOfDay('X', undefined, '03:00')).toBe('03:00');
  });

  it('accepts valid 24h HH:mm times, including both boundaries', () => {
    expect(parseTimeOfDay('X', '00:00', '03:00')).toBe('00:00');
    expect(parseTimeOfDay('X', '23:59', '03:00')).toBe('23:59');
  });

  it('throws on an hour or minute out of range', () => {
    expect(() => parseTimeOfDay('X', '24:00', '03:00')).toThrow(/X/);
    expect(() => parseTimeOfDay('X', '12:60', '03:00')).toThrow(/X/);
  });

  it('throws on a malformed string', () => {
    expect(() => parseTimeOfDay('X', '9:05', '03:00')).toThrow(/X/);
    expect(() => parseTimeOfDay('X', '0300', '03:00')).toThrow(/X/);
    expect(() => parseTimeOfDay('X', '', '03:00')).toThrow(/X/);
  });
});
