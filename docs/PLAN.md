# Local SMART Log Viewer implementation

- [x] Read the Principles section of poteto-mode in full.
- [x] Phase A: Frame.
- [x] Phase B: Design the workflow.
- [x] Phase C: Run the loop.
- [x] Phase D: Keep the audit trail.
- [x] Phase E: Verify and hand back.

## Done predicate

A static production build imports actual Smart ProtoStream sensor logs and separate product map folders. Four tabs share one playback clock. Laser frames use recorded sensor transforms. Maps are mutually exclusive. IMU and odometry plots allow field visibility, wheel zoom and seek. All source records can be exported to a ROS 2 bag and read independently with Python ROS tooling. The browser exercises import, play, seek, tabs, themes, map selection and export. No deployment or robot source changes.

## Design exploration

- [x] Ground.
- [x] Sketch.
- [x] Agree. No user checkpoint is required for reversible local implementation.
- [x] Implement.
- [x] Scrap. skip: real input validated the selected structure.
- [x] Arena Frame.
- [x] Arena Fan out.
- [x] Arena Cross-judge. skip: no different-vendor profile is available. Parent judges both candidates.
- [x] Arena Pick.
- [x] Arena Graft.
- [x] Arena Verify.

## Throughput checkpoint

- [x] Blocking first steps. Verify the actual protobuf framing, time representation, lidar frame transforms, map formats and export schema before dependent UI work.
- [x] Independent workstreams. After choosing one domain contract, parser and ROS export may own disjoint modules. The parent owns UI, integration and browser checks.
- [x] Shared mutable state. One root owns shared types, package files and application state. Delegates write only explicitly assigned modules and tests.
- [x] Smallest safe decomposition. Two read-only design candidates precede implementation. Implementation uses at most three disjoint owners, with parent integration and independent output validation.

## Verifiable units

1. Decode a bounded real fixture and compare channel counts, timestamps and values with the existing protobuf decoder.
2. Export that fixture and read it with independent ROS tooling.
3. Import real PGM/YAML maps with resolution, origin and yaw; read product geometry without editing product files.
4. Build all four views around the verified dataset and one shared playback time.
5. Verify the production build in a real browser and save screenshots and a rerunnable check.

## Capability receipt

Local filesystem and subagents are available. Browser control is available through cua_repl. No matching browser live-control skill is installed, so use the provided live browser API. Generic agents inherit parent model and effort. No different-vendor judge is available. No deployment, external writes, goal, heartbeat or user-owned chat is requested.

## Completion evidence

Production build and 69 tests pass. Browser imports and exports real input. Independent Python and native ROS 2 read the downloaded bag. Native two-file chronology, map raster import, one-clock chart interactions and both themes are verified. See docs/VERIFICATION.md. No remote, deployment, commit or product-source edit was performed.
