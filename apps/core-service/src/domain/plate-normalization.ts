import type { Db } from '../db/client.js';
import { plates } from '../db/schema.js';
import { loadPlateNormalizationConfig, type PlateNormalizationConfig } from './plate-normalization-config.js';
import { findSingleCharDifferenceIndex, isValidPlateFormat } from './plate.js';

/**
 * A camera plate read together with the ANPR confidence info needed to
 * decide whether a reading that doesn't match any recognized plate format
 * is actually a known recurring plate ("plates" table) misread by the OCR.
 *
 * Isolated module: not wired into camera/session/plate-deduction logic
 * yet. `confidenceLevel` is accepted because every plate read carries it,
 * but the current rule only consults `charConfidence`.
 */
export interface PlateReadForNormalization {
  plate: string;
  confidenceLevel: number;
  charConfidence: number[];
}

export interface NormalizedPlateResult {
  plate: string;
  correctedFromRecurringPlates: boolean;
  correctedByOcrConfusion: boolean;
  correctedByConfusionTableFallback: boolean;
  correctedByExtraCharacterRemoval: boolean;
}

/**
 * Minimal logging shape this module needs, structurally compatible with a
 * pino/Fastify logger instance (or child logger) — mirrors
 * `scale/types.ts`'s `ScaleLogger`, kept local since this module isn't
 * wired into the rest of the codebase yet.
 */
export interface PlateNormalizationLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
}

const noopLogger: PlateNormalizationLogger = {
  info: () => {},
};

/** A character at or below this confidence counts as "low confidence", for every step below. */
const LOW_CHAR_CONFIDENCE_THRESHOLD = 95;

/**
 * Pairs of characters the OCR literature says get visually confused with
 * each other ("Erros comuns ao identificar caracteres",
 * docs/Leitura de placas veiculares por câmeras com OCR.md). Each pair is
 * bidirectional.
 */
const OCR_CONFUSION_PAIRS: [string, string][] = [
  ['O', '0'],
  ['I', '1'],
  ['B', '8'],
  ['S', '5'],
  ['Z', '2'],
  ['D', '0'],
  ['D', 'O'],
  ['3', '8'],
  ['6', '8'],
];

const OCR_CONFUSABLE_CHARS = new Map<string, string[]>();
for (const [a, b] of OCR_CONFUSION_PAIRS) {
  OCR_CONFUSABLE_CHARS.set(a, [...(OCR_CONFUSABLE_CHARS.get(a) ?? []), b]);
  OCR_CONFUSABLE_CHARS.set(b, [...(OCR_CONFUSABLE_CHARS.get(b) ?? []), a]);
}

/**
 * Tries a known OCR confusion substitution at the single lowest-confidence
 * character position below `LOW_CHAR_CONFIDENCE_THRESHOLD` (other
 * low-confidence positions are left alone), keeping the result only if
 * exactly one substitution makes the plate match a recognized format —
 * more than one qualifying substitution is ambiguous, so no correction.
 */
function applyOcrConfusionCorrection(read: PlateReadForNormalization): string | null {
  let lowestIndex: number | null = null;
  for (let i = 0; i < read.charConfidence.length; i++) {
    const confidence = read.charConfidence[i]!;
    if (confidence > LOW_CHAR_CONFIDENCE_THRESHOLD) continue;
    if (lowestIndex === null || confidence < read.charConfidence[lowestIndex]!) {
      lowestIndex = i;
    }
  }
  if (lowestIndex === null) return null;

  const confusableChars = OCR_CONFUSABLE_CHARS.get(read.plate[lowestIndex]!) ?? [];
  const validCandidates = confusableChars
    .map((char) => read.plate.slice(0, lowestIndex!) + char + read.plate.slice(lowestIndex! + 1))
    .filter(isValidPlateFormat);

  return validCandidates.length === 1 ? validCandidates[0]! : null;
}

interface ConfusionCandidate {
  candidate: string;
  swapCount: number;
}

/**
 * Every combination of "keep as read" vs. each OCR-confusion alternative,
 * independently per low-confidence character (including ambiguous ones —
 * e.g. '0' tried as itself, 'O' and 'D' — not just single-alternative
 * ones), excluding the all-unchanged combination. `swapCount` is how many
 * positions differ from `read.plate` in that combination, used to prefer
 * the most conservative fix when more than one combination matches the
 * table below.
 */
