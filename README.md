# dsh-computer-use

**看得见屏幕、点得到、打得进字。** 一个 DeepSeek Harness 插件：把屏幕、鼠标、键盘与屏幕文字定位当成一等工具，让 agent 像人一样操作桌面应用。

```
DSH 决定做什么、点哪里、做没做对  →  computer_* 工具确定性地看与做
```

**插件只提供单步动作，流程与判断全部归 DSH。** 没有「填完这张表单」「登录」这类例程，因为把例程写进工具，就等于把用户真正要的判断写死了。

- 工具清单、能力全解、关键事实与已知限制：[docs/能力全解.md](docs/能力全解.md)
- 拆分前的逐能力审计（每条结论带 `file:line`）：[docs/审计-自动化能力.md](docs/审计-自动化能力.md)
- 虚拟 HID 驱动：构建 / 安装 / 重启后验证清单：[docs/驱动方案-重启后恢复清单.md](docs/驱动方案-重启后恢复清单.md)

---

## 工具（7 个工具 / 25 个 action）

| 工具 | action | 做什么 |
| --- | --- | --- |
| `computer_guide` | `overview` `playbook` `rules` `tool` `action` | **按需的完整能力目录**：每个 action 的必填参数、返回值、代价、风险、陷阱、示例；规则与排查表；7 条端到端流程 |
| `computer_env` | `probe` `transports` `verify_pointer` | 屏幕尺寸、指针位置、前台窗口、三条输入通道的可用性与安装命令；**唯一会动指针的是 `verify_pointer`** |
| `computer_screen` | `screenshot` `cursor` `size` | 截图（整屏 / 单窗 / 区域）、读指针位置、读显示尺寸；都不注入输入 |
| `computer_window` | `windows` `find` `foreground` `focus` `calibrate` | 窗口枚举与查找、前台确认、置前并确认、内容区偏移的测量与换算 |
| `computer_locate` | `read` `find` `click_text` | 屏幕文字连坐标一起读回；按文字定位；**找到才点，找不到不点** |
| `computer_mouse` | `move` `click` `click_client` `scroll` | 移动并**校验落点**、点击（可带窗口守卫）、客户区坐标点击、滚轮 |
| `computer_keyboard` | `type` `key` | 输入文字、发送按键或和弦；给窗口句柄时先置前并确认前台 |

工具面分两层：**常驻 schema 只放「选择所需」**（做什么、必填什么、最该注意的风险），完整细节按需读 `computer_guide`。实测常驻 17.9 KB（≈4.5k tokens），可检索细节约 26 KB。散文只有一个来源（`src/tools/registry.mjs`），schema 与 guide 都由它派生，不可能互相矛盾。

---

## 三条必须知道的规则

**1. 这是真实输入。** 指针真的会移动，键盘真的会打字，被置前的窗口会抢走用户的焦点。没有 dry-run，没有撤销。

**2. 注入输入会静默失败。** 设备可以接受报告而系统不理会；点击永远「成功」。所以：
- `click` 先移动、读回指针位置，**确认到位（≤3px）才按下**；
- 带句柄的点击会先置前并核对前台窗口，再核对落点归属窗口，**不属于目标就不点**；
- `click_text` 找不到目标时**什么都不做**，不退而求其次点最近处。

**3. 只有 `click` 自带到达校验。** `type` / `key` 只报「哪条通道真的执行了」。文字是否落进字段，要用 `computer_locate {action:"read"}` 读回来确认。

## 两套坐标

- **屏幕坐标**：桌面像素。截图、`computer_locate`、`click` 用的是它。
- **客户区坐标**：从窗口内容区左上角起算，在标题栏与浏览器 chrome 之下。窗口自己给的坐标（`getBoundingClientRect`、无障碍 API）是它。

**内容区偏移不是常量**：实测窗口在 (0,0) 时偏移 (11,80)，同一个窗口在 (24,24) 时偏移 (35,104)。把客户区坐标当屏幕坐标用，或按固定 chrome 高度去推，点下去照样「成功」，只是落到了别的东西上。用 `computer_window {action:"calibrate"}` 测。

## 三条输入通道

