# 开屏启动优化（Stage-based Boot）现状

本文档描述 **当前已经落地** 的开屏启动优化实现：它解决什么问题、端到端链路如何工作、阶段语义与契约是什么、以及后续开发最容易误改的边界。

> 规划与设计背景见：`docs/StartupOptimizationPlan.md`（本文只写“现在怎么跑”）。

---

## 1. 范围与结论

当前开屏优化的核心落点是把启动从“一个巨大的串行 init”拆成 **可见可点（Shell）→ 核心可用（Core）→ 主应用可交互（Full / APP_READY）**，并同时降低首屏 JS/库解析负担。

已落地的关键点：

- **开屏覆盖完整启动**：`#preloader` 是带 logo 与真实阶段进度条的开屏，覆盖到 APP_READY 之后的延后扩展激活与上次聊天加载完成才淡出，用户进入时界面已完整。启动顺序与 `APP_READY` 语义不变，只是遮罩移除时机后移。
- **Host Ready 显式等待**：在首次 `/api/*` 访问前等待 `__TAURITAVERN_MAIN_READY__`，确保拦截器/路由已安装，且 Tauri 后端已进入可接收 `AppState` 命令的 readiness 状态。
- **启动并发读取**：设置与启动元数据并行读取、按顺序应用，并复用本次结果。
- **扩展启动分层**：扩展发现可提前后台启动；系统扩展仍在 Full 阶段完成，local/global third-party 扩展延后到 `APP_READY` 后串行激活，从启动关键路径移出。
- **lib.bundle 拆分为 core/optional**：`highlight.js` 通过 `lib.js` 的 async helper 按需加载；上游同步 `/lib.js` ABI 保留在 core bundle。
- **重任务后移**：`initTokenizers()`、`initScrapers()` 在 `APP_READY` 后、两次 paint 之后后台启动。

---

## 2. 端到端链路（从 index.html 到 APP_READY）

### 2.1 HTML 入口与预加载遮罩

- `src/index.html`
  - 开屏：`#preloader`（logo、两层缓慢漂移的色光、进度条、阶段文字），静态写在 HTML 中，首帧即可见、不依赖任何模块；样式在 `css/loader.css`。进度条是“揭示式”：滑动的窗口内反向平移填充层，青→金渐变固定在轨道上随进度显露，前沿带光点；阶段文字每次更换都淡入（`boot-splash.js` 换一个新元素以重启 CSS 动画）。不透明背景且只动画 transform/opacity，不做全屏 blur；`prefers-reduced-motion` 时停止装饰动画与位移，只保留淡出。
  - 阶段文字描述该段实际在做的事：读取设置与角色列表（48%）、应用设置与预设（60%，测量显示主要耗时在应用设置）、加载角色（70%）、启用内置扩展（80%）、即将就绪：加载扩展与上次聊天（88%，APP_READY 后的第三方扩展与上次聊天）。
  - 模块入口：`<script type="module" src="init.js"></script>`
  - 约束：不使用 modulepreload（移动端 WebView 上曾有缓存/预加载失败问题）。

### 2.2 Bootloader：分层 import + Android import 重试

- `src/init.js`
  - 原生/Studio 设置对外标记 `window.__TAURI_RUNNING__ = true`；HTTP browser/web 不写原生标记。各宿主计算 `globalThis.__TAURITAVERN_PERF_ENABLED__`
  - 等待[可选的原生开发资源桥就绪信号](../FrontendHostContract.md#22-就绪信号publicproject)，HTTP 生产入口不安装该桥
  - 依次加载模块；原生/Studio 保留 `importWithRetry()`，HTTP 的 Host Kernel 直接 import 并先等待真实 session/SSE ready（不重试有未知副作用的模块初始化）：
    1) `./lib.js`（静态依赖 `src/dist/lib.core.bundle.js`）
    2) `./tauri-main.js`（安装 Host Kernel：路由/拦截器/ABI）
    3) `./script.js`（SillyTavern 主前端）
  - 每个模块阶段完成后推进开屏进度（`src/boot-splash.js` 的 `setBootProgress`，零依赖，进度只增不减）。
  - 入口即开始获取语言数据（`i18n.js` 的 `loadLocaleData`，与模块 import 并行），到达后开屏显示本地化的“加载应用”文字；`script.js` 中 `initLocales()` 等待同一次获取，失败在那里进入启动失败面板。
  - 重试的目的仅是提高 Android WebView 首启 I/O 抖动时的模块加载确定性。任何早期模块或宿主就绪失败都显示共同的启动失败面板，移除开屏、停止初始化，只提供手动重载，不静默继续。

