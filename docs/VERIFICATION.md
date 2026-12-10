# 验证记录

本次交付验证静态网页直接导入 Smart 日志、共享播放时间、独立地图和全部 ROS 2 bag 导出。验证在本地完成，没有部署，也没有修改产品仓库或原始数据。

## 构建和测试

`npm run build` 通过。当前 `npm test -- --maxWorkers=2` 共 78 个测试通过。以下早期的完整归档结果保留，当前默认导出与 Worker 修复见末节。`npm audit --json` 报告 0 个已知漏洞。构建包含本地 Worker、SQLite WASM 和示例数据。

## 真实数据

真实录制包含 9,180 条源记录，传感器时间跨度为 27.909 秒。计数如下。

| 记录 | 数量 |
| --- | ---: |
| IMU | 2,787 |
| Odometry | 2,785 |
| WheelMotion | 2,785 |
| 左雷达 | 279 |
| 右雷达 | 280 |
| Localization | 263 |
| StaticTransforms | 1 |

解析结果与产品 Python protobuf 描述符独立解码结果一致。真实地图的两张 694 × 576 栅格已与 Pillow 和 Python YAML 读取结果逐字节比较。PNG 的浏览器解码探针也通过。

私有录制与地图只用于本机验证，没有加入 `public/`。公开示例是脚本生成的合成数据。

## 浏览器下载的 ROS 2 bag

最终正式构建的导出按钮生成 15,842 条 ROS 消息。`scripts/verify-bag.py` 使用 Python `rosbags` 的 Humble 类型库反序列化每条消息，检查所有话题计数、SQLite 完整性、文件时间范围及整体元数据。

验证器逐条比较 IMU、Odom、轮速、定位与元数据的时间和数值。原始雷达共 251,242 个点，角度、距离、强度、相对时间和两种完整纳秒表示均与 protobuf 比较通过。TF 和派生 LaserScan 均完成反序列化。它们的推导行为另由导出单元测试检查。

归档恢复的源文件与原文件字节完全相同，SHA-256 为 `30b14d3615cca400abd2d9fabd17936e7428bb3cc3617ad2c3c6e6f36d571954`。

本机原生 ROS 2 Humble `rosbag2_py.SequentialReader` 也成功读取浏览器生成的全部消息。另用有意打乱时间的输入生成约 42 MiB、两个 SQLite 分卷的 bag。修复前可复现一次倒退，修复后连续读取 40 条消息没有倒退。

验证命令如下。Python protobuf 模块由产品环境提供。

```bash
/home/marcoxu/workspace/carto/.venv-bags/bin/python3 scripts/verify-bag.py \
	'/home/marcoxu/Downloads/smart_ros2_all_data (1).zip' \
	/home/marcoxu/workspace/adb_data/12月/adb_pull_20261207_172939_7351d3/data/record.log/20210101_143454_3463/record_20210101_143454.log \
	--proto-dir /home/marcoxu/workspace/carto/scripts/sensorlog_proto

source /opt/ros/humble/setup.bash
/usr/bin/python3 scripts/verify-native-bag.py '/home/marcoxu/Downloads/smart_ros2_all_data (1).zip'
```

本地证据保存在被 Git 忽略的 `.verification/`。

| 证据 | 文件 |
| --- | --- |
| 真实解析结果 | `.verification/parser/real-summary.json` |
| 浏览器下载的独立核验 | `.verification/export/independent-browser.json` |
| 原生 ROS 读取浏览器输出 | `.verification/export/native-browser.json` |
| 原生 ROS 读取两个分卷 | `.verification/export/native-final-multichunk.json` |
| 正确性独立复核 | `.verification/review/correctness.md` |
| 注释复核 | `.verification/review/comments.md` |

## 界面检查

正式构建已通过真实文件导入、地图文件夹导入和浏览器导出。示例数据已用于播放、暂停、逐帧、2 倍速选择和末尾循环验证。图表眼睛开关、滚轮缩放和点击跳转均在浏览器操作。缩放不移动时钟，切换 IMU 与 Odom 保持同一时间。

地图在定位前隐藏。定位出现后可切换定位地图、障碍物地图和无。无地图时保留定位轨迹。真实 Lost 状态显示“定位丢失”。深浅色包含画布和图表。无效导入保留上一次成功载入的录制。

