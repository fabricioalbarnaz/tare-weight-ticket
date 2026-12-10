import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db/client.js';
import { plates } from '../db/schema.js';
import { normalizePlateReading, type PlateNormalizationLogger } from './plate-normalization.js';

let dbPath: string;
let sqlite: ReturnType<typeof createDb>['sqlite'];
let db: Db;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `tare-plate-normalization-test-${randomUUID()}.sqlite`);
  const created = createDb(dbPath);
  db = created.db;
  sqlite = created.sqlite;
});

afterEach(() => {
  sqlite.close();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
});

function seedRecurringPlate(plateNumber: string): void {
  const now = new Date();
  db.insert(plates).values({ plateNumber, createdAt: now, updatedAt: now }).run();
}

describe('normalizePlateReading', () => {
  it('returns the plate as-is when it already matches a recognized format, without consulting the table', () => {
    const result = normalizePlateReading(db, {
      plate: 'ABC1234',
      confidenceLevel: 99,
      charConfidence: [99, 99, 99, 99, 99, 99, 99],
    });

    expect(result).toEqual({
      plate: 'ABC1234',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('logs the input read and the resolved result before returning', () => {
    const logs: { obj: Record<string, unknown>; msg: string | undefined }[] = [];
    const logger: PlateNormalizationLogger = {
      info: (obj, msg) => {
        logs.push({ obj, msg });
      },
    };

    const read = { plate: 'ABC1234', confidenceLevel: 99, charConfidence: [99, 99, 99, 99, 99, 99, 99] };
    const result = normalizePlateReading(db, read, undefined, logger);

    expect(logs).toEqual([{ obj: { read, result }, msg: 'plate-normalization: resolved reading' }]);
  });

  it('is a complete no-op when disabled via config.enabled, even when a correction would otherwise be found', () => {
    seedRecurringPlate('RLI3H28');
    const logs: unknown[] = [];
    const logger: PlateNormalizationLogger = { info: (...args) => logs.push(args) };

    const result = normalizePlateReading(
      db,
      {
        plate: 'RL13H28',
        confidenceLevel: 90,
        charConfidence: [99, 99, 69, 99, 80, 99, 99],
      },
      { enabled: false, confusionTableFallbackEnabled: true },
      logger,
    );

    expect(result).toEqual({
      plate: 'RL13H28',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
    expect(logs).toEqual([]);
  });

  it('corrects to a recurring plate when it differs by one character at a low-confidence position', () => {
    seedRecurringPlate('RLI3H28');

    const result = normalizePlateReading(db, {
      plate: 'RL13H28',
      confidenceLevel: 90,
      // idx4 'H' is the only low-confidence char here so the OCR fallback
      // (which would otherwise also fix idx2 '1'->'I') never gets a turn.
      charConfidence: [99, 99, 69, 99, 80, 99, 99],
    });

    expect(result).toEqual({
      plate: 'RLI3H28',
      correctedFromRecurringPlates: true,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('does not correct when the differing character has high confidence', () => {
    seedRecurringPlate('RLI3H28');

    const result = normalizePlateReading(db, {
      plate: 'RL13H28',
      confidenceLevel: 90,
      charConfidence: [99, 99, 99, 99, 99, 99, 99],
    });

    expect(result).toEqual({ plate: 'RL13H28', correctedFromRecurringPlates: false, correctedByOcrConfusion: false, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('does not correct against a recurring plate that differs by more than one character', () => {
    seedRecurringPlate('RLI3H28');

    const result = normalizePlateReading(db, {
      plate: 'RL13H00',
      confidenceLevel: 50,
      charConfidence: [99, 99, 69, 99, 99, 50, 50],
    });

    expect(result).toEqual({ plate: 'RL13H00', correctedFromRecurringPlates: false, correctedByOcrConfusion: false, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('falls through to the OCR-confusion fallback when more than one recurring plate could match', () => {
    seedRecurringPlate('RLI3H28');
    seedRecurringPlate('RLJ3H28');

    const result = normalizePlateReading(db, {
      plate: 'RL13H28',
      confidenceLevel: 90,
      // idx2 '1' is the only low-confidence char: ambiguous against the
      // table (both RLI3H28 and RLJ3H28 qualify), but '1' has only one OCR
      // confusion alternative ('I'), so the fallback resolves it uniquely.
      charConfidence: [99, 99, 69, 99, 99, 99, 99],
    });

    expect(result).toEqual({ plate: 'RLI3H28', correctedFromRecurringPlates: false, correctedByOcrConfusion: true, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('leaves the plate unchanged when no recurring plate matches and the low-confidence character has no OCR-confusion fix', () => {
    seedRecurringPlate('XYZ9999');

    const result = normalizePlateReading(db, {
      plate: 'RL13H28',
      confidenceLevel: 50,
      // idx4 'H' is the only low-confidence char, and 'H' has no known OCR
      // confusion pair, so neither the table nor the fallback can correct it.
      charConfidence: [99, 99, 99, 99, 50, 99, 99],
    });

    expect(result).toEqual({ plate: 'RL13H28', correctedFromRecurringPlates: false, correctedByOcrConfusion: false, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('tries the OCR-confusion fix only on the single lowest-confidence character, even when others are also low', () => {
    const result = normalizePlateReading(db, {
      plate: 'RL13H28',
      confidenceLevel: 50,
      // idx2 '1' (60) is lower than idx4 'H' (80) — only idx2 is tried.
      // Correcting idx4 instead wouldn't be possible anyway ('H' has no
      // OCR confusion pair), so this also confirms idx4 is never attempted.
      charConfidence: [99, 99, 60, 99, 80, 99, 99],
    });

    expect(result).toEqual({ plate: 'RLI3H28', correctedFromRecurringPlates: false, correctedByOcrConfusion: true, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('corrects IR17D82 to the Brazil Mercosul format via the lone low-confidence character (empty recurring-plates table)', () => {
    const result = normalizePlateReading(db, {
      plate: 'IR17D82',
      confidenceLevel: 90,
      charConfidence: [99, 99, 90, 99, 99, 99, 99],
    });

    expect(result).toEqual({ plate: 'IRI7D82', correctedFromRecurringPlates: false, correctedByOcrConfusion: true, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('corrects IR17D82 via the recurring-plates table instead, when IRI7D82 is already in it', () => {
    seedRecurringPlate('IRI7D82');

    const result = normalizePlateReading(db, {
      plate: 'IR17D82',
      confidenceLevel: 90,
      charConfidence: [99, 99, 90, 99, 99, 99, 99],
    });

    expect(result).toEqual({ plate: 'IRI7D82', correctedFromRecurringPlates: true, correctedByOcrConfusion: false, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('does not correct when more than one OCR-confusion substitution would produce a valid format', () => {
    // idx0 must be a letter in every recognized format. '0' is confusable
    // with both 'O' and 'D' (both letters), and the rest of the plate
    // ("BC1234") already matches the Brazil-old digit/letter layout either
    // way, so both substitutions succeed — ambiguous, no correction.
    const result = normalizePlateReading(db, {
      plate: '0BC1234',
      confidenceLevel: 50,
      charConfidence: [50, 99, 99, 99, 99, 99, 99],
    });

    expect(result).toEqual({ plate: '0BC1234', correctedFromRecurringPlates: false, correctedByOcrConfusion: false, correctedByConfusionTableFallback: false, correctedByExtraCharacterRemoval: false });
  });

  it('corrects via OCR confusion when exactly one of several confusable characters produces a valid format', () => {
    // idx0 must be a letter in every format. '8' is confusable with B, 3
    // and 6 — only 'B' crosses from digit to letter, so only that
    // substitution can fix the pos-0-must-be-letter violation.
    const result = normalizePlateReading(db, {
      plate: '8BC1234',
      confidenceLevel: 50,
      charConfidence: [50, 99, 99, 99, 99, 99, 99],
    });

    expect(result).toEqual({
      plate: 'BBC1234',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: true,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('rejects every confusion-table fallback candidate that matches no recognized format, even when a recurring plate would otherwise be a one-character match', () => {
    // With only idx4 and idx6 low-confidence, the three combinations the
    // fallback can build are "II22I02" (idx4 only), "II2210Z" (idx6
    // only), and "II22I0Z" (both) — all three match no recognized format
    // (idx2 stays the digit '2', which every format needs to be a letter
    // unless idx4 AND idx5 are also digits, and idx5 stays the digit '0'
    // here regardless). All three are filtered out before the table is
    // ever consulted, even though a seeded recurring plate is exactly one
    // character away from one of them ("II22I0Z").
    seedRecurringPlate('II22I0A');

    const result = normalizePlateReading(db, {
      plate: 'II22102',
      confidenceLevel: 50,
      charConfidence: [99, 99, 99, 99, 89, 99, 80],
    });

    expect(result).toEqual({
      plate: 'II22102',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });
});

describe('normalizePlateReading — extra character removal (8-char read, one confidence-0 character)', () => {
  it('drops the confidence-0 character and corrects via the recurring-plates table (RLI3H2AA -> RLI3H28)', () => {
    // The real case (2026-12-04): the camera read RLI3H2AA, confidence 0 on
    // the trailing second 'A' — dropping it leaves RLI3H2A, which isn't a
    // recognized format on its own, but is a one-character match (idx6,
    // confidence 81) against the recurring plate RLI3H28.
    seedRecurringPlate('RLI3H28');

    const result = normalizePlateReading(db, {
      plate: 'RLI3H2AA',
      confidenceLevel: 93,
      charConfidence: [98, 96, 95, 99, 93, 99, 81, 0],
    });

    expect(result).toEqual({
      plate: 'RLI3H28',
      correctedFromRecurringPlates: true,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: true,
    });
  });

  it('drops the confidence-0 character and accepts the result when it is, on its own, a recognized format', () => {
    const result = normalizePlateReading(db, {
      plate: 'ABC1234X',
      confidenceLevel: 90,
      charConfidence: [99, 99, 99, 99, 99, 99, 99, 0],
    });

    expect(result).toEqual({
      plate: 'ABC1234',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: true,
    });
  });

  it('leaves an 8-character read unchanged when no character has confidence 0', () => {
    const result = normalizePlateReading(db, {
      plate: 'ABC1234X',
      confidenceLevel: 90,
      charConfidence: [99, 99, 99, 99, 99, 99, 99, 60],
    });

    expect(result).toEqual({
      plate: 'ABC1234X',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('leaves an 8-character read unchanged when more than one character has confidence 0 (ambiguous)', () => {
    const result = normalizePlateReading(db, {
      plate: 'ABC1234X',
      confidenceLevel: 90,
      charConfidence: [99, 99, 99, 99, 99, 99, 0, 0],
    });

    expect(result).toEqual({
      plate: 'ABC1234X',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('leaves the original 8-character read unchanged when dropping the confidence-0 character still resolves to nothing', () => {
    const result = normalizePlateReading(db, {
      plate: 'ZZZZZZZX',
      confidenceLevel: 90,
      charConfidence: [99, 99, 99, 99, 99, 99, 99, 0],
    });

    expect(result).toEqual({
      plate: 'ZZZZZZZX',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });
});

describe('normalizePlateReading against the real imported recurring-plates table', () => {
  beforeEach(() => {
    const dumpPath = path.join(import.meta.dirname, '../../../../scripts/plates-import-20261128.sql');
    sqlite.exec(fs.readFileSync(dumpPath, 'utf8'));
  });

  it('corrects JB37C65 via the imported table entry JBA7C65 (the only one-character match at the low-confidence position)', () => {
    const result = normalizePlateReading(db, {
      plate: 'JB37C65',
      confidenceLevel: 90,
      charConfidence: [99, 99, 90, 99, 99, 99, 99],
    });

    expect(result).toEqual({
      plate: 'JBA7C65',
      correctedFromRecurringPlates: true,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('corrects II2210Z via the confusion-table fallback: no direct table match and an ambiguous OCR-format fix, but swapping every unambiguous low-confidence character lands exactly one character away from III2I02', () => {
    // No recurring plate differs from II2210Z by one character at idx2, 4,
    // 5 or 6 (now all <= 95%) — confirmed against the real dump, so the
    // direct table match (step 2) fails. The lowest-confidence char is
    // idx5 ('0', 27%); it's confusable with both 'O' and 'D', so the
    // format-based OCR fallback (step 3) is ambiguous too. The new
    // fallback swaps every *unambiguous* low-confidence character at once
    // (idx2 '2'->'Z', idx4 '1'->'I', idx6 'Z'->'2'; idx5 is left alone,
    // still ambiguous) producing the intermediate "IIZ2I02", which is
    // exactly one character away (idx2) from the real recurring plate
    // III2I02 — and that's the only recurring plate within one character
    // of it, so it wins.
    const result = normalizePlateReading(db, {
      plate: 'II2210Z',
      confidenceLevel: 50,
      charConfidence: [99, 99, 68, 99, 89, 27, 95],
    });

    expect(result).toEqual({
      plate: 'III2I02',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: true,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('leaves II2210Z uncorrected when the confusion-table fallback is disabled', () => {
    const result = normalizePlateReading(
      db,
      {
        plate: 'II2210Z',
        confidenceLevel: 50,
        charConfidence: [99, 99, 68, 99, 89, 27, 95],
      },
      { enabled: true, confusionTableFallbackEnabled: false },
    );

    expect(result).toEqual({
      plate: 'II2210Z',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    });
  });

  it('corrects II22102 via the confusion-table fallback, trying a smaller swap than the II2210Z case above', () => {
    // idx5 ('0', 27%) is the lowest-confidence char; both 'O' and 'D' keep
    // idx6 ('2') a digit where every format needs a letter there, so the
    // format-based fallback (step 3) finds zero valid candidates. Of every
    // combination the confusion-table fallback tries, only two are
    // coherent with a recognized format: "IIZ2102" (idx2 only — Brazil
    // old/Uruguay), which matches no recurring plate, and "IIZ2I02" (idx2
    // + idx4, leaving idx5 and idx6 as read — Brazil Mercosul), which is
    // exactly one character away from the real recurring plate III2I02
    // (same one the II2210Z case above resolves to). "IIZ2I02" needs only
    // 2 swaps, so even though other combinations (like the 3-swap
    // "IIZ2I0Z" used above) exist, this smaller one wins.
    const result = normalizePlateReading(db, {
      plate: 'II22102',
      confidenceLevel: 50,
      charConfidence: [99, 99, 68, 99, 89, 27, 95],
    });

    expect(result).toEqual({
      plate: 'III2I02',
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: true,
      correctedByExtraCharacterRemoval: false,
    });
  });
});
