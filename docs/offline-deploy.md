# dsh-computer-use 离线版

一份**不联网**就能安装、就能跑的 `dsh-computer-use`：插件本体，加上它要用的共享依赖（ffmpeg、
OCR 引擎、ONNX 模型、ONNX 运行时）——依赖就放在**插件目录里**，插件优先用自己带的，只有自己没带
的时候才回退到共享目录（`~/.dsh-plugins`）。目标机器上不需要预先存在 `~/.dsh-plugins`，也不需要
先下载任何东西。

## 目录结构

```
dsh-computer-use-offline\
  dsh-computer-use\                 ← 插件包本体，可直接被 DSH 安装（目录名不要改）
    index.mjs                       插件入口
    src\                            核心与工具层
    components\vhfkey\out\vhfctl.exe 虚拟 HID 用户态客户端（设备级输入通道）
    tests\                          离线自检用例
    docs\                           插件自带文档
    README.md                       插件说明
    ffmpeg\bin\                     ← 随插件的依赖：ffmpeg.exe / ffprobe.exe
    ocr\rapidocr-json\              ← 离线 OCR 引擎（可执行文件 + 模型 + 字典）
    ocr\tools\7zr.exe               解包工具
    models\yolo\yolov8n.onnx        ← 目标检测模型（computer_screen {action:"structure"}）
    models\yamnet\ models\u2netp\   同族其它插件用的模型
    lib\onnxruntime-web\            ← 检测器要用的 ONNX WASM 运行时
  README-OFFLINE.md                 本文件
  manifest.json                     随包依赖每个文件的大小与 SHA-256
  rebuild-offline.ps1               就地重新打包（刷新依赖与 manifest.json）
```

四个依赖目录与 `src\`、`docs\` 平级，就在插件目录里——这就是「插件目录优先」要用的位置。插件目录
保持 `dsh-computer-use` 这个名字也是有原因的：插件用自己的位置推导 `projectRoot`，它自带的用例也
断言这个目录名，**改名会让包里的 `node --test` 失败**。

（如果更希望插件根目录干净，把 `ffmpeg\ ocr\ models\ lib\` 一起挪进 `dsh-computer-use\vendor\`
同样有效：`vendor\` 是搜索顺序里的第二站，也是共享目录出现之前全族放依赖的地方。）

## 安装

### 方式一：link（推荐，零拷贝）

在 profile 目录（默认 `%USERPROFILE%\.dsh\profiles\desktop`）的 `package.json` 里，把**插件目录**
链接成依赖，并把包名加进 bundle 列表：

```jsonc
{
  "dependencies": {
    "dsh-computer-use": "link:C:/Users/Admin/Desktop/dsh-computer-use-offline/dsh-computer-use"
  },
  "dsh": {
    "profile": {
      "bundles": [
        // ……原有条目……
        "dsh-computer-use"
      ]
    }
  }
}
```

然后在 profile 目录执行一次 `pnpm install`（或直接重启 DSH）。`link:` 只是软链，340 MB 的依赖不会
被复制第二份。

### 方式二：dsh_plugins install

```
dsh_plugins { action: "install", spec: "C:\\Users\\Admin\\Desktop\\dsh-computer-use-offline\\dsh-computer-use", confirm: true }
```

依赖在插件目录内部，所以「打包复制」式的安装也会把它们一起带上（约 340 MB）；软链式安装则不会。

**整包拷到目标机器**时，`dsh-computer-use-offline\` 整个目录拷过去即可；`manifest.json` 与
`rebuild-offline.ps1` 在包根，不影响安装。

## 依赖是怎么找的

`src/core/home.mjs` 里，依赖是**两级**的：插件目录优先，共享目录保底。

| 顺序 | 根 | 说明 |
| --- | --- | --- |
| 1 | `<插件>\` | 插件自己带的：`models\`、`ffmpeg\`、`ocr\`、`lib\`——**本包用的就是这一层** |
| 2 | `<插件>\vendor\` | 同一件事放在 `vendor\` 下（共享目录出现之前全族的放法） |
| 3 | `DSH_PLUGIN_HOME`，否则 `~\.dsh-plugins\` | **保底**：插件目录里找不到才用它 |

三条规则：

- **插件目录里有，就一定用插件目录里的。** 抄走的插件因此自洽；什么都没带的安装照旧吃共享目录那
  一份，两边都不用改配置。
- **`DSH_PLUGIN_HOME` 只挪动保底那一层，不越过插件目录。** 想强制换用别的一份，就把插件目录里的
  同名目录删掉/改名——「插件目录优先」本身就是这条设计。
- **导出常量（`SHARED_OCR_DIR` 等）永远指共享目录**，而「这一次用了哪一份」是**每次调用现查**的。
  理由很具体：OCR 引擎可以在进程运行中被安装（`text_setup {action:"install"}`），导入时就定死的路径
  会在最需要它的那一刻过期。

想知道**这一台机器上实际用的是哪一份**：

```
computer_env { action: "probe" }        # 返回里的 shared 段：sharedRoot / roots / ocr / detector
```

`source` 就是上表的规则名：`plugin` = 插件目录（本包），`plugin-vendor` = `<插件>\vendor`，
`home` = `~\.dsh-plugins`，`env` = `DSH_PLUGIN_HOME`，`config` = 调用方显式指定的路径。看到 `home`
就意味着「插件自己没带」。`computer_screen {action:"structure"}` 的 `detector` 段同样带 `source`。

### 同族的其它插件

这条搜索路径实现在**本插件**的 `src\core\home.mjs` 里；`dsh-ocr`、`dsh-ffmpeg`、`dsh-video-audio`、
`dsh-screen-recorder`、`video-factory` 各自有一份 `home.mjs`，它们目前只认「`DSH_PLUGIN_HOME` +
自己的 `vendor\` + `~\.dsh-plugins`」。所以想让**全族**都用本包这份依赖，设
`DSH_PLUGIN_HOME=<本包>\dsh-computer-use`（它们的 `home.mjs` 会把它当共享目录，而本包的依赖目录
名与共享目录里的名字一致：`ffmpeg\ ocr\ models\ lib\`）。

## 包里有什么、各自归谁

| 依赖 | 归属 | 本插件怎么用 |
| --- | --- | --- |
| `ffmpeg\bin`（约 201 MB） | dsh-ffmpeg 安装，全族共用 | **本插件不调用 ffmpeg**：截图由 `desktop.ps1` 直接产出，OCR 拿到的已经是解码好的图。随包是为了同族其它插件（ffmpeg / ocr / screen-recorder / video-audio）以及手工调用 |
| `ocr\rapidocr-json`（约 92 MB） | dsh-ocr 安装 | `text_read` / `computer_locate` 的离线识别。没有它时自动退到 Windows 自带识别器，小字与混排文本更容易读错，结果里会带 `fault` 说明 |
| `models\yolo\yolov8n.onnx`（12.8 MB） | dsh-screen-recorder 安装 | `computer_screen {action:"structure"}` 的目标检测 |
| `lib\onnxruntime-web`（13 MB） | dsh-video-audio 安装 | 上面那个模型的推理运行时（WASM） |
| `models\yamnet`、`models\u2netp` | dsh-video-audio / video-factory | 音频事件与抠图，本插件不用，随包只是因为它属于同一份共享目录 |

每个子树里的 `SOURCE.json` 记录了它当初从哪来、以什么校验值装下来；`manifest.json` 记录了本包里每
个依赖文件的大小与 SHA-256。

## 没有打包的东西

- `obs\`（466 MB）：`dsh-screen-recorder` 的录屏引擎，本插件从不读它。
- `~\.dsh-plugins\computer-use\`：脚本库（`computer_script` 的库）与托盘证据。这是**用户数据**，
  而且托盘档案里存的是某台机器的图标位置，复制过去只会误导。离线机器上脚本库是空的，按需自己写。
- `tmp\`、`.git\`：运行痕迹与版本历史。

## 虚拟 HID（设备级输入）的边界

`components\vhfkey\out\vhfctl.exe` 已经随包，设备级输入通道的**客户端**这一半不用重建。**驱动**
那一半没有内置，也无法内置：它要管理员权限安装进驱动栈，装完还要重启，而且它是机器级的东西，
不是文件级的东西。没有驱动时：

- `computer_env {action:"probe"}` 会如实报告 `input.virtualKeyboard/virtualMouse.available = false`；
- 所有输入自动回退到 SendInput，对大多数程序够用；对刻意忽略合成输入的程序（部分游戏、部分安全
  软件、以管理员身份运行且更靠前的窗口）不够用；
- 要装驱动：读插件里的 `docs\驱动方案-重启后恢复清单.md`，`src\` 与 `components\` 里的脚本都在本包里。

## 验证这份包

```powershell
# 1. 插件自带用例，全部离线（必须在插件目录里跑）
cd C:\Users\Admin\Desktop\dsh-computer-use-offline\dsh-computer-use
node --test "tests/*.test.mjs"          # 期望 219 passed / 0 failed