| 通道 | 是什么 | 什么时候能用 |
| --- | --- | --- |
| `virtualmouse` / `virtualkbd` | 本插件自带驱动创建的**真实 HID 设备** | 需要本地构建客户端 + 安装驱动 + **重启**；绝对定位实测误差 ≤1px |
| `sendinput` | Win32 SendInput | 永远可用，无需安装；也是被加固的目标可能忽略的那一条 |

顺序是 `virtualmouse → sendinput`（指针）与 `virtualkbd → sendinput`（键盘），可用 `transport` 强制指定（诊断用）。

> **Interception 过滤驱动已于 2026-10-04 移除**：它需要单独安装与重启，键盘路径接受按键但零到达（原因未查明），且不支持滚轮——这三件事虚拟 HID 设备都做得更好，而它在输入栈里的位置又和虚拟 HID 设备重合。插件不再提供任何 Interception 脚本，`driver` 也不再是一个合法的 `transport` 值。机器上残留的已安装过滤驱动不再被插件使用（`mouse`/`keyboard` 服务已注册但 STOPPED），卸载它不影响本插件。

**中文只有 `sendinput` 打得出去**：虚拟 HID 客户端的 `type` 是 ASCII 键表，遇到无法映射的字符会明确失败，于是自动回退到 SendInput。返回里的 `transport` 字段说明这一轮真正跑的是哪条。

可用性 ≢ 能工作：`computer_env {action:"probe"}` 报的「可用」只代表设备能打开、驱动有应答。要证明输入真的到达，用 `computer_env {action:"verify_pointer"}` —— 它会移动真实指针约屏宽 6% 再复位，并把结论缓存到进程结束（负面结论会顺带把虚拟键盘从自动顺序里去掉）。

---

## 安装

```powershell
# 用插件管理器，spec 指向本仓库
#   plugin_manager install_bundle  target = C:\Users\Admin\Documents\GitHub\dsh-computer-use
# 或手工：profile 的 package.json 加依赖与 bundle 行
#   "dsh-computer-use": "link:C:/Users/Admin/Documents/GitHub/dsh-computer-use"
```

装好后 `computer_*` 工具当场可用。**改插件源码后需要重启 DSH**：Node 按路径缓存 ES 模块，重新启用插件不会重新导入。

依赖：Windows + PowerShell 5.1（系统自带）。OCR 用 Windows 自带的识别器，**零安装**。

## 典型调用序列

```
computer_env {action:"probe"}                                    # 屏幕、前台窗口、可用通道
computer_window {action:"find", title:"Chrome"}                  # 拿句柄
computer_window {action:"focus", handle:123456}                  # 置前并确认
computer_locate {action:"click_text", needle:"开始演示", handle:123456}
computer_locate {action:"read", handle:123456}                   # 看它有没有反应
computer_keyboard {action:"type", text:"hello", handle:123456}   # 中文会自动走 SendInput
computer_locate {action:"read", handle:123456, region:"100,200,600,80"}   # 读回字段确认
```

## 已知限制

- **仅 Windows**：助手脚本是 PowerShell 驱动 Win32。
- **没有剪贴板、没有 UI Automation、没有无障碍树、没有 PostMessage**。它像人一样操作桌面——这正是它能对付忽略合成输入的程序的原因，也是它读不到控件值的原因。
- **没有拖拽**：按下/抬起没有暴露，拖拽暂时做不到。
- **没有例程**：每次调用一步，插件无法撤销一串操作。
- 组件里 `install.ps1` 与 `iterate.ps1` 仍引用改名前（vhfkey→vhfhid）的二进制名，**当前可用入口是 `install-run.ps1`**；`clean-install.ps1` 负责从干净状态重装。

## 自检

```bash
node --test "tests/*.test.mjs"      # 42 项：工具面不变量、config、纯参数拒绝、OCR 纯函数、坐标与键位
node src/bin/surface-report.mjs     # 常驻 schema 字节账与 action 行预算
```

> 本插件的桌面自动化代码原本在 `video-factory` 插件里（`src/core/automation.mjs`、`desktop.ps1`、`components/vhfkey`）。拆分后 video-factory 不再包含任何桌面自动化能力，两边的工具面与文档互不依赖。Interception 过滤驱动那条通道是拆分之后接上、又于 2026-10-04 移除的。
