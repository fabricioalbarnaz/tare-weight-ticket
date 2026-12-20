import fs from 'node:fs/promises';
import path from 'node:path';

/** The three JPEG parts the real Hikvision ANPR push carries alongside `anpr.xml` — see master plan §7 item 3. */
export type CameraImageField = 'detectionPicture' | 'featurePicture' | 'licensePlatePicture';

const IMAGE_FILE_SUFFIX: Record<CameraImageField, string> = {
  detectionPicture: 'detection',
  featurePicture: 'feature',
  licensePlatePicture: 'licensePlate',
};

/** Where each of the three camera images ended up on disk, keyed by field so the Admin UI (`admin/routes.ts`) can reliably pick e.g. just the license-plate one. */
export type CameraImagePaths = Partial<Record<CameraImageField, string>>;

/**
 * Saves whichever of the three camera images were present in the push,
 * directly under `baseDir` (no per-day subfolder), named by
 * date/time/direction/plate/picture type. There is no ticket id yet at the
 * point this runs (many readings never produce one), so the filename is
 * the only thing identifying which event a saved image belongs to — the
 * caller also records the returned paths on the matching `raw_events` row
 * for that. Returns `{}` (without creating `baseDir`) when no image was
 * present.
 */
export async function saveCameraImages(
  baseDir: string,
  direction: 'entrance' | 'exit',
  plate: string,
  images: Partial<Record<CameraImageField, Buffer>>,
  now: Date = new Date(),
): Promise<CameraImagePaths> {
  const entries = Object.entries(images) as [CameraImageField, Buffer][];
  if (entries.length === 0) return {};

  await fs.mkdir(baseDir, { recursive: true });

  const datePart = now.toISOString().slice(0, 10);
  const timePart = now.toISOString().slice(11, 23).replace(/[:.]/g, '-');
  const platePart = plate === '' ? 'unreadable' : plate;

  const savedPaths: CameraImagePaths = {};
  for (const [field, buffer] of entries) {
    const filePath = path.join(
      baseDir,
      `${datePart}_${timePart}_${direction}_${platePart}_${IMAGE_FILE_SUFFIX[field]}.jpg`,
    );
    await fs.writeFile(filePath, buffer);
    savedPaths[field] = filePath;
  }
  return savedPaths;
}
