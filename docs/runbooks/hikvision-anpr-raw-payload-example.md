# Hikvision ANPR camera — real raw `anpr.xml` payload capture (2026-12-19)

One real, complete, unfiltered capture of what the entrance/exit camera
webhook (`POST /webhooks/camera/entrance` and `/exit`,
`apps/core-service/src/camera/routes.ts`) actually receives on the wire —
taken from this production install to answer the question of what this
system is *not* using from the real payload. Captured via a temporary
diagnostic log added to `readAnprXmlPart` (logged the full `anpr.xml` text
and each multipart part's metadata on every push, not just unusable ones;
removed again once this capture was taken — see the commit that added and
then reverted it).

This supersedes nothing — the plan doc (master plan §7 item 3) already
described this payload's shape from an earlier desk-research capture
(`truck-load-queue`'s `anpr-event-payload-findings.md`, same camera
hardware, not available on this machine). This is simply a confirmed,
first-hand, from-this-install example, trimmed by nothing.

## Context of this specific capture

- Direction: entrance webhook
- `deviceID`: `88`
- Plate read: `JAM1B89` (confidence 98, every character 99%)
- Captured: 2026-12-19T15:43:47.819-03:00

## The multipart push (4 parts, by field name)

| fieldname | type | filename | mimetype | bytes |
|---|---|---|---|---|
| `anpr.xml` | file | `anpr.xml` | `application/xml` | 5264 |
| `GU4696184812578325858216` | file | `detectionPicture.jpg` | `image/jpeg` | 430484 |
| `GU4696184812578325870449` | file | `featurePicture.jpg` | `image/jpeg` | 442760 |
| `GU4696184812578325835722` | file | `licensePlatePicture_1.jpg` | `image/jpeg` | 4900 |

Confirms the master plan's note that the three JPEG parts are identified
by a GUID-looking field name, not by a fixed field name or their
`Content-ID` header value matching their filename.

**The three JPEGs were not recoverable** — `readAnprXmlPart` buffers each
file part only long enough to read its byte length for this diagnostic,
never writes it to disk or logs its bytes, and the buffer goes out of
scope once the request finishes. Nothing in this system has ever stored
camera images (a deliberate decision, 2026-10-21 — see master plan §7 item
3), so once this request completed, the three images were gone for good;
there is no copy anywhere to recover.

## The full `anpr.xml`, byte for byte