### 2.3 Host Kernel：把同源 /api 变成可路由端点

- `src/tauri/main/bootstrap.js`
  - 安装 `window.__TAURITAVERN__`（稳定 Host ABI）：invoke broker / 资源路径 helpers 等
  - Patch：
    - `fetch` 拦截（同源、命中路由表则走 `router.handle(...)`）
    - `jQuery.ajax` 拦截（同源、命中路由表则转发）
    - same-origin iframe/window 的补丁（保证扩展/脚本在 iframe 内也能命中路由/下载桥）
  - 设置 readiness：
    - `window.__TAURITAVERN_MAIN_READY__ = readyPromise`
  - Host Ready 后只加载不会传递导入主应用的模块。设置入口先注册同步/配对监听，事件呈现与设置 UI 共用一个 `APP_READY` Promise；请求参数面板本身依赖主应用，直接在 `APP_READY` 后导入。

### 2.4 前端启动编排：Shell → Core → Full（保持 APP_READY 语义）

- `src/script.js:firstLoadInit()`
  - **Shell 阶段**
    - `initLocales()` 先于任何可见界面：语言数据是静态资源，不依赖 Host 就绪；首帧界面与启动状态文案都已是用户语言
    - 各阶段通过 `setStage(stage, message, progress)` 推进开屏进度并更新阶段文字
    - 答复[安全模式](SafeMode.md)询问：询问是模态对话框，显示在开屏之上
    - 初始化纯前端 UI/DOM handler、基础 patch（不会做 `/api/*`）
  - **Core 阶段**
    - `await window.__TAURITAVERN_MAIN_READY__`：保证 Host 拦截器与 Rust backend readiness 就绪，失败直接传播
    - 显示安全模式的恢复结果，然后加载 `css/user.css`
    - `/csrf-token` + 并发启动 `/api/bootstrap` 与 `/api/settings/get`
    - `initSecrets()` + `primeSecretStateSnapshot(...)` + `readSecretState()`
    - 默认 slash commands、模型/设置等核心模块初始化
  - **Full 阶段**
    - 按设置、角色、群组、头像的顺序应用读取结果。
    - 扩展（如果启用）：
      - 后台：`startOfflineExtensionsDiscovery()`（可在 Core 阶段提前启动）
      - Full：`activateStartupSystemExtensions({ parallelism })` 只激活系统扩展，并在需要时提前完成 Extras auto-connect
    - 对外事件保持原语义：
      - `event_types.APP_INITIALIZED` → `event_types.APP_READY`
  - **Post-ready（后台）**
    - `initTokenizers()`、`initScrapers()`：在 `APP_READY` 后异步执行（避免阻塞首屏）。
    - 若存在启用中的 third-party 扩展：`activateDeferredThirdPartyExtensions({ parallelism: 1 })` 在首屏完成后后台激活，并在完成后 emit `EXTENSION_SETTINGS_LOADED`。

---

## 3. 阶段语义与全局信号（契约）

### 3.1 内部阶段（UI 体验）

- `Shell`：允许 UI 可见/可点；**不允许依赖扩展已激活**。
- `Core`：允许进行首次 `/api/*` 与核心数据加载；扩展仍可能未激活。
- `Full`：完成主应用可交互所需初始化与系统扩展激活；third-party 扩展可能仍在后台补全。

