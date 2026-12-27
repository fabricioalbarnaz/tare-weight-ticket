export function parsePositiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: "${value}" is not a positive integer`);
  }
  return parsed;
}

export function parseRequiredSecret(name: string, value: string | undefined, minLength: number): string {
  if (!value) {
    throw new Error(`Missing required env var ${name}`);
  }
  if (value.length < minLength) {
    throw new Error(`Invalid ${name}: must be at least ${minLength} characters long`);
  }
  return value;
}

export function parseBoolean(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Invalid ${name}: "${value}" is not "true" or "false"`);
}

/** Validates a 24h "HH:mm" time-of-day string (e.g. "03:00", "23:59"). */
export function parseTimeOfDay(name: string, value: string | undefined, fallback: string): string {
  const time = value ?? fallback;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error(`Invalid ${name}: "${time}" is not a 24h "HH:mm" time`);
  }
  return time;
}

export function parseOptionalUrl(name: string, value: string | undefined): string | undefined {
  if (!value) return undefined;

  try {
    new URL(value);
  } catch {
    throw new Error(`Invalid ${name}: "${value}" is not a valid URL`);
  }
  return value;
}
