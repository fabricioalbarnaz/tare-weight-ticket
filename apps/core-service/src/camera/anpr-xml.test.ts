import { describe, expect, it } from 'vitest';
import { parseAnprXml } from './anpr-xml.js';

// Based on the two real captures in
// C:\Users\fabri\Documents\Sites\truck-load-queue\docs\anpr-event-payload-findings.md
// §2–3 (same camera hardware), trimmed to the fields this system reads —
// the full real payload also carries AI-cabin/driver-feature and
// bounding-box fields this system intentionally ignores.
const CAPTURE_1 = `<?xml version="1.0" encoding="UTF-8"?>
<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <ipAddress>192.168.2.62</ipAddress>
  <dateTime>2026-10-15T09:52:10.000-02:00</dateTime>
  <eventType>ANPR</eventType>
  <eventState>active</eventState>
  <deviceID>88</deviceID>
  <ANPR>
    <country>220</country>
    <licensePlate>HAA9972</licensePlate>
    <direction>reverse</direction>
    <confidenceLevel>98</confidenceLevel>
    <plateCharBelieve>99,99,99,99,99,99,99</plateCharBelieve>
  </ANPR>
  <UUID>e54a25f6-1dd1-11b2-a136-862b9afb19ae</UUID>
</EventNotificationAlert>`;

const CAPTURE_2 = `<?xml version="1.0" encoding="UTF-8"?>
<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
  <ipAddress>192.168.2.62</ipAddress>
  <dateTime>2026-10-15T10:05:05.415-02:00</dateTime>
  <eventType>ANPR</eventType>
  <eventState>active</eventState>
  <deviceID>88</deviceID>
  <ANPR>
    <country>156</country>
    <licensePlate>V0694</licensePlate>
    <direction>reverse</direction>
    <confidenceLevel>96</confidenceLevel>
    <plateCharBelieve>99,99,99,99,95</plateCharBelieve>
  </ANPR>
  <UUID>e54a25f6-1dd1-11b2-a136-862b9afb19af</UUID>
</EventNotificationAlert>`;

describe('parseAnprXml', () => {
  it('parses the first real capture', () => {
    expect(parseAnprXml(CAPTURE_1)).toEqual({
      deviceId: '88',
      dateTime: '2026-10-15T09:52:10.000-02:00',
      licensePlate: 'HAA9972',
      confidenceLevel: 98,
      plateCharBelieve: [99, 99, 99, 99, 99, 99, 99],
      direction: 'reverse',
      country: '220',
      pictureInfoList: [],
    });
  });

  it('parses the second real capture (shorter plateCharBelieve/plate)', () => {
    expect(parseAnprXml(CAPTURE_2)).toEqual({
      deviceId: '88',
      dateTime: '2026-10-15T10:05:05.415-02:00',
      licensePlate: 'V0694',
      confidenceLevel: 96,
      plateCharBelieve: [99, 99, 99, 99, 95],
      direction: 'reverse',
      country: '156',
      pictureInfoList: [],
    });
  });

  // Based on the full real capture in
  // docs/runbooks/hikvision-anpr-raw-payload-example.md — confirms the
  // three image parts' field names (`pId`) are GUID-looking strings
  // mapped to their picture type here, not by any fixed field name (see
  // camera/routes.ts's matchImagesToParts).
  it('parses pictureInfoList, mapping each GUID-looking pId to its picture type', () => {
    const xml = `<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
      <dateTime>2026-12-19T15:43:47.819-03:00</dateTime>
      <deviceID>88</deviceID>
      <ANPR>
        <licensePlate>JAM1B89</licensePlate>
        <confidenceLevel>98</confidenceLevel>
        <pictureInfoList>
          <pictureInfo>
            <fileName>licensePlatePicture.jpg</fileName>
            <type>licensePlatePicture</type>
            <pId>GU4696184812578325835722</pId>
          </pictureInfo>
          <pictureInfo>
            <fileName>detectionPicture.jpg</fileName>
            <type>detectionPicture</type>
            <pId>GU4696184812578325858216</pId>
            <plateRect><X>200</X><Y>310</Y><width>126</width><height>61</height></plateRect>
          </pictureInfo>
          <pictureInfo>
            <fileName>featurePicture.jpg</fileName>
            <type>featurePicture</type>
            <pId>GU4696184812578325870449</pId>
          </pictureInfo>
        </pictureInfoList>
      </ANPR>
    </EventNotificationAlert>`;

    expect(parseAnprXml(xml).pictureInfoList).toEqual([
      { pId: 'GU4696184812578325835722', type: 'licensePlatePicture' },
      { pId: 'GU4696184812578325858216', type: 'detectionPicture' },
      { pId: 'GU4696184812578325870449', type: 'featurePicture' },
    ]);
  });

  it('still returns an array for a single pictureInfo entry', () => {
    const xml = `<EventNotificationAlert>
      <deviceID>88</deviceID>
      <dateTime>2026-01-01T00:00:00Z</dateTime>
      <ANPR>
        <pictureInfoList>
          <pictureInfo><type>licensePlatePicture</type><pId>GU1</pId></pictureInfo>
        </pictureInfoList>
      </ANPR>
    </EventNotificationAlert>`;

    expect(parseAnprXml(xml).pictureInfoList).toEqual([{ pId: 'GU1', type: 'licensePlatePicture' }]);
  });

  it('defaults licensePlate/confidenceLevel instead of throwing when there is no ANPR element', () => {
    // An event with no usable plate read is an expected business outcome
    // (handled downstream as plate_unreadable), not a malformed request.
    const result = parseAnprXml(
      '<EventNotificationAlert><deviceID>88</deviceID><dateTime>2026-01-01T00:00:00Z</dateTime></EventNotificationAlert>',
    );

    expect(result.licensePlate).toBe('');
    expect(result.confidenceLevel).toBe(0);
  });

  it('throws on XML missing deviceID', () => {
    const xml = `<EventNotificationAlert>
      <dateTime>2026-01-01T00:00:00Z</dateTime>
      <ANPR><licensePlate>ABC1234</licensePlate><confidenceLevel>90</confidenceLevel></ANPR>
    </EventNotificationAlert>`;
    expect(() => parseAnprXml(xml)).toThrow();
  });
});
