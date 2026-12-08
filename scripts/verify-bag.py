import argparse
from collections import Counter, defaultdict, deque
from decimal import Decimal, ROUND_HALF_UP
import gzip
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile
import zipfile

from ruamel.yaml import YAML
from rosbags.highlevel import AnyReader
from rosbags.typesys import Stores, get_typestore


def equal_number(actual, expected, tolerance=0):
    if math.isnan(expected):
        assert math.isnan(float(actual)), (actual, expected)
    elif math.isinf(expected):
        assert actual == expected, (actual, expected)
    else:
        assert math.isclose(actual, expected, rel_tol=tolerance, abs_tol=tolerance), (actual, expected)


def equal_vector(actual, expected):
    for axis in 'xyz':
        equal_number(getattr(actual, axis), getattr(expected, axis))


def equal_pose(actual, expected):
    equal_vector(actual.position, expected.translation)
    values = [getattr(expected.rotation, axis) for axis in 'xyzw']
    norm = math.hypot(*values)
    for axis, value in zip('xyzw', values):
        equal_number(getattr(actual.orientation, axis), value / norm, 1e-14)


def stamp_ns(header):
    return header.stamp.sec * 1_000_000_000 + header.stamp.nanosec


def source_entries(path, entry_type):
    with path.open('rb') as stream:
        assert struct.unpack('<Q', stream.read(8))[0] == 0x7B1D1F7B5BF501DB
        while prefix := stream.read(8):
            assert len(prefix) == 8, 'Verifier requires a complete source recording.'
            length = struct.unpack('<Q', prefix)[0]
            raw = stream.read(length)
            assert len(raw) == length
            entry = entry_type()
            entry.ParseFromString(gzip.decompress(raw))
            yield entry


def expected_messages(sources, entry_type, include_raw_point_clouds=True):
    expected = defaultdict(list)
    count = 0
    for source in sources:
        for entry in source_entries(source, entry_type):
            count += 1
            kind = entry.WhichOneof('sensor_data')
            value = getattr(entry, kind) if kind else None
            if kind in ('imu', 'odometry'):
                timestamp = value.timestamp * 100
                expected['/imu' if kind == 'imu' else '/odom'].append((timestamp, value))
            elif kind == 'localization':
                timestamp = value.fixed_frame_pose.timestamp * 100
                expected['/localization'].append((timestamp, value))
                expected['/smart/localization_meta'].append((timestamp, value))
            elif kind == 'wheel_motion':
                timestamp = int((Decimal.from_float(value.timestamp) * 1_000_000_000).to_integral_value(rounding=ROUND_HALF_UP))
                for topic in ('/wheel_speeds', '/wheel_motion'):
                    expected[topic].append((timestamp, value))
            elif kind == 'lidar_scan' and include_raw_point_clouds:
                side = 'right' if 'right' in entry.sensor_id else 'left'
                expected['/points_' + side].append((value.timestamp_stop_ns, value))
    return {topic: deque(sorted(values, key=lambda item: item[0])) for topic, values in expected.items()}, count


