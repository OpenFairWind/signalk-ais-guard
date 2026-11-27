# Architecture

## Design objective

Signal K AIS Guard is an advisory collision-risk research/engineering system whose architecture separates observation acquisition, analytical CPA/TCPA, trajectory prediction, predictor normalization, ensemble voting, notification lifecycle, and presentation. The separation is intended to make safety-relevant numerical behavior independently testable and methodologically traceable.

Runtime dependencies remain zero. `plugin/index.js` owns the Signal K lifecycle, configuration, scheduling, risk orchestration, notifications, REST snapshot, and predictor registry. `plugin/track-manager.js` owns delta ingestion and bounded legacy predictor histories; its reset preserves the ownship legacy view identity across restarts. Each tracked vessel has a manager-owned `VesselState` boundary with context, role, lifecycle identity, creation time, a legacy record, and a separate canonical container. `plugin/canonical-reducer.js` populates current event-time field evidence and position-triggered TrackSample v2 records in that container. No predictor or risk evaluation consumes canonical state. `plugin/risk.js` implements local-plane geometry and analytical CPA/TCPA. `plugin/predictors/` implements the versioned AGTPI contract, built-in predictors, report normalization, and ensemble voting. `plugin/predictor.js` remains a compatibility facade for v1.2-era consumers/tests.

The canonical reducer recognizes position, SOG, COG, true heading, and ROT. It retains source event time separately from receipt time and source provenance, marks receive-time fallback when source time is absent or invalid, and rejects source times over 30 seconds ahead of receipt. Explicit null invalidates a field while malformed numeric/position input leaves the last valid evidence intact. Same-time conflicts have a deterministic source/value tie-break; older events cannot replace current field state. Canonical navigation freshness changes only for accepted dynamic events, while identity metadata can update `lastSeen` without advancing `navLastSeen`. These semantics are isolated from the legacy path, including its intentional timestamp-clamping and station-keeping history quirks.

TrackSample v2 records are created only by accepted position events. They have a stable per-track sequence, an initial revision of zero, an event-time timestamp, role, position/SOG/COG/heading/ROT values, and per-field origin/time/receive/provenance metadata. Position is observed at age zero; other fields are observed at the same event time, carried from earlier valid evidence, or missing. An explicit invalidation blocks carrying the earlier value and retains its `stateTime` to distinguish it from never-observed data. There is no interpolation, risk assessment, or station-keeping rewrite in these samples.

The canonical reducer accepts late dynamic events only within 30 seconds of the latest accepted event time. Events older than that watermark, or too old for retained evidence to reconstruct safely, are diagnosed and rejected. Per-field event arrays and sample arrays are bounded at 300 and 240 respectively. Late field evidence rebuilds affected samples with stable sequence IDs and incremented revisions; the last change set identifies created, revised, and retired sample sequence IDs. Temporal `trackSequence` and metadata `contextSequence` are separate. Historical samples retain their prior field evidence when older support events have been pruned. This bounded reorder policy is an internal M2 implementation, not yet a frozen public TrackWindow contract.

The manager also preserves the predecessor event needed to explain the earliest retained sample when per-field event arrays prune older evidence. A target has a unique lifecycle ID until disposal. The default 600-second expiry is based on accepted dynamic receipt activity, or creation time for metadata-only tracks; metadata chatter does not postpone expiry. Ordinary staleness at `targetStaleSeconds` clears active notifications but retains the target, so a fresh update before expiry reuses its lifecycle. Ownship never expires automatically. Expiry is destructive and may be triggered by any consumer of the shared manager (the plugin evaluation loop or the ML coordinator), so `expireTargets()` also notifies every listener registered with `onTargetEnded()`; the plugin uses this to clear the managed notification of an ended track, and each evaluation additionally sweeps any managed notification whose target track no longer exists. A failing listener cannot prevent other listeners from observing the event. None of these lifecycle controls changes the legacy CPA/TCPA or predictor calculations for fresh targets.

## Canonical TrackWindow v1 (pre-ML)