当前暴露的信号：

- `globalThis.__TAURITAVERN_STARTUP_STAGE__`：由 `firstLoadInit()` 写入（shell/core/full）
- `event_types.APP_READY`：作为“主应用可交互”的稳定语义；晚加载的扩展依赖其 auto-fire 行为完成 ready 钩子

### 3.2 Host 就绪（拦截器、路由与 BackendReadiness）

- `window.__TAURITAVERN_MAIN_READY__`：在 `src/tauri/main/bootstrap.js` 设置
- 主应用在 Core 阶段等待它一次，扩展发现与激活都在之后；第一方扩展通过 `window.__TAURITAVERN__.ready` 等待同一个 Promise。失败直接传播，见[就绪契约](../FrontendHostContract.md#22-就绪信号publicproject)。
- Host 初始化链会在任何需要 `AppState` 的首批工作前调用 `wait_for_backend_ready`，避免依赖 Tauri 的 “state not managed” 错误文本重试。

---

## 4. 设置与 bootstrap 元数据读取

`/api/settings/get` 独立读取设置；`/api/bootstrap` 提供角色、群组、头像和密钥状态等启动元数据。前端并发获取，再按既有顺序应用；本次启动复用读取结果，避免重复请求。

设置本体与 bootstrap 元数据都是启动必需数据；本分支继续由共同应用服务读取完整 bootstrap 快照，角色、群组、头像或密钥状态任一读取失败都返回带域上下文的错误并停止启动，不把失败伪装成空数组或默认状态。原生与 HTTP 使用同一错误规则，显示共同失败对话框且不发出 `APP_READY`。这是与可跳过的单个预设文件不同的边界：损坏或重名的预设沿共享内容仓库跳过并报告可见错误，不再阻止其余设置与预设加载；读取成功的启动快照仍按原顺序应用。

### 4.1 快速回复复用本次设置读取

`firstLoadInit()` 将已经解析的 `settingsSnapshot.quickReplyPresets` 交给 `primeQuickReplyPresetsSnapshot()`；仅保留这一 feature 的数组引用，不复制完整设置树，不新增全 settings 缓存、TTL 或宿主专用分支。缺少 `quickReplyPresets` 时交接空数组，仍表示本次读取已经完成。

快速回复仍由既有系统扩展激活流程调用 `init()`。`loadSets()` 先调用 `consumeQuickReplyPresetsSnapshot()`，取走数组时立即清空交接槽，再执行原有 QR v1 → v2 迁移和“两遍加载”（先注册全部集合，再恢复回复与 context links）。全局/聊天/角色配置、UI 与 `APP_READY` 自动执行的初始化顺序不变。

消费后的后续调用、或启动之后才首次激活的快速回复，会显式读取 fresh `/api/settings/get`；非成功 HTTP 状态和 JSON 解析失败直接拒绝激活，不 catch 后静默重取。启动 `finally` 会清空尚未消费的交接槽，所以 QR 被禁用、不可用、激活失败或启动提前退出都不会留下启动 snapshot。交接函数位于本来已被 QR 静态依赖的 `script.js`，主程序没有提前 import QR feature；没有新增 runtime module 或 import edge，既有 ESM/Rspack 打包依赖图不变。

行为覆盖见 [quick-reply-startup.test.mjs](../../tests/browser/quick-reply-startup.test.mjs)：实际 feature `init()` 验证启动不重复请求、空数组消费、消费/丢弃后 fresh 读取、迁移与前向 context links，以及 HTTP/解析/非法 snapshot 错误传播。

完整快照读取、域错误上下文和 DTO 组装集中在应用层 [bootstrap_metadata.rs](../../src-tauri/crates/tt-application/src/services/bootstrap_metadata.rs)；[原生命令](../../src-tauri/crates/tauritavern/src/presentation/commands/bootstrap_commands.rs) 与浏览器宿主只传入同一组服务并映射边界错误。

### 4.2 统一启动失败提示

启动失败只有两个出口：入口模块加载/宿主就绪失败，以及 `firstLoadInit()` 抛错。后端初始化失败（包括宿主设置或 iOS 策略无法读取）时，`__TAURITAVERN_MAIN_READY__` 被拒绝，走第二个出口；原生 setup 不会因用户数据在窗口出现前退出。两处共用随 `src/init.js` 预先加载的 `src/startup-error.js`：移除开屏，经启动对话框原语显示不可关闭的模态失败对话框（错误、阶段与调用栈，可复制、重新加载或进入[安全模式](SafeMode.md)）。失败展示不能依赖加载失败的模块（浏览器宿主经网络获取模块），所以复制与进入安全模式在点击时才载入 clipboard bridge 与 `safe-mode.js`，载入或执行失败都在对话框内明确显示。对话框在 Shadow DOM 中渲染，不受主题与自定义 CSS 影响。原始启动错误仍记录，主程序失败继续抛出。

---

## 5. 扩展加载（离线发现 + 激活批处理）现状

> 详细扩展兼容链路见：`docs/CurrentState/ThirdPartyExtensions.md`

当前策略要点：

- 发现：`startOfflineExtensionsDiscovery()` 等待 Host Ready 后调用 `/api/extensions/discover`，并加载各扩展 `manifest.json`。
- 系统扩展激活：`activateStartupSystemExtensions({ parallelism })`
  - 同 `loading_order` 的扩展分组；组内按 `parallelism` 分块 `Promise.all` 并在 chunk 间 `delay(0)` 主动让出事件循环。
  - Android 设备默认 `parallelism = 1`；其他默认 `parallelism = 2`（见 `src/script.js`）。
- third-party 激活：`activateDeferredThirdPartyExtensions({ parallelism: 1 })`
  - 仅处理 `local/global` 扩展，默认在 `APP_READY` 后执行，避免把大体量 third-party 模块求值放进启动关键路径。
- third-party 兼容（hljs）：
  - third-party 扩展激活前会 `await getHljs()`，确保 `window.hljs` 存在（`src/scripts/extensions.js`）。

---

## 6. lib.core / lib.optional（按需加载）现状

### 6.1 产物与入口

- Rspack 入口：`rspack.config.js`
  - `lib.core` → `src/lib-bundle-core.js` → `src/dist/lib.core.bundle.js`
  - `lib.optional` → `src/lib-bundle-optional.js` → `src/dist/lib.optional.bundle.js`

### 6.2 前端门面（lib.js）

- `src/lib.js`
  - 静态 import core bundle，并 re-export 上游常用库
  - 可选库按需加载：
    - `getHljs()`：动态 import optional bundle；并注册 `stscript` 语言（`src/scripts/slash-commands/stscript-hljs-language.js`）
  - `initLibraryShims()`：将少量库挂到 `window`（用于第三方扩展兼容）；其中 `window._ = lodash` 是正式 ABI，需先于 third-party 扩展模块求值完成

### 6.3 代码高亮（延迟执行）

- `src/scripts/tauri/perf/code-highlight-coordinator.js`
  - 通过 `IntersectionObserver` + `requestIdleCallback` 做“近视区”高亮
  - 内部通过 `getHljs()` 拉起可选 bundle（不进入 Shell/Core 静态依赖图）

---

## 7. Panel Runtime 的扩展 DOM “停车”与兼容白名单

Panel Runtime 会在 `APP_READY` 后安装，用于在抽屉关闭时把部分面板 DOM 子树 park 到 `DocumentFragment`，减少低端设备的 DOM/observer 压力。

已知兼容点：

- API 连接面板首次激活与主 API 切换共用 `handleMainApiChange`：自定义来源的协议选项（如 `custom_claude_messages`）先归一到表单的 `data-source="custom"`，再决定停放哪些字段；首次打开无需切换来源才能恢复字段。

- `src/tauri/main/adapters/panel-runtime/extensions-subtree-gates.js`
  - 当前对扩展设置容器启用“子树 gate + park/hydrate”
  - **白名单永远保持连接**：`regex_container`、`qr_container`
    - 目的：避免 SPresets 等脚本在抽屉关闭时找不到 `#saved_regex_scripts` 触发 `MutationObserver.observe(target not Node)`。
- `src/tauri/main/adapters/panel-runtime/top-settings-panel-parking.js`
  - 左栏 pinned 锚点分两类，判据不同：
    - `LEFT_NAV_REQUIRED_ANCHORS`（所有档位，正确性）：面板外代码读取的节点保持在线，包括 `onModelChange` 读取边界值的 `#range_block_openai`，以及助手读取支持来源的 `#openai_reasoning_effort_block`。
    - `LEFT_NAV_COMPAT_ANCHORS`（仅 `compat`，兼容让步）：`#openai_api-presets`、`#completion_prompt_manager`，让第三方脚本在抽屉关闭时仍能选中。
  - 世界书抽屉：`compat` 只 park 条目列表 `#world_popup_entries_list`（世界书 DOM 的主体），世界书下拉框、分页和编辑按钮保持在线；`aggressive` 仍 park 整个 `#wi-holder`。世界书模块持有列表节点，正常渲染与停放期间的更新使用同一个目标；重新打开只挂回原节点，不额外刷新。离屏更新仍有渲染计算，但停放期间的重型条目不连接 document，保留 DOM 裁剪收益；列表的分页后测量与条目定位跳过离屏节点。

---

## 8. 可观测性（perf + 状态）

- Perf 开关：`localStorage tt:perf = '1'` 或 URL `?ttPerf=1`
- 标记（部分）：
  - `src/init.js`：`tt:init:*`
  - `src/tauri/main/bootstrap.js`：`tt:tauri:*`
  - `src/script.js`：`tt:startup:shell/core/full` + `tt:startup:ready`
- 运行时提示：
  - 开屏的阶段文字与百分比即启动状态；`APP_READY` 之后的延后工作完成（失败也不阻塞）时 `finishBootSplash()` 淡出并移除开屏，记 `tt:startup:complete`。上游 `hideLoader()` 仍可在首启引导等场景提前移除开屏。
  - `src/startup-error.js`：启动失败对话框（见 §4.2）
  - `src/scripts/tauri/startup/startup-dialog.js`：启动对话框原语（Shadow DOM、只能经按钮离开），失败、安全模式询问与结果共用
  - `src/scripts/tauri/startup/safe-mode.js`：安全模式的询问、请求与结果，以及 `css/user.css` 的加载
- `pnpm run test:browser` 构建 vendor bundle 并运行 `tests/browser/*.test.mjs`。其中 `startup-order.test.mjs` 验证 Host-ready 模块先加载时主应用仍能正常初始化、早到的事件等待应用就绪后呈现，以及启动失败时对话框显示错误且错误继续上报。该测试组包含在 `pnpm test` 和 `pnpm run check` 中。

---

## 9. 明确支持 / 不支持边界

支持：

- 开屏覆盖整个启动并显示真实阶段进度，全部加载完成后进入完整主界面。
- `APP_READY` 表示主应用已可交互；late-loaded third-party 扩展依赖其 auto-fire 语义继续完成初始化。
- third-party 扩展资源同源加载，并提供 `window._`（lodash）与 `window.hljs` 兼容（见上）。

不保证（需要按需扩展白名单/契约）：

- 任何第三方脚本在 **扩展抽屉关闭** 时都能访问到其期望的“扩展设置 DOM”（Panel Runtime 可能 park 子树；目前只对白名单容器强保证）。
