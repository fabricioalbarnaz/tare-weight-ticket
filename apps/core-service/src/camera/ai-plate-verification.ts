import type { ClaudeMessageOptions } from '@tare/shared';
import { isValidPlateFormat } from '../domain/plate.js';

/**
 * Structural subset of `@tare/shared`'s `ClaudeService` this module needs —
 * kept as an interface (not the concrete class) so tests can inject a fake
 * one, the same way `ScaleClient`/`DriverSignalAdapter`/`PrintClient` are
 * injected elsewhere in this app.
 */
export interface AiImageClient {
  sendMessage(prompt: string, options?: ClaudeMessageOptions): Promise<string>;
}

export interface AiPlateVerificationLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface PlateReadForAiVerification {
  plate: string;
  charConfidence: number[];
}

export interface AiPlateVerificationResult {
  /** The (possibly corrected) plate — equal to `read.plate` whenever `corrected` is false. */
  plate: string;
  corrected: boolean;
  /**
   * True once a response was actually received from Claude for this
   * reading — i.e. there's something worth recording as a raw event. False
   * when the check never triggered, wasn't configured, had no image to
   * send, or the API call itself failed (all logged, but nothing to
   * record).
   */
  attempted: boolean;
  aiResponse: string | null;
}

const AI_PLATE_PROMPT =
  'You are reading a vehicle license plate from a cropped photo taken by an ANPR camera at a truck weighbridge. ' +
  'Read the plate characters exactly as printed (Brazilian plate, old pattern like "AAA0000" or Mercosul pattern ' +
  'like "AAA0A00"). Respond with ONLY the plate string, no spaces, no JSON, no markdown, no explanation — just the characters, e.g.: ABC1D23';

const AI_PLATE_EFFORT = 'medium';

/**
 * Sends the camera's own license-plate image to Claude whenever the reading
 * carries a character below `threshold`, and replaces only the
 * low-confidence characters Claude read differently — the rest of the plate
 * is left exactly as the camera read it. The caller is responsible for not
 * calling this when the plate-normalization module already corrected the
 * reading (see `camera/routes.ts`'s `applyAiPlateVerification`). Never
 * throws: any failure (no image, Claude not configured, the API call
 * itself failing, or an unusable response) is logged and falls back to the
 * reading unchanged.
 */
export async function verifyPlateWithAi(
  claudeService: AiImageClient | null,
  threshold: number,
  read: PlateReadForAiVerification,
  licensePlateImage: Buffer | undefined,
  logger: AiPlateVerificationLogger,
): Promise<AiPlateVerificationResult> {
  const unchanged: AiPlateVerificationResult = { plate: read.plate, corrected: false, attempted: false, aiResponse: null };

  const lowConfidenceIndexes: number[] = [];
  read.charConfidence.forEach((confidence, index) => {
    if (confidence < threshold) lowConfidenceIndexes.push(index);
  });
  if (lowConfidenceIndexes.length === 0) return unchanged;

  if (claudeService === null) {
    logger.warn({ plate: read.plate }, 'ai-plate-verification: Claude service not configured, skipping');
    return unchanged;
  }
  if (!licensePlateImage) {
    logger.warn(
      { plate: read.plate },
      'ai-plate-verification: no license-plate image available for this reading, skipping',
    );
    return unchanged;
  }

  let aiResponse: string;
  try {
    logger.info(
      { plate: read.plate, lowConfidenceIndexes, prompt: AI_PLATE_PROMPT, effort: AI_PLATE_EFFORT },
      'ai-plate-verification: sending license-plate image to Claude',
    );
    aiResponse = await claudeService.sendMessage(AI_PLATE_PROMPT, {
      effort: AI_PLATE_EFFORT,
      image: { mediaType: 'image/jpeg', data: licensePlateImage.toString('base64') },
    });
  } catch (err) {
    logger.warn(
      { err, plate: read.plate },
      'ai-plate-verification: Claude API call failed, continuing without correction',
    );
    return unchanged;
  }

  const aiPlate = aiResponse.trim().toUpperCase();
  logger.info({ plate: read.plate, aiResponse: aiPlate }, 'ai-plate-verification: received response from Claude');

  if (!isValidPlateFormat(aiPlate) || aiPlate.length !== read.plate.length) {
    logger.warn(
      { plate: read.plate, aiResponse: aiPlate },
      'ai-plate-verification: response is not a usable plate reading (unrecognized format or different length), ignoring',
    );
    return { plate: read.plate, corrected: false, attempted: true, aiResponse };
  }

  const chars = read.plate.split('');
  let corrected = false;
  for (const index of lowConfidenceIndexes) {
    if (aiPlate[index] !== chars[index]) {
      chars[index] = aiPlate[index]!;
      corrected = true;
    }
  }

  return { plate: chars.join(''), corrected, attempted: true, aiResponse };
}