`plugin/track-window.js` reconstructs a 25-frame, 10-second-cadence window from canonical event histories only. Ownship and target share strictly increasing frame timestamps ending at `referenceTime`; the default `asOfTime` equals that reference time. Reconstruction admits only evidence with event time no later than both reference and as-of time and receipt time no later than as-of time. Thus a historical replay can exclude observations that arrived after its cut. The window carries each vessel's lifecycle, track generation, and context generation. Low coverage produces missing frame values, not a structural failure.

Position is observed at an exact event time or interpolated in a local metric plane between valid observations at most 30 seconds and 3 km apart; it is never carried or extrapolated. SOG and ROT use scalar interpolation, while COG and true heading use shortest-arc interpolation. Other dynamic values may be carried for at most 30 seconds. Explicit null invalidation blocks both carry and interpolation across it.

Window quality is descriptive and backend-independent. Position coverage, observed fraction, and interpolated fraction divide their frame counts by all 25 frames; coverage is their sum. Latest position age is relative to `referenceTime` and is null when latest admissible position state is invalid or absent. Cadence median and median absolute deviation use intervals between distinct admissible observed positions inside the window; variability is MAD/median, or zero without a positive median. Largest gap includes the start and end boundaries, and equals the full 240-second span with no observations. Timestamp-fallback, late-insertion, and conflict fractions divide counts by admissible dynamic-event count (zero denominator yields zero); revisions per observation divides by distinct position-observation count. Diagnostic logs respect `asOfTime`, and quality never substitutes missing data with a safety claim.

`plugin/feature-encoder.js` now turns the window into exact encounter-v1 `[25,32]` dynamic, `[14]` static, and `[10]` quality Float32 tensors with frozen normalization and validity masks. The full field-by-field contract and cross-language golden vector are in [encounter_v1.md](encounter_v1.md). Neither window reconstruction nor feature encoding is connected to AGTPI voting or notifications. Inference backends are later milestones.

`plugin/model-manifest.js` validates the first [Model Manifest v1](model_manifest_v1.md) package contract, including AGTPI/window/feature/protocol compatibility, exact tensor semantics, safe artifact path, SHA-256, and immutable descriptor output. A tiny test-only ONNX graph and matching package now pass batch 1/4/16 execution conformance where optional Python ONNX Runtime is available. It is not a learned trajectory model, and no production inference backend is READY. The AGTPI predictor registry still contains only the deterministic built-ins by default.

The initial [ML runtime identity layer](ml_runtime.md) fixes the semantic InferenceKey and a bounded exact-key prediction/abstention cache. Neither a backend generation nor an async coordinator generation enters the semantic key. This layer is not wired to the predictor registry yet; in-flight race handling, backend health, and cache commit checks are later M5 work.

A test-only fake backend and deterministic scheduler now exercise raw batch success/failure, out-of-order completion, non-finite output, and health transitions without native ML dependencies. They provide the race harness for the upcoming coordinator; they do not publish predictions or risk.

## Data flow

```mermaid
flowchart LR
  SK[Signal K vessel deltas] --> Track[Legacy TrackManager]
  Track --> Fresh{Navigation fresh?}
  Fresh -- no --> Unknown[Abstain / unknown]
  Fresh -- yes --> Hist[Bounded vessel histories]
  Hist --> CPA[Analytical CPA/TCPA]
  Hist --> Pred[Registered AGTPI predictors]
  CPA --> Common[Common threshold classifier]
  Pred --> Norm[Validate, normalize, confidence gate]
  Norm --> Common
  Common --> Vote[Ordinal majority and quorum]
  Vote -- no quorum or no majority --> CPA
  Vote --> Risk[Final advisory risk]
  CPA --> Risk
  Risk --> Notify[Managed Signal K notifications]
  Risk --> API[Read-only targets API]
  API --> Web[Companion WebApp]
  API --> Plotter[Plotter Extension and ResourceSet]
```

Own vessel and AIS contacts consume `navigation.position`, `navigation.speedOverGround`, and `navigation.courseOverGroundTrue`. Own vessel additionally consumes `navigation.anchor.state`, `navigation.anchor.position`, selected anchor-watch metadata, and `navigation.state` so collision guarding remains operational in anchored/moored station-keeping modes. Identity metadata (`name`, `mmsi`) is presentation-only. Navigation freshness is derived from navigation observation timestamps, not identity updates.

