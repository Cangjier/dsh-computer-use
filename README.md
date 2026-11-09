# dsh-computer-use

**看得见屏幕、点得到、打得进字，而且知道自己算得对不对。** 一个 DeepSeek Harness 插件：把屏幕、鼠标、键盘、屏幕文字、图像结构与图片匹配当成一等工具，让 agent 像人一样操作桌面应用。

```
DSH 决定做什么、点哪里、做没做对  →  computer_* 工具确定性地看与做
```

**插件只提供单步动作，流程与判断全部归 DSH。** 没有「填完这张表单」「登录」这类例程，因为把例程写进工具，就等于把用户真正要的判断写死了。

- 工具清单、能力全解、关键事实与已知限制：[docs/能力全解.md](docs/能力全解.md)
- **离线包**（无网机器上部署，依赖随包走，约 340 MB）：[docs/offline-deploy.md](docs/offline-deploy.md)
- **WinForms 测试靶机与端到端验收**：[components/winform-harness/](components/winform-harness/)（18/18 检查通过，见下）
- 拆分前的逐能力审计（每条结论带 `file:line`）：[docs/审计-自动化能力.md](docs/审计-自动化能力.md)
- 虚拟 HID 驱动：构建 / 安装 / 重启后验证清单：[docs/驱动方案-重启后恢复清单.md](docs/驱动方案-重启后恢复清单.md)

---

## 工具（10 个工具 / 43 个 action / 常驻 34.6 KB）

| 工具 | action | 做什么 |
| --- | --- | --- |
| `computer_guide` | `overview` `playbook` `rules` `tool` `action` | **按需的完整能力目录**：每个 action 的必填参数、返回值、代价、风险、陷阱、示例；规则与排查表；9 条端到端流程 |
| `computer_env` | `probe` `transports` `build` `verify_pointer` `dpi` `calibrate` | 屏幕尺寸、指针位置、前台窗口、三条输入通道；**DPI 空间报告**与**实测标定**（`dpi` 只读，`calibrate` 动指针并实测） |
| `computer_screen` | `screenshot` `cursor` `size` `structure` | 截图 / 读指针 / 读显示尺寸；**`structure` 把一张截图变成结构**：区域、文字、检测框、**你给的图片**四个通道一次跑完，每个都带图内坐标与可点击坐标、带 `nearbyText`（框里写了什么），并且三个通道各自可被 `needles` / `objects` / `appearance` 收窄 |
| `computer_window` | `windows` `find` `foreground` `focus` `calibrate` | 窗口枚举与查找、前台确认、置前、内容区偏移的测量与换算 |
| `computer_locate` | `read` `find` `click_text` `image` `click_image` | 屏幕文字连坐标一起读回；按文字定位；**按图片定位**（模板匹配）；两者都是**找到才点，找不到不点**；`context:true` 让命中带上框里的文字 |
| `computer_ocr_read` | `read` | 读**磁盘上的图片**（保存的截图、裁下来的块、别处来的图）：同一个识别器，每行连框返回，但坐标是**图片自己的像素**、**不动桌面**；`region` 先用本插件自己的 PNG 编解码器真裁一张图再识别，非 PNG 明确拒绝而不是整张读掉 |
| `computer_mouse` | `move` `click` `click_client` `scroll` `scroll_to` | 移动并**校验落点**、点击（可带窗口守卫）、客户区坐标点击、滚轮；**`scroll_to` 逐格滚动并逐格认字或找图**，命中即停、画面不再变化即判定到底，只返回坐标与证据、不点击 |
| `computer_keyboard` | `type` `key` | 输入文字、发送按键或和弦；给窗口句柄时先置前并确认前台 |
| `computer_tray` | `area` `icons` `menu` `invoke` `dismiss` | **通知区域**：找到托盘图标（含折叠在 `^` 里的）、右键、读出菜单、按名字点中一项；图标靠悬停读 tooltip 与打开菜单来认，不靠无障碍接口 |
| `computer_script` | `list` `read` `save` `run` `guide` | **脚本库**：把已经跑通的场景写成文件存下来，按名字再跑；脚本里能调到全部工具；`guide` 是写脚本的完整参考 |

工具面分两层：**常驻 schema 只放「选择所需」**，完整细节按需读 `computer_guide`。散文只有一个来源（`src/tools/registry.mjs`），schema 与 guide 都由它派生，不可能互相矛盾。

---

## 坐标：为什么同一个点有两个正确值

**这台机器上测出来的事实**，同一块屏幕、同一时刻：

| 抓取进程的 DPI 感知 | `GetSystemMetrics` | `GetCursorPos` | 截图尺寸 |
|---|---|---|---|
| unaware（默认） | 1408×715 | (870,410) | 1408×715 |
| per-monitor | 1760×894 | (1088,513) | 1760×894 |

两个都对，相差 1.25 倍，而**数字本身不会告诉你它在哪个空间里**。所以模块里有四个有名字的空间（`src/core/space.mjs`）：

| 空间 | 是什么 |
|---|---|
| `image` | PNG 的像素，从图片左上角起算。OCR、分区、检测都在这里出结果 |
| `physical` | 真实设备像素（本机 1760×894）。DPI 感知的进程才看得见 |
| `logical` | DPI 未感知进程看到的桌面（本机 1408×715） |
| `pointer` | **交给点击的坐标必须落在这个空间**。由 helper 的感知状态决定，只能问，不能猜 |

换算只有一条公式，也只做一次加法（`imageToPointer`）：

```
pointer = captured.origin + (image - image.origin) / scale
```

比例由**实测尺寸**推出（`physical.width / logical.width`），不是由 DPI 数字推——尺寸是像素真正的大小，它把显示器缩放、桌面虚拟化和 Windows 的取整全都包含了。

### 算不准的，就实测

`computer_env {action:"calibrate"}` 把整条链路一次量出来：把光标画在已知位置、截图、在图中找到它，用 5 个对应点解出映射。

- **为什么能测到**：`CopyFromScreen` 根本不画光标，所以本动作**自己画**一个参考标记在指针所在处（`desktop.ps1 -DrawCursor`），差值里出现的就一定是它。
- **为什么是 5 个点**：2 个点能定一条线，但两个 y 相同的角点**完全不含纵向信息**——早期版本正是这样在一个轴上得到零分母。四个角 + 中心：四个角解出两个方向的比例，中心是拟合没用到的第五个点，所以 `residualPx` 是一次检验而不是复述。
- **本机实测结果**：比例 1.00002 / 1.000009，偏移 (4.69, 10.01)，**残差 0.095 px**——这是光标精灵质心相对热点的固有偏移，不是误差。

