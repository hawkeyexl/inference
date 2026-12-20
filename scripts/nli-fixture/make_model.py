# Build a tiny random ModernBertForSequenceClassification with 3 NLI labels and a byte-level BPE tokenizer.
import json, sys, os, torch
from tokenizers import Tokenizer, models, pre_tokenizers, decoders, trainers, processors
from transformers import ModernBertConfig, ModernBertForSequenceClassification, PreTrainedTokenizerFast

out = sys.argv[1]
classifier_pooling = sys.argv[2]
os.makedirs(out, exist_ok=True)
corpus = ["The CLI installs with npm install.", "Run the tests before you merge.", "The server listens on port 8080.",
          "Click Save to keep your changes.", "This page explains how to install the tool.", "The command fails without a token."] * 50
tok = Tokenizer(models.BPE())
tok.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
tok.decoder = decoders.ByteLevel()
specials = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
tok.train_from_iterator(corpus, trainers.BpeTrainer(vocab_size=400, special_tokens=specials, initial_alphabet=pre_tokenizers.ByteLevel.alphabet()))
cls, sep = tok.token_to_id("[CLS]"), tok.token_to_id("[SEP]")
tok.post_processor = processors.TemplateProcessing(single="[CLS] $A [SEP]", pair="[CLS] $A [SEP] $B [SEP]",
                                                    special_tokens=[("[CLS]", cls), ("[SEP]", sep)])
fast = PreTrainedTokenizerFast(tokenizer_object=tok, cls_token="[CLS]", sep_token="[SEP]", pad_token="[PAD]",
                               unk_token="[UNK]", mask_token="[MASK]", bos_token="[CLS]", eos_token="[SEP]")
fast.save_pretrained(out)
V = tok.get_vocab_size()
cfg = ModernBertConfig(vocab_size=V, hidden_size=64, intermediate_size=128, num_hidden_layers=3, num_attention_heads=4,
                       max_position_embeddings=512, local_attention=128, global_attn_every_n_layers=3,
                       classifier_pooling=classifier_pooling, num_labels=3,
                       id2label={0: "entailment", 1: "neutral", 2: "contradiction"},
                       label2id={"entailment": 0, "neutral": 1, "contradiction": 2},
                       pad_token_id=tok.token_to_id("[PAD]"), cls_token_id=cls, sep_token_id=sep,
                       bos_token_id=cls, eos_token_id=sep)
torch.manual_seed(0)
m = ModernBertForSequenceClassification(cfg).eval()
with torch.no_grad():
    for p in m.parameters():
        if p.dim() > 1:
            p.normal_(0, 0.2)
m.save_pretrained(out)
# transformers 5 writes only norm_eps; llama.cpp v1.0.0's converter reads layer_norm_eps.
cfg_path = os.path.join(out, "config.json")
saved = json.load(open(cfg_path)); saved["layer_norm_eps"] = saved["norm_eps"]
json.dump(saved, open(cfg_path, "w"), indent=2)
pairs = [("The CLI installs with npm install.", "This page explains how to install the tool."),
         ("The server listens on port 8080.", "The command fails without a token."),
         ("Click Save to keep your changes.", "Run the tests before you merge.")]
ref = []
for a, b in pairs:
    enc = fast(a, b, return_tensors="pt")
    with torch.no_grad():
        logits = m(**enc).logits[0].tolist()
    ref.append({"premise": a, "hypothesis": b, "ids": enc["input_ids"][0].tolist(), "logits": logits})
json.dump({"cls": cls, "sep": sep, "pairs": ref}, open(os.path.join(out, "reference.json"), "w"), indent=1)
print(json.dumps(ref[0]["logits"]), V)
