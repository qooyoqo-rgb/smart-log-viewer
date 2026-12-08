# Data ownership and verification

The application opens one recording session. A Worker owns the source files and immutable timestamp indexes. The React application owns one playback time. Charts and spatial views consume that time. They never keep independent playheads.

Absolute sensor times are bigint nanoseconds. Rendering converts only differences to floating-point seconds. Raw lidar is decoded on demand from source offsets. Standard message export reads every source record again and ignores the active tab, chart window, map choice and visibility toggles.

## Design selection

Candidate B is the base. Chunked SQLite3 output works with the installed ROS 2 environment without adding an MCAP storage plugin. Candidate A contributes immutable File-offset indexes, recorded-first sensor transforms, and optional exact source-byte archival. Both candidates reject loading all decoded laser frames, inferring lifecycle commands from sensor silence, and using a converter's trimming defaults for all-data export.

The alternatives were native indexed processing, a Python browser runtime, and SQLite-first import. Native indexed processing keeps import independent from export storage. Python adds large runtime dependencies. A database-first import retains a second full data representation before the user asks to export.

No different-vendor judge is available. The parent compared both generic-agent candidates against binary compatibility, static execution, time/map invariants, small interfaces and independent ROS validation. Both candidates used inherited models. No model diversity is claimed.

## Contracts

`src/domain.ts` defines the shared domain. `src/io/sensor-log.ts` owns source framing, generated schema, exact time and lazy scans. `src/io/rosbag.ts` owns CDR, chunked SQLite3, metadata and complete source retention. `src/io/maps.ts` owns independent YAML/raster map import and robot configuration. The parent owns Worker messaging, lifecycle events, rendering, playback, installation and verification.

MapChoice is one value, so two map backgrounds cannot overlay. Localization and obstacle maps retain separate origins. The current URDF describes sensor transforms. The default configured footprint comes from the product motion-control configuration. Imported URDF collision geometry can replace it.

## Applied principles

| Principle | Concrete choice |
| --- | --- |
| Foundational Thinking | Define exact timestamps and shared domain types before rendering. |
| Model the Domain | One Recording, one playback time and one MapChoice replace synchronized booleans. |
| Separate Before Serializing Shared State | Parser, export, map I/O and parent UI have exclusive writable paths. |
| Boundary Discipline | Decode and validate external files at I/O boundaries. Renderers consume domain values. |
| Type System Discipline | Sensor payloads are a discriminated union and wire schema is derived from the generated protobuf descriptors. |
| Laziness Protocol | Use a static Vite build and existing codec libraries without a server or persistent database. |
| Experience First | Keep the agreed four tabs, large plots, transparent legends and one timeline. |
| Build the Lever | Keep fixture generation and independent bag verification as rerunnable scripts. |
| Test Behavior, Not Implementation | Compare real values and decoded output using independent Python tooling. |
| Prove It Works | Verify imports, exports and interactions on real files and in the actual browser. |
| Sequence Work into Verifiable Units | Check decoding and bag round-trip before completing the UI. |

## Default export and worker lifecycle

The default export follows the eight common topics in `convert_sensorlog_to_ros2_bag.py`. Raw per-ray PointCloud2 and source-byte archival are independent options, both initially disabled. Wheel and localization messages use the reference Odometry conventions. Identical static transforms are deduplicated. All selected recording times remain included.

The worker entry filename stays stable across static builds. This prevents a loaded page from requesting a deleted hashed worker entry after rebuilding. A startup message distinguishes module loading from later processing failure. Fatal workers terminate and reject current and future requests. A new import creates a fresh client. Constructor failures pass through the same import cleanup path.

## Required application context and trajectory sources

The UI enables playback and export only after a sensor recording and calibrated app.log are paired. Boot-scoped timestamp anchors calibrate lifecycle commands; localization status updates cannot turn a mapping or idle interval into localization. A phase owns its map ID and session identity.

Mapping paths come from optimized Cartographer PoseGraph nodes in an optional matching pbstream. Without those nodes, mapping intervals use explicitly labelled odometry relative to their own start, with no raster overlay. Localization uses recorded pose samples in localization intervals. Paths do not connect across phase sessions or maps. Robot playback interpolates nearby mapping nodes in the same trajectory; optimized nodes represent the saved graph rather than a reconstruction of historical live map revisions. ZIP sidecars preserve events and real mapping nodes without altering the standard ROS topics.
