# The tiny NLI fixture

`test/fixtures/nli-tiny/` holds a random ModernBertForSequenceClassification with three NLI labels,
converted to GGUF, and its PyTorch logits on four pairs. It checks the worker's NLI path against the
real node-llama-cpp binding without a download (ADR 01024). Its verdicts mean nothing; its numbers
must match PyTorch's.

To rebuild it (Python with torch and transformers, and a llama.cpp checkout at the tag node-llama-cpp
bundles):

```bash
python make_model.py OUT cls
python add_long.py OUT
python convert.py LLAMA_CPP_DIR OUT --outtype f32 --outfile nli-tiny.gguf
```

`convert.py` maps the tokenizer's unrecognized pre-tokenizer to `gpt-2`, which is right for this
byte-level BPE and only for this fixture. Copy the logits from `OUT/reference.json` into
`test/fixtures/nli-tiny/reference.json`.
