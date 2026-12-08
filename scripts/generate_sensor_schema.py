#!/usr/bin/env python3
"""Derive the browser wire schema from the converter's generated descriptors."""
import argparse
import importlib
import json
import os
from pathlib import Path
import sys

os.environ["PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION"] = "python"


def message_json(message):
    scalar = {1: "double", 2: "float", 3: "int64", 4: "uint64", 5: "int32", 6: "fixed64",
              7: "fixed32", 8: "bool", 9: "string", 12: "bytes", 13: "uint32", 15: "sfixed32",
              16: "sfixed64", 17: "sint32", 18: "sint64"}
    result = {"fields": {}}
    for field in message.field:
        item = {"type": scalar.get(field.type, field.type_name), "id": field.number}
        if field.label == 3:
            item["rule"] = "repeated"
        result["fields"][field.name] = item
    if message.oneof_decl:
        result["oneofs"] = {
            oneof.name: {"oneof": [field.name for field in message.field
                                  if field.HasField("oneof_index") and field.oneof_index == index]}
            for index, oneof in enumerate(message.oneof_decl)
        }
    nested = {child.name: message_json(child) for child in message.nested_type}
    nested.update({enum.name: {"values": {value.name: value.number for value in enum.value}}
                   for enum in message.enum_type})
    if nested:
        result["nested"] = nested
    return result


def generate(proto_dir):
    sys.path.insert(0, str(proto_dir.resolve()))
    from google.protobuf.descriptor_pb2 import FileDescriptorProto
    descriptor = importlib.import_module("sensor_log_pb2").DESCRIPTOR
    root = {"nested": {}}
    seen = set()

    def add_file(file):
        if file.name in seen:
            return
        seen.add(file.name)
        for dependency in file.dependencies:
            add_file(dependency)
        source = FileDescriptorProto.FromString(file.serialized_pb)
        namespace = root
        for part in source.package.split("."):
            namespace = namespace.setdefault("nested", {}).setdefault(part, {})
        nested = namespace.setdefault("nested", {})
        nested.update({message.name: message_json(message) for message in source.message_type})
        nested.update({enum.name: {"values": {value.name: value.number for value in enum.value}}
                       for enum in source.enum_type})

    add_file(descriptor)
    return root


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--proto-dir", type=Path,
                        default=Path(__file__).resolve().parents[2] / "carto/scripts/sensorlog_proto")
    parser.add_argument("--output", type=Path,
                        default=Path(__file__).resolve().parents[1] / "src/io/sensor-schema.json")
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(generate(args.proto_dir), indent=2) + "\n")


if __name__ == "__main__":
    main()