同一个动作还能量**窗口截图自己的原点**（`capture:"window"`）。这一条是实测发现的：`GetWindowRect` 和 `CopyFromScreen` 对窗口在哪并不一致，把前者当截图原点会让每个坐标平移几十像素。

### 图片→点击的歧义，由靶机裁决

`computer_screen {action:"structure"}` 返回的每个元素同时带两种坐标：`box`/`center` 是图片像素，`pointer`/`boxPointer` 是点击坐标。刻意分开，是因为查一次瞄偏的 bug 必须同时看到两个数字；只给一个的话，就没法判断是哪一步移动了它。

---

## 脚本（`computer_script`）：把跑通的场景固化下来

插件不预置任何例程，这个工具也没有加：它加的是**一个库和一个执行器**。一段试了三次才对的流程——找窗口、点图标、等对话框、确认——写成一个普通 ES 模块存下来，之后按名字跑。

```jsonc
// 先试，不存
{ "action": "run", "source": "export default async ({ log }) => log(\"hi\")" }
// 存下来
{ "action": "save", "name": "save-my-work", "source": "…" }
// 再跑；参数从 args 进去
{ "action": "run", "name": "save-my-work", "args": { "window": "记事本" } }
{ "action": "list" }                                   // 库里有什么
{ "action": "read", "name": "save-my-work" }           // 看源码，不执行
{ "action": "guide" }                                  // 怎么写：文件形状、整套 API、限制、例子
```

**一个脚本就是一个 `.mjs` 文件**：`meta`（可选，给 `list` 用）+ `export default async function (api)`。它要做的一切都从那个参数进来，没有全局变量：

```js
export default async function ({ call, locate, window, log, args }) {
  const found = await window.find({ title: args.window })
  if (found.window === null) throw new Error("找不到窗口 " + args.window)

  const hit = await locate.click_image({ template: args.template, handle: found.window.handle, context: true })
  if (!hit.clicked) throw new Error(hit.reason)

  log("点了 " + hit.target.x + "," + hit.target.y + "，框里的字：" + JSON.stringify(hit.target.nearbyText.map((t) => t.text)))
  const after = await call("computer_window", { action: "foreground" })   // 原始写法也照样能用
  return { at: hit.target, front: after.title, score: hit.target.score }
}
```

**"所有能力都暴露给脚本" 不是承诺，是构造出来的**：脚本拿到的 `call()` 就是模型用的那个分发器，命名空间（`screen` / `window` / `locate` / `mouse` / `keyboard` / `tray` / `env`）由**实时工具定义**生成——没有第二份清单可以漂移，新加一个 action，脚本当天就能调。有一条测试专门守着这件事：把工具面的每个 action 与脚本面的每个方法逐一比对。

**本机实跑**（靶机窗口，脚本 1020 B，存进 `~/.dsh-plugins/computer-use/scripts/`）：

```
save → 新建，meta 被解析出来
list → 1 条，description 来自 meta，stale:false
read → 1020 B 源码
run  → ok:true，3 步：computer_window.find 487ms → computer_locate.click_image 8152ms → computer_mouse.click 3956ms
       logs: ["clicked at 176,392 score 1.000"]，returned 里带着 owner/front/words/score
靶机自己的日志：click control=HarnessForm screen=176,392 windowHandle=6291870
```

### 规则（都写在 `computer_script {action:"guide"}` 里，那是权威）

- **一次调用一个动作**。脚本只是把真实步骤排了序，没有比工具更快的通道，没有批处理，没有隐藏重试。
- **读返回值**。每个动作都会说它观察到了什么：指针落在哪、哪个窗口在前台、匹配拿了多少分。只看 `ok` 的脚本无法有意义地失败。
- **不满足前提就抛**。抛出的调用会终止脚本，记录里保留"走到第几步"，失败的调用就是 `steps` 的最后一条。
- **限制是执行的**：默认 300 s 与 200 步，每次调用都检查，可按次覆盖。**它是协作式的**——只用 API 的脚本会在下一个边界被停住，自己写死循环的脚本谁也停不了。
- **脚本不能调 `computer_script`**：脚本再跑脚本会花掉别人的步数与时限。
- **没有沙箱**，也不假装有：脚本在插件进程里、以它的权限运行，能读文件、能起进程、能连网。库目录是命名规则，不是安全边界——跑之前先 `read`。
- **`list` 不执行任何东西**（说明来自索引），**`read` 返回源码也不执行**；只有 `import` 会执行模块顶层，所以顶层只放 `meta` 和一个函数。
- **改过的脚本会重新加载**：运行时按文件时间戳做缓存键，修完 bug 再跑跑的是修完的代码。

库默认在 `~/.dsh-plugins/computer-use/scripts`（随插件升级、换工作目录都不丢），`config.scripts.dir` 或每次调用的 `dir` 可以改到项目旁边。

### 实例：`quit-dsh` —— 从托盘退出 DSH，实测 2.5 s

要求是「右键托盘 DSH 图标 → 退出 → 在确认框再点退出，3 秒内完成」，后来又加了两条：**匹配不到就一个一个去右键看哪一个像**，以及**笨办法成功后把图标截图存下来，下次直接走匹配**。这三件事现在都在 `core.quit.quitApplicationViaTray` 里（脚本只是它的前端，dsh-controller 也直接跑这个脚本——一份实现，两个调用者）。

**两条路，互为因果。**

- **匹配这条路**（首选）：点开折叠区 → 截一块托盘区域（物理像素）→ 用模板图做 ZNCC 匹配。实测分数 **1.000**，低于 0.9 就当没匹配到。匹配到才右键、才点菜单项、才点确认框——**匹配既是定位，也是闸门：没匹配到的像素一个都不点**。
- **笨办法**（匹配不到时）：逐个悬停、右键托盘图标，靠 tooltip 与菜单文字认出「DeepSeek Harness」。这是唯一在**没有任何先验知识**时能用的路，实测 **52–96 秒**。
- **学会它**：笨办法成功后，把指针挪开图标（等 350 ms 让悬停高亮褪掉）→ 拍照 → 裁下图标当模板并**自检**（模板必须能在它来自的那张图里找到自己，分数 ≥0.95，否则不写档案）→ 连同量到的几何一起写进 `~/.dsh-plugins/computer-use/tray/`。下次直接走匹配。

