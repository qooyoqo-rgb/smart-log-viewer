# SMART Log Viewer

**在线使用：<https://qooyoqo-rgb.github.io/smart-log-viewer/>**

在浏览器里直接打开 Smart 的 `record.log`，同步查看左右雷达、地图与定位轨迹、IMU 和 Odom，并导出全部数据为 ROS 2 bag。传感器日志与地图在本地处理。

## 本地启动

需要 Node.js 22 或更新版本和 npm。运行以下命令。

```bash
git clone https://github.com/qooyoqo-rgb/smart-log-viewer.git
cd smart-log-viewer
./start.sh
```

打开 <http://127.0.0.1:5173/>。首次启动会安装锁定版本的依赖。

## 查看一段录制

1. 点击 **导入 data 文件夹**，一次选择整个 `data` 或它的上层备份目录。自动递归发现 `record.log` / `.sensorlog`、`app.log`（可在 `log/` 中）和多套地图（如 `maps/a/`、`maps/e/`）。无关日志和视频会被忽略。
2. 传感器数据和 app.log 对齐后启用时间轴与导出，地图可选。支持目录内多次启动的时间命名录制，按文件时间排序。也可在导入菜单同时选择传感器日志与 app.log 文件。
3. 切换顶部标签页。点击播放或拖动底部唯一的时间轴。
4. 在图表上滚轮缩放时间范围。点击图表跳转播放节点。点击字段旁的眼睛隐藏或显示曲线。
5. 在雷达页面点击矩形按钮切换车身轮廓。鼠标拖动画布平移，滚轮缩放。

**体验示例数据** 加载合成录制、地图与事件。示例经过与真实文件相同的解析路径。

## 导入地图与车身参数

整目录导入会自动载入所有地图，按 app.log 中建图命令和加载地图事件的名称匹配，播放到切换地图的时刻自动切换。找不到同名地图时仅显示轨迹，不会套用其他地图。地图和 app.log 均随 data 文件夹自动读取，无需单独导入。地图类型在 **地图与定位** 页右上角切换，选项为定位地图、障碍物地图和无。选择无时仍能查看定位轨迹。

默认文件配对为 `<name>.yaml` 与其 `image` 指定的 PGM 或 PNG。`<name>_freedom.yaml` 是障碍物地图，保留自己的原点、分辨率与旋转角。一个目录可包含多套地图；每套地图保留自己的定位图、障碍物图和同名 pbstream。

地图可选，不影响时间轴和导出。按 `app.log` 的 START / END、加载地图、重定位与停止定位事件切分阶段。建图时小车沿建图轨迹移动，定位时使用 `/localization`。两条轨迹可独立显示或隐藏，避免跨地图、跨阶段连线。**建图回放时使用已经建完的最终地图作为底图，叠加截至当前回放时间的真实建图轨迹，小车随轨迹移动。** 同名 pbstream 提供与底图对齐的优化节点；底图不模拟当时的逐步生成过程。未定位、重定位中、定位丢失或没有有效当前定位位姿时隐藏定位底图。定位正常、良好或欠佳且存在有效当前位姿时，显示对应定位地图。

导入地图目录中的同名 `.pbstream` 会自动读取优化后的真实建图节点轨迹，与栅格地图共用 map 坐标。未导入 pbstream 时，建图期间只能显示**相对起点的里程计参考**，以虚线标明且不叠加地图；它不是 SLAM 建图结果。界面按校准后的 app.log 日志时钟显示时间，ROS 导出保留原始精确纳秒。

展开 **导入数据**，选择 **导入车辆 URDF / 配置**。可以同时导入 `RobotDescription.urdf` 和 `motion_control_config.yaml`。录制的静态 TF 优先于导入外参。URDF 中的车身 box 可提供矩形尺寸。当前 Smart URDF 只有传感器外参，因此默认轮廓取产品 `dwa.footprint`，尺寸为 1.071 × 0.600 m。

## CPU 阶段分析与定位排查

`data/cpu/*.csv` 随 data 文件夹自动读取。**CPU 分析** 页左侧显示应用和系统的总体 CPU 曲线，单核满载为 100%，四核满载为 400%。整段录制默认完整展示，支持缩放、跟随播放和点击跳转。曲线按 app.log 的实际开关事件绘制标签、事件线和阶段底色，密集标签可悬停查看或展开开关事件列表。

