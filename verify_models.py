# verify_models.py
import onnxruntime as ort

for name in ["melspectrogram", "embedding_model", "hey_jarvis_v0.1"]:
    print(f"\n=== {name}.onnx ===")
    sess = ort.InferenceSession(f"android/app/src/main/assets/models/{name}.onnx")
    for i in sess.get_inputs():
        print(f"  Input  {i.name}: shape={i.shape}, dtype={i.type}")
    for o in sess.get_outputs():
        print(f"  Output {o.name}: shape={o.shape}, dtype={o.type}")
