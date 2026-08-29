# 🛡️ SmartBlock — 本地多语言模型驱动的评论屏蔽

在**浏览器本地**运行一个多语言情感模型，自动对网页评论**打标记**，并支持**标记**或**隐藏**处理。所有推理都在本地完成，**评论内容不会上传到任何服务器**。

> 这是一个两步交付的项目：
> **第一步** — 本地运行语言模型，对短文本打标记（见 [演示页](#第一步本地模型演示)）；
> **第二步** — Chrome 扩展，用该模型在网页上自动标记或隐藏评论。

### 效果截图（知乎评论标记）

多语言大模型加载完成后，每条评论前会标记性质标签（负面 / 中性 / 正面 + AI 置信度）：

| 知乎评论区标记效果 ① | 知乎评论区标记效果 ② |
| --- | --- |
| ![知乎评论标记 1](docs/screenshot-zhihu-1.png) | ![知乎评论标记 2](docs/screenshot-zhihu-2.png) |




---

## 架构：单引擎，严格本地

| 组件 | 是什么 | 体积 | 语言 |
|------|--------|------|------|
| **多语言情感模型** | `Xenova/distilbert-base-multilingual-cased-sentiments-student`，transformers.js 加载 ONNX 量化模型，输出 positive / neutral / negative | **约 130MB**（量化 ONNX） | 中文 / 英文等 100+ 语言 |

模型、推理库（`@xenova/transformers` 的 esbuild IIFE 构建）、WASM 引擎全部随仓库分发，加载显式禁用远端（`allowRemoteModels=false`），**零外网依赖**。

```
网页评论 → MutationObserver 监听 → 空闲批处理（10 条/批）
        → 多语言模型本地推理 → P(negative) ≥ 阈值 → 标记 / 隐藏
```

---

## 目录结构

```
smart_block/
├── models/                   # 🗂 模型原始文件（多语言模型约 130MB；权重 >100MB 以
│   └── Xenova/...            #    45MB 分片提交，克隆后由 tools/prepare_model.js 合并还原）
├── step1_model_demo/
│   └── index.html            # 第一步交付：本地模型演示页（npm run build 生成）
├── extension/                # 第二步交付：Chrome MV3 插件（唯一交付形态）
│   ├── manifest.json
│   ├── content.js            # 打包产物（内联全部模块 + transformers 库，勿手工编辑）
│   ├── models/               # 构建时从 models/ 拷贝
│   ├── lib/wasm/             # 本地 WASM 引擎
│   ├── popup.html
│   └── vendor/transformers.umd.js
├── src/                      # 共享源码（打包来源）
│   ├── smart_classifier.js   # 统一分类接口（大模型推理 + LRU 缓存 + 阈值判定）
│   ├── comment_watcher.js    # 评论 DOM 监听（MutationObserver + 空闲批处理）
│   ├── ui.js                 # 标记/隐藏 UI + 悬浮控制面板 + 设置持久化
│   ├── library_loader.js     # 推理库加载器（仅本地源，零外网）
│   └── main.js               # 装配入口
├── build/build.js            # 打包脚本（产出 content.js 与演示页；自动合并模型分片）
├── tests/
│   ├── run_tests.js          # 集成自检（node tests/run_tests.js）
│   ├── unit.test.js          # 单元测试（node --test tests/unit.test.js）
│   └── check_coverage.js     # 覆盖率门禁 ≥90%（node tests/check_coverage.js）
├── tools/prepare_model.js    # 合并模型分片还原完整权重（构建时自动调用）
├── tools/download_model.sh   # 分片缺失时从 HuggingFace 重新下载模型
├── .github/workflows/        # CI（构建+测试+覆盖率门禁）
└── package.json              # npm scripts：build / test / test:unit / test:coverage:gate
```

---

## 第一步：本地模型演示

在仓库根目录起个静态服务后打开演示页（file:// 下浏览器无法直接 fetch 本地模型文件）：

```bash
python3 -m http.server 8000
# 浏览器访问 http://localhost:8000/step1_model_demo/
```

页面功能：

- 输入区支持多行短文本，每行一条；提供「随机示例 / 英文示例 / 弹幕示例」快捷填充；
- 点击「🚀 打标签」：本地模型逐条输出 **标记（负面/中性/正面）+ 置信度**；
- 模型从 `models/` 本地加载，推理库与 WASM 引擎均为仓库内置，全程零外网。

> 运行 `npm run build` 可从 `step1_model_demo/template.html` + `src/` 重新生成演示页。

---

## 第二步：Chrome 扩展（唯一交付形态）

### 方式一：下载 Release（推荐，开箱即用）

在 [Releases](../../releases) 页下载最新版本的 `smart-block-extension.zip` 并解压
（扩展已内置模型，无需任何构建），然后按下方「加载扩展」操作即可。

### 方式二：从源码构建

```bash
git clone <仓库地址> && cd smart_block
npm install        # 安装开发依赖（构建/测试用）
npm run build      # 合并模型分片 + 打包扩展 → extension/
```

> 模型权重（约 130MB）超过 GitHub 单文件 100MB 上限，仓库中以 45MB 分片
> （`models/.../onnx/model_quantized.onnx.part*`）提交；`npm run build` 会自动调用
> `tools/prepare_model.js` 合并分片并做 SHA256 校验（也可单独运行 `npm run prepare:model`）。
> 克隆后构建一次即可，无需联网下载任何模型。

### 加载扩展

1. 打开 `chrome://extensions`，开启「开发者模式」；
2. 「加载已解压的扩展程序」→ 选择 `extension/` 目录；
3. 打开知乎、B 站等目标页面，右下角出现 **🛡️ 悬浮按钮** 即生效。

支持的站点：B 站、YouTube、知乎、微博、X/Twitter、网易云音乐、豆瓣（精确选择器）+ 通用启发式（可关闭）。

### 使用说明

点击 🛡️ 悬浮按钮打开面板：

| 选项 | 说明 |
|------|------|
| 模式 | **标记负面**（加描边 + 🔖 徽标）/ **隐藏负面**（折叠为可点击展开的卡片）/ 关闭 |
| 阈值 | 判定严格程度 30%–95%（默认 50%），越高越保守；调整后即时生效（缓存命中也按新阈值重算） |
| 未知站点 | 是否对未适配站点启用启发式扫描（默认开） |
| 状态区 | 已处理/命中条数、模型加载与就绪状态 |

设置自动保存于页面 localStorage。

### 网络与隐私

- **零外网**：模型（约 130MB）、推理库、WASM 引擎全部随扩展分发，manifest 不申请任何 host 权限；
- 评论文本仅在本机 WASM 中推理，**绝不上传**；模型加载显式禁用远端（`allowRemoteModels=false`）。

---


## 测试与代码覆盖率（≥90%）

```bash
npm run build               # 重新打包（约 0.3s）
npm test                    # 集成自检 8 项（真实模型本地推理，中英判定）
npm run test:unit           # 单元测试 15 项
npm run test:coverage:gate  # 覆盖率门禁（行 ≥90%，分支 ≥60%）
```

单元测试覆盖：多语言分类器（就绪/未就绪/加载失败/推理异常、pending 不缓存、
阈值调整后缓存重算、LRU 淘汰）、评论监听生命周期（空闲批处理、页面隐藏挂起与恢复、
启发式扫描、子域名站点匹配）、UI 标记/隐藏/面板交互、装配入口等。

集成自检：真实模型本地端到端推理（中文辱骂/嘲讽、英文辱骂判定为负面，
正面与中性文本不误判）+ 打包产物冒烟。

## CI / CD

- **CI**（`.github/workflows/ci.yml`）：push 到 main/master 或提 PR 时自动执行
  `npm ci` → 构建（含模型分片合并）→ 集成自检 → 单元测试 → 覆盖率门禁；
- **发布（手动）**：改完代码提升版本号（`package.json` 与 `extension/manifest.json` 同步）后执行：
  `npm run build` → `cd extension && zip -r ../smart-block-extension.zip .` →
  `git tag vX.Y.Z && git push origin vX.Y.Z` →
  `gh release create vX.Y.Z smart-block-extension.zip --title "SmartBlock vX.Y.Z" --generate-notes`。

## 已知限制

- 多语言情感模型体积约 130MB，首次加载（本地读入 + WASM 初始化）需要数秒；
- 情感模型判定的是「负面情感」而非「违规内容」，对隐喻式攻击、反讽可能漏判或误判；
- 站点选择器需随目标站点改版维护；未适配站点依赖启发式扫描，可能漏检；
- `step1_model_demo/verify.html` 与 `models/Xenova/mobilebert-uncased-mnli/` 为旧版
  （MobileBERT + n-gram 双引擎方案）的遗留文件，仅保留作历史参考，不再维护。

## License

MIT
