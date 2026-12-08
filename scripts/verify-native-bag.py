import argparse
from collections import Counter
import json
from pathlib import Path
import tempfile
from zipfile import ZipFile

import rosbag2_py
import yaml


def main():
    parser = argparse.ArgumentParser(description='Read an exported ZIP sequentially with native ROS 2 and check cross-file chronology.')
    parser.add_argument('bag', type=Path)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='smart-native-bag-') as directory:
        root = Path(directory)
        with ZipFile(args.bag) as archive:
            for member in archive.infolist():
                assert (root / member.filename).resolve().is_relative_to(root)
            archive.extractall(root)
        metadata_path, = root.rglob('metadata.yaml')
        metadata = yaml.safe_load(metadata_path.read_text())['rosbag2_bagfile_information']
        reader = rosbag2_py.SequentialReader()
        reader.open(rosbag2_py.StorageOptions(uri=str(metadata_path.parent), storage_id='sqlite3'), rosbag2_py.ConverterOptions('', ''))
        previous = first = None
        regressions = []
        counts = Counter()
        while reader.has_next():
            topic, _, time_ns = reader.read_next()
            if previous is not None and time_ns < previous:
                regressions.append({'topic': topic, 'previous_ns': str(previous), 'current_ns': str(time_ns)})
            previous = time_ns
            if first is None:
                first = time_ns
            counts[topic] += 1
        assert sum(counts.values()) == metadata['message_count']
        for topic in metadata['topics_with_message_count']:
            assert counts[topic['topic_metadata']['name']] == topic['message_count']
        assert set(counts) == {topic.name for topic in reader.get_all_topics_and_types()}
        result = json.dumps({'messages': sum(counts.values()), 'database_files': metadata['relative_file_paths'], 'first_ns': str(first), 'last_ns': str(previous), 'topic_counts': dict(counts), 'regressions': regressions}, indent=2) + '\n'
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(result)
        print(result, end='')
        assert not regressions, 'Native ROS 2 playback time regressed'


if __name__ == '__main__':
    main()
