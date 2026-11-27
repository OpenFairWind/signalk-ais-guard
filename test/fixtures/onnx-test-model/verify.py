"""Execute the committed test-only ONNX fixture with optional onnxruntime developer tooling."""

import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort


def main(package_directory):
    directory = Path(package_directory)
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    session = ort.InferenceSession(str(directory / manifest["artifact"]["path"]), providers=["CPUExecutionProvider"])
    actual_inputs = {item.name: item for item in session.get_inputs()}
    expected_inputs = manifest["inputs"]
    assert set(actual_inputs) == set(expected_inputs), "input names differ from manifest"
    for name, expected in expected_inputs.items():
        assert actual_inputs[name].shape == expected["shape"], f"{name} shape differs from manifest"
        assert actual_inputs[name].type == "tensor(float)", f"{name} dtype differs from manifest"
    outputs = session.get_outputs()
    assert len(outputs) == 1 and outputs[0].name == manifest["output"]["name"], "output name differs from manifest"
    assert outputs[0].shape == manifest["output"]["shape"] and outputs[0].type == "tensor(float)", "output metadata differs from manifest"
    results = []
    for batch in (1, 4, 16):
        b = np.arange(batch, dtype=np.float32)[:, None, None]
        t = np.arange(25, dtype=np.float32)[None, :, None]
        k = np.arange(32, dtype=np.float32)[None, None, :]
        dynamic = np.broadcast_to(b * 0.01 + t * 0.001 + k * 0.0001, (batch, 25, 32)).copy()
        static = np.arange(batch, dtype=np.float32)[:, None] * 0.2 + np.arange(14, dtype=np.float32)[None, :] * 0.01
        quality = np.arange(batch, dtype=np.float32)[:, None] * 0.03 + np.arange(10, dtype=np.float32)[None, :] * 0.002
        actual = session.run(["relativeTrajectory"], {"dynamic": dynamic, "static": static, "quality": quality})[0]
        expected = dynamic.mean(axis=1)[:, :10] + static[:, :10] + quality
        assert actual.shape == (batch, 10) and np.isfinite(actual).all(), "invalid inference output"
        np.testing.assert_allclose(actual, expected, rtol=0, atol=1e-6)
        results.append({"batch": batch, "shape": list(actual.shape), "maxError": float(np.max(np.abs(actual - expected)))})
    print(json.dumps({"testOnly": True, "results": results}))


if __name__ == "__main__":
    main(sys.argv[1])