本机实测的那一轮完整证据：

```
== 笨办法（第一次，96 s）==
    73442 ms  笨办法找到了图标  DeepSeek Harness at 1425,799 by menu
    79877 ms  measured the menu row  131,-38
    81690 ms  measured the physical/logical scale  1.5004
    82178 ms  parked the pointer away from the icon  1388,864 physical
    83157 ms  cut the icon out as the new template  31x25, 自检 1.000
    83158 ms  wrote the profile the next run will use
== 下一次（图片匹配，实测约 2.5 s 走完退出）==
      149 ms  opened the notification flyout
     1172 ms  captured the tray region  204x264 at 1286,600
     1187 ms  icon matched  physical 1425,799 score 1.000     ← source: learned
     1358 ms  right-clicked the icon
     1951 ms  chose "退出"  1556,761
             （+400 ms 等确认框 +150 ms 点确认 ≈ 2.5 s 真的退出）
```

**为什么必须先挪开指针再拍照**——这是实测撞出来的：第一次学到的模板是在托盘工具刚悬停过图标时裁的，于是那张图是「被高亮着的图标」，下一次匹配**失败**了（分数上不去，而折叠区明明打开着、图标就在那儿）。删掉那份学习结果、加上「挪开指针 → 等 → 拍照 → 自检」之后，同一件事变成 1.000。

**测出来的三条约束**（都写进了代码注释）：

1. **它走 `core.automation`，也就是设备通道。** 工具动作每次点击要 4–6 个 PowerShell 进程（本机忙时约 1 s 一个），四次动作加一次截图必然超过 3 秒；虚拟 HID 设备每次 65–180 ms，是它的十分之一。代价写在脚本顶部：**没有到位校验、没有前台校验、没有归属校验**——图标匹配就是那道闸门。
2. **托盘只在 per-monitor 感知的截图里才看得见。** 未感知（unaware）进程的截图里任务栏那块是白的（实测）；而虚拟指针落在 unaware（逻辑）空间，两者相差 1.5 倍，算点击点时才做除法。`computer_env {action:"dpi"}` 给得出这两个尺寸。
3. **`dryRun` 会核实自己真的取消了。** 演练走完整条路、拍下确认框，然后按 Escape——但光「报告取消」不算数：它会再截一次同一区域做差，区域内容变了才算取消成功（实测平均差 11–12/255），否则如实报「没能确认确认框已经取消」。理由是那个模态框的默认按钮**正是**「退出」，留一个在屏幕上比不演练更糟。

```jsonc
// 演练：打开确认框、拍证据、按 Escape 取消。不会退出任何东西。
{ "action": "run", "name": "quit-dsh", "args": { "dryRun": true } }
// 慢的那条也演练一遍，顺便让它学一次模板：
{ "action": "run", "name": "quit-dsh", "args": { "dryRun": true, "fast": false } }
// 真跑：最后一次点击之后 DSH 就没了，脚本自己也随之消失，所以不会有返回值。
{ "action": "run", "name": "quit-dsh" }
```

**要诚实说清楚的几件事**：

- **内置的那份几何是这台机器量出来的**（1760×894 / 150%、任务栏在底部）。换了缩放或任务栏位置，先失败的是匹配，而失败会触发笨办法——它会重新量一遍并覆盖档案。所以「配置过期」在这里是**自愈**的，代价是那一次慢。
- **失败模式是「什么都没发生」**，不是点错东西：菜单若比 450 ms 更慢才出现，那次菜单项点击落在窗口上，确认框不出现，最后一下也就点空了。真跑前想确认就用 `dryRun`。
- 这个脚本**不走 `call()`**，所以 `steps` 是空的（步数账只记工具调用）；它的 `logs` 里是逐条时间线。
- 真跑会**结束当前这条对话**：脚本在 DSH 进程内运行，进程没了，返回值也没了。

---

## 图像结构化（`computer_screen {action:"structure"}`）

四种证据，**可靠性不同，所以不混成一个**：

| 来源 | 怎么来的 | 可靠在哪 | 不可靠在哪 |
|---|---|---|---|
| `text` | 共享 OCR 引擎（`~/.dsh-plugins/ocr`，PP-OCRv4） | **主要通道**：本机屏幕上 `完全权限` 读到 0.994、`开始演示` 0.9996 | 极小字与旋转文字 |
| `region` | 区域生长 + 最大内接矩形（`src/core/vision.mjs`，无模型、无依赖） | 平坦面板、工具条、留白 | **文字**：光底上的字常常和背景连成一块，见下 |
| `object` | 共享 YOLOv8n（`~/.dsh-plugins/models/yolo`，本机已装 12.5 MB） | 人、笔记本、手机、显示器等 COCO 物体 | 边缘松；**没有 button 这一类**，因此它本身从不是点击的理由 |
| `image` | **你自己给的模板图**（`templates` 参数，`src/core/match.mjs`） | 形状确定、无文字的控件：工具栏图标、logo、自绘控件 | 缩放/主题/状态一变分数就掉；纯色模板没有可匹配的形状 |

四者是**并列的元素**、用 `region` 字段互相链接，而不是合并成一个框。合并会让一个矩形带着两种来源、而调用方分不出边界是谁定的。

**每个元素还带 `nearbyText`**：这个矩形里写了什么字。它来自**本次读到的全部文字**，而不是过滤后剩下的那些——过滤只决定哪些元素返回，不决定还知道什么。这张牌是给"分数在模糊带里"的时刻用的：0.87 分的命中，如果框里正好写着「保存」，那是另一回事。它只报告，不投票。

### 查询侧：一次调用问一个问题，而不是列一屏

```jsonc
{ "action": "structure", "handle": 123456,
  "templates": ["tmp/icons/save.png"],   // 图片通道：找这些图
  "needles": ["保存", "Save"],            // OCR 通道：只留包含这些词的行
  "objects": ["person", "laptop"],        // YOLO 通道：只留这些 COCO 类
  "appearance": ["flat", "dark"] }        // 分区通道：只留这些外观类
```

三个过滤器各自在通道汇总里报「读到多少 / 留下多少」（`text.lineCount` vs `text.kept`、`detection.detected` vs `kept`、`segmentation.total` vs `kept`），并且**过滤没命中时会明说**——「读到 29 行，没有一行包含 X」和「屏幕上没有文字」是两个完全不同的事实，一个空列表分不出来，注释分得出来。

代价写在明处：**过滤让答案变小，不让调用变便宜**。工作在做过滤之前就做完了。