function buildConfusionCandidates(read: PlateReadForNormalization): ConfusionCandidate[] {
  let combinations: { chars: string[]; swapCount: number }[] = [{ chars: read.plate.split(''), swapCount: 0 }];

  for (let i = 0; i < read.charConfidence.length; i++) {
    if (read.charConfidence[i]! > LOW_CHAR_CONFIDENCE_THRESHOLD) continue;

    const originalChar = read.plate[i]!;
    const options = [originalChar, ...(OCR_CONFUSABLE_CHARS.get(originalChar) ?? [])];

    combinations = combinations.flatMap((combo) =>
      options.map((option) => ({
        chars: [...combo.chars.slice(0, i), option, ...combo.chars.slice(i + 1)],
        swapCount: combo.swapCount + (option === originalChar ? 0 : 1),
      })),
    );
  }

  return combinations
    .filter((combo) => combo.swapCount > 0)
    .map((combo) => ({ candidate: combo.chars.join(''), swapCount: combo.swapCount }));
}

/**
 * Last-resort fallback, gated behind `PlateNormalizationConfig.confusionTableFallbackEnabled`:
 * tries every combination of OCR confusion substitutions across the
 * low-confidence characters (`buildConfusionCandidates`), keeps only the
 * combinations coherent with some recognized plate format (never consults
 * the table with a shape that matches none), and looks each of those up
 * against the recurring-plates table using the same single-character-
 * difference rule as the direct table match — except the differing
 * character must also be one of `read`'s own low-confidence positions,
 * never a character the read was confident about. Among combinations that
 * each uniquely match a table entry, the ones with the fewest swaps win;
 * if those still point to more than one distinct plate, it's ambiguous
 * and no correction is made.
 */
function applyConfusionTableFallback(db: Db, read: PlateReadForNormalization): string | null {
  const candidates = buildConfusionCandidates(read).filter(({ candidate }) => isValidPlateFormat(candidate));
  if (candidates.length === 0) return null;

  const recurringPlates = db.select({ plateNumber: plates.plateNumber }).from(plates).all();

  const hits: { plateNumber: string; swapCount: number }[] = [];
  for (const { candidate, swapCount } of candidates) {
    const tableMatches = recurringPlates.filter(({ plateNumber }) => {
      const diffIndex = findSingleCharDifferenceIndex(plateNumber, candidate);
      return diffIndex !== null && read.charConfidence[diffIndex]! <= LOW_CHAR_CONFIDENCE_THRESHOLD;
    });
    if (tableMatches.length === 1) {
      hits.push({ plateNumber: tableMatches[0]!.plateNumber, swapCount });
    }
  }
  if (hits.length === 0) return null;

  const minSwapCount = Math.min(...hits.map((hit) => hit.swapCount));
  const bestPlates = [...new Set(hits.filter((hit) => hit.swapCount === minSwapCount).map((hit) => hit.plateNumber))];

  return bestPlates.length === 1 ? bestPlates[0]! : null;
}

/**
 * Logs the final result (the input read and the resolved output) before
 * returning, so an investigation into a specific reading later has
 * something to go on — see `resolvePlateReading` for the actual decision
 * logic. When `config.enabled` is `false`, this is a complete no-op (no DB
 * query, no log line) — the read plate comes back unchanged, as if the
 * module weren't wired in at all.
 */
export function normalizePlateReading(
  db: Db,
  read: PlateReadForNormalization,
  config: PlateNormalizationConfig = loadPlateNormalizationConfig(),
  logger: PlateNormalizationLogger = noopLogger,
): NormalizedPlateResult {
  if (!config.enabled) {
    return {
      plate: read.plate,
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    };
  }

  const result = resolvePlateReading(db, read, config);

  logger.info({ read, result }, 'plate-normalization: resolved reading');

  return result;
}

/**
 * When a reading comes in exactly one character longer than every
 * recognized format (8, vs. the longest recognized format's 7) and
 * exactly one of its characters was read with confidence 0, that's almost
 * certainly the ANPR engine hallucinating an extra character rather than
 * misreading a real one (confirmed 2026-12-04: `RLI3H2AA`, with the
 * trailing second `A` at confidence 0, is the same real plate as
 * `RLI3H28`). Zero or more than one confidence-0 character isn't a usable
 * signal here — nothing to drop, or ambiguous which one caused the extra
 * length — so this returns `null` in both of those cases.
 */
