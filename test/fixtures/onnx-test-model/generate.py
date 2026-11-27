"""Rebuild the test-only ONNX package; requires isolated developer dependency onnx==1.17.0."""

import hashlib
import json
import subprocess
from pathlib import Path

import onnx
from onnx import TensorProto, helper


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def feature_contract():
    source = (
        "const c=require('./plugin/feature-encoder');"
        "process.stdout.write(JSON.stringify({dynamic:c.DYNAMIC_ORDER,static:c.STATIC_ORDER,quality:c.QUALITY_ORDER}))"
    )
    return json.loads(subprocess.check_output(["node", "-e", source], cwd=ROOT, text=True))


def main():
    inputs = [
        helper.make_tensor_value_info("dynamic", TensorProto.FLOAT, ["B", 25, 32]),
        helper.make_tensor_value_info("static", TensorProto.FLOAT, ["B", 14]),
        helper.make_tensor_value_info("quality", TensorProto.FLOAT, ["B", 10]),
    ]
    output = helper.make_tensor_value_info("relativeTrajectory", TensorProto.FLOAT, ["B", 10])
    indices = helper.make_tensor("firstTen", TensorProto.INT64, [10], list(range(10)))
    nodes = [
        helper.make_node("ReduceMean", ["dynamic"], ["dynamicMean"], axes=[1], keepdims=0),
        helper.make_node("Gather", ["dynamicMean", "firstTen"], ["dynamicFirstTen"], axis=1),
        helper.make_node("Gather", ["static", "firstTen"], ["staticFirstTen"], axis=1),
        helper.make_node("Add", ["dynamicFirstTen", "staticFirstTen"], ["combined"]),
        helper.make_node("Add", ["combined", "quality"], ["relativeTrajectory"]),
    ]
    graph = helper.make_graph(nodes, "test-only-encounter-v1", inputs, [output], [indices])
    model = helper.make_model(graph, producer_name="signalk-ais-guard-test-fixture", opset_imports=[helper.make_operatorsetid("", 13)], ir_version=8)
    onnx.checker.check_model(model)
    artifact = HERE / "model.onnx"
    onnx.save(model, artifact)
    order = feature_contract()
    manifest = {
        "schema": "ais-guard-model-manifest", "version": 1,
        "model": {"id": "test-only-onnx", "version": "0.0.1"},
        "artifact": {"path": "model.onnx", "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest()},
        "compatibility": {
            "agtpi": {"id": "signalk-ais-guard.trajectory-predictor", "version": "1.0.0"},
            "trackWindow": {"schema": "ais-guard-track-window", "version": 1, "policy": "track-window-v1"},
            "featureSet": "encounter-v1", "inferenceProtocol": {"id": "ais-guard-inference", "version": 1},
            "postprocessor": "piecewise-linear-v1",
        },
        "temporal": {"frameCount": 25, "frameStepMs": 10000, "historyMs": 240000},
        "inputs": {
            name: {"name": name, "dtype": "float32", "shape": shape, "layout": "row-major", "featureOrder": order[name]}
            for name, shape in (("dynamic", ["B", 25, 32]), ("static", ["B", 14]), ("quality", ["B", 10]))
        },
        "normalization": {
            "positionScaleM": 10000, "speedScaleMps": 20, "rotScaleRadPerSecond": 0.1,
            "ageScaleMs": 240000, "missingValue": 0, "coordinateFrame": "own-course-starboard-forward",
        },
        "output": {
            "name": "relativeTrajectory", "dtype": "float32", "shape": ["B", 10], "layout": "row-major",
            "horizonsSeconds": [30, 60, 120, 180, 300], "components": ["starboard", "forward"],
            "positionScaleM": 10000,
        },
        "metadata": {"testOnly": True, "warning": "Numerical interface fixture, not a trained trajectory predictor"},
    }
    (HERE / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
