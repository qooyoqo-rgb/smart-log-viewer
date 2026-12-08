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

1. 点击 **导入数据**，选择 `record.log` 或 `.sensorlog`。也可以拖入文件。
2. 要加载同一次启动的分段日志，展开 **导入数据**，选择 **选择录制会话目录**。
3. 切换顶部四个标签页。点击播放或拖动底部唯一的时间轴。
4. 在图表上滚轮缩放时间范围。点击图表跳转播放节点。点击字段旁的眼睛隐藏或显示曲线。
5. 在雷达页面点击矩形按钮切换车身轮廓。鼠标拖动画布平移，滚轮缩放。

**体验示例数据** 加载合成录制、地图与事件。示例经过与真实文件相同的解析路径。

## 导入地图与车身参数

点击 **导入地图**，选择独立地图文件夹。地图类型在 **地图与定位** 页右上角切换，选项为定位地图、障碍物地图和无。选择无时仍能查看定位轨迹。

默认文件配对为 `<name>.yaml` 与其 `image` 指定的 PGM 或 PNG。`<name>_freedom.yaml` 是障碍物地图，保留自己的原点、分辨率与旋转角。也可以在地图导入菜单中直接多选 YAML 和图像文件。一个文件夹包含多套地图时，先选定一套再导入。

地图不会从 `record.log` 生成。当前时间尚无可用定位时，背景地图隐藏。有定位但状态为 Lost 时，地图保留并显示“定位丢失”。

展开 **导入数据**，选择 **导入车辆 URDF / 配置**。可以同时导入 `RobotDescription.urdf` 和 `motion_control_config.yaml`。录制的静态 TF 优先于导入外参。URDF 中的车身 box 可提供矩形尺寸。当前 Smart URDF 只有传感器外参，因此默认轮廓取产品 `dwa.footprint`，尺寸为 1.071 × 0.600 m。

## 导出全部 ROS 2 bag

点击 **导出全部 ROS 2 bag**，解压下载的 `smart_ros2_all_data.zip`。生成的 `smart_ros2_bag` 包含 `metadata.yaml`、SQLite3 分卷和转换清单。

```bash
ros2 bag info smart_ros2_bag
ros2 bag play smart_ros2_bag --clock
```

导出始终读取全部选中日志。当前播放时间、图表窗口和可见性不会裁剪输出。默认导出 `/imu`、`/odom`、`/wheel_motion`、`/localization`、`/scan_left`、`/scan_right`、`/tf` 和 `/tf_static`，话题类型与 `convert_sensorlog_to_ros2_bag.py` 兼容。轮速和定位均使用 `nav_msgs/msg/Odometry`。相同静态外参不重复写入。

展开导出按钮旁的 **导出选项**，可独立勾选 **包含原始逐点雷达** 和 **包含原始日志归档**。两项默认关闭。开启归档时，每个原始文件的完整字节保存在 `/smart/source_chunks`，包括未知记录和未完成的末尾。包内 `manifest.json` 描述本次选项、消息映射、雷达过滤、数据提示与恢复方法。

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