右侧按 **无建图 / 无定位（两者均关闭）、建图、定位、导航** 汇总每个模块的 CPU，可切换采样平均值和峰值。导航从 `COneClickRecallLogic start: goal=` 开始，包含规划过程，到结果、取消或失败日志结束；结束后恢复定位。定位置信度变化不改变 CPU 的定位开启阶段。无法确定状态的采样单列“状态未知”；未出现的阶段或缺失模块数据用“—”，真实 0 保留。统计覆盖完整录制，不随曲线缩放变化。

兼容提交 `55532216d621bea2530d0c6d3a228c83aaab1b79` 的新版 `record_app_cpu.sh`：读取主 CSV 的各个 `模块名_cpu_pct` 列，同名 Linux 线程已由脚本求和，`other` 是未归类线程。伴随的 `_threads.csv` 不重复计入。旧版 CSV 继续显示总体曲线与阶段总计，无法补出未记录的模块占用。CPU 的设备 Unix 时间与传感器原始时间直接对齐，仅显示录制覆盖的采样；系统 CPU 从全核平均值乘以核心数。

**地图与定位** 页可分别开关 `/scan_left` 与 `/scan_right`。点云先应用传感器外参，再按每帧雷达采样时刻的建图 / 定位位姿投影到地图；不跨地图或定位会话借用位姿。显示的是原始点云，未进行逐点运动去畸变。

地图右下方在存在有效 `scan_match_score` 时显示 **定位置信度** 图。它保留原始分数及真实的 0 值，缺失值和数据间隔不补成 0。默认展示整段录制；支持滚轮缩放、悬浮读数、跟随播放和点击跳转统一时间轴。没有有效置信度数据时不显示图表。

## 导出全部 ROS 2 bag

点击 **导出全部 ROS 2 bag**，解压下载的 `smart_ros2_all_data.zip`。生成的 `smart_ros2_bag` 包含 `metadata.yaml`、SQLite3 分卷和转换清单。

```bash
ros2 bag info smart_ros2_bag
ros2 bag play smart_ros2_bag --clock
```

导出始终读取全部选中日志。当前播放时间、图表窗口和可见性不会裁剪输出。默认导出 `/imu`、`/odom`、`/wheel_motion`、`/localization`、`/scan_left`、`/scan_right`、`/tf` 和 `/tf_static`，话题类型与 `convert_sensorlog_to_ros2_bag.py` 兼容。轮速和定位均使用 `nav_msgs/msg/Odometry`。相同静态外参不重复写入。

展开导出按钮旁的 **导出选项**，可独立勾选 **包含原始逐点雷达** 和 **包含原始日志归档**。两项默认关闭。开启归档时，每个原始文件的完整字节保存在 `/smart/source_chunks`，包括未知记录和未完成的末尾。包内 `manifest.json` 描述本次选项、消息映射、雷达过滤、数据提示与恢复方法。另有 `events.json` 保存事件、行号、时钟校准和阶段；导入过真实建图轨迹时，`mapping_trajectory.json` 保存 pbstream 优化节点。它们是 ZIP 内附件，标准 ROS 话题保持兼容。

浏览器导出 ZIP 上限为 2 GiB，单条序列化消息上限为 31 MiB。超过限制会明确报错，不生成不完整 bag。ZIP 在内存中汇总，实际可导出的大小还受浏览器可用内存限制。较大的录制可继续使用本机 Python 转换器。

## 构建静态文件

```bash
npm ci
npm run build
npm run preview
```

构建结果在 `dist/`，预览地址为 <http://127.0.0.1:4173/>。所有脚本、Worker 和 WASM 均随构建打包，使用相对资源路径。

## 在线使用与发布

在线地址：<https://qooyoqo-rgb.github.io/smart-log-viewer/>。访客无需安装软件，导入的数据在自己的浏览器内处理。

推送到 `main` 会通过 GitHub Actions 运行测试、构建并自动发布。仓库 Pages 的发布来源需设置为 **GitHub Actions**。详见 [部署说明](docs/DEPLOYMENT.md)。

运行验证使用 `npm test -- --maxWorkers=2`。真实输入与输出的验证方法见 [验证记录](docs/VERIFICATION.md)。格式与限制见 [数据格式](docs/FORMATS.md)。

去畸变合并点云通过传感器日志中的 `fused_undistorted_point_cloud` 导入，雷达和地图页面用蓝色独立显示，可单独开关。缺帧超过 1 秒时隐藏旧帧。该点云已经补偿到参考时刻，按其记录坐标系变换，不会再次按原始雷达外参转换。ROS 2 bag 导出保留为同名 PointCloud2 话题。
