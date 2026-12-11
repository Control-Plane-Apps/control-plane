---
id: cp-eng-iphone-no-simulators
type: decision
scope: projects/control-plane/engineering
title: iPhone UI changes
status: current
supersedes: [cp-eng-iphone-simulator-evidence]
valid_from: 2026-12-02
keywords: [iphone, ios, simulator, ota, mobile]
---

Don't run iOS simulators for Control Plane. Nick is the only user and checks iPhone changes himself after the OTA. Boot one only if Nick asks. Still required before an OTA: code review, focused tests, the mobile checks on the PC, a matching fingerprint, and the rollback group written down.