## Station-keeping adapter

Before analytical or predictive evaluation, AIS Guard constructs an effective own-vessel record. Underway operation uses measured SOG/COG unchanged. Explicit anchored/moored operation may use a zero-velocity own model at the latest GNSS position, preventing undefined/unstable COG and GPS jitter from disabling or distorting the guard. This adapter is read-only and independent from the anchor-watch alarm lifecycle. See `anchor_watch_integration.md`.

## Analytical baseline

The classical estimator maps relative geographic displacement to a local east/north plane and uses relative velocity. For relative position `r` and velocity `v`,

\[
t_{CPA}=-\frac{r\cdot v}{\|v\|^2}.
\]

CPA is separation at that time. The analytical estimate remains available at all times and is the fallback whenever the predictive ensemble is disabled or cannot form the configured quorum.

## Predictor subsystem

AGTPI v1 specifies a synchronous, local, side-effect-free predictor object with stable identity/version and a `predict()` method. Predictors return either a normalized closest-approach estimate plus confidence or an explicit abstention. They never set thresholds, mutate state, or publish notifications.

A per-plugin registry validates predictor conformance and rejects duplicate IDs. Three transparent built-ins are registered by default: constant velocity, constant turn rate, and adaptive turn/acceleration. Future predictors may register through `plugin.registerTrajectoryPredictor()` without changing ensemble code.

## Majority ensemble

The core applies the common `classifyRisk()` function to each eligible report. Reports below the confidence threshold abstain. If quorum is met, the final predictive risk is the ordinal majority: alarm requires an alarm majority; warning requires a majority at least warning; otherwise the result is none only with a strict none majority; an even split produces `unknown` and analytical fallback. If quorum is not met, the analytical CPA/TCPA result is used.

This architecture intentionally avoids averaging model-specific CPA values into a synthetic probability. Median ensemble CPA/TCPA/confidence are exposed only as descriptive summaries.

## Failure containment

Each predictor executes behind validation and exception containment. Invalid outputs, exceptions, insufficient evidence, and low confidence become abstentions. A single predictor cannot terminate evaluation. Unavailable quorum is explicit and results in analytical fallback. Histories are bounded, prediction horizons are bounded, and AGTPI v1 prohibits network calls in the voting path.

## Presentation

The read-only WebApp consumes `/plugins/signalk-ais-guard/targets`. It does not reproduce collision mathematics. The API exposes analytical metrics, ensemble summary, vote counts, per-predictor reports, and representative trajectory data so model disagreement remains inspectable rather than hidden.

Freeboard-SK integration is host-API conservative. AIS Guard registers a Plotter Extensions API v1 manifest for its widget/panel/button and separately publishes predicted geometry as a read-only `aisGuardRiskOverlay` ResourceSet. The extension does not reach into Freeboard OpenLayers internals and does not misuse the live-route API for ephemeral prediction graphics. See `freeboard_extension.md`.

## Reproducibility

Any numerical change to a predictor requires a predictor-version change when semantics materially change, deterministic tests, methodological documentation, and changelog entry. Ensemble algorithm changes require dedicated voting tests and documentation because risk output may change even when every predictor is unchanged.

## Offline research architecture

The `research/` tree is intentionally outside the Signal K runtime but imports predictor modules directly from `plugin/predictors/`. The offline flow is:

```mermaid
flowchart LR
  Source[Source AIS] --> Map[Versioned field and unit mapping]
  Map --> Canon[Canonical JSONL observations]
  Canon --> Validate[Validation and statistics]
  Validate --> Cases[Causal encounter cases]
  Cases --> Split[Group-level deterministic split]
  Split --> Production[Production AGTPI predictors]
  Production --> Metrics[Trajectory and risk metrics]
  Metrics --> Manifest[Provenance manifest and checksums]
```

This prevents research-only copies of predictor mathematics from drifting away from operational code. Dataset adapters and evaluation code may evolve independently of the plugin lifecycle, while predictor identity/version and AGTPI report semantics remain shared. Research outputs are artifacts, not plugin state, and should not be packaged as authoritative model claims without the protocol in `reproducibility.md`.