function stripZeroConfidenceExtraChar(read: PlateReadForNormalization): PlateReadForNormalization | null {
  if (read.plate.length !== 8) return null;

  const zeroConfidenceIndexes: number[] = [];
  for (let i = 0; i < read.charConfidence.length; i++) {
    if (read.charConfidence[i] === 0) zeroConfidenceIndexes.push(i);
  }
  if (zeroConfidenceIndexes.length !== 1) return null;

  const index = zeroConfidenceIndexes[0]!;
  return {
    plate: read.plate.slice(0, index) + read.plate.slice(index + 1),
    confidenceLevel: read.confidenceLevel,
    charConfidence: [...read.charConfidence.slice(0, index), ...read.charConfidence.slice(index + 1)],
  };
}

/**
 * If `read.plate` matches a recognized plate format, it's returned as-is.
 * Otherwise, every plate in the recurring-plates table is checked for a
 * single-character difference from `read.plate` at a position where
 * `read.charConfidence` is below `LOW_CHAR_CONFIDENCE_THRESHOLD` — table
 * entries are 100% confidence by definition. Exactly one such match wins;
 * zero or more than one (ambiguous) falls through to the OCR-confusion
 * fallback above instead.
 *
 * Before any of that, `stripZeroConfidenceExtraChar` gets a turn: if it
 * finds a character to drop, the shortened reading is resolved through
 * this same pipeline (recursively — the stripped reading is never itself
 * 8 characters long, so this can't loop), but the result is only accepted
 * if it's independently confirmed by one of this function's own checks —
 * a recognized format on its own, the recurring-plates table, or one of
 * the OCR-confusion fallbacks. If dropping the character doesn't lead
 * anywhere confirmed, it's discarded and the original, unstripped reading
 * is resolved normally instead (which, being 8 characters, can't match a
 * recognized format or any 7-character recurring-plates entry, and comes
 * back unchanged).
 */
function resolvePlateReading(
  db: Db,
  read: PlateReadForNormalization,
  config: PlateNormalizationConfig,
): NormalizedPlateResult {
  const stripped = stripZeroConfidenceExtraChar(read);
  if (stripped !== null) {
    const strippedResult = resolvePlateReading(db, stripped, config);
    const strippedResultConfirmed = strippedResult.plate !== stripped.plate || isValidPlateFormat(stripped.plate);
    if (strippedResultConfirmed) {
      return { ...strippedResult, correctedByExtraCharacterRemoval: true };
    }
  }

  if (isValidPlateFormat(read.plate)) {
    return {
      plate: read.plate,
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    };
  }

  const recurringPlates = db.select({ plateNumber: plates.plateNumber }).from(plates).all();

  const tableMatches: string[] = [];
  for (const { plateNumber } of recurringPlates) {
    const diffIndex = findSingleCharDifferenceIndex(plateNumber, read.plate);
    if (diffIndex === null) continue;

    const charConfidence = read.charConfidence[diffIndex];
    if (charConfidence !== undefined && charConfidence <= LOW_CHAR_CONFIDENCE_THRESHOLD) {
      tableMatches.push(plateNumber);
    }
  }

  if (tableMatches.length === 1) {
    return {
      plate: tableMatches[0]!,
      correctedFromRecurringPlates: true,
      correctedByOcrConfusion: false,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    };
  }

  const ocrCorrectedPlate = applyOcrConfusionCorrection(read);
  if (ocrCorrectedPlate !== null) {
    return {
      plate: ocrCorrectedPlate,
      correctedFromRecurringPlates: false,
      correctedByOcrConfusion: true,
      correctedByConfusionTableFallback: false,
      correctedByExtraCharacterRemoval: false,
    };
  }

  if (config.confusionTableFallbackEnabled) {
    const fallbackPlate = applyConfusionTableFallback(db, read);
    if (fallbackPlate !== null) {
      return {
        plate: fallbackPlate,
        correctedFromRecurringPlates: false,
        correctedByOcrConfusion: false,
        correctedByConfusionTableFallback: true,
        correctedByExtraCharacterRemoval: false,
      };
    }
  }

  return {
    plate: read.plate,
    correctedFromRecurringPlates: false,
    correctedByOcrConfusion: false,
    correctedByConfusionTableFallback: false,
    correctedByExtraCharacterRemoval: false,
  };
}
