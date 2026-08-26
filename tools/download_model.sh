#!/usr/bin/env bash
# download_model.sh — 预下载多语言情感模型到本地 models/ 目录（离线部署用）
#
# 默认模型：Xenova/distilbert-base-multilingual-cased-sentiments-student
# （多语言情感分类，量化后约 130MB，中英等 100+ 语言）
# 仓库已内置模型分片（.part*，克隆后由 tools/prepare_model.js 合并还原）；
# 本脚本用于分片损坏/缺失时从 HuggingFace 重新下载完整模型。
set -euo pipefail

MODEL="Xenova/distilbert-base-multilingual-cased-sentiments-student"
OUT="${1:-models}/${MODEL}"
mkdir -p "$OUT/onnx"

echo "▶ 下载模型: $MODEL → $OUT/"
for f in "onnx/model_quantized.onnx" "config.json" "tokenizer.json" "tokenizer_config.json" "special_tokens_map.json"; do
  url="https://huggingface.co/${MODEL}/resolve/main/${f}"
  dest="${OUT}/${f}"
  echo "  · $f"
  curl -sL --fail --max-time 600 -o "$dest" "$url"
done
du -sh "$OUT"
echo "✔ 完成。模型总大小（应为 ~130MB）。"