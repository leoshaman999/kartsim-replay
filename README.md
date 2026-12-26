# KartSim Replay Studio（跑跑卡丁车 AI 指法无头 3D 离线回放工具）

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Release](https://img.shields.io/badge/Release-v1.0.0-blue.svg)](../../releases)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20%7C%20Python%203.10%2B-lightgrey.svg)](#快速开始)

> 一款基于开源跑跑卡丁车模拟器 [KartSim](https://github.com/kbl13350/KartSim) 打造的**纯回放、无头精简、免登录、可离线运行的 3D 指法回放与第一人称录屏桌面工具**。  
> 专为强化学习（RL）训练产出与 `kart-ai-live-trajectory-v1` 标准指法文件设计，解决原版客户端无法完整播放过线完赛与新纪录动画的痛点，做到 **“拖入 JSON 指法文件即刻开播、零大厅干扰、完整欣赏冲线欢呼与 NEW RECORD 结算动画”**。

---

## 核心特性

- **无头纯回放面板模式**：编译期零污染注入 Hook，彻底移除原版大厅主页、登录弹窗、任务栏、Ready 房间预览与背景大厅 BGM；空闲时只保留清爽居中的暗色回放面板，开播后自动进入纯净 3D 第一人称画面。
- **完整补全完赛与新纪录动画**：解除原版 AI 指法过线即切回大厅的限制，冲过终点线后自动切回 `1×` 正常速度，完整播放 **完成横幅 → 车手欢呼动作 → 360° 环绕镜头 + 胜利 BGM → 计时赛结算面板 → NEW RECORD 新纪录闪烁动画与精确圈速**。
- **全帧率高精度逐帧还原**：完整支持 **`4ms` / `8ms` / `16ms`** 的 `kart-ai-live-trajectory-v1` 标准指法 JSON，自动对齐 `dualBoostAuto` 与原生物理子步，与无头 RL 训练器实现 0ms / 0m 逐帧一致。
- **文件名自动匹配地图与车辆 + 拖入即播**：
  - 将任意指法 `.json` 拖入窗口任意位置即可自动识别并立即播放；
  - 支持从 JSON 文件名自动识别赛道（如 `village_R01`、`城镇高速公路`、`森林发夹`）与车辆（如 `#1587`、`zenithXUN`、`疾影迅`），未注明时自动回退读取 JSON 内置配置。
- **角色外观选单 + 自定义显示角色 ID**：
  - 内置国服全部 **434 位外观角色**，支持中英文/编号实时搜索切换（仅影响外观与欢呼动作，0 物理性能影响）；
  - 支持在面板中自由修改 **显示角色 ID**，实时同步至 3D 赛中左侧排名绿条与实时按键指示器标题。
- **播放底部常驻控制区**：
  - 实时进度条（显示当前时间 / 总时长与阶段状态，支持点击进度条前方以 `16×` 无损逐帧快进跳转）；
  - 暂停 / 继续、`0.5× / 1× / 2× / 4× / 8×` 倍速实时切换、一键「退出回放」与 `F9` 隐藏/展开控制栏。
- **一键录制第一人称高清视频**：内置 60fps Canvas `MediaRecorder` 录屏（支持 MP4 / WebM，画面纯净不含底部控件），完赛与 NEW RECORD 动画播完后自动保存下载。
- **免安装离线桌面程序 + 直接引用 KartSim 资源包**：
  - 提供打包好的 Windows 独立可执行程序 `KartSimReplayStudio.exe`（无需安装 Python 或 Node.js），自动以无边框独立应用窗口启动；
  - 支持直接引用本机已有 `KartSim/mirror/p3553` 资源包实现全图全车 0 流量纯离线播放，也支持按需切片缓存至本地 `p3553-cache/`，缓存一次永久离线秒开。

---

## 快速开始（Windows 免安装离线版）

1. 前往本仓库右侧 [**Releases**](../../releases) 下载最新压缩包 `KartSimReplayStudio-win64-v1.0.0.zip` 并解压到任意英文路径。
2. 双击 **`KartSimReplayStudio.exe`** 启动无头回放桌面窗口。
3. 直接把任意 `.fingering.json` 拖进窗口即可自动匹配并播放；程序内置了一份验证通过的城镇高速公路示例指法 `fingerings/village_R01_1587_sample.fingering.json`，打开即可点击试玩。

### 引用已有 KartSim 资源包（全图全车 100% 离线）

为了保持开源仓库轻量化并尊重原游戏资源版权，发行包本身不含 3.5 GB 的全量 `p3553` 游戏容器，提供两种无缝衔接方式：

1. **直接引用本机 KartSim 资源目录（推荐，0 流量全离线）**：
   编辑程序同级目录的 `settings.json`，填入你的 KartSim 资源路径：
   ```json
   {
     "port": 8795,
     "host": "127.0.0.1",
     "driver_name": "KartAI",
     "kartsim_p3553_dir": "D:/path/to/KartSim/mirror/p3553",
     "offline_only": true,
     "upstream_origin": "https://kartweb.app",
     "window_width": 1280,
     "window_height": 840
   }
   ```
   也可直接通过命令行传入：
   ```powershell
   .\KartSimReplayStudio.exe --kartsim-dir "D:\path\to\KartSim\mirror\p3553" --offline
   ```
   或者把所需的 `.rho` / `.rho5` 文件放进程序同级的 `p3553/` 目录中（可使用 `app/prefetch_packs.py` 批量拷贝）。

2. **自动按需离线缓存（无需提前下载整包）**：
   保持 `settings.json` 默认配置（`offline_only: false`）即可开箱即用。首次播放某张赛道、车辆或角色时，程序会自动按字节范围（HTTP 206 Range）仅下载所需片段并持久化保存到 `p3553-cache/`，之后断网也能直接秒开。

---

## 文件名自动匹配规则示例

| 拖入的 JSON 文件名示例 | 地图匹配结果 | 车辆匹配结果 |
| :--- | :--- | :--- |
| `城镇高速公路_疾影迅_01m38s50.json` | 城镇高速公路 (`village_R01`) · 文件名匹配 | 疾影 迅 (`#1587`) · 文件名匹配 |
| `village_R01_1587.fingering.json` | 城镇高速公路 (`village_R01`) · 文件名匹配 | 疾影 迅 (`#1587`) · 文件名匹配 |
| `forest_R01_zenithXUN.json` | 森林发夹 (`forest_R01`) · 文件名匹配 | 疾影 迅 (`#1587`) · 文件名匹配 |
| `best_s2_01m38s50.fingering.json` | 自动回退读取 JSON 内置 `race.trackId` | 自动回退读取 JSON 内置 `race.kart.itemId` |

---

## 目录结构

```text
kartsim-replay/
├── studio/
│   ├── replay-studio.ts         # 无头回放面板、角色/ID 管理、文件名匹配、底部进度条与录屏核心代码
│   ├── vite.replay.config.ts    # 零污染 Vite 编译期 Hook 配置（不修改 KartSim 源码）
│   └── build-replay.mjs         # 一键编译修改版前端至 dist-kartsim/
├── app/
│   ├── standalone_app.py        # 独立离线服务端 + 本地 p3553 引用/缓存代理 + 桌面应用窗口启动器
│   ├── build_standalone.py      # PyInstaller Windows 免安装 .exe 与 .zip 打包脚本
│   └── prefetch_packs.py        # 从本地 KartSim 拷贝指定赛道/基础资源包的辅助脚本
├── scripts/
│   ├── build_exe.bat            # Windows 一键从源码打包离线 .exe
│   └── run_from_source.bat      # Windows 源码模式直接启动
├── samples/
│   └── village_R01_1587_sample.fingering.json
├── LICENSE                      # MIT License
└── README.md
```

---

## 从源码自行构建（完全开源可复现）

环境要求：Node.js 20+、uv（自动管理 Python 3.10+ 与打包依赖，Windows 可用 `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`，macOS / Linux 可用 `curl -LsSf https://astral.sh/uv/install.sh | sh` 安装）、Git。

```powershell
# 1. 克隆本仓库与上游 KartSim 源码（放到同级或子目录均可）
git clone https://github.com/frank127865/kartsim-replay.git
cd kartsim-replay
git clone --depth 1 https://github.com/kbl13350/KartSim.git
cd KartSim/client && npm install && cd ../..

# 2. 编译无头修改版 KartSim 前端到 dist-kartsim/
node studio/build-replay.mjs

# 3. 直接以源码模式运行（支持 Windows / macOS / Linux，无需预装系统 Python）
uv run --locked --no-dev python app/standalone_app.py --kartsim-dir ./KartSim/mirror/p3553

# 4. 或打包为独立 Windows 免安装 .exe + 便携压缩包（uv 自动安装开发依赖 PyInstaller）
uv sync --locked
uv run --locked --group dev python app/build_standalone.py
```

---

## 开源协议与版权声明

- 本仓库所有原创代码与打包脚本采用 **[MIT License](LICENSE)** 完全开源，欢迎自由使用、修改与二次分发。
- 本项目依赖并致谢开源跑跑卡丁车 Web 模拟器 **[KartSim](https://github.com/kbl13350/KartSim)**（本工具通过编译期 Vite Hook 扩展回放体验，不直接修改上游源码）。
- 跑跑卡丁车相关游戏美术、赛道、音效与 `p3553` 资源容器版权归原权利人（Nexon / 世纪天成等）所有，本仓库与发行包不分发受版权保护的全量游戏资源包。