### 区域生长：为什么不是「按颜色分块」

最直觉的做法——量化颜色、再取每种颜色的连通域——在真实截图上不成立，两种失败都在本机实测过：

- 步长粗：整个窗口塌成一个「接近白色」的连通块，而它的最大内接矩形把字全吞掉；
- 步长细：每条抗锯齿带都成了独立区域，四个字的标签回来 15 个矩形。

改用**局部**判据：一个像素只要和**它生长出来的那个邻居**相差不超过 `LOCAL_DELTA`（8/255）就并入。抗锯齿是台阶，一步一个小跳跃，走过去了；真实的边是断崖，走不过去。于是窗口客户区成为**一整块**区域、上面的字与控件被「抠」成其它区域——不需要任何背景扣除。

代价要写清楚：**光底上的深色小字，其核心常常和背景连成一块**（抗锯齿的台阶把两者接上了），所以区域的字位不如 OCR 的文字位可靠。这就是上表把 OCR 标成主通道的原因，也是 `regionIslands` 存在的理由——它报告一个区域的矩形**漏掉了多少像素**，即「这块区域上面还压着多少东西」。

### OCR：共享目录，两级回退

| | 共享引擎（默认） | Windows 自带（回退） |
|---|---|---|
| 在哪 | `~/.dsh-plugins/ocr/rapidocr-json`（`dsh-ocr` 装，44 MB，本插件不下载不分发；插件目录里自带的 `<插件>/ocr` 优先，见下节「共享依赖」） | `Windows.Media.Ocr`，零安装 |
| 速度 | 首次 0.9 s（载模型），后续 **0.36 s**（常驻子进程） | 约 0.2 s |
| 质量 | 本机屏幕上 43 行、中文 0.99+ | `TypeScript` 读成 `TvoeScriDt` |

引擎是**常驻子进程**（一行 JSON 进、一行 JSON 出），空闲 60 秒回收；它只被调用、不被安装。回退发生时结果里带 `fault`，因为用较弱的读数去点是有后果的，而只有调用方能决定这个后果要不要紧。

---

## 图片匹配（`computer_locate {action:"image"|"click_image"}`、`structure` 的 `templates`）

文字的通道在**没有文字**的地方就没有了：工具栏图标、自绘控件、logo、画布上的图形。这条通道是给它们的：给一张图片，拿回它在屏幕上的位置，或者直接点它。

```jsonc
// 看：模板图在屏幕的哪里（不点）
{ "action": "image", "template": "tmp/icons/save.png", "handle": 132456 }
// 点：找到才点，找不到不点
{ "action": "click_image", "template": "tmp/icons/save.png", "handle": 132456 }
// 或者：让结构里多一类元素——你自己给的图分别落在哪
{ "action": "structure", "templates": ["tmp/icons/save.png", { "path": "logo.png", "scale": "auto" }] }
```

三者共用 `src/core/match.mjs`，量的也是同一件事。三个数字值得说清楚：

- **分数**是去均值的归一化互相关（ZNCC，0..1）：1.0 = 去掉亮度与对比度后逐像素一致。
- **去均值意味着什么**：亮度、对比度、以及**向某个颜色混合的 hover 高亮**都是仿射变化，ZNCC 对它们完全不变。本机实测：给图标叠一层 50% 的着色，分数仍是 **1.0000**；被盖住右半边则掉到 0.49。
- **模板的透明像素不参与匹配**（alpha 阈值 32），所以带 alpha 的图标只在图标本身上比，不会连它背后那块任意背景一起比。

阈值 0.85 是**量出来的**，不是拍的。本机 1408×715 真实截图上：

| 情形 | 分数 |
|---|---|
| 同一张截图里裁出来的模板，回到原位 | **1.0000**（差值 0.0） |
| 把整幅内容缩放 125% / 80% 再搜回来 | 0.86 ~ 0.88 |
| 叠一层 50% 着色（hover/选中） | 1.0000 |
| 右半边被别的东西盖住 | 0.49 |
| 无关的 28×28 界面图块 | 绝大多数 < 0.7，见过的最坏巧合 **0.80** |

所以 0.85 卡在「巧合」与「缩放」之间，并且**即使没到阈值也把 `best` 一起返回**——「最好只有 0.78」才是可用于判断的信息，「没找到」不是。分数在 0.6~0.85 之间说明形状在、渲染不同（缩放、主题、状态），`imageScale:"auto"` 是对策；0.5 上下说明它不在这张图上，把 `minScore` 调到 0.7 去逼一个命中，就是点错东西的做法。

**为什么快**：搜索图与模板同时减半到模板只剩几个像素，在那一层扫全部位置，取峰值后逐级细化回原分辨率。本机全屏 + 32×32 模板：**52 ms、60 712 个位置**；六个尺度（`imageScale:"auto"`）369 ms。粗搜候选是**分批**细化的：第一批就命中就停，不命中就继续往下找——一次真实漏检正是被这条救回来的（重复的列表行占满了前 24 个候选，真正的图标排在后面）。

**纯色模板会被拒绝**（`template-flat`）而不是给一个假分数：透明像素之外全是同一个色调时，相关系数没有意义。平坦色块是区域分区的活，不是匹配的活。

**本机端到端实跑**（靶机窗口，同一个按钮）：

```
computer_locate {action:"find",      needle:"开始演示"} → 屏幕 (207,391)   文字通道
computer_locate {action:"image",     template:btn.png}  → 屏幕 (207,391)   图片通道
computer_locate {action:"click_image", template:btn.png} → clicked true, at (207,391)
```

两条独立通道对同一个按钮给出**同一个屏幕坐标**，且点击走的是同一条带守卫的路径（先置前校验前台、再校验落点归属、最后确认指针到位）。`marked` 那张图会把命中框画在截图上（第一名红色），分数不合预期时先看它。

**分数在模糊带里怎么办：`context:true`。** 同一张截图上再读一次文字，把每个命中框里的字挂到 `nearbyText` 上——本机实测（模板是靶机上「开始演示」按钮的面，128×52）：

```
computer_locate {action:"image", template:btn.png, handle, context:true}
→ score 1.0，nearbyText [{ text:"开始演示", overlap:0.902 }]，engine rapidocr
```

代价说清楚：匹配本身约 150 ms，`context:true` 再加一次 OCR（引擎已常驻时约 0.2–0.4 s，冷启动约 1.8 s）。`structure` 不需要这个开关——它本来就把四个通道都跑了，所以每个元素都带 `nearbyText`。

