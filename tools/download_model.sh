#!/usr/bin/env bash
# download_model.sh — 预下载小型语言模型到本地 models/ 目录（离线部署用）
#
# 默认模型：Xenova/mobilebert-uncased-mnli（零样本分类，约 25.7MB < 50MB）
# 仓库已内置一份在 models/ 下；本脚本用于刷新/恢复该目录。
set -euo pipefail

MODEL="Xenova/mobilebert-uncased-mnli"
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
echo "✔ 完成。模型总大小（应为 ~27MB，符合 <50MB 要求）。"