```xml
<?xml version="1.0" encoding="utf-8"?>
<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
<ipAddress>192.168.29.66</ipAddress>
<ipv6Address>::</ipv6Address>
<protocol>HTTP</protocol>
<macAddress>08:3b:c1:23:e7:a1</macAddress>
<dynChannelID>1</dynChannelID>
<channelID>1</channelID>
<dateTime>2026-12-19T15:43:47.819-03:00</dateTime>
<activePostCount>692</activePostCount>
<eventType>ANPR</eventType>
<eventState>active</eventState>
<eventDescription>ANPR</eventDescription>
<channelName>IP CAPTURE CAMERA</channelName>
<deviceID>88</deviceID>
<ANPR>
<country>220</country>
<licensePlate>JAM1B89</licensePlate>
<line>1</line>
<direction>forward</direction>
<confidenceLevel>98</confidenceLevel>
<plateType>unknown</plateType>
<plateColor>unknown</plateColor>
<licenseBright>60</licenseBright>
<pilotsafebelt>unknown</pilotsafebelt>
<vicepilotsafebelt>unknown</vicepilotsafebelt>
<pilotsunvisor>unknown</pilotsunvisor>
<vicepilotsunvisor>unknown</vicepilotsunvisor>
<envprosign>unknown</envprosign>
<dangmark>unknown</dangmark>
<uphone>unknown</uphone>
<pendant>unknown</pendant>
<tissueBox>unknown</tissueBox>
<frontChild>unknown</frontChild>
<label>unknown</label>
<smoking>unknown</smoking>
<perfumeBox>unknown</perfumeBox>
<decoration>unknown</decoration>
<playMobilePhone>unknown</playMobilePhone>
<pdvs>unknown</pdvs>
<helmet>unknown</helmet>
<nonMotorShedUmbrella>unknown</nonMotorShedUmbrella>
<nonMotorManned>unknown</nonMotorManned>
<pilotmask>unknown</pilotmask>
<vicepilotMask>unknown</vicepilotMask>
<plateCharBelieve>99,99,99,99,99,99,99</plateCharBelieve>
<speedLimit>0</speedLimit>
<illegalInfo>
<illegalCode>0</illegalCode>
<illegalName>Normal</illegalName>
<illegalDescription></illegalDescription>
</illegalInfo>
<vehicleType>vehicle</vehicleType>
<featurePicFileName>1</featurePicFileName>
<detectDir>2</detectDir>
<detectType>2</detectType>
<barrierGateCtrlType>0</barrierGateCtrlType>
<alarmDataType>0</alarmDataType>
<dwIllegalTime>0</dwIllegalTime>
<vehicleInfo>
<index>8742</index>
<vehicleType>1</vehicleType>
<colorDepth>2</colorDepth>
<color>white</color>
<speed>0</speed>
<length>0</length>
<vehicleLogoRecog>1053</vehicleLogoRecog>
<vehileSubLogoRecog>0</vehileSubLogoRecog>
<vehileModel>0</vehileModel>
<CarWindowFeature>
<tempPlate>unknown</tempPlate>
<passCard>unknown</passCard>
<carCard>unknown</carCard>
</CarWindowFeature>
<CarBodyFeature>
<sparetire>unknown</sparetire>
<rack>unknown</rack>
<sunRoof>unknown</sunRoof>
<words>unknown</words>
<reflectiveTape>unknown</reflectiveTape>
</CarBodyFeature>
<vehicleUseType>unknown</vehicleUseType>
</vehicleInfo>
<pictureInfoList>
<pictureInfo>
<fileName>licensePlatePicture.jpg</fileName>
<type>licensePlatePicture</type>
<dataType>0</dataType>
<picRecogMode>0</picRecogMode>
<pId>GU4696184812578325835722</pId>
<absTime>20261219154347819</absTime>
</pictureInfo>
<pictureInfo>
<fileName>detectionPicture.jpg</fileName>
<type>detectionPicture</type>
<dataType>0</dataType>
<picRecogMode>0</picRecogMode>
<pId>GU4696184812578325858216</pId>
<absTime>20261219154347819</absTime>
<plateRect>
<X>200</X>
<Y>310</Y>
<width>126</width>
<height>61</height>
</plateRect>
<vehicelRect>
<X>103</X>
<Y>7</Y>
<width>627</width>
<height>471</height>
</vehicelRect>
<PilotRect>
<x>0</x>
<y>0</y>
<width>0</width>
<height>0</height>
</PilotRect>
<VicepilotRect>
<x>0</x>
<y>0</y>
<width>0</width>
<height>0</height>
</VicepilotRect>
<VehicelWindowRect>
<x>0</x>
<y>0</y>
<width>0</width>
<height>0</height>
</VehicelWindowRect>
<capturePicSecurityCode>c2fede07bf49fb04fcb7241448ff6686</capturePicSecurityCode>
</pictureInfo>
<pictureInfo>
<fileName>featurePicture.jpg</fileName>
<type>featurePicture</type>
<dataType>0</dataType>
<picRecogMode>0</picRecogMode>
<pId>GU4696184812578325870449</pId>
<absTime>20261219154347819</absTime>
</pictureInfo>
</pictureInfoList>
<listType></listType>
<originalLicensePlate>JAM1B89</originalLicensePlate>
<CRIndex>220</CRIndex>
</ANPR>
<UUID>fb500a0c-1dd1-11b2-9551-e3e8bbf496d2</UUID>
<picNum>3</picNum>
<monitoringSiteID></monitoringSiteID>
<monitorDescription></monitorDescription>
<DeviceGPSInfo>
<longitudeType>E</longitudeType>
<latitudeType>S</latitudeType>
<Longitude>
<degree>0</degree>
<minute>0</minute>
<sec>0.000000</sec>
</Longitude>
<Latitude>
<degree>0</degree>
<minute>0</minute>
<sec>0.000000</sec>
</Latitude>
</DeviceGPSInfo>
<relaLaneDirectionType>0</relaLaneDirectionType>
<carDirectionType>0</carDirectionType>
<PlateInfoList>
<PlateInfo>
<plateRect>
<X>200</X>
<Y>310</Y>
<width>126</width>
<height>61</height>
</plateRect>
<plateColor>unknown</plateColor>
<licensePlate>JAM1B89</licensePlate>
<confidenceLevel>98</confidenceLevel>
</PlateInfo>
</PlateInfoList>
<deviceUUID>GU4696184</deviceUUID>
<VehicleGATInfo>
<palteTypeByGAT>2</palteTypeByGAT>
<plateColorByGAT>5</plateColorByGAT>
<vehicleTypeByGAT>K33</vehicleTypeByGAT>
<colorByGAT>A</colorByGAT>
</VehicleGATInfo>
<detectionBackgroundImageResolution>
<height>1904</height>
<width>2688</width>
</detectionBackgroundImageResolution>
</EventNotificationAlert>
```

## What this system actually reads from it

Only these 7 fields (`apps/core-service/src/camera/anpr-xml.ts`):
`deviceID`, `dateTime`, `ANPR > licensePlate`, `ANPR > confidenceLevel`,
`ANPR > plateCharBelieve`, `ANPR > direction`, `ANPR > country`. Everything
else above — `ipAddress`/`macAddress`/`protocol`, every AI-cabin field
(`pilotsafebelt`, `smoking`, `helmet`, ...), both bounding-box sections
(`plateRect`/`vehicelRect` under `pictureInfo`, and again under
`PlateInfoList > PlateInfo > plateRect`), `vehicleInfo`, `DeviceGPSInfo`
(always zeroed on this install), `VehicleGATInfo`, `originalLicensePlate`
(redundant with `ANPR > licensePlate`, confirmed again in this capture),
and the three JPEG images themselves — is read off the wire, discarded,
and never persisted anywhere in this system.