浏览器截图保存在 `.verification/screenshots/`。最终截图使用合成示例，便于后续分享。

| 页面 | 截图 |
| --- | --- |
| 雷达点云 | `.verification/screenshots/lidar-dark.jpg` |
| 地图与定位深色 | `.verification/screenshots/map-dark.jpg` |
| 地图与定位浅色 | `.verification/screenshots/map-light.jpg` |
| IMU 深色与浅色 | `.verification/screenshots/imu-dark.jpg`、`imu-light.jpg` |
| Odom | `.verification/screenshots/odom-dark.jpg` |
| 窄窗口 Odom | `.verification/screenshots/odom-narrow.jpg` |
| 390 px 地图 | `.verification/screenshots/map-mobile.jpg` |

390、694、805 和 1440 px 宽度已检查。主题更新顺序导致画布沿用旧颜色的问题已在实际截图中复现，改为先应用根主题再绘制画布后复查通过。最终浏览器没有记录到控制台错误或警告。

## 设计与复核

两个独立候选方案比较后，采用 Worker 文件索引和 SQLite3 导出。领域模型决定了一份 Recording、一个播放时钟和单选 MapChoice。准确时间使用 bigint，雷达按偏移读取。决策与原则的对应关系见 [架构说明](ARCHITECTURE.md)。

独立正确性复核发现的异常四元数和异步事件导入问题已修复，原复现脚本复查通过。独立注释复核建议删除的两条叙述性注释已删除。所有代理均继承父级模型配置，没有跨模型复核声明。

## 使用边界

浏览器导出上限为 2 GiB，实际可用容量受浏览器内存限制。更大的录制建议使用本机转换器。未记录的建图或重定位命令需要额外事件索引。网页显示录制的定位结果，不把它当成真实位置。部署与 GitHub 远端配置未进行。

## 2 GiB 上限回归验证

将原 512 MiB 上限提高到 2 GiB 后，重新构建并通过全部 69 个测试。使用“宜家2”的三个完整分段在 Node.js 中调用与网页相同的导出模块。392,170 条源记录生成 668,737 条消息，ZIP 为 1,285,200,342 字节，约 1.20 GiB。

原生 ROS 2 Humble 成功读取全部 42 个 SQLite 分卷，消息数与元数据一致，没有时间倒退。结果在 `.verification/export/ikea2-limit-2gib-native.json`，完整输出在 `.verification/export/ikea2-limit-2gib.zip`。网页最终 ZIP 仍在内存中汇总，浏览器实际可用容量会影响大文件导出。

独立 Python 验证器也反序列化了全部 668,737 条消息，比对 10,903,066 个原始雷达点及各标量数据，并从归档恢复三个源文件，均与原文件完全一致。结果在 `.verification/export/ikea2-limit-2gib-independent.json`。

## 默认导出与 Worker 修复

读取用户引用的转换任务，并对照实际脚本 bag 后，确认原网页额外写入约 717 MiB 原始逐点雷达和 229 MiB 源文件归档。原始对比在 `.verification/export/size-comparison.json`。用户选择默认使用脚本兼容的常用话题，将原始逐点雷达和源归档设为独立可选项。

当前“宜家2”默认输出为 317,756,928 字节，约 303.0 MiB，共 518,198 条消息。八个话题的名称、消息类型和数量与脚本结果一致。脚本 bag 为 303.6 MiB。不同 SQLite 分卷和封装会影响最终字节数。Python 独立验证器逐条比对标量数据和精确时间，原生 ROS 2 读取全部分卷无时间倒退。证据在 `.verification/export/ikea2-compact-independent.json` 与 `ikea2-compact-native.json`。

浏览器已分别导出默认示例和开启两个附加项的示例，独立验证均通过。开启源归档的示例已恢复出完全相同的源文件。新增四种选项组合测试与五个 Worker 生命周期测试，合计 78 项通过。

Worker 错误已在浏览器复现。打开页面后重新构建会删除旧的带哈希 Worker 文件，旧页面再导入时出现“数据 Worker 异常，请重新导入日志”。现改用稳定的 Worker 入口；启动失败会提示刷新，后台故障后所有待处理请求立即失败，重新导入创建新客户端。故障前截图在 `.verification/screenshots/worker-before.jpg`，导出选项截图在 `export-options.jpg`。

