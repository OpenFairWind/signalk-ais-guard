# Safety, Validity, and Operational Limitations

AIS Guard is experimental/advisory software, not a certified collision-avoidance, ARPA, conning, or autonomous navigation system. It never commands helm/autopilot output and does not prescribe COLREG manoeuvres.

AIS can be delayed, incomplete, erroneous, spoofed, or absent; non-AIS hazards remain invisible. Both analytical and predictive results therefore inherit source-data limitations.

Stale own-vessel navigation disables risk assessment until fresh evidence is received. Stale or future-dated evidence is never interpreted as proof of a clear encounter; future timestamps are bounded to server receipt time.

An isolated canonical event-time reducer and position-triggered samples are under development for future ML evidence. They reject gross future timestamps, preserve provenance, and apply a bounded late-event policy; evidence beyond the reorder/retention boundary is discarded, not interpreted as safety. Canonical output is not yet used by collision risk, predictors, or notifications. Operational behavior still follows the legacy bounded-receipt-time path; do not treat canonical samples as a validated track or safety assessment.

The new TrackWindow reconstruction and encounter-v1 feature encoder are internal-only. TrackWindow explicitly marks missing position instead of carrying or extrapolating it; interpolation is a bounded geometric estimate, not an observation or proof of vessel intent. Historical as-of replay is limited by retained canonical evidence. A finite feature tensor is not evidence that the encounter is safe or that a trained model is valid. No trained model or new risk state is enabled by these components.

The isolated piecewise-linear ML postprocessor uses only the manifest-declared 0–300 second horizon and abstains on missing current position or invalid output. Its CPA/TCPA is a conditional geometric estimate, not proof of safety. It is not connected to operational notifications or risk voting.

The `ml-confidence-v0` policy multiplies bounded evidence, horizon, boundary, segment, sanity, and uncalibrated model factors. Its thresholds are provisional engineering safeguards, not empirical calibration or collision probabilities. Low-confidence and malformed cases abstain; neither means clear or safe. No ML confidence result currently enters operational voting.

The Model Manifest v1 loader checks package compatibility and artifact integrity, not scientific validity, ONNX graph correctness, model calibration, or gateway performance. Passing manifest validation must never make a prediction eligible by itself.

The committed ONNX fixture is intentionally arithmetic-only and test-only. It exercises tensor and batch conformance, not vessel trajectory learning; its finite outputs have no navigational interpretation and are never registered as an AGTPI predictor.

The ML prediction cache is not evidence by itself. A cache miss or resolved abstention carries no safe/clear interpretation, and future asynchronous results must be rejected unless their exact evidence/model key remains current at commit time. No ML cache result currently enters operational voting.

Stale AIS targets are retained for a separate expiry interval, but their displayed risk is `unknown` and their active collision notification is cleared. Metadata chatter cannot extend a target lifecycle; dynamic non-position evidence may extend the lifecycle without restoring position freshness. Reappearance after expiry begins a new track identity. Retention is not evidence of a safe encounter.

The predictor ensemble adds methodological diversity but not sensor diversity. The built-ins share AIS inputs and related kinematic assumptions. Majority agreement is consequently consensus among models, not independent confirmation and not a collision probability. A common-mode data error can affect every predictor simultaneously.

When predictor quorum is unavailable, AIS Guard falls back to analytical CPA/TCPA. This fallback preserves deterministic operation but does not imply that analytical assumptions are valid during manoeuvring.

Maintain proper lookout and use all available means appropriate to the circumstances, including radar/ARPA where fitted. A `none`/clear state proves only that configured criteria were not met by admissible evidence at the current evaluation instant.


## Cartographic prediction overlays

Predicted paths are extrapolations and must be visually distinguished from observed tracks, intended routes, and commanded trajectories. The Freeboard closest-approach marker is an encounter midpoint, not a guaranteed collision position. It is unsafe to infer that a vessel will pass through the drawn line, that the target has declared that intent, or that a displayed avoidance geometry satisfies COLREG obligations.


## Anchored and moored operation

Being anchored or moored does not remove collision exposure. AIS Guard therefore continues monitoring moving AIS contacts during station keeping. Its zero-velocity own-vessel model is an approximation: an anchored vessel may swing, sheer, drag, or move within a mooring field. Anchor-watch notifications and AIS collision notifications represent different hazards and neither is used to suppress the other.

If the anchor watch reports dragging, operators must not infer that AIS Guard's traffic assessment accounts for the future drag trajectory. The collision engine uses the latest observed own position and reevaluates on subsequent cycles.
