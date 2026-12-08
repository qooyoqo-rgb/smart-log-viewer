# 数据格式

## 传感器日志

输入是 Smart SensorRecorder 的二进制 ProtoStream。8 字节小端 magic 为 `0x7B1D1F7B5BF501DB`。每条记录由小端 uint64 压缩长度和独立 gzip protobuf 组成。schema 来自产品 `SensorLogEntry` 描述符。

支持 IMU、含速度的 Odometry、Localization、原始 LidarScan、TimedPointCloud、WheelMotion 和 StaticTransforms。显示左右雷达时使用 `left` 与 `right` 传感器 ID。点云按文件偏移延迟解码，标量数据建立内存索引。可用内存仍会限制超长录制。

分段文件按录制文件名时间或编号排序。混合会话、重复分段、非法 magic、损坏的中间记录会报错。未完成的最后一条记录会留下提示并保留完整源文件用于导出。

IMU、Odom、定位和处理后点云的时间戳使用 Unix 100 ns ticks。原始雷达和静态 TF 使用 uint64 纳秒。WheelMotion 使用原始 binary64 秒数，换算为最近的纳秒。内部绝对时间使用 bigint，画图只把相对时间换为浮点数。

## 事件

录制自带的定位状态变化和分段信息会显示在时间轴上。建图开始、建图结束和重定位命令并不一定存在于传感器日志中。未记录的阶段显示“状态未记录”，不会从传感器空白推断事件。

**导入事件 / app.log** 接受 JSON 数组、含 `events` 数组的对象或逐行 JSONL。`kind` 的取值如下。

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

超出录制范围的事件不会加入时间轴。`app.log` 仅识别明确的 `relocalization_timestamp`，以及能通过同一文件中该时间校准的有限建图文本。需要其他业务事件时使用明确的 JSON 索引。

## 地图

ROS 栅格地图支持 YAML 元数据和 P2、P5 PGM 或 PNG。图像行序、原点 yaw、`negate`、`occupied_thresh` 和 `free_thresh` 均参与显示。定位地图和障碍物地图分别保留元数据，同时只显示一个背景。单独的 pbstream 不提供本应用需要的栅格图像。

## ROS 2 导出

`convert_sensorlog_to_ros2_bag.py` 是默认话题和消息类型的兼容目标，`sensorlog_to_rosbag2.py` 是派生 LaserScan 的参考。标准 ROS 2 Humble 消息使用 CDR 序列化。所有消息按精确时间排序，SQLite3 分卷目标为 32 MiB。

开启“包含原始逐点雷达”后，`/points_left` 和 `/points_right` 保留每个原始雷达点，包含 float64 角度、距离、强度及完整的逐点纳秒时间。`/scan_left` 和 `/scan_right` 是应用参考转换器规则得到的派生结果，使用 0.8° 网格、最近偶数 bin 舍入、每 bin 最小距离和产品量程角度过滤。

`/wheel_motion` 使用 `nav_msgs/msg/Odometry`。`pose.pose.position.x` 与 `.y` 分别存储左右轮速，单位 mm/s，`twist.twist.linear.x` 与 `.angular.z` 存储车身线速度和角速度。

`/localization` 使用 `nav_msgs/msg/Odometry`，`pose.covariance[0]` 保存定位状态，`[1]` 保存匹配分数，包括原始 NaN。原始 protobuf 字节可通过可选的源归档保留。

开启“包含原始日志归档”后，`/smart/source_chunks` 为 `std_msgs/msg/UInt8MultiArray`。`layout.dim[0].label` 为 `smart-source-v1;source=N;offset=N`。按 source、offset 排序并连接 `data` 即可恢复原文件。开启归档时额外写入 `/smart/session`。包内 `manifest.json` 始终描述转换策略、选项与统计。
