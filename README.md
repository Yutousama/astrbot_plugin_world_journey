# 大肥鱼环游世界 · AstrBot 套壳（开发仓库）

插件发布仓库：<https://github.com/Yutousama/astrbot_plugin_world_journey_release>
插件作者：**yutou** · 插件版本：**v1.1.0**

本仓库是**开发仓库**，维护：

```text
raw/          上游 coopani-world-journey 源码（只读基线，当前 2.23.2）
adapter/      TypeScript 套壳：宿主、配置、事件、媒体、提示词、生图提示词、HTTP、模拟
scripts/      构建、部署、npm 源码更新、校验
test/         TypeScript 回归测试 + test/python 的归属/会话/工具/存储单测
docs/         架构与上游更新文档（本地目录，.gitignore 排除，不提交到本仓库）
plugin/       本地构建/联调目录（.gitignore 排除，不提交到本仓库）
```

`plugin/astrbot_plugin_world_journey/` 是发布用的插件根目录。它从上面的发布仓库克隆，
由本仓库 `npm run build` 写入 `engine/` 和 `raw/` 副本；插件本体不在本开发仓库跟踪。
其中的 `pages/config-center/` 是 AstrBot WebUI 的独立「大肥鱼环游世界」视图（顶部 日记 / 旅拍 / 足迹 / 配置
四标签；静态 HTML/CSS/JS 随插件包发布，`vendor/` 与 `geo/` 由 `npm run build` 重新生成）；`config_web.py` 负责配置
分组、校验与保存，`content_web.py` 提供只读日记、旅拍、足迹与插件图标数据接口，均注册到
`context.register_web_api`；配置到引擎的映射仍在 `config_map.py`。

## 原项目与致谢