---

## 托盘（`computer_tray`）：只有鼠标、键盘、OCR 与像素

托盘图标是这个插件里唯一**没有文本、没有窗口、也没有可查询身份**的东西：它画在通知区域里，UIA 在这台机器上对通知区域报 **0 个子元素**，而图标本身在折叠区里时连窗口都不存在。所以它是被**找**出来的：截图 → 连通块 → 悬停读 tooltip → 没有 tooltip 就右键读菜单。

**这台机器上实测（2026-10-05，物理 2560×1600 / 缩放 200%）**：

| 事实 | 值 |
|---|---|
| 任务栏 `Shell_TrayWnd` | (0,1520,2560×80)，未自动隐藏 |
| 通知区域 `TrayNotifyWnd` | (2048,1520,512×80)；子窗口里唯一一个 `Button` 就是 `^` |
| 固定的图标 `ToolbarWindow32` | 0×0 —— 一个都没固定，全部图标在折叠区 |
| 折叠区 `NotifyIconOverflowWindow` | 展开后 (2004,1384,**136×136**)，4 个图标、2×2 网格、每格 68 px |
| DeepSeek Harness 图标 | 右下格，中心 (2105,1487) |
| 右键菜单 | `打开 DeepSeek Harness` / `退出 DeepSeek Harness` |

三个只有实测才会发现的事实，也正是实现里的三条硬约束：

1. **一半图标没有 tooltip。** 四个里只有「Windows 安全中心」和「电脑管家」有；**DSH 自己的图标没有 tooltip**，所以「靠 tooltip 认图标」这条设计根本找不到它。菜单文字才是它的名字——搜索因此同时匹配 tooltip 与菜单文本。
2. **菜单不是 Win32 菜单。** DSH 的托盘菜单是 Electron 自己画的，落在 `Chrome_WidgetWin_1` (2056,1268,446×290) 里，**类名永远不是 `#32768`**。所以「点开菜单前后 diff 出那块新出现的像素」不是锦上添花，而是唯一的通道；`#32768` 只作为经典 Win32 托盘菜单的旁证。
3. **折叠区是 light-dismiss 的。** 悬停别处、以及读菜单后按的那一下 Escape，都会把它关掉。于是：判据必须在**上一步之后**重读（曾经因此把宿主自己的窗口当成托盘，找到了一个麦克风按钮和一个 `听写` 提示），读菜单前也要确保它还开着。

还有两个坑各修了一次：**上一个图标的 tooltip 还挂在屏幕上**时取的基线，会得到「两个 tooltip 相减」的残骸（`E 6`）；**验证菜单关没关**如果比整块探针区域，会把「选中菜单项导致应用重绘」算进去，于是把已经关掉的菜单报成还开着（0.376 → 收敛到菜单自己那块框后是 0.141）。

端到端（对着 DSH 自己的图标，实跑）：

```
computer_tray {action:"icons", name:"DeepSeek"}   → 4 个候选，3 个 hover，2 个菜单，命中 (2105,1487)
computer_tray {action:"menu",  name:"DeepSeek"}   → boxSource "diff"，2 项，点击点 (2279,1347)/(2279,1437)
computer_tray {action:"invoke", name:"DeepSeek", item:"打开 DeepSeek Harness"}
  → clicked true, at (2279,1347), menuClosed true (menuDifference 0.141)
computer_tray {action:"invoke", name:"DeepSeek", item:"关机"}
  → clicked false: 「菜单里没有匹配 "关机" 的项，因此没有点击」，候选两项原样返回
```

代价说清楚：`icons` 每悬停一个图标约 1 s、每读一个菜单 2–3 s，另外每个悬停还要多拍一张「指针离开之后」的确认图（tooltip 会在指针离开时消失，应用自己在刷新的内容不会）。八个候选、走完可见区与折叠区两条通道，实测 **75–110 s**；`scope:"overflow"`（已知图标是隐藏的）、`names:"tooltip"` 与 `hover:false` 是让它变便宜的开关。`invoke` 点的是**别的应用的菜单项**，那就是那个应用自己的命令，其中有些会退出它。

**几何每次都重新读，这一点不是装饰。** 本次开发过程中这台机器的显示分辨率自己变过（2560×1600 ↔ 1024×768，任务栏随之在 `(0,1520)` 与 `(0,708)` 之间跳），而工具照常工作——因为它没有任何一处缓存坐标，判据与目标都来自当次调用读到的 shell 状态与当次截图。同一个原因也让「在上一步之前读到的状态」不能拿到下一步用：折叠区是 light-dismiss 的，判据必须在它可能被关掉之后重读。

---

## WinForms 测试靶机与端到端验收

自动化测试有个绕不开的问题：**点击永远「成功」**。所以唯一的诚实做法是让**目标**说出它收到了什么。

`components/winform-harness/` 是一个 C# WinForms 靶机（一个 `csc` 调用就能编译，不需要 csproj、不需要还原）：

- 每个控件登记在自己的**客户区矩形**里，并把它换算到屏幕（`PointToScreen`，走父链，因为 `Control.Location` 是**父相对**的——这一条让第一版把横幅里的按钮登记到了 900 像素之外）；
- 每个鼠标事件记下三种坐标（控件内 / 窗体客户区 / 屏幕）与它是否落在本控件矩形内，逐条 flush 到 `events.jsonl`；
- 窗口移动/缩放时重写 `state.json`（否则调用方会拿过期的真值去比，然后得出「坐标换算坏了」的结论——也真的发生过一次）；
- 自绘画布上画了一个**十字准星 (100,60)**，因为自绘控件是消息式自动化完全够不到的东西，只能真点。

验收（`components/winform-harness/verify-click-loop.mjs`，对着真实靶机跑）：

```
$ powershell -File components/winform-harness/run-harness.ps1 -RunDir tmp/harness/run
$ node components/winform-harness/verify-click-loop.mjs tmp/harness/run
```

