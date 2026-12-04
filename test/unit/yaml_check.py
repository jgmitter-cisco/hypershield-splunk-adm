"""Reads YAML (one or more documents) on stdin, prints them as a JSON list. Uses PyYAML safe_load (YAML 1.1 rules)."""
import json
import sys

import yaml

docs = list(yaml.safe_load_all(sys.stdin.read()))
print(json.dumps(docs))