def verify(args):
    sys.path.insert(0, str(args.proto_dir.resolve()))
    from sensor_log_pb2 import SensorLogEntry

    with zipfile.ZipFile(args.bag) as archive:
        manifest_name, = [name for name in archive.namelist() if name.endswith('/manifest.json')]
        export_options = json.loads(archive.read(manifest_name)).get('export_options', {})
    expected, source_count = expected_messages(args.sources, SensorLogEntry, export_options.get('include_raw_point_clouds', True))
    expected_counts = {topic: len(values) for topic, values in expected.items()}
    recovered = defaultdict(dict)
    counts = Counter()
    compared_rays = 0
    with tempfile.TemporaryDirectory(prefix='smart-bag-verify-') as directory:
        root = Path(directory)
        with zipfile.ZipFile(args.bag) as archive:
            for member in archive.infolist():
                target = (root / member.filename).resolve()
                assert target.is_relative_to(root), 'Unsafe archive path'
            archive.extractall(root)
        metadata_path, = root.rglob('metadata.yaml')
        bag = metadata_path.parent
        metadata = YAML(typ='safe').load(metadata_path.read_text())['rosbag2_bagfile_information']
        manifest = json.loads((bag / 'manifest.json').read_text())
        assert manifest['counts']['source_records'] == source_count
        modern = manifest.get('version', 1) >= 2
        archive_enabled = manifest.get('source_archive', {}).get('enabled', True)
        if modern:
            expected.pop('/wheel_speeds', None)
            expected.pop('/smart/localization_meta', None)
            if not manifest['export_options']['include_raw_point_clouds']:
                expected.pop('/points_left', None)
                expected.pop('/points_right', None)
            expected_counts = {topic: len(values) for topic, values in expected.items()}
        previous = None
        db_total = 0
        database_proof = []
        for filename in metadata['relative_file_paths']:
            with sqlite3.connect(bag / filename) as database:
                assert database.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                times = [row[0] for row in database.execute('SELECT timestamp FROM messages ORDER BY id')]
                assert times == sorted(times), 'Insertion order regressed'
                assert previous is None or previous <= times[0], 'Split database order regressed'
                previous = times[-1]
                declared, = [item for item in metadata['files'] if item['path'] == filename]
                assert declared['message_count'] == len(times)
                assert declared['starting_time']['nanoseconds_since_epoch'] == times[0]
                assert declared['duration']['nanoseconds'] == times[-1] - times[0]
                db_total += len(times)
                database_proof.append({'path': filename, 'messages': len(times), 'first_ns': str(times[0]), 'last_ns': str(times[-1])})
        first = last = None
        with AnyReader([bag], default_typestore=get_typestore(Stores.ROS2_HUMBLE)) as reader:
            for connection, timestamp, raw in reader.messages():
                message = reader.deserialize(raw, connection.msgtype)
                topic = connection.topic
                counts[topic] += 1
                first = timestamp if first is None else min(first, timestamp)
                last = timestamp if last is None else max(last, timestamp)
                if topic == '/smart/source_chunks':
                    match = re.fullmatch(r'smart-source-v1;source=(\d+);offset=(\d+)', message.layout.dim[0].label)
                    assert match and message.layout.data_offset == 0
                    ordinal, offset = map(int, match.groups())
                    assert offset not in recovered[ordinal]
                    recovered[ordinal][offset] = bytes(message.data)
                elif topic in expected:
                    expected_time, original = expected[topic].popleft()
                    assert timestamp == expected_time, (topic, timestamp, expected_time)
                    if hasattr(message, 'header'):
                        assert stamp_ns(message.header) == expected_time
                    if topic == '/imu':
                        assert message.header.frame_id == 'BASE_LINK'
                        equal_vector(message.angular_velocity, original.angular_velocity)
                        equal_vector(message.linear_acceleration, original.linear_acceleration)
                    elif topic == '/odom':
                        equal_pose(message.pose.pose, original.pose)
                        equal_vector(message.twist.twist.linear, original.linear_velocity)
                        equal_vector(message.twist.twist.angular, original.angular_velocity)
                    elif topic == '/localization':
                        equal_pose(message.pose.pose if modern else message.pose, original.fixed_frame_pose.pose)
                        if modern:
                            equal_number(message.pose.covariance[0], original.localization_status)
                            equal_number(message.pose.covariance[1], original.scan_match_score)
                    elif topic == '/smart/localization_meta':
                        value = json.loads(message.data)
                        assert value['status'] == original.localization_status
                        score = value['score']
                        equal_number(float(score), original.scan_match_score)
                    elif topic == '/wheel_speeds':
                        equal_number(message.vector.x, original.left_speed_mmps / 1000)
                        equal_number(message.vector.y, original.right_speed_mmps / 1000)
                    elif topic == '/wheel_motion':
                        twist = message.twist.twist if modern else message.twist
                        equal_number(twist.linear.x, original.linear_velocity_mps)
                        equal_number(twist.angular.z, original.angular_velocity_radps)
                        if modern:
                            equal_number(message.pose.pose.position.x, original.left_speed_mmps)
                            equal_number(message.pose.pose.position.y, original.right_speed_mmps)
                    elif topic.startswith('/points_'):
                        assert message.width == len(original.points)
                        assert message.height == 1 and not message.is_bigendian
                        fields = {field.name: field.offset for field in message.fields}
                        data = bytes(message.data)
                        for index, point in enumerate(original.points):
                            offset = index * message.point_step
                            for name, value in [('angle', point.angle_rad), ('range', point.distance_m), ('intensity', point.intensity)]:
                                equal_number(struct.unpack_from('<d', data, offset + fields[name])[0], value)
                            lo = struct.unpack_from('<I', data, offset + fields['timestamp_ns_low'])[0]
                            hi = struct.unpack_from('<I', data, offset + fields['timestamp_ns_high'])[0]
                            assert lo + (hi << 32) == point.timestamp_ns
                            sec = struct.unpack_from('<i', data, offset + fields['time_sec'])[0]
                            ns = struct.unpack_from('<I', data, offset + fields['time_nanosec'])[0]
                            assert sec * 1_000_000_000 + ns == point.timestamp_ns
                            equal_number(struct.unpack_from('<d', data, offset + fields['time'])[0], (point.timestamp_ns - expected_time) / 1e9)
                            compared_rays += 1
        assert all(not values for values in expected.values()), 'Missing typed messages'
        assert sum(counts.values()) == metadata['message_count'] == db_total
        for topic, count in expected_counts.items():
            assert counts[topic] == count
        for item in metadata['topics_with_message_count']:
            assert counts[item['topic_metadata']['name']] == item['message_count']
        assert first == metadata['starting_time']['nanoseconds_since_epoch']
        assert last - first == metadata['duration']['nanoseconds']
        hashes = []
        for ordinal, source in enumerate(args.sources):
            reconstructed = bytearray()
            for offset, data in sorted(recovered[ordinal].items()):
                assert offset == len(reconstructed)
                reconstructed.extend(data)
            original = source.read_bytes()
            if archive_enabled:
                assert reconstructed == original, 'Complete source archive differs'
            else:
                assert not reconstructed
            hashes.append({'source': source.name, 'bytes': len(original), 'sha256': hashlib.sha256(original).hexdigest(), 'archive_recovered': archive_enabled})
    return {'result': 'passed', 'bag': str(args.bag), 'source_records': source_count, 'messages_deserialized': sum(counts.values()), 'typed_counts_compared': expected_counts, 'rays_compared': compared_rays, 'topics': dict(counts), 'databases': database_proof, 'sources': hashes}


def main():
    parser = argparse.ArgumentParser(description='Independently verify a complete Smart browser export against its source ProtoStream files.')
    parser.add_argument('bag', type=Path)
    parser.add_argument('sources', nargs='+', type=Path)
    parser.add_argument('--proto-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    result = json.dumps(verify(args), indent=2) + '\n'
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(result)
    print(result, end='')


if __name__ == '__main__':
    main()