```
1. focus and structure the window
  ✓ structure found elements  {"elements":36,"counts":{"text":26,"region":10}}
  ✓ structure reports a coordinate space  {"source":"arithmetic","scale":1}
  ✓ image origin matches the window frame  {"imageOrigin":[40,20],"windowRect":{"x":40,"y":20,"width":1193,"height":616},"scale":[1,1]}
2. click the element that says 开始演示, using the coordinate the structure reported
  ✓ the label 开始演示 was read off the picture  {"text":"开始演示","score":0.9801}
  ✓ the label the picture found sits on the button face the pixels show  {"labelCenter":[167,371],"faceInImage":{"x":72,"y":346,"width":128,"height":52},"faceOnScreen":[112,366]}
  ✓ the pointer reached the coordinate the picture produced  {"aimed":[207,391],"pointer":[207,391]}
  ✓ the click reached the harness window and no other
3. click the canvas crosshair, at a coordinate computed from the window geometry
  ✓ a click aimed by window geometry landed inside the canvas  {"aimed":{"x":552,"y":485},"arrivedClient":[504,434],"expectedClient":{"x":504,"y":434}}
  ✓ the aim error is within one pixel on both axes  {"dx":0,"dy":0}
4. the picture and the window geometry agree about the same control
  ✓ the canvas received the geometry-derived click  {"count":1}
  ✓ the picture produced elements inside the canvas, and placed them inside it
5. click the same button by its picture, instead of by its text
  ✓ the picture was found in a fresh capture  {"matches":1,"best":1,"fault":null}
  ✓ the picture match is the button face the pixels show  {"matchInImage":{"x":72,"y":346,"width":128,"height":52},"faceInImage":{"x":72,"y":346,"width":128,"height":52}}
  ✓ an exact crop of the capture scores an exact match  {"score":1,"difference":0}
  ✓ the match carries both coordinate spaces  {"image":[72,346],"screen":[112,366],"centre":[176,392]}
  ✓ click_image clicked the match, and only added one click  {"clicked":true,"clicks":"2 → 3"}
  ✓ the click arrived at the screen coordinate the picture produced  {"aimed":[176,392],"arrived":[176,392],"windowHandle":6029726}
  ✓ the picture match is annotated with the text drawn on it  {"nearbyText":["开始演示@0.902"],"engine":"rapidocr","lineCount":26}

PASS — 18/18 checks passed
```

第 3 项是最强的一条：坐标由**窗口几何**独立算出（客户区原点 + 画布内 (100,60)），点到的是自绘的十字准星，而**落点误差 0 px**。

第 5 项是图片通道的验收，它的独立性来自第 2 项那个**从像素量出来的按钮面**：模板就是那一块按钮面裁出来的，匹配回来的框与它逐像素相等（128×52 @ 72,346，分数 1.000、差值 0.0），点击由靶机自己的日志确认落在同一个屏幕坐标上。注意靶机自报的按钮客户区是 `24,190`，与像素量的 `72,346` 差着 45~130 px——这条差异是靶机自己的已知问题（见下），所以判据用的是像素，不是它自报的矩形。

### 靶机自己踩到的坑（保留在注释里）

- `Control.Location` 是父相对的，不是窗体相对的；
- `AutoScaleMode` 会在 120 DPI 下把整个布局放大 1.25 倍——对应用是好事，对**量具**是致命的，所以设为 `None`；
- `state.json` 必须随窗口移动重写；
- `MouseClick` 才有坐标（`Click` 只有 `EventArgs`）；
- 截图对比必须用**同一窗口的整窗截图**：早期把一张区域细节图当整窗图去比，读出「按钮偏了 60 px」的错误结论。

---

## 三条必须知道的规则

**1. 这是真实输入。** 指针真的会移动，键盘真的会打字，被置前的窗口会抢走用户的焦点。没有 dry-run，没有撤销。

**2. 注入输入会静默失败。** 设备可以接受报告而系统不理会；点击永远「成功」。所以：

- `click` 先移动、读回指针位置，**确认到位（≤3px）才按下**；
- 带句柄的点击会先置前并核对前台窗口，再核对落点归属窗口，**不属于目标就不点**；
- `click_text` 找不到目标时**什么都不做**，不退而求其次点最近处。

**3. 只有 `click` 自带到达校验。** `type` / `key` 只报「哪条通道真的执行了」。文字是否落进字段，要用 `computer_locate {action:"read"}` 读回来确认。

## 两套坐标

- **屏幕坐标**：桌面像素。截图、`computer_locate`、`click` 用的是它（更准确地说，是上表里的 `pointer` 空间）。
- **客户区坐标**：从窗口内容区左上角起算，在标题栏与浏览器 chrome 之下。窗口自己给的坐标（`getBoundingClientRect`、无障碍 API）是它。

**内容区偏移不是常量**：实测窗口在 (0,0) 时偏移 (11,80)，同一个窗口在 (24,24) 时偏移 (35,104)。把客户区坐标当屏幕坐标用，或按固定 chrome 高度去推，点下去照样「成功」，只是落到了别的东西上。用 `computer_window {action:"calibrate"}` 测。

## 三条输入通道

| 通道 | 是什么 | 什么时候能用 |
| --- | --- | --- |
| `virtualmouse` / `virtualkbd` | 本插件自带驱动创建的**真实 HID 设备** | 需要本地构建客户端 + 安装驱动 + **重启**；绝对定位实测误差 ≤1px。驱动已装好、只是客户端不见了时，重建客户端即可：**不需要 WDK，不需要重装驱动，不需要重启** —— 见下方「客户端是构建产物」 |
| `sendinput` | Win32 SendInput | 永远可用，无需安装；也是被加固的目标可能忽略的那一条 |

顺序是 `sendinput → virtualmouse`（指针）与 `sendinput → virtualkbd`（键盘）：**驱动设备是最后的选择，不是第一选择**。它是更好的通道（下面 HID 层的任何东西都分不出它和真硬件），但也是最贵的一条 —— 要编译客户端、装内核驱动、保持测试签名、还要重启；SendInput 只是 Windows 的一部分，什么都不用装。所以设备在需要时才用，也就是调用方显式指定 `transport: "virtualmouse"` / `"virtualkbd"` 时。因为 SendInput 不会响亮地失败，显式指定是它唯一被走到的途径。

> **Interception 过滤驱动已于 2026-10-04 移除**：它需要单独安装与重启，键盘路径接受按键但零到达（原因未查明），且不支持滚轮——这三件事虚拟 HID 设备都做得更好，而它在输入栈里的位置又和虚拟 HID 设备重合。插件不再提供任何 Interception 脚本，`driver` 也不再是一个合法的 `transport` 值。

**中文只有 `sendinput` 打得出去**：虚拟 HID 客户端的 `type` 是 ASCII 键表，遇到无法映射的字符会明确失败，于是自动回退到 SendInput。

可用性 ≢ 能工作：`computer_env {action:"probe"}` 报的「可用」只代表设备能打开、驱动有应答。要证明输入真的到达，用 `computer_env {action:"verify_pointer"}` —— 它会移动真实指针约屏宽 6% 再复位，并把结论缓存到进程结束。

