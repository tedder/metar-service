# Device telemetry (`POST /telemetry`)

A separate Lambda@Edge function (`telemetry.js`) from the weather service, so a fault in it can't
affect `/metar`. Set up and updated with `deploy/setup-telemetry.py` (plan by default, `--apply`
to change AWS). The GitHub deploy workflow covers only `/metar`.

## Request

HTTPS `POST`, JSON, at most 32 KiB:

```json
{"v": 1, "kind": "map", "boardid": "0123456789ab", "fw": "0.6.0", "reason": "boot",
 "airports": ["KPDX", "OFF"], "config": {}, "status": {}, "crash": {}, "log": "..."}
```

`kind` is `map` or `glass`. `reason` is a short lowercase word (`boot`, `change`, `periodic`). Send
any of the sections `airports` (list, at most 200), `config`, `status`, `crash` (objects) and `log`
(string, at most 8 KiB).

Replies: `204` stored, `400` bad document, `403` board not enabled, `405` not a POST, `413` too
large, `502` storage failed (retry later).

## Storage

Private bucket `tedder-device-telemetry`:

```
<boardid>/enabled                 marker: this board may upload
<boardid>/<type>/latest.json      newest
<boardid>/<type>/<UTC time>.json  history, expires after 90 days
```

## Trust

Board IDs appear in weather request URLs, so they are not secrets: anyone who knows an enabled ID
can upload as that board. Treat everything stored as untrusted. Devices must never send WiFi names
or passwords or the admin hash. Logs of the function are in CloudWatch in the region of the edge
location that served the request (`/aws/lambda/us-east-1.device-telemetry`).
