# 数据格式

## 传感器日志

输入是 Smart SensorRecorder 的二进制 ProtoStream。8 字节小端 magic 为 `0x7B1D1F7B5BF501DB`。每条记录由小端 uint64 压缩长度和独立 gzip protobuf 组成。schema 来自产品 `SensorLogEntry` 描述符。

支持 IMU、含速度的 Odometry、Localization、原始 LidarScan、TimedPointCloud、WheelMotion 和 StaticTransforms。显示左右雷达时使用 `left` 与 `right` 传感器 ID。点云按文件偏移延迟解码，标量数据建立内存索引。可用内存仍会限制超长录制。

分段文件按录制文件名时间或编号排序。混合会话、重复分段、非法 magic、损坏的中间记录会报错。未完成的最后一条记录会留下提示并保留完整源文件用于导出。

IMU、Odom、定位和处理后点云的时间戳以 100 ns 为单位，旧版从 Unix 纪元起算，新版从设备开机起算。原始雷达和静态 TF 使用 uint64 纳秒。WheelMotion 使用原始 binary64 秒数，换算为最近的纳秒。内部绝对时间使用 bigint，画图只把相对时间换为浮点数。

## 事件

录制自带的定位状态变化和分段信息会显示在时间轴上。建图开始、建图结束和重定位命令并不一定存在于传感器日志中。未记录的阶段显示“状态未记录”，不会从传感器空白推断事件。

网页必须同时导入传感器录制与同次 `app.log`。按每次程序启动分别用 `relocalization_timestamp` 或 `HandleTimeStamp` 的 `now` 校准文本时钟。识别实际 `SetSlamCommandData mapping_task:START/END/CANCEL, map_id`、加载地图、停止定位和重定位。启动前的事件仅用于确定录制起点状态，时间轴标记只显示覆盖范围内的事件。定位状态不会覆盖建图或已停止阶段。

内部事件 JSON 解码器仍支持数组、含 `events` 数组的对象或逐行 JSONL，以供工具和测试使用。`kind` 的取值如下。

| kind | 含义 |
| --- | --- |
| `mapping-start` | 开始建图 |
| `mapping-end` | 结束建图 |
| `relocalization` | 重定位 |
| `localization-start` | 定位中 |
| `localization-stop` | 未定位 |

`time_ns` 是绝对 Unix 纳秒的十进制字符串。`time_seconds` 是相对录制开始的非负秒数。示例数据中的事件文件如下。

```json
[
	{"time_seconds": 0, "kind": "localization-stop", "label": "未建图 / 未定位"},
	{"time_seconds": 8, "kind": "mapping-start"},
	{"time_seconds": 28, "kind": "mapping-end"},
	{"time_seconds": 32, "kind": "relocalization"},
	{"time_seconds": 34, "kind": "localization-start"}
]
```

旧版录制要求 app.log 提供校准锚点。新版录制通过 `clock_metadata` 的 BOOTTIME 标识和每秒 1000 万 tick 识别。分段头的采样时间可能晚于已排队的测量，静态坐标变换也可能沿用旧时间戳，因此这两类记录均保留原始数据，但不参与时钟校准。其余记录按原始顺序计算 `capture_boottime_ns - capture_realtime_ns`，相对本段起点变化超过 50 ms 时另起一段。播放和传感器测量始终使用开机时间。

应用日志的校准锚点用于确定文本时区，没有锚点时按 UTC 读取。应用日志和 CPU 文件分别按行序向前匹配时钟分段，边界容差 20 ms。回拨导致同一时刻重复出现时，优先选择符合行序的最早分段。若文件从重复区间中途开始且缺少上下文，归属可能不唯一。无时间重叠的 app.log 会报错。

## 地图

ROS 栅格地图支持 YAML 元数据和 P2、P5 PGM 或 PNG。图像行序、原点 yaw、`negate`、`occupied_thresh` 和 `free_thresh` 均参与显示。定位地图和障碍物地图分别保留元数据，同时只显示一个背景。同名 pbstream 可额外提供 PoseGraph 的优化后建图节点轨迹，Universal 100 ns ticks 精确转换为 Unix ns。单独的 pbstream 不提供本应用需要的栅格图像；节点之间仅在同一轨迹和短时间间隔内插值用于小车显示。不同地图或阶段不连接。

## ROS 2 导出

`convert_sensorlog_to_ros2_bag.py` 是默认话题和消息类型的兼容目标，`sensorlog_to_rosbag2.py` 是派生 LaserScan 的参考。标准 ROS 2 Humble 消息使用 CDR 序列化。所有消息按精确时间排序，SQLite3 分卷目标为 32 MiB。

开启“包含原始逐点雷达”后，`/points_left` 和 `/points_right` 保留每个原始雷达点，包含 float64 角度、距离、强度及完整的逐点纳秒时间。`/scan_left` 和 `/scan_right` 是应用参考转换器规则得到的派生结果，使用 0.8° 网格、最近偶数 bin 舍入、每 bin 最小距离和产品量程角度过滤。