### 客户端是构建产物，驱动不是 —— 两者会分开丢失

| | 在哪 | 谁删得掉 |
|---|---|---|
| 驱动 `vhfhid.sys` | 驱动仓库（DriverStore）+ `System32\drivers`，随开机进入输入栈 | 只有卸载驱动才会动它 |
| 客户端 `out\vhfctl.exe` | `components/vhfkey/out`，被 `.gitignore` 排除 | **任何**工作区清理（`git clean -xdf`、重新克隆）都会删掉 |

于是会出现一个很容易误诊的状态：**驱动装好并在运行，两个设备通道却都报不可用** —— 因为提交报告的客户端没了。这不是「驱动用不了」，而是「驱动没人调用」。

`computer_env {action:"transports"}` 会区分这两种情况；`computer_env {action:"build"}` 让 DSH 自己触发编译（先做环境自检，缺什么作为 `gaps` 返回，且在编译任何东西之前就退出）。

---

## 共享依赖：插件目录优先，共享目录保底

ffmpeg、OCR 引擎、YOLO 模型、ONNX 运行时都是**全族共用**的静态依赖。它们原本只有一个位置
（`~/.dsh-plugins`，更早是 `<插件>/vendor`），于是「把插件拷到另一台机器」这件事本身不成立：文件
在，路径不在。现在 `src/core/home.mjs` 把它当成一条**搜索路径**：插件目录优先，共享目录是保底。

| 顺序 | 根 | 是什么 |
|---|---|---|
| 1 | `<插件>/` | 插件自己带的：`models/`、`ffmpeg/`、`ocr/`、`lib/` |
| 2 | `<插件>/vendor/` | 同一件事放在 `vendor/` 下——共享目录出现之前，全族就是这么放的 |
| 3 | 共享目录：`DSH_PLUGIN_HOME`，否则 `~/.dsh-plugins/` | **保底**：插件目录里找不到才用它 |

两条规则：

- **插件目录里有的，就一定用插件目录里的。** 拷贝走的插件因此是自洽的；而 `~/.dsh-plugins` 里那份
  照旧服务那些什么都没带的安装——两边都不需要改配置。
- **`DSH_PLUGIN_HOME` 只挪动保底那一层，不越过插件目录。** 想强制换成别的一份，就把插件目录里的同名
  目录删掉或改名——「插件目录优先」本身就是这条设计。
- **导出的 `SHARED_*` 常量永远指共享目录**，而「这一次用了哪一份」是**每次调用现查**的。理由很具体：
  OCR 引擎可以在进程运行中被安装（`text_setup {action:"install"}`），导入时就定死的路径会在最需要它
  的那一刻过期。

问「现在用的是哪一份」：

```
computer_env {action:"probe"}    # shared.roots 是完整搜索顺序；shared.ocr / shared.detector 各带 source
```

`source` 就是上表的规则名（`plugin` / `plugin-vendor` / `home` / `env`，显式配置的路径是 `config`）。
看到 `home` 就意味着「插件自己没带，用的是共享目录那一份」。
`computer_screen {action:"structure"}` 的 `detector` 段同样带它。

**离线包**：`tools/build-offline.ps1` 把依赖直接打进插件目录（`<插件>/models`、`<插件>/ffmpeg`、
`<插件>/ocr`、`<插件>/lib`，约 340 MB），插到别的机器上不用联网、也不需要有 `~/.dsh-plugins`；随包的
`manifest.json` 记下每个文件的大小与 SHA-256。装法与验证写在包里的 `README-OFFLINE.md`（源文档：
`docs/offline-deploy.md`）。

---

## 安装

```powershell
# 用插件管理器，spec 指向本仓库（把 <本仓库路径> 换成本机的实际路径）
#   plugin_manager install_bundle  target = <本仓库路径>
# 或手工：profile 的 package.json 加依赖与 bundle 行
#   "dsh-computer-use": "link:<本仓库路径，正斜杠即可>"
```

装好后 `computer_*` 工具当场可用。**改插件源码后需要重启 DSH**：Node 按路径缓存 ES 模块，重新启用插件不会重新导入。

依赖：Windows + PowerShell 5.1（系统自带）。OCR 与目标检测的模型**都在共享目录**：没有就退到 Windows 自带识别器／不跑检测，都会在返回值里说明，不会静默降级。

无网机器：先在本机 `powershell -File tools/build-offline.ps1` 出包（或用现成的离线包），再按
`docs/offline-deploy.md` 安装——依赖随包走，目标机器上不需要 `~/.dsh-plugins`，也不需要联网。

## 典型调用序列

```
computer_env {action:"probe"}                                    # 屏幕、前台窗口、可用通道
computer_env {action:"dpi"}                                      # 这台机器在哪个坐标空间、缩放多少
computer_env {action:"calibrate"}                                # 需要时：实测图片像素与点击坐标的关系
computer_window {action:"find", title:"Chrome"}                  # 拿句柄
computer_window {action:"focus", handle:123456}                  # 置前并确认
computer_screen {action:"structure", handle:123456}              # 截图 → 区域 + 文字 + 检测框 + 可点击坐标
computer_mouse {action:"click", x:..., y:..., handle:123456}     # 按 structure 给出的 pointer 点
computer_locate {action:"read", handle:123456}                   # 看它有没有反应
computer_keyboard {action:"type", text:"hello", handle:123456}   # 中文会自动走 SendInput
```

目标**没有文字**、只有图标时（截图里裁一块出来当模板）：

```
computer_screen {action:"screenshot", handle:123456, path:"tmp/icons/save.png"}   # 先截图
# 用任意工具从这张图里裁出那个图标 → tmp/icons/save-icon.png
computer_screen {action:"structure", handle:123456, templates:["tmp/icons/save-icon.png"]}
                                                                 # 元素里多出 kind:"image" 的命中框
computer_screen {action:"structure", handle:123456, needles:["保存"], objects:["person"]}
                                                                 # 同一次调用里，各通道只回你要的
computer_locate {action:"image", template:"tmp/icons/save-icon.png", handle:123456, context:true}
                                                                 # 只看：matches + 框里的字 + 标了框的 marked 图
computer_locate {action:"click_image", template:"tmp/icons/save-icon.png", handle:123456}
                                                                 # 直接点它；没找到就什么都不点
```

同一套流程跑通之后，把它固化成脚本，以后一次调用：

