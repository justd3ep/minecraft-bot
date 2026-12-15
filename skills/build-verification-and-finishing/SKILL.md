---
name: build-verification-and-finishing
description: Verify an existing build, report unfinished work, and add only requested finishing details.
triggers: [verify, verification, inspect, finish, finishing, complete, completion, final, check, unfinished, remaining, lighting, decorate]
always: false
enabled: true
priority: 5
---

# Build Verification and Finishing

1. Identify the exact build and saved origin. Keep its existing `planId`. Use the latest `build_schematic` or `build_blueprint` result as construction evidence. Do not start a second building at a new origin.
2. A schematic is complete only when `complete=true`, `remainingBlocks=0`, `conflictCount=0`, and `stateIssueCount=0`. A blueprint also needs `verifiedCount=totalPlanned` and `failedCount=0`. Report any missing materials, blocked placements, and wrong block states with their counts.
3. For an existing structure, scan once with `scan_structure` using a center and radius that cover the full saved footprint. Use `exactBlueprintDiff` when available. Its rectangular `damageReport` alone cannot prove the intended design, roof, windows, or doorways. Inspect only reported mismatches instead of repeating nearly identical scans.
4. Add only requested finishing details. Preview proposed `edit_structure` changes with `previewOnly=true`, preserve existing blocks, and verify placed targets afterward. Do not fill an inferred roof or wall to make a scan look intact.
5. If any requirement remains unverified, report the completed count and the blocker. Do not describe the whole build as finished.
