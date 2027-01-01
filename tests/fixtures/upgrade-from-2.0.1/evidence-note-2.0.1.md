---
id: evidence_0c49ebc6-27fe-4b79-83fb-d56b46267c85
title: Evidence cp-qat-qat-logs-api-qat f4edc9ba
type: evidence
status: reviewed
target_id: cp-qat-qat-logs-api-qat
environment: qat
region: ap-southeast-1
project: qat-logs
logstore: api-qat
topic_hash: f4edc9ba23fcfcbe0b13bb83e283d2b7f7f8cf640e529626f12d885cfe9fae56
evidence_hash: ca55009e483039499f86161c1f0ce673f3fdaeadf02fda10188340e2a13fff22
first_seen: 2026-12-14T10:43:32.628Z
last_seen: 2026-12-14T10:43:32.628Z
observation_count: 1
sensitive: true
mcp_access: allowed
---

# Evidence cp-qat-qat-logs-api-qat f4edc9ba

## Scope
- target: cp-qat-qat-logs-api-qat
- environment: qat
- region: ap-southeast-1
- project: qat-logs
- logstore: api-qat

## Verified Knowledge/Code Facts,_(none)_,## Verified Wiki Facts,_(none)_,## Verified SLS Facts,- Observed on cp-qat-qat-logs-api-qat: Turnstile rejected [evidence: sls_8f4de9be8df1870a3237b36c5cc7e65fa5fb11779502f08f917e6a8bb54cd964],## Inferences,_(none)_,## Evidence Gaps
- **knowledge_preflight_unavailable**: Knowledge preflight was not configured; SLS planning continues without code or Wiki context.
- **trust_unavailable**: No deployed-code resolver was available; current checkout is not asserted as historical code.

## Observations
### Observation observation_sls_8f4de9be8df1870a3237b36c5cc7e65fa5fb11779502f08f917e6a8bb54cd964
```json
{
  "observationId": "observation_sls_8f4de9be8df1870a3237b36c5cc7e65fa5fb11779502f08f917e6a8bb54cd964",
  "targetId": "cp-qat-qat-logs-api-qat",
  "sourceTimestamp": "2026-12-01T08:01:00+08:00",
  "traceId": "trace-1",
  "raw": {
    "_time_": "2026-12-01T08:01:00+08:00",
    "trace_id": "trace-1",
    "span_id": "span-1",
    "msg": "Turnstile rejected",
    "level": "ERROR"
  },
  "evidenceIds": [
    "sls_8f4de9be8df1870a3237b36c5cc7e65fa5fb11779502f08f917e6a8bb54cd964"
  ]
}
```
Related evidence: sls_8f4de9be8df1870a3237b36c5cc7e65fa5fb11779502f08f917e6a8bb54cd964