最终浏览器实际下载 `/home/marcoxu/Downloads/smart_ros2_all_data (4).zip`，大小为 317,756,928 字节。逐个比对 ZIP 内的所有文件，均与已由 Python 和原生 ROS 校验的 Node 输出完全相同。证据在 `.verification/export/compact-browser-real.json`，实际导出成功截图在 `.verification/screenshots/compact-real-export.jpg`。

同一页面已连续完成示例导入、392,170 条真实记录导入、完整导出，再切换为另一份 9,180 条记录。期间重新构建了不同字节内容的 Worker，页面无需刷新仍能再次创建 Worker。最终无控制台错误或警告。恢复后的截图在 `.verification/screenshots/worker-reimport-after.jpg`。最终构建与 78 个测试日志分别为 `.verification/worker-fix-build.log` 和 `worker-fix-tests.log`。

## app.log 必需导入与建图轨迹（宜家）

传感器录制共 8 个分段、1,434,053 条记录，覆盖日志时钟 2021-01-01 12:39:45.182 至 13:53:31.272。使用同次启动内的重定位与设备 now 时间校准 app.log，识别到 18 个业务事件；范围内的业务事件、录制分段和定位状态合计显示 87 个时间轴标记。

按原始 app.log 的明确命令确认三次建图：

| 地图 | 开始 | 结束 | 本次传感器覆盖 |
| --- | --- | --- | --- |
| 1 | 12:35:23.490 | 12:36:04.122 | 不覆盖，发生在先前启动 |
| 2 | 12:50:14.518 | 12:50:53.672 | 覆盖 |
| 3 | 13:12:59.963 | 13:36:22.552 | 覆盖 |

建图 2、3 期间，原始 SensorLogEntry 的 localization 记录数都为零。对应里程计分别为 3,915 和 139,784 条，不能把它们当成已录制的建图位姿。网页从匹配的 pbstream 读取真实优化后轨迹：地图 2 有 264 个节点，地图 3 有 10,058 个节点。所有节点的纳秒时间、全局 X/Y 和 yaw 已逐个与独立 Python protobuf 读取结果比较通过，误差小于 1e-9。

浏览器已验证 app.log 单独导入时回放与导出保持禁用；配齐传感器后建立时间轴；不选地图可显示明确标注的里程计参考。选择匹配 pbstream 后改用真实建图轨迹，地图 2 结束后自动切换为 /localization。地图 3 从 40:00 回放到 41:11 时，小车 X/Y 从 (27.602, -14.932) 变化到 (20.952, -5.140)，相机跟随可单独控制。建图、定位轨迹开关分别工作。

独立解析和截图证据位于被 Git 忽略的 `.verification/ikea-events/`。源日志、真实地图和导出数据没有加入公开仓库。

最终正式构建的网页导出完整 8 段录制，下载 ZIP 为 1,165,625,289 字节（约 1.09 GiB），共 1,895,784 条 ROS 消息、45 个 SQLite 分卷。原生 ROS 2 SequentialReader 读取全部消息，分卷元数据一致、时间倒退为零；独立 Python 验证器反序列化全部消息，并逐条比对 441,873 条 IMU、441,829 条 Odom、441,820 条轮速和 19,909 条定位的原始时间与数值。左右 LaserScan 分别为 44,321 与 44,293 条，动态 TF 为 461,738 条，静态 TF 去重后为 1 条。

ZIP 的 events.json 已核对 18 个业务事件及两段精确建图边界；mapping_trajectory.json 已核对地图 2/3 的 264/10,058 个真实节点。标准 ROS 话题未因地图选择、当前播放位置或轨迹开关而裁剪。浏览器未记录错误或警告。

导出顺序读取使用每文件 1 MiB 的可选缓存，单帧读取仍保持原有精确范围；并发读取和逐帧读边界回归通过。最终构建和 90 个测试通过。证据为 `.verification/ikea-events/native-bag.json`、`independent-bag.json`、`download.json`、`export-complete.jpg`，完整 ZIP 为同目录的 `ikea_full_ros2_bag.zip`。

## data 文件夹整目录导入（2026-12-09）

