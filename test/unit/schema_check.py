"""Validates request bodies against the field layout in the Hypershield 10.0 user guide (REST examples).

usage: python3 -I schema_check.py policy|nogs < body.json
Prints "ok" or one error per line and exits 1.

The schemas allow only the fields the guide shows for POST /api/hs/v1/policies and
POST /api/hs/v1/network-object-groups, plus spec.virtualNetwork.vrfs on a NOG (read by the app's context refresh).
"""
import json
import sys

import jsonschema

NAME = {"type": "string", "maxLength": 253,
        "pattern": r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$"}
NAMESPACE = {"type": "string", "maxLength": 63, "pattern": r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$"}
LABELS = {"type": "object", "additionalProperties": {"type": "string", "maxLength": 63}}
REFS = {"type": "array", "minItems": 1, "items": {
    "type": "object", "required": ["name"], "additionalProperties": False,
    "properties": {"name": NAME}}}
PROTO_PORT = {"type": "object", "required": ["protocol"], "additionalProperties": False,
              "properties": {"protocol": {"enum": ["TCP", "UDP", "ICMP"]},
                             "port": {"type": "integer", "minimum": 1, "maximum": 65535}},
              "if": {"properties": {"protocol": {"const": "ICMP"}}},
              "then": {"not": {"required": ["port"]}}}

POLICY = {
    "type": "object", "required": ["namespace", "name", "spec"], "additionalProperties": False,
    "properties": {
        "namespace": NAMESPACE, "name": NAME, "labels": LABELS,
        "spec": {"type": "object", "required": ["rules"], "additionalProperties": False, "properties": {
            "rules": {"type": "array", "minItems": 1, "items": {
                "type": "object", "required": ["action", "source", "destination"], "additionalProperties": False,
                "properties": {
                    "description": {"type": "string"},
                    "action": {"enum": ["allow", "deny"]},
                    "source": {"type": "object", "required": ["networkRefs"], "additionalProperties": False,
                               "properties": {"networkRefs": REFS}},
                    "destination": {"type": "object", "required": ["networkRefs"], "additionalProperties": False,
                                    "properties": {"networkRefs": REFS,
                                                   "protoPorts": {"type": "array", "minItems": 1, "items": PROTO_PORT}}},
                }}}}}}}

NOG = {
    "type": "object", "required": ["namespace", "name", "spec"], "additionalProperties": False,
    "properties": {
        "namespace": NAMESPACE, "name": NAME, "labels": LABELS,
        "spec": {"type": "object", "required": ["cidrs"], "additionalProperties": False, "properties": {
            "description": {"type": "string"},
            "cidrs": {"type": "array", "minItems": 1, "items": {"type": "string"}},
            "virtualNetwork": {"type": "object", "additionalProperties": False,
                               "properties": {"vrfs": {"type": "array", "minItems": 1, "items": {"type": "string"}}}},
        }}}}


def main():
    kind = sys.argv[1]
    data = json.load(sys.stdin)
    if kind == "policy":
        docs, schema = [data], POLICY
    else:
        docs, schema = (data if isinstance(data, list) else [data]), NOG
    errors = []
    validator = jsonschema.Draft202012Validator(schema)
    for i, doc in enumerate(docs):
        for e in validator.iter_errors(doc):
            errors.append("doc %d %s: %s" % (i, "/".join(str(p) for p in e.absolute_path), e.message))
    if errors:
        print("\n".join(errors))
        sys.exit(1)
    print("ok")


if __name__ == "__main__":
    main()