```
computer_script {action:"run", source:"export default async ({ locate, args }) => …"}   # 先试
computer_script {action:"save", name:"click-save-icon", source:"…"}                    # 存下来
computer_script {action:"run", name:"click-save-icon", args:{ window:"…", template:"…" }}
computer_script {action:"guide"}                                                       # 怎么写
```

只有托盘图标才有的东西（例如「退出」只存在于托盘菜单里）：

```
computer_tray {action:"area"}                                    # 托盘在哪、折叠区开着没有
computer_tray {action:"icons", name:"DeepSeek"}                  # 找到那个图标（20–30 s，见上）
computer_tray {action:"menu", name:"DeepSeek"}                   # 先读菜单，留下的是打开状态
computer_tray {action:"invoke", name:"DeepSeek", item:"退出 DeepSeek Harness"}
computer_tray {action:"dismiss"}                                 # 收起折叠区、按 Escape，恢复原状
```

## 已知限制

- **仅 Windows**：助手脚本是 PowerShell 驱动 Win32。
- **脚本没有沙箱**：`computer_script` 在插件进程里以它的权限运行代码——库目录只是命名规则。跑之前用 `read` 看源码；限制（300 s / 200 步）在每个工具调用处检查，自己写死循环的脚本停不下来。
- **没有剪贴板、没有 UI Automation、没有无障碍树、没有 PostMessage**。它像人一样操作桌面——这正是它能对付忽略合成输入的程序的原因，也是它读不到控件值的原因。
- **没有拖拽**：按下/抬起没有暴露。
- **没有例程**：每次调用一步，插件无法撤销一串操作。
- **`computer_ocr_read` 的坐标是图片自己的像素，不是屏幕坐标**：文件不记录自己来自屏幕的哪一块，所以这些坐标不能直接拿去点；要点击读到的位置用 `computer_locate`，或拿 `computer_screen {action:"screenshot"}` 当时报的 `origin` 自己换算。它的 `region` 只接受 PNG（裁剪用的是本插件自己的编解码器），非 PNG 会被明确拒绝而不是整张读掉。
- **区域分区对「光底深色小字」不可靠**：字核常与背景连成一块，文字位置请以 OCR 的 `text` 元素为准。
- **图片匹配不做旋转与镜像**：模板转 90°、翻转、或换成另一种配色（不是亮度/对比度的仿射变化）都匹配不上，分数会掉到 0.5 上下。多尺度只有 `imageScale` 里列出的那几个（`"auto"` = 1 / 0.75 / 1.25 / 0.5 / 1.5 / 2），任意比例不在其中。
- **纯色模板会被拒绝**：`template-flat` 是设计上的拒绝，不是失败——相关度对一块没有内部对比度的图没有意义。要找纯色块请用 `structure` 的 `region` 元素。
- **过滤器让答案变小，不让调用变便宜**：`needles` / `objects` / `appearance` 在做完工作之后才筛，所以一次 `structure` 的代价与过不过滤无关。
- **`nearbyText` 来自本次读到的全部文字**，不受 `needles` 影响；它只是"这个框里写了什么"的事实，不参与打分、不改排序、不会让一个命中被判为无效。
- **没有跨通道合并视图**：四种证据始终是并列元素 + `region` 互链，没有"这是一个控件"的合并框。合并谁定边界是判断，插件不替调用方做。
- **图片匹配是 CPU 上的纯 JS**：全屏 + 32×32 模板约 52 ms，`imageScale:"auto"` 六个尺度约 370 ms；模板很大或搜索图是 4K 时按比例增长，且没有 GPU 通道。
- **`structure` 只做一屏**：不做滚动拼接、不做跨帧跟踪。
- **`calibrate` 会移动真实指针**（5 次，测完复位）并写截图（默认删除）。
- **没有 DPI 感知声明以外的显示器管理**：多显示器混合缩放时会报 `mixedScale`，跨屏换算按屏进行，但本机是单屏，混合缩放的实测未做。
- **客户端是构建产物，会被工作区清理删掉，驱动不会**。修法是 `computer_env {action:"build"}`，不是重装驱动加重启。
- **虚拟键盘的端到端自检会被输入法干扰**：`smoke/verify-virtual-keyboard.mjs` 把 ASCII 打进记事本读回，系统若开着拼音，`a b c` 会以 `啊吧从` 落进文档。此时**键盘是好的**（同一轮里只打一个空格的那一步是 `MATCH`）。
- **托盘只认「看得见」的图标**：任务栏被别的窗口盖住时它一个候选都找不到（判据是像素，不是接口），返回值里会这么说。它也不认 Windows 11 之外的托盘实现——`Shell_TrayWnd` / `TrayNotifyWnd` / `NotifyIconOverflowWindow` 这组类名不在，就明确拒绝。
- **托盘的几何来自 shell 自己的窗口**（任务栏、通知区域、折叠区、以及 `#32768`），而不是全靠视觉：类名只说「往哪儿看」，**哪个图标是谁、菜单写了什么，全部来自像素与 OCR**。找任务栏那条路如果改成切图，只会得到一个更弱、失败模式更糟的猜测。

## 许可

MIT，见 [LICENSE](LICENSE)。共享目录里的模型与引擎各有各的许可：YOLOv8n 权重是 AGPL-3.0（由 `dsh-screen-recorder` 安装），RapidOCR-json 是 MIT（由 `dsh-ocr` 安装）。本插件不分发它们，只按路径读取。

## 自检

```bash
node --test "tests/*.test.mjs"                    # 225 项：工具面不变量、config、坐标换算、托盘几何与聚类、
                                                  # PNG 编解码与光标测量、模板匹配与结构化元素坐标、
                                                  # 四通道过滤与 nearbyText、脚本库与步数/超时限制、
                                                  # 分区与分类、OCR 纯函数、读图裁剪与坐标回映射、键位、
                                                  # 脚本编码、驱动/客户端恢复分流
node src/bin/surface-report.mjs                   # 常驻 schema 字节账与 action 行预算（34 586 B / 上限 34 800 B）
powershell -File components/winform-harness/run-harness.ps1 -RunDir tmp/harness/run
node components/winform-harness/verify-click-loop.mjs tmp/harness/run   # 端到端点击验收（18/18）
```

> 本插件的桌面自动化代码原本在 `video-factory` 插件里。拆分后 video-factory 不再包含任何桌面自动化能力。Interception 过滤驱动那条通道是拆分之后接上、又于 2026-10-04 移除的。