- adb_pull_20261207_172939_7351d3/data 一次选择：读取两个启动目录、61,759 条传感器记录、app.log 和 4 套地图。与 app.log 中两次加载地图 a 对应；两次重定位失败均显示未定位并隐藏底图。
- 四套地图的同名 pbstream 分别读取 211、421、413、1,018 个节点。其他文本日志、CPU CSV 和视频未参与传感器索引。
- 网页实际导出 51,251,212 字节、82,319 条消息、2 个 SQLite 分卷。原生 ROS 2 顺序读取无时间倒退；独立 Python 反序列化全部消息，对比 IMU、Odom、轮速和定位的时间戳及字段通过。ZIP 保留 events.json 和各地图 mapping_trajectory.json。
- 宜家原始目录一次选择：读取 8 段、1,434,053 条记录及地图 1/2/3。浏览器在定位正常事件自动显示地图 2，切到地图 3 的建图段后隐藏底图并显示真实 pbstream 轨迹。地图名随事件切换，无需重新导入。
- 真实文件、报告和截图仅留在 .verification/data-folder/，不进入仓库。

## 建图回放底图与导入入口调整（2026-12-09）

移除页头、欢迎页、菜单与数据详情中的独立 app.log / 地图导入入口，保留 data 文件夹导入。建图回放改为显示同名最终栅格地图，按回放时间逐步展开 pbstream 轨迹，小车使用当前节点插值；首个节点出现前也可显示最终底图。未定位与重定位失败继续隐藏定位底图。缺少真实建图节点时，里程计参考不与最终地图混用坐标。99 项测试和生产构建通过。

## CPU、地图点云与置信度（2026-12-09）

- 105 项测试通过，覆盖进程 CPU 单核口径、系统 CPU 按核心数换算、400% 轴、精确 epoch 时间、重复整秒采样、缺失值、跨进程断线、置信度缺失/零值及雷达采样时刻投影和跨地图拒绝。
- adb_pull_20261203_115128_7b0bdc/data：100,746 条记录；CPU 文件中 524 个采样位于传感器时间覆盖内，2,597 个有限置信度，2,982 帧左雷达具有同会话地图位姿。独立 Python CSV 解析对比采样数、首尾进程 CPU、系统 CPU×4、RSS MiB 全部一致。
- 浏览器验证 CPU 图点击会跳转播放时间；地图页可分别开关左右 scan；点击置信度曲线跳转到对应位姿和雷达帧。浅色与深色模式已检查，真实地图与示例地图均能叠加点云。报告、截图仅在 .verification/resources/。


## CPU 模块与阶段分析（2026-12-10）

- 对照产品提交 `55532216d621bea2530d0c6d3a228c83aaab1b79` 的 `tools/record_app_cpu.sh` 实现新版模块列读取，保持单核 100% 的口径。实际运行该版本脚本采集本机受控进程，读取 7 个进程采样、17 个模块；逐个时间点核对主表模块与伴随 TID 表的汇总，误差小于 CSV 的舍入容差，伴随文件未重复计数。
- 合成 data 示例共 181 个 CPU 采样，分配为空闲 39、建图 40、定位 56、导航 46、未知 0；模块缺失、真实 0、非有限值、纳秒时间及阶段边界分别验证。导航识别实际 start/result/exit/failed/onHalted 日志，不将被拒绝的导航请求算成开始；定位状态变化不结束定位 CPU 阶段。
- 真实 12 月 3 日数据的 100,746 条传感器记录、524 个旧版 CPU 采样正常加载。两次明确导航窗口合计 114 个 CPU 采样；独立 Python CSV 计算与网页阶段总计相符，导航进程平均 201.0%。旧版仅显示应用/系统总计，模块缺失有提示。
- 浏览器验证左右布局、完整时间范围、阶段底色、7 个示例开关标签、标签跳转 48 秒、曲线点击跳转、缩放后表格保持整段统计、平均/峰值切换及深浅主题。高占用模块按全程平均降序显示；CPU 页无控制台错误。
- `npm test -- --maxWorkers=2`：112 项通过；`npm run build` 通过。真实采集 CSV、独立核对报告和截图只保留在忽略目录 `.verification/cpu-stages/`，公开示例均为合成数据。
