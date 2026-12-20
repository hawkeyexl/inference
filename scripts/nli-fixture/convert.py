# Run llama.cpp's convert_hf_to_gguf with an unknown pre-tokenizer mapped to gpt-2 (test model only).
import sys, runpy
sys.path.insert(0, sys.argv[1])
import conversion.base as base
base.TextModel.get_vocab_base_pre = lambda self, tokenizer: "gpt-2"
sys.argv = [sys.argv[1] + "/convert_hf_to_gguf.py"] + sys.argv[2:]
runpy.run_path(sys.argv[0], run_name="__main__")
