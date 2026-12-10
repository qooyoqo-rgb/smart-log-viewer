from datetime import datetime, timedelta, timezone
import argparse
import gzip
import json
import math
from pathlib import Path
import struct
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--proto-dir', default='/home/marcoxu/workspace/carto/scripts/sensorlog_proto')
    args = parser.parse_args()
    sys.path.insert(0, args.proto_dir)
    from sensor_log_pb2 import SensorLogEntry

    root = Path(__file__).resolve().parents[1] / 'public' / 'demo'
    root.mkdir(parents=True, exist_ok=True)
    start_ns = 1796693400000000000
    records = []

    def entry(sensor, frame):
        result = SensorLogEntry(sensor_id=sensor, frame_id=frame)
        result.generation = len(records) + 1
        return result

    def add(result):
        records.append(result.SerializeToString())

    def pose(message, x, y, yaw):
        message.translation.x = x
        message.translation.y = y
        message.rotation.z = math.sin(yaw / 2)
        message.rotation.w = math.cos(yaw / 2)

    def vehicle(t):
        x = 3.8 + t * .052 + .3 * math.sin(t / 9)
        y = 4.2 + .9 * math.sin(t / 15)
        dx = .052 + .3 / 9 * math.cos(t / 9)
        dy = .9 / 15 * math.cos(t / 15)
        return x, y, math.atan2(dy, dx)

    transforms = entry('static_transforms', 'BASE_LINK')
    transforms.static_transforms.timestamp_ns = start_ns
    for child, xyz, quat in [
        ('LEFT_LIDAR', [.5428, .268, .181], [1, 0, 0, 0]),
        ('RIGHT_LIDAR', [.5428, -.268, .181], [0, 1, 0, 0]),
        ('IMU_LINK', [0, 0, 0], [0, 0, 0, 1]),
    ]:
        transform = transforms.static_transforms.transforms.add()
        transform.parent_frame_id = 'BASE_LINK'
        transform.child_frame_id = child
        for key, value in zip('xyz', xyz):
            setattr(transform.transform.translation, key, value)
        for key, value in zip('xyzw', quat):
            setattr(transform.transform.rotation, key, value)
    add(transforms)

    for step in range(1801):
        t = step / 20
        stamp = start_ns + step * 50000000
        x, y, yaw = vehicle(t)
        imu = entry('imu', 'IMU_LINK')
        imu.imu.timestamp = stamp // 100
        imu.imu.angular_velocity.x = .008 * math.sin(t * 4)
        imu.imu.angular_velocity.y = .012 * math.cos(t * 3)
        imu.imu.angular_velocity.z = .15 * math.sin(t / 9) + .24 * math.exp(-((t - 48) / 3) ** 2)
        imu.imu.linear_acceleration.x = .12 * math.sin(t * 2)
        imu.imu.linear_acceleration.y = .08 * math.cos(t * 2.3)
        imu.imu.linear_acceleration.z = 9.81 + .035 * math.sin(t * 8)
        add(imu)
        odom = entry('odom', 'ODOM')
        odom.odometry.timestamp = stamp // 100
        pose(odom.odometry.pose, x - 3.8, y - 4.2, yaw)
        odom.odometry.linear_velocity.x = .08 + .025 * math.sin(t / 8)
        odom.odometry.angular_velocity.z = imu.imu.angular_velocity.z
        add(odom)
        wheel = entry('wheel_motion', 'BASE_LINK')
        wheel.wheel_motion.timestamp = stamp / 1e9
        wheel.wheel_motion.left_speed_mmps = int(80 - 20 * math.sin(t / 9))
        wheel.wheel_motion.right_speed_mmps = int(80 + 20 * math.sin(t / 9))
        wheel.wheel_motion.linear_velocity_mps = odom.odometry.linear_velocity.x
        wheel.wheel_motion.angular_velocity_radps = imu.imu.angular_velocity.z
        add(wheel)
        if step % 4:
            continue
        if t >= 34:
            localization = entry('localization', 'map')
            localization.localization.fixed_frame_pose.timestamp = stamp // 100
            pose(localization.localization.fixed_frame_pose.pose, x, y, yaw)
            localization.localization.localization_status = 0 if t < 67 or t > 70 else 1
            localization.localization.scan_match_score = .84 + .08 * math.sin(t / 11)
            add(localization)
        for side, lateral in [('left', .268), ('right', -.268)]:
            result = entry(side + '_laser', side.upper() + '_LIDAR')
            scan = result.lidar_scan
            scan.timestamp_start_ns = max(start_ns, stamp - 200000000)
            scan.timestamp_stop_ns = stamp
            scan.intensity_flag = True
            scan.speed_rpm = 300
            sx = x + .5428 * math.cos(yaw) - lateral * math.sin(yaw)
            sy = y + .5428 * math.sin(yaw) + lateral * math.cos(yaw)
            for index in range(180):
                angle = index * 2 * math.pi / 180
                local_dx = math.cos(angle) * (1 if side == 'left' else -1)
                local_dy = math.sin(angle) * (-1 if side == 'left' else 1)
                dx = local_dx * math.cos(yaw) - local_dy * math.sin(yaw)
                dy = local_dx * math.sin(yaw) + local_dy * math.cos(yaw)
                distances = []
                for wall, origin, direction, other, other_direction, low, high in [
                    (0, sx, dx, sy, dy, 0, 12), (17, sx, dx, sy, dy, 0, 12),
                    (0, sy, dy, sx, dx, 0, 17), (12, sy, dy, sx, dx, 0, 17),
                    (7, sy, dy, sx, dx, 2, 6), (8, sy, dy, sx, dx, 10, 15),
                ]:
                    if abs(direction) > 1e-9:
                        distance = (wall - origin) / direction
                        cross = other + distance * other_direction
                        if distance > .1 and low <= cross <= high:
                            distances.append(distance)
                ray = scan.points.add()
                ray.angle_rad = angle
                ray.distance_m = min(distances, default=15) + .008 * math.sin(index + t)
                ray.intensity = 60 + 20 * math.sin(index / 10)
                ray.timestamp_ns = scan.timestamp_start_ns + (stamp - scan.timestamp_start_ns) * index // 180
            add(result)

    with (root / 'record.log').open('wb') as output:
        output.write(struct.pack('<Q', 0x7B1D1F7B5BF501DB))
        for raw in records:
            compressed = gzip.compress(raw, mtime=0)
            output.write(struct.pack('<Q', len(compressed)))
            output.write(compressed)

    width, height, resolution = 440, 340, .05
    pixels = bytearray([205]) * (width * height)
    for row in range(height):
        for col in range(width):
            wx, wy = col * resolution - 2, (height - 1 - row) * resolution - 2
            if 0 <= wx <= 17 and 0 <= wy <= 12:
                occupied = min(wx, wy, 17 - wx, 12 - wy) < .1
                occupied |= 2 <= wx <= 6 and abs(wy - 7) < .09
                occupied |= 10 <= wx <= 15 and abs(wy - 8) < .09
                occupied |= 10 <= wx <= 15 and any(abs(wy - shelf) < .16 for shelf in [2, 3, 4])
                pixels[row * width + col] = 25 if occupied else 249
    for name, freedom in [('warehouse', False), ('warehouse_freedom', True)]:
        raster = bytes(0 if p == 25 else 255 if p == 249 else p for p in pixels) if freedom else pixels
        (root / (name + '.pgm')).write_bytes(f'P5\n{width} {height}\n255\n'.encode() + raster)
        (root / (name + '.yaml')).write_text(f'image: {name}.pgm\nresolution: 0.05\norigin: [-2, -2, 0]\nnegate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.196\n')
    events = [{'time_seconds': seconds, 'kind': kind, 'label': label} for seconds, kind, label in [
        (0, 'localization-stop', '未建图 / 未定位'), (8, 'mapping-start', '开始建图'),
        (28, 'mapping-end', '结束建图'), (32, 'relocalization', '重定位'),
        (34, 'localization-start', '定位中'),
    ]]
    (root / 'events.json').write_text(json.dumps({'basis': 'relative_seconds', 'events': events}, ensure_ascii=False, indent=2) + '\n')
    clock = datetime.fromtimestamp(start_ns / 1e9, timezone.utc)
    lifecycle = [(0, 'Application Start config_dir=config/, data_dir=data/'),
                 (0.01, 'auto location: stopped, localization switch set false'),
                 (8, 'CSlamLogic SetSlamCommandData mapping_task:START, map_id:warehouse------'),
                 (28, 'CSlamLogic SetSlamCommandData mapping_task:END, map_id:warehouse------'),
                 (31, 'auto location: load map warehouse, attempt=1'),
                 (32, f'Relocalization initial pose: relocalization_timestamp={start_ns // 1000000000 + 32}.000'),
                 (48, 'COneClickRecallLogic start: goal=(4, 3, 0)'),
                 (71, 'COneClickRecallLogic report result: state=2, err=0'),
                 (82, 'auto location: stopped, localization switch set false'),
                 (90, 'End of synthetic recording')]
    (root / 'app.log').write_text(''.join(
        f'[{(clock + timedelta(seconds=t)).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]}] [LOGIC] [info] [demo.cpp:1] {message}\n'
        for t, message in lifecycle))
    modules = ['CCanBus', 'CSerialPort.L', 'CSerialPort.R', 'Map', 'Plan', 'MotionControl',
               'ReverseCameraAI', 'V4l2Camera', 'PreProcessing', 'PureLocal', 'CartoMapping',
               'KeyManageHandle', 'BangbangCloud', 'LedController', 'CloudDataFeed', 'SmartOther', 'other']
    with (root / 'cpu_demo.csv').open('w') as output:
        output.write('# proc=wheelchair_application, interval_s=0.5, ncpu=4, host=synthetic-demo\n')
        output.write('# CPU: process/thread 100% = one core; system 100% = all cores. Memory: KiB, process-wide.\n')
        output.write('epoch_s,iso8601,pid,process_cpu_pct,process_mem_pct,rss_kb,vsz_kb,threads,system_cpu_pct,' + ','.join(name + '_cpu_pct' for name in modules) + '\n')
        for step in range(181):
            t = step / 2
            mapping = 8 <= t < 28
            localization = 31 <= t < 82
            navigation = 48 <= t < 71
            usage = [1.2, 2.5, 2.4, 4 + 3 * mapping, 2 + 22 * navigation, 3 + 9 * navigation,
                     0, 0, 25 + 7 * math.sin(t / 8), 65 * localization, 155 * mapping,
                     .4, 1.1, .3, .7, 2.2, 8]
            usage = [max(0, number * (1 + .14 * math.sin(t * 1.7 + index))) for index, number in enumerate(usage)]
            process = sum(usage) + 1.5
            system = (process + 25 + 8 * math.sin(t / 7)) / 4
            rss = (64 + 2.5 * t) * 1024
            stamp = f'{start_ns // 1000000000 + step // 2}.{5 if step % 2 else 0}'
            output.write(f'{stamp},{(clock + timedelta(seconds=t)).isoformat()},1234,{process:.3f},{rss / 1024 / 4096 * 100:.3f},{rss:.0f},{(2000 + t) * 1024:.0f},40,{system:.3f},' + ','.join(f'{number:.3f}' for number in usage) + '\n')
    print(f'Created synthetic demo with {len(records)} records in {root}')


if __name__ == '__main__':
    main()
