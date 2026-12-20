# Add a pair longer than the 128-token local attention window to the reference file.
import json, sys, torch
from transformers import AutoTokenizer, ModernBertForSequenceClassification
d = sys.argv[1]
tok = AutoTokenizer.from_pretrained(d); m = ModernBertForSequenceClassification.from_pretrained(d).eval()
ref = json.load(open(d + "/reference.json"))
a = " ".join(["The server listens on port 8080 and the CLI installs with npm install."] * 30)
b = "This page explains how to install the tool."
enc = tok(a, b, return_tensors="pt")
with torch.no_grad(): logits = m(**enc).logits[0].tolist()
ref["pairs"] = [p for p in ref["pairs"] if len(p["ids"]) < 128] + [{"premise": a, "hypothesis": b, "ids": enc["input_ids"][0].tolist(), "logits": logits}]
json.dump(ref, open(d + "/reference.json", "w"), indent=1); print(len(enc["input_ids"][0]), "tokens")
