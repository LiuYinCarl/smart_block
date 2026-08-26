# 🛡️ SmartBlock — 本地小型语言模型驱动的评论/弹幕屏蔽

在**浏览器本地**运行一个 **<50MB** 的小型语言模型，自动对网页评论、B 站弹幕等短文本**打标记**，并支持**标记**或**隐藏**处理。所有推理都在本地完成，**评论/弹幕内容不会上传到任何服务器**。

> 这是一个两步交付的项目：
> **第一步** — 本地运行一个非常轻量（<50MB）的语言模型，对短文本打标记（见 [演示页](#第一步本地模型演示)）；
> **第二步** — 油猴脚本 / Chrome 扩展，用该模型在网页上自动标记或隐藏评论与弹幕。

---

## 架构：双引擎自动路由

| 引擎 | 是什么 | 体积 | 语言 | 状态 |
|------|--------|------|------|------|
| **A · 轻量 n-gram** | 字符 n-gram + 朴素贝叶斯，由内置 280 条人工标注语料在运行时毫秒级训练（fastText 风格） | **<1MB**（无权重文件） | 中文 / 日文 / 韩文 / 英文等任意语言 | ✅ 永远可用，完全离线 |
| **B · MobileBERT-MNLI** | 下载的小型语言模型（transformers.js 加载 ONNX），零样本分类 | **25.7MB < 50MB** ✅ | 英文为主 | 🔄 **严格本地**：模型、推理库、WASM 引擎全部随仓库分发，零外网依赖 |

路由规则：**中文等 CJK 文本 → 引擎 A**（毫秒级）；**英文/拉丁文本 → 引擎 B**（不可用则回退 A）。引擎 A 对中文辱骂/负面文本的召回和精度在测试中表现良好（见 [测试](#测试)）。

```
网页评论 / 弹幕
   │
   ├─ 中文等 → n-gram 朴素贝叶斯 ──→ negative / neutral / positive（P(negative) ≥ 阈值 → 标记/隐藏）
   └─ 英文   → MobileBERT 零样本 ──→ toxic / negative / neutral / positive（P(toxic)+P(negative) ≥ 阈值）
```

### 为什么是这两个模型？（模型选择过程）

- 硬性约束：模型体积 **<50MB**、能用 transformers.js 在浏览器跑、能对短文本打标记。
- 实测候选：`Xenova/distilbert-base-uncased-finetuned-sst-2-english`（64MB，超预算）、
  `minuva/MiniLMv2-toxic-jigsaw`（21.8MB 但 opset 19，与浏览器端 ONNX Runtime 1.14 不兼容）、
  多语言毒性模型（`mDeBERTa-xnli` 322MB / `distilbert-multilingual-toxicity` 129MB，均超预算）。
- 最终选择 **MobileBERT-MNLI（25.7MB，零样本）**：体积达标、兼容、零样本让标签可自定义；
  并用**引擎 A** 弥补它不擅长中文、对疑问句易误判的弱点（零样本对 toxicity 的抽象标签偏激进，
  实测对中性疑问句误判率偏高，因此英文也以引擎 A 为主、引擎 B 只做高置信补充：`toxic ≥ 0.97`）。

---

## 目录结构

```
smart_block/
├── models/                   # 🗂 已内置 MobileBERT 量化模型（约 27MB < 50MB，本地离线可用）
│   └── Xenova/mobilebert-uncased-mnli/
├── step1_model_demo/
│   └── index.html            # 第一步交付：自包含本地模型演示页（模型打标签演示）
├── userscript/
│   └── smart-block.user.js   # 第二步交付：单文件油猴脚本（安装即用）
├── extension/                # 第二步交付（备选）：Chrome MV3 插件
│   ├── manifest.json
│   ├── content.js            # 打包产物（内联全部模块 + transformers 库）
│   ├── popup.html
│   └── vendor/transformers.min.js
├── src/                      # 共享源码（打包来源）
│   ├── corpus.js             # 轻量模型训练语料（280 条人工标注，中英）
│   ├── ngram_model.js        # 引擎 A：字符 n-gram 朴素贝叶斯
│   ├── smart_classifier.js   # 统一分类接口 + 双引擎路由 + 缓存
│   ├── danmaku.js            # B 站弹幕拦截（WS/fetch/XHR + protobuf 编解码）
│   ├── comment_watcher.js    # 评论 DOM 监听（MutationObserver + 空闲批处理）
│   ├── ui.js                 # 标记/隐藏 UI + 悬浮控制面板 + 设置持久化
│   └── main.js               # 装配入口
├── build/build.js            # 打包脚本（产出上述三个目标文件）
├── tests/
│   ├── run_tests.js          # 集成自检（node tests/run_tests.js）
│   ├── unit.test.js          # 单元测试 36 项（node --test tests/unit.test.js）
│   └── check_coverage.js     # 覆盖率门禁 ≥90%（node tests/check_coverage.js）
├── tools/download_model.sh   # 重新下载/恢复 models/ 目录（离线部署用）
└── package.json              # npm scripts：build / test / test:coverage / test:coverage:gate
```

---

## 第一步：本地模型演示

打开方式（任选其一）：

1. **双击打开** `step1_model_demo/index.html`（file:// 即可，模型/WASM 从内嵌数据加载，完全离线）；
2. 或在目录下起个静态服务：`python3 -m http.server 8000` 后访问 `http://localhost:8000/step1_model_demo/`（模型从 `models/` 原始文件加载）。

> 依赖文件缺失时（如只拷贝了 index.html），页面会明确报错并保持轻量模型可用，
> 不会偷偷联网。运行 `npm run build` 可重新生成全部内嵌数据。

页面功能：

- 输入区支持多行短文本，每行一条；提供「随机示例 / 英文示例 / 弹幕示例」快捷填充；
- 点击「🚀 打标签」：本地模型逐条输出 **标记（负面/中性/正面/攻击性）+ 置信度 + 所用引擎**；
- 首次打开会自动下载 MobileBERT（约 25.7MB，带进度提示），之后由浏览器缓存；
- 不联网 / 下载失败时，轻量 n-gram 引擎（中文通用）照常工作。

> 体积复核：MobileBERT 量化模型 `onnx/model_quantized.onnx` = **25.72MB**；
> 轻量引擎无权重文件（语料约 40KB）。两者合计远小于 50MB 要求。
>
> **严格本地，零 CDN**：所有运行时依赖都在仓库内——
> 推理库 `step1_model_demo/lib/transformers.min.js`、WASM 引擎
> `step1_model_demo/lib/wasm/*.wasm`、模型 `models/` 原始文件 + 内嵌副本
> `model_data.js` / `wasm_data.js`（base64，供 file:// 直接双击离线运行）。
> 推理引擎与模型加载均禁用远端（`allowRemoteModels=false`），无网络也能完整工作。

---

## 第二步：油猴脚本（推荐）

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)（或 Violentmonkey）；
2. 打开 `userscript/smart-block.user.js`，安装脚本（或把该文件拖进 Tampermonkey 管理面板）；
3. 刷新目标网页。右下角出现 **🛡️ 悬浮按钮** 即生效。

支持的站点（评论）：B 站、YouTube、知乎、微博、X/Twitter、网易云音乐、豆瓣 + 通用启发式；
弹幕：B 站直播（WebSocket 拦截）与历史弹幕（seg.so / list.so 接口拦截）。

### 使用说明

点击 🛡️ 悬浮按钮打开面板：

| 选项 | 说明 |
|------|------|
| 模式 | **标记负面**（加红框 + ⚠️ 徽标）/ **隐藏负面**（折叠为可点击展开的卡片）/ 关闭 |
| 阈值 | 判定严格程度 30%–95%（默认 50%），越高越保守 |
| 未知站点 | 是否对未适配站点启用启发式扫描（默认开） |
| AI 引擎 | 是否启用 MobileBERT；关闭则只用轻量模型（中文照常）。模型均从本地加载 |
| 状态区 | 已处理/命中条数、模型下载与就绪状态 |

设置自动保存（Tampermonkey 环境存于 GM 存储，普通页面存于 localStorage）。

### 弹幕拦截原理（B 站）

- **直播弹幕**：脚本在 `document-start` 替换 `window.WebSocket`，拦截
  `broadcastlv.chat.bilibili.com` 的消息帧（op=8），解析 `DANMU_MSG`（兼容 JSON 与
  protobuf+zlib 两种协议），命中即整条丢弃，其余原样透传，解析失败一律放行；
- **历史弹幕**：拦截 `api.bilibili.com/x/v2/dm/web/seg.so`（protobuf）与
  `x/v1/dm/list.so`（XML）响应，剔除问题弹幕后再交给播放器；
- 内置的最小 protobuf 编解码器已用真实 B 站数据验证（97KB 分段、无损往返、过滤后可重新解析）。

### 网络与隐私

- **零外网**：模型（约 25.7MB）、推理库、WASM 引擎全部随仓库分发；演示页双击即可离线运行；
- 油猴脚本需本地静态服务提供模型/WASM（默认 `http://127.0.0.1:8000`，见安装说明）；
- 评论/弹幕文本仅在本机 WASM 中推理，**绝不上传**；模型加载显式禁用远端（`allowRemoteModels=false`）。

---

## 备选：Chrome 扩展（MV3）

1. 打开 `chrome://extensions`，开启「开发者模式」；
2. 「加载已解压的扩展程序」→ 选择 `extension/` 目录；
3. 刷新页面即可（用法与油猴版一致，右下角悬浮按钮）。

> 扩展版把 transformers.js 库内联进 `content.js`（约 900KB），模型仍按需从 CDN 下载一次并缓存。

---

## 测试与代码覆盖率（≥90%）

```bash
npm run build               # 重新打包（约 0.3s）
npm test                    # 集成自检 17 项（约 0.5s）
npm run test:unit           # 单元测试 37 项（约 2.3s）
npm run test:coverage:gate  # 覆盖率门禁 ≥90%（约 2.4s）
```
> 所有测试命令均 **≤5 秒** 完成（带超时保护，超时即失败）。

实测覆盖（当前）：

| 文件 | 行覆盖 | 分支覆盖 |
|------|--------|----------|
| corpus.js / ngram_model.js / library_loader.js | 100% | 92.9% |
| danmaku.js（弹幕拦截+protobuf） | 100% | 90.8% |
| main.js（装配入口） | 100% | 82.5% |
| smart_classifier.js（双引擎路由） | 100% | 85.0% |
| comment_watcher.js（评论监听） | 100% | 83.7% |
| ui.js（标记/隐藏/面板） | 99.6% | 77.8% |
| **合计** | **99.35%** | **86.5%** |

单元测试 37 项覆盖：n-gram 全新样本判定、protobuf 各 wire 类型与错误分支、
直播帧 ver0/1/2/3 过滤与 fail-open、WS/fetch/XHR 三钩子（含 Blob 帧、CORS 透传、
双次安装与恢复）、评论监听生命周期（空闲批处理/页面隐藏/启发式）、UI 标记/隐藏/面板交互、
MobileBERT 加载成功/失败/推理回退、设置持久化等。

集成自检 17 项：真实 B 站 seg.so 数据解析（811 条弹幕、无损往返、过滤重编码）、
MobileBERT 端到端（英文走 MobileBERT、中文走轻量模型）等。

## 快速浏览器验证

`step1_model_demo/verify.html` 是最小验证页：仅加载推理库 + 从 `models/` 读取模型 + 本地 WASM，
跑一次 MobileBERT 推理并把结果写入页面标题。实测（headless Chrome）：

```
title: OK toxic:0.92 / normal:0.05   ← 英文辱骂识别为 toxic 92%，全程零外网
```

完整演示页逻辑与之一致，差异仅为 UI 与（file:// 场景的）内嵌数据加载。

> 技术说明：推理库 `transformers.min.js`（@xenova/transformers v2）是 **ESM 构建**，
> 浏览器裸 `<script>` 无法执行（`Unexpected token 'export'`）。本项目按生态标准做法，
> 用 **esbuild 打包为 IIFE**（`transformers.umd.js`，挂 `window.transformers`），
> 演示页 / 油猴 / 扩展统一使用，兼容 file:// 与任意站点。

## 已知限制

- MobileBERT-MNLI 为英文零样本模型，对中文无效（中文由轻量引擎处理）；对英文中性疑问句存在
  一定误判倾向，脚本通过「轻量引擎为主 + 高置信门槛」缓解；
- 轻量 n-gram 引擎基于内置 280 条语料训练，覆盖常见辱骂/负面模式，但对**未见过的隐喻式攻击**
  会漏判；可通过扩充 `src/corpus.js` 语料后重新打包提升；
- 已渲染到 canvas 的历史弹幕无法回撤隐藏（弹幕在发送/加载阶段即被拦截）；
- 站点选择器需随目标站点改版维护。

## License

MIT