# 2. 依赖解析：四个依赖都应报 source=plugin（也就是插件目录自己）
node --input-type=module -e "const h=await import('./src/core/home.mjs');const o=await import('./src/core/ocr-engine.mjs');const d=await import('./src/core/detector.mjs');console.log(h.SHARED_ROOTS.map(r=>'  '+r.source.padEnd(15)+' = '+r.root).join('\n'));const e=o.findEngine();console.log('ocr   ->',e?.directory,' ['+e?.source+']');console.log('yolo  ->',d.resolveDetectorModel().path,' ['+d.resolveDetectorModel().source+']');console.log('ort   ->',d.resolveRuntime().packageDir,' ['+d.resolveRuntime().source+']')"

# 3. 校验依赖文件的 SHA-256 与 manifest.json 一致（在包根目录跑）
cd C:\Users\Admin\Desktop\dsh-computer-use-offline
$m = Get-Content manifest.json -Raw | ConvertFrom-Json
$m.bundled.files |
  Where-Object { (Get-FileHash (Join-Path $PWD $_.path) -Algorithm SHA256).Hash.ToLower() -ne $_.sha256 } |
  ForEach-Object { "不一致：" + $_.path }
```

在 DSH 里（安装并重启之后）：

```
computer_env { action: "probe" }        # shared.ocr / shared.detector 的 source 应为 plugin
text_setup   { action: "preflight" }    # 离线 OCR 引擎应当能起来
text_read    { action: "read" }         # 读一张截图，engine 应为 rapidocr 而不是 winrt
```

## 重新生成

- 本包内就地重打依赖与 `manifest.json`（插件源码文件不动）：
  `powershell -File rebuild-offline.ps1`
- 从源码仓库重新出包：`powershell -File tools\build-offline.ps1 -OutDir <目标> [-Force]`，依赖从
  `-SharedHome`（默认 `%USERPROFILE%\.dsh-plugins`）读取；那台机器上没有的依赖会警告并跳过。