`/wheel_motion` 使用 `nav_msgs/msg/Odometry`。`pose.pose.position.x` 与 `.y` 分别存储左右轮速，单位 mm/s，`twist.twist.linear.x` 与 `.angular.z` 存储车身线速度和角速度。

`/localization` 使用 `nav_msgs/msg/Odometry`，`pose.covariance[0]` 保存定位状态，`[1]` 保存匹配分数，包括原始 NaN。原始 protobuf 字节可通过可选的源归档保留。

开启“包含原始日志归档”后，`/smart/source_chunks` 为 `std_msgs/msg/UInt8MultiArray`。`layout.dim[0].label` 为 `smart-source-v1;source=N;offset=N`。按 source、offset 排序并连接 `data` 即可恢复原文件。开启归档时额外写入 `/smart/session`。包内 `manifest.json` 始终描述转换策略、选项与统计。

导出 ZIP 中的 `events.json` 保存校准元数据、业务事件与阶段；`mapping_trajectory.json` 保存已导入的真实优化节点，明确标注 map 坐标系。里程计参考不会冒充建图位姿写入该附件。标准 ROS 话题的时间、类型和数量不受轨迹开关、播放位置或可选地图影响。

## data 目录导入与地图关联

主入口接受整个 data 或包含 data 的备份文件夹。递归发现一份 app.log、所有时间命名传感器分段和多套地图，忽略视频及其他日志。可读取跨启动目录的时间命名分段；重复分段标识仍会拒绝。每个源文件保留相对路径。

地图按 YAML 文件名去除扩展名及 `_freedom` 后分组，并保留 YAML 图像引用的路径解析规则。每套地图仅读取同目录、同名 pbstream。app.log 的 mapping START/END 和 load map 事件提供 mapId；地图名称必须唯一，不猜测、不使用 default_map.json 替代历史事件。

建图回放阶段显示同名最终地图，叠加同名 pbstream 中截至当前时刻的优化节点轨迹，不模拟栅格地图的逐步生成。缺少真实建图轨迹时保留相对里程计参考，不与地图混用坐标。定位底图在有效定位阶段显示；未定位、重定位等待、定位丢失和过期定位位姿都隐藏底图。重定位失败事件结束当前定位尝试。独立轨迹开关继续控制建图和定位轨迹。

## CPU 模块 CSV、阶段统计与地图诊断

自动读取 `cpu_*.csv` 及 data/cpu 目录内的自定义 CSV 文件名。头注释 `ncpu=N` 指定核心数（缺省 4）；主列为 epoch_s、iso8601、pid、process_cpu_pct、process_mem_pct、rss_kb、vsz_kb、threads、system_cpu_pct。新版脚本追加 CCanBus_cpu_pct、CSerialPort.L_cpu_pct、CSerialPort.R_cpu_pct、Map_cpu_pct、Plan_cpu_pct、MotionControl_cpu_pct、ReverseCameraAI_cpu_pct、V4l2Camera_cpu_pct、PreProcessing_cpu_pct、PureLocal_cpu_pct、CartoMapping_cpu_pct、KeyManageHandle_cpu_pct、BangbangCloud_cpu_pct、LedController_cpu_pct、CloudDataFeed_cpu_pct、SmartOther_cpu_pct、other_cpu_pct；解析按列名发现模块，不依赖固定列顺序。包含 tid、thread_name、thread_cpu_pct 的伴随明细不当作进程采样重复加载。

epoch_s 用十进制精确转换纳秒，新版按双时钟分段换算后与传感器时间比较，不叠加 app.log 文本时区偏移。保留同一整秒内的重复采样。process_cpu_pct 和模块 CPU 原值表示单核满载 100%，system_cpu_pct 乘以 N，纵轴显示 0–N×100%。进程切换、源文件切换及超过 2 秒的采样间隔断线。缺失和非有限值保持不可用，真实 0 保留。

CPU 阶段独立于地图定位质量：程序启动后为 idle；mapping START/END 开关建图；load map/停止定位开关定位；重定位仍计入定位开启阶段；`COneClickRecallLogic start: goal=` 开始导航，`report result:`、`onHalted`、`exit:`、`get nav failed`、`add nav path failed`、`navigation failed` 结束导航，拒绝导航请求不算开始。导航包含规划，正常结束恢复定位；停止定位、开始建图和新程序启动会清除导航状态。阶段优先级为导航 > 定位，建图独立；不从速度或定位置信度猜测导航。

按采样时间将 CPU 行分配到左闭右开的阶段，录制终点归末段；继承录制开始前的明确事件。各单元格只统计该模块有限的已记录采样，显示算术平均或最大值，不跨缺口补采样、不将缺失值记成 0。统计完整录制，曲线缩放不影响表格。旧版日志只提供应用/系统总计。CPU 内存字段仍解析保留，CPU 分析页专注显示 CPU。

地图雷达按扫描帧时间获取当前阶段的轨迹位姿，应用 sensor→BASE_LINK→map 变换；未来帧、超过 1 秒的旧帧、跨会话与跨地图帧不投影。置信度图直接读取 localization.scan_match_score，保留有限原值和缺失间隔。CPU CSV 用于网页诊断，标准 ROS 2 导出话题保持原有兼容格式。
