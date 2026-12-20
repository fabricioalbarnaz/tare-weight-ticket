import { XMLParser } from 'fast-xml-parser';

/**
 * Fields this system can use from the real Hikvision ISAPI `anpr.xml`
 * event payload (see docs/plans master plan §7 item 3 for the full real
 * capture this is based on). Deliberately not modeling the AI-cabin/
 * driver-feature fields (`pilotsafebelt`, `smoking`, ...) or the picture
 * bounding-box fields (`plateRect`, `vehicelRect`) present in the real
 * payload — none of them are relevant here.
 */
export interface AnprXmlEvent {
  deviceId: string;
  dateTime: string;
  licensePlate: string;
  confidenceLevel: number;
  plateCharBelieve: number[];
  direction: string;
  country: string;
  /**
   * Maps each of the three JPEG multipart parts' field name (`pId`) to
   * which picture it is (`detectionPicture`/`featurePicture`/
   * `licensePlatePicture`) — the real camera does **not** use those names
   * as the multipart field name itself (it's a GUID-looking string, e.g.
   * `GU4696184812578325835722`); this list is the only way to tell them
   * apart. See docs/runbooks/hikvision-anpr-raw-payload-example.md.
   */
  pictureInfoList: { pId: string; type: string }[];
}

// `parseTagValue` (fast-xml-parser's default) turns numeric-looking tag
// text into JS numbers, e.g. a `<deviceID>88</deviceID>` becomes `88` not
// `"88"` — handled below by accepting number for the numeric-looking
// fields and coercing back to the type this system actually wants.
// `isArray` forces `pictureInfo` to always parse as an array (the real
// payload always has 3, but a future/cropped push with 0 or 1 shouldn't
// silently turn it into a bare object instead).
const parser = new XMLParser({ isArray: (name) => name === 'pictureInfo' });

/**
 * Throws only when the XML doesn't parse or is missing `deviceID`/
 * `dateTime` — the camera-level fields every event (readable or not) is
 * expected to carry. The caller (routes.ts) turns that into an HTTP 400,
 * same as a malformed JSON body did before the real payload shape was
 * confirmed. A missing/empty `licensePlate` or `confidenceLevel` is
 * **not** treated as malformed — a camera event with no usable plate read
 * is an expected business outcome (`plate_unreadable`, handled downstream
 * in normalize.ts), not a bad request.
 */
export function parseAnprXml(xml: string): AnprXmlEvent {
  const parsed = parser.parse(xml) as Record<string, unknown>;
  const alert = parsed['EventNotificationAlert'] as Record<string, unknown> | undefined;
  const anpr = alert?.['ANPR'] as Record<string, unknown> | undefined;

  const deviceId = alert?.['deviceID'];
  const dateTime = alert?.['dateTime'];
  const licensePlate = anpr?.['licensePlate'];
  const confidenceLevel = anpr?.['confidenceLevel'];
  const direction = anpr?.['direction'];
  const country = anpr?.['country'];

  const isStringOrNumber = (value: unknown): value is string | number =>
    typeof value === 'string' || typeof value === 'number';

  if (!isStringOrNumber(deviceId) || typeof dateTime !== 'string') {
    throw new Error('anpr.xml is missing required fields (deviceID/dateTime)');
  }

  const plateCharBelieve = String(anpr?.['plateCharBelieve'] ?? '')
    .split(',')
    .map((value) => Number(value))
    .filter((value) => !Number.isNaN(value));

  const pictureInfoListRaw = anpr?.['pictureInfoList'] as Record<string, unknown> | undefined;
  const pictureInfoRaw = pictureInfoListRaw?.['pictureInfo'];
  const pictureInfoList = (Array.isArray(pictureInfoRaw) ? pictureInfoRaw : [])
    .map((entry) => {
      const info = entry as Record<string, unknown>;
      return { pId: info['pId'], type: info['type'] };
    })
    .filter(
      (entry): entry is { pId: string; type: string } =>
        typeof entry.pId === 'string' && typeof entry.type === 'string',
    );

  return {
    deviceId: String(deviceId),
    dateTime,
    licensePlate: typeof licensePlate === 'string' ? licensePlate : '',
    confidenceLevel: isStringOrNumber(confidenceLevel) ? Number(confidenceLevel) : 0,
    plateCharBelieve,
    direction: typeof direction === 'string' ? direction : '',
    country: isStringOrNumber(country) ? String(country) : '',
    pictureInfoList,
  };
}
