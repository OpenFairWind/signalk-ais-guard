# Encounter-v1 feature contract

Status: frozen JavaScript tensor contract for research/conformance; not a deployed ML predictor. Source: `plugin/feature-encoder.js`. Fixture: `test/fixtures/encounter-v1-golden.json`. A package claiming `encounter-v1` must use the ordering and formulas below exactly; numerical changes require a new feature-set ID.

## Inputs and coordinate frame

Input is a `track-window-v1` window with 25 shared frames, oldest to newest. The final frame's valid own COG is the orientation angle; when missing, the orientation is true north and static feature 12 is zero. Local east/north displacement is rotated to starboard/forward components by `(east cos θ − north sin θ, east sin θ + north cos θ)`. Relative position is target minus ownship. Velocity from Signal K SOG/true COG is `(SOG sin COG, SOG cos COG)` in east/north metres per second, then rotated by the same θ. Relative velocity is target minus ownship. Missing values become zero with explicit masks; zero is a valid measured value when its mask is one.

Positions are divided by 10,000 m and clipped to `[-1,1]`; velocity components and SOG by 20 m/s (SOG clips to `[0,1]`); ROT by 0.1 rad/s and clipped to `[-1,1]`. Circular COG/heading values use sine and cosine of the angle minus reference θ. The JavaScript API returns row-major `Float32Array` values; wire-byte order belongs to the later inference protocol. No feature may be NaN or infinite.

## Dynamic `[25,32]` feature order

| Index | Feature |
|---:|---|
| 0–1 | Relative starboard, forward position |
| 2–3 | Relative starboard, forward velocity |
| 4–5 | Own starboard, forward velocity |
| 6–7 | Target starboard, forward velocity |
| 8–9 | Own and target SOG |
| 10–11 | Own COG sine, cosine |
| 12–13 | Target COG sine, cosine |
| 14–15 | Own true-heading sine, cosine |
| 16–17 | Target true-heading sine, cosine |
| 18–19 | Own and target ROT |
| 20–21 | Relative position and relative velocity valid masks |
| 22–23 | Own and target position origin codes: observed `1`, interpolated `0.5`, missing `0` |
| 24–25 | Own and target SOG valid masks |
| 26–27 | Own and target COG valid masks |
| 28–29 | Own and target heading valid masks |
| 30–31 | Own and target ROT valid masks |

Velocity components require both SOG and COG for that vessel. Relative velocity requires valid velocity for both vessels; relative position requires valid position for both. The origin codes serve as both position-validity and observation/interpolation indicators. Absent circular fields encode `(0,0)`, distinct from valid zero angle `(0,1)` through their validity masks.

## Static `[14]` feature order

Indices 0–5 repeat final-frame dynamic features 0–3 and 8–9. Indices 6–9 are target vessel-class one-hot in order unknown, cargo, passenger, other. Indices 10–11 are own-class unknown and known flags. Index 12 marks valid reference orientation; index 13 repeats final-frame relative-position validity. Unrecognized or unavailable classes deterministically map to unknown. No class is inferred from MMSI or name.

## Quality `[10]` feature order

| Index | Formula |
|---:|---|
| 0–2 | Target position coverage, observed fraction, interpolated fraction |
| 3–4 | Own position coverage, observed fraction |
| 5–6 | Target and own latest-position age divided by 240,000 ms, clipped to `[0,1]`; missing age maps to `1` |
| 7 | Target cadence MAD/median, clipped to `[0,1]` |
| 8 | Target largest position gap divided by 240,000 ms, clipped to `[0,1]` |
| 9 | Target timestamp receive-fallback fraction |

Quality metrics are descriptive, not probabilities. `Q` does not contain normalization logic for any model-specific training distribution beyond these frozen encounter-v1 formulas. The golden fixture stores 24 all-zero dynamic rows compactly plus the final row, static vector, and quality vector; expand the zero rows when checking Python/ONNX implementations within its declared float tolerance.