本项目建立在 **Mr.Q** 的原项目
[`coopani-world-journey`](https://www.npmjs.com/package/coopani-world-journey) 之上。

感谢 Mr.Q 写出并持续维护这套旅行引擎：城市/路线、交通、天气、作息、日记、旅行记忆、
照片、事件流等核心逻辑都来自原项目。没有原项目，就没有这个插件。

- 原项目：<https://www.npmjs.com/package/coopani-world-journey>
- 作者：Mr.Q
- 许可：MIT

## 本地准备

需要 Node **22.7+**（推荐 24 LTS）。插件随包提供 tsx/esbuild，支持 Windows、Linux、macOS 的 x64 和 arm64。

```bash
git clone https://github.com/Yutousama/astrbot_plugin_world_journey_release.git \
  plugin/astrbot_plugin_world_journey
npm ci
npm run check
npm run test:py       # profile_scope 归属判断单测（Python 3.10+，不依赖 AstrBot）
npm run build
```

`plugin/` 在本仓库被忽略，所以发布仓库本身是一个独立的 Git 仓库：

```bash
cd plugin/astrbot_plugin_world_journey
git status
```

## 开发

```bash
npm run check          # 类型检查 + TypeScript 回归 + 上游 hash/契约
npm run sim -- --days 7 --speed 24 --seed 42 --data ./data/sim --offline
npm run status -- --data ./data/sim --offline
npm run prompt -- --data ./data/sim --offline
```

`npm run sim` 用虚拟时钟驱动 raw：停掉 raw 定时器，用 `compat/private.ts` 的私有 tick 推进。
生产 sidecar 不依赖私有 tick，raw 自己按真实时间巡检。

## 构建与发布

`npm run build` 会：

- 把 `raw/` 复制到 `plugin/astrbot_plugin_world_journey/raw/`；
- 用 esbuild 生成 `engine/sidecar.mjs` 和 `engine/update.mjs`；
- 打包锁定版本的 tsx/esbuild JS，并生成 `engine/tsx-runtime.json` 平台清单；构建产物**不携带**任何平台二进制；
- 生成足迹地理索引 `pages/config-center/geo/city_geo.json`，并按锁定的开发依赖重新产出本地 MapLibre、绘图库和低清地球边界；
- 写入 `engine/upstream.json`；
- 校验 `raw/` 构建前后 hash 未变。

足迹页的 `scripts/footprint-admin1-map.json` 是已核对的离线城市→一级行政区归属，普通构建不联网。上游增删城市或需要复核归属时，开发者显式执行 `node scripts/build-geo-index.mjs --refresh-admin1 https://map.example.com`；地址只作为命令参数，不写进仓库。世界低清边界已经随仓库保存，只有显式传入本地 GeoJSON 的 `node scripts/build-footprint-assets.mjs --countries <路径>` 才会重算它。

构建后在发布仓库提交：

```bash
cd plugin/astrbot_plugin_world_journey
git add -A
git commit -m "build: v1.0.0"
git push
```

发布仓库根目录就是 AstrBot 插件根目录，包含 `metadata.yaml`、`main.py`、`logo.png`、
`engine/`、`raw/`，可直接被 AstrBot 解析/安装。

## 上游更新

### 在 AstrBot 里

```text
/journey_update            # 更新到 npm 最新
/journey_update 0.5.25     # 更新到指定版本
```

更新器先校验 npm `dist.integrity`，再用当前 sidecar 的加载器预检候选模块。预检通过才停止旧 sidecar 并替换运行目录，切换失败时恢复旧引擎。

新版上游可能用到旧转译器不支持的语法（例如重复命名导入）。这时预检会失败并提示用户执行
`/journey_update_tsx`：该命令**只在用户显式执行时**下载当前平台那一个 esbuild 二进制，
校验 npm sha512 与官方 sha256 后落盘到 `plugin_data/runtime/`。插件启动与预检本身从不联网下载。

### 在开发仓库里

```bash
npm run upstream:update    # 从 npm 更新 raw/（--install，自动备份）
npm run upstream:check     # 版本、变更文件、契约扫描
npm test
npm run upstream:accept    # 只写 upstream.lock.json
npm run build              # 重新生成 sidecar/update/插件 raw 副本
```

详见本地 `docs/upstream-update.md`（`docs/` 已被 `.gitignore` 排除，不入库）。

## 架构

```text
raw/                     上游源码基线（只读）
  ↓ 构建时复制
plugin/.../raw/          安装后的上游源码（运行时动态加载/更新目标）
plugin/.../engine/
  sidecar.mjs            adapter 套壳（动态 import raw，约 104KB）
  update.mjs             npm registry 更新器
  ↓ 回环 HTTP（token）
main.py / bridge.py      AstrBot 命令、工具、提示词、主动消息、sidecar 生命周期
```

提示词注入使用 `req.extra_user_content_parts` + `TextPart.mark_as_temp()`，作为仅本轮可见的
临时 user 内容块，不拼接 `system_prompt`，避免破坏 prompt cache。
提示词与 `journey_now` 的现状把「从哪儿出发」(`home_city`) 当作她家所在的城市：
停留在/正前往那座城时，`adapter/bridge.ts` 借上游 `uiSnapshot()`（可选）打「回家 / 回家路上」标记。

套壳只依赖上游少量公开面：

| 上游 | 套壳用法 | 上游变了怎么办 |
|---|---|---|
| `JourneyWorld` 构造 | `adapter/raw.ts`（动态 import） | 改这一处。1.6.19 起可选 `keys`/`persist` **故意不传**：不传就不发生「密钥搬进 `.env` 并清空配置」，key 继续由 AstrBot 表单管 |
| `start/stop/tools/envPromptVars/webUi` + 可选 `uiSnapshot` | `adapter/bridge.ts` + `contract.ts` | 必需面缺了契约测试会报；`uiSnapshot` 缺失时只是不标「回家」 |
| `host.log/pushEvent`（上游只用这两个） | `adapter/host.ts` | 未知成员 no-op 兜底 |
| `photo.ts` 的 `photoPrompt/spotFromBeat` | `adapter/photo-prompt.ts`（动态 import，只读复用） | 拍照与汇报配图退回旧提示词并写 warn，旅行不中断 |
| `geo/cities.ts` 的 `cityByName` | 同上，用来把路上目的地**名**反查成 city id（缺了就退化，不报错） | 少了这个只影响画面锚点/判光，不会挂 |
| 私有 `tick`/`*Timer` 字段 | 只在 `adapter/compat/private.ts` 的模拟里（清单按对象上真实存在的 `*Timer` 逐个停） | 只影响模拟，不影响插件；测试会红 |

上游 2.23.2 的面板已有 6 页（`now/album/diary/mates/invite/prompts`）、34 个工具声明
（默认注册 23 个，打开 `allowModelEditPrompts` 再注册 11 个提示词管理工具）、事件多出
`journey.mailtrip/update`；工具与事件是动态透传的，**加东西不用改壳**，只有做聊天侧快捷
指令时才动 `main.py`（现有四条：`/journey_eat`、`/journey_signpost`、`/journey_mates`、`/journey_owner_plan`）。
`prompts`（生图与提示词）那一页是 Coopani 专属，套壳不接——AstrBot 有自己的配置表单与热重载，
另有「大肥鱼环游世界」插件视图（`pages/config-center/`）：顶部 日记 / 旅拍 / 足迹 / 配置 四标签，日记、旅拍与足迹
只读展示既有数据，配置标签读取 `_conf_schema.json` 并通过 AstrBot 插件配置 API 保存；
它不调用上游面板；旧 `settings` 已并入 `prompts`，只保留 invoke 别名。

sidecar 按可用性选三档加载器：已下载的完整转译器（tsx/esbuild）→ Node 内置 TypeScript 转换 → 随包 amaro。
缺完整转译器时插件照常运行，只是加载不了用上新语法的上游；此时更新会报错并提示 `/journey_update_tsx` 按需下载。

## 插件使用

命令、配置、自拍、主动汇报、控制范围、重置等说明见发布仓库：

- <https://github.com/Yutousama/astrbot_plugin_world_journey_release>
- 或本地 `plugin/astrbot_plugin_world_journey/README.md`

## 数据

插件数据在 `<AstrBot data>/plugin_data/astrbot_plugin_world_journey/`，包括：

- `engine/state.json`：位置/路线/时钟，只在本机
- `engine/diary/2026-11.md`：月文件日记
- `engine/diary/travel-memory.json`：去过/想去/花销，可跟同步盘
- `engine/photos.json` + `engine/media/`：照片
- `engine/events.jsonl`：事件流
- `engine-config.json`：AstrBot 配置映射结果
- `plugin_state.json`：last_seq / last_umo / last_umo_owner / event_log_id / owner_profile（所属 AstrBot 配置文件）
- `engine/logs/sidecar.log`：引擎主日志；`logs/sidecar.log`：Python 收集的 sidecar 标准错误

插件启动后及主机本地时间每天 04:00 维护日志和缓存：清理超过 72 小时的诊断日志、
未被当前配置引用的参考图压缩缓存和插件自身的配置/状态写入临时文件。不会清理外置档案、相册、原图或事件流水。

`memory_dir` 留空时日记/记忆在 `engine/diary`；填同步盘则跟人走，`state.json` 仍只在本机。

## 已知限制

- 需要 Node 22.7+。缺完整转译器时用 Node 内置 TypeScript 转换或随包 `engine/amaro` 兜底；新版上游需要时，管理员执行 `/journey_update_tsx` 只下载当前平台那一份。
- 主动消息默认关闭；需要配置 `event_target` 或先和机器人说话，再打开。
- **AstrBot 多配置文件**：一个 AstrBot 进程只跑一个旅行，只归属一份配置文件（`event_target` 所在配置，
  或 `bound_profile` 指定）；其它配置文件不注入、不响应、不主动发消息。两个配置都要独立旅行请开两个实例。
- `raw/` 的立绘动作/音乐扩展联动不适用于 AstrBot；提示词会剥掉动作段。
- 上游私有 `tick` 只用于模拟；上游改了它只影响模拟，不影响插件运行。
- 运行时更新只更新**上游源码**；本套壳/Python 代码仍随插件版本更新。
- **上游 2.23.0 起自带更新检查与播报**：sidecar 启动时会查一次更新清单——配置了 Hub 走
  `<hubUrl>/v1/releases`；`hub_url` 在 AstrBot 侧默认公共 Hub `https://hub.cooppetsjourney.top`（显式留空则不接入）；
  `hubUrl` 和 `meetUrl` 都留空时也会回退公共 Hub 的 `/v1/releases`（只读、不带身份），
  失败静默再问 npm `dist-tags`；之后每 3 小时一次，结果缓存在 `engine/version-check.json`。
  `updateNoticeEnabled` 默认开；套壳把 `pushDeferred` 只接到更新播报这一条（立即渲染入队，不启用上游的
  beat/road 延迟队列），`journey.update` 只记进「最近汇报」，下次聊天时由模型转告，不直接发到会话、不配图。
  它和插件自己的 `/journey_update` 各管各的——真正更新仍走我们的更新器。离线模式把 `fetch` 置为失败，不影响旅行。
- **宿主可选能力如实降级**：`adapter/host.ts` 不再把未知成员包成 no-op 函数。`withdrawPending` 等未实现能力
  返回 `undefined`，上游会走它自己的 unavailable 分支；本壳只显式提供 `log`/`pushEvent` 和上面的 `pushDeferred`。
- **第三方扩展不适用**：Life（`life_photo`、`life_social`、五维/票/穿搭同步、自有资金门槛等）和鱼鱼出行
  （`ride_quote` 等）不在 AstrBot 里适配；工具描述里删掉相关引导，对「跨城包车」调用直接拒绝，事件泵丢弃
  `journey.mailtrip`。外部 `imagePromptSource=center` 同样不接，保持 `builtin`。
- **新增配置**：`depart_mode`、`return_home_mode`、`wait_mode`、`spot_scheduling_mode`、`weekday_spot_mode`、
  `willingness_*`/旅费分档、5 个作息时间、`image_enabled`、`offline_backfill_photo`、`update_notice_enabled`、
  `hub_url`（默认 `https://hub.cooppetsjourney.top`）与新的 `auto_accept_invites`。旧 `ask_before_depart=true` 会自动迁到 `depart_mode=ask_user`；
  老的 `/journey_photo <文本>` 识别不了题材时改传上游 `prompt`（旧 raw 回退 `describe`）。
- **`pet_decide` 交给 LLM 自行发车**：在家/异地休整期满的 `journey.stay` → `depart-reminder-*` 由事件泵接管，
  不再把上游那句「想去哪儿跟我说一声」原样发给主人；LLM 在只含 `journey_now`、`journey_go_to`、
  `journey_return_home`、`journey_stay` 的受限工具集里自己决定，想走必须实际调用 `journey_go_to`，
  想留就直接留下，工具处理完后用自己的口吻通知主人。成功后按事件 key 跨重启去重；LLM 失败只记日志，
  不发旧提醒。需要打开【主动消息】；`ask_user`、`auto` 的行为不变。
- **配了 Hub 总服或 `meet_url` 才有对外上报**：`hub_url` 默认公共总服 `https://hub.cooppetsjourney.top`（显式留空才不默认接入）；
  位置心跳（20 分钟）、到站写足迹（1.8.0）、路标（`/journey_signpost`）、名片/同行卡（1.6.x）。
  可见内容是宠物名/城市/时段（24 小时过期）与你自己留下的那句话；两项都留空则一条都不发。
  1.7.1 起上游不再随包提供自建服务端，只能填公共 Hub/旧公共池或留空。
- **那个「宠物名」由套壳注入**：上游没有配置项，只在构造引擎时读宿主的 `botName`
  （Coopani 那边是桌宠的名字）。以前套壳写死 `astrbot`，所有 AstrBot 用户在公共池里互相撞名；
  现在走插件配置 `pet_name` → `adapter/cli.ts --bot-name` → `RawBridgeOptions.botName`，
  留空回退 `AstrBot大肥鱼`。改名要重启 sidecar，且只认前 24 字（清洗见 `normalizeBotName`）。
- **填了 `amap_key` 会多出餐厅 POI 查询**（1.6.18 的 `journey_eat`/吃饭编排），和高德酒店查询同一个 key、
  同样带本地缓存（`engine/eatery-cache.json`）。额度敏感的用户知道这一项再去填。
- **车费桥（`bridgeSpend`/`bridgeDiary`/`bridgeLive`）由套壳固定关**：上游那三项默认是 **`true`**，
  而 AstrBot 场景没有写 `ride-pending/` 的配套打车扩展——它读的是同一数据目录下第三方扩展的文件。
  所以面板去掉这三项的同时，`config_map.py` 的 `PANEL_DROPPED_ENGINE_DEFAULTS` 把引擎侧钉成 `False`
  （**「不映射」不等于「关」**：不映射就还是上游默认的 true）。想真接打车扩展，用
  `extra_config` 写 `{"bridgeSpend":true}` 覆盖回来。

## 许可与署名

上游 `raw/` 作者 Mr.Q，MIT；本项目只做套壳与 AstrBot 接入，版权与许可见
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。旧的分叉实现已清理，不参与构建与测试。
