# /// script
# requires-python = ">=3.12"
# dependencies = [
#     "modpoll-wot==0.7.0a4",
#     "pyyaml==6.0.3",
# ]
#
# [tool.uv]
# prerelease = "allow"
# ///
"""Create or update a product's verification.yaml from a `modpoll --report` file.

    mise run verification:record -- <report> --product <manufacturer/slug> \
        --nameplate <model number> --evidence <https page> --physical-device [--model FILE] [--dry-run]

The record is printed before it is written. A refusal writes nothing and exits non-zero.
The locked modpoll-wot validates the report, so it decides which report versions are accepted.
"""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unicodedata

import yaml

from modpoll_wot import identity_result, model_fingerprint, point_fingerprints, validate_report

ROOT = Path(__file__).resolve().parents[1]
MAX_POINTS = 32  # as in schema/verification.schema.json
SIMULATOR = re.compile(r"simulat|emulat|modsim", re.IGNORECASE)


class Refusal(ValueError):
    """Why no record is written."""


def clean(text):
    """Text as the catalog check accepts it: trimmed NFC."""
    return unicodedata.normalize("NFC", text).strip()


def callers_path(path):
    """A relative path is meant from the caller's directory, not from where mise runs the task."""
    return Path(os.environ.get("MISE_ORIGINAL_CWD") or ".") / path


def read_report(path):
    report = json.loads(callers_path(path).read_text(encoding="utf-8"))
    validate_report(report)
    return report


def check_environment(report):
    for key, text in report.get("environment", {}).items():
        if SIMULATOR.search(text):
            raise Refusal(f"the report's environment {key} names a simulator; a simulated read must not be recorded")


def check_product(product_id, nameplate, report):
    package = ROOT / "products" / product_id
    if not re.fullmatch(r"[a-z0-9-]+/[a-z0-9-]+", product_id) or not (package / "product.yaml").is_file():
        raise Refusal(f"there is no product {product_id}")
    product = yaml.safe_load((package / "product.yaml").read_text(encoding="utf-8"))
    names = [product["modelNumber"], *product.get("aliases", [])]
    if nameplate.strip().casefold() not in (name.strip().casefold() for name in names):
        raise Refusal(f"the nameplate model number is not one of {product_id}: {', '.join(names)}")
    if report.get("product", product_id) != product_id:
        raise Refusal(f"the report names the product {report['product']}, not {product_id}")
    return package


def check_reads(report):
    failures = {
        "not read": lambda point: point["read"] != "ok",
        "rejected value": lambda point: point["expected"] == "rejected",
        "identity mismatch": lambda point: point.get("identity") == "mismatch",
    }
    problems = [f"{label}: {', '.join(names)}" for label, failed in failures.items()
                if (names := [point["property"] for point in report["points"] if failed(point)])]
    if problems:
        raise Refusal("; ".join(problems))


def fit(package, report):
    """The properties and point fingerprints of the product's Thing Model that the report fits,
    and whether that file is the very one the report was made with."""
    # The exact file that was read first, then the default one.
    files = sorted(package.glob("model*.tm.json"), key=lambda path: (
        sha256(path.read_bytes()).hexdigest() != report["model"]["sha256"], path.name != "model.tm.json", path.name))
    reasons = []
    for path in files:
        thing_model = json.loads(path.read_text(encoding="utf-8"))
        if model_fingerprint(thing_model) != report["model"]["fingerprint"]:
            reasons.append(f"{path.name}: another model fingerprint")
        prints = point_fingerprints(thing_model)
        foreign = [point["property"] for point in report["points"] if point["fingerprint"] not in prints.values()]
        if foreign:
            reasons.append(f"{path.name}: no point with the fingerprint of {', '.join(foreign)}")
        elif model_fingerprint(thing_model) == report["model"]["fingerprint"]:
            exact = sha256(path.read_bytes()).hexdigest() == report["model"]["sha256"]
            return thing_model["properties"], prints, exact
    raise Refusal(f"no Thing Model of {package.parent.name}/{package.name} fits the report ({'; '.join(reasons)})")


def check_source(model_path, exact, report, properties, points):
    """Refuse a unit or constant that the file which was read may not have had: no fingerprint holds them."""
    reported = {point["fingerprint"]: point for point in report["points"]}
    if model_path is None:
        unproven = [] if exact else [
            entry["name"] for entry in points
            if "unit" in entry or "const" in entry and "const" not in reported[entry["fingerprint"]]]
        if unproven:
            raise Refusal("the report was not made with one of the present Thing Model files and does not hold "
                          f"the unit or constant of: {', '.join(unproven)}. Pass the file that was read "
                          "with --model")
        return
    data = callers_path(model_path).read_bytes()
    if sha256(data).hexdigest() != report["model"]["sha256"]:
        raise Refusal("--model is not the file the report was made with: its SHA-256 differs")
    read = json.loads(data)
    prints = point_fingerprints(read)

    def agrees(entry):
        name = reported[entry["fingerprint"]]["property"]
        if prints.get(name) != entry["fingerprint"]:
            return False
        was, now = read["properties"][name], properties[entry["name"]]
        return (was.get("unit") == now.get("unit") and ("const" in was) == ("const" in now)
                and ("const" not in now or identity_result(now["const"], was["const"]) == "match"))

    if differing := [entry["name"] for entry in points if not agrees(entry)]:
        raise Refusal("the file that was read has another unit or constant than the product's Thing Model: "
                      f"{', '.join(differing)}")


def sharing_products(package, fingerprint):
    return sorted({f"{other.parent.parent.name}/{other.parent.name}"
                   for other in ROOT.glob("products/*/*/model*.tm.json")
                   if other.parent != package
                   and model_fingerprint(json.loads(other.read_text(encoding="utf-8"))) == fingerprint})


def is_common_reading(prop):
    types = prop.get("@type", [])
    return any(tag.startswith("modpoll:reading/") for tag in (types if isinstance(types, list) else [types]))


def record_points(report, properties, prints):
    """The entries of the record, in the report's order, and how many common readings did not fit."""
    entries, uncompared, changed = [], [], []
    for point in report["points"]:
        matches = [name for name, fingerprint in prints.items() if fingerprint == point["fingerprint"]]
        name = point["property"] if point["property"] in matches else matches[0]
        prop = properties[name]
        entry = {"name": name, "fingerprint": point["fingerprint"]}
        confirmed = point["expected"] == "confirmed"
        if confirmed:
            entry["confirmed"] = True
            if "unit" in prop:
                entry["unit"] = prop["unit"]
        if "const" in prop:
            # Report version 6 states the constant that was compared; version 5 does not.
            entry["const"] = point.get("const", prop["const"])
            if point.get("identity") != "match":
                uncompared.append(name)
            elif identity_result(prop["const"], entry["const"]) != "match":
                changed.append(name)
        required = confirmed or "const" in prop
        if required or is_common_reading(prop):
            entries.append((required, entry))
    if uncompared:
        raise Refusal(f"identity not compared: {', '.join(uncompared)}")
    if changed:
        raise Refusal(f"the report compared another constant than the Thing Model has: {', '.join(changed)}")
    room = MAX_POINTS - sum(required for required, _ in entries)
    if room < 0:
        raise Refusal(f"{MAX_POINTS - room} confirmed and identity points exceed the limit of {MAX_POINTS}")
    kept = []
    for required, entry in entries:
        if required or room > 0:
            kept.append(entry)
            room -= not required
    if not kept:
        raise Refusal("nothing to record: no identity, confirmed or common reading point was read")
    return kept, len(entries) - len(kept)


def check_record(record, label):
    """Refuse what the catalog check would refuse: record-rules.mjs holds the rules of both."""
    result = subprocess.run(["node", str(ROOT / "scripts" / "record-rules.mjs")], input=json.dumps([record]),
                            capture_output=True, encoding="utf-8")
    if result.returncode or not result.stdout:
        raise Refusal("the record rules did not run")
    if problems := json.loads(result.stdout):
        raise Refusal(f"the new record of {label}: {'; '.join(problems)}")


def dump(record):
    """One record in the layout of the README; JSON scalars are YAML scalars."""
    def scalar(value):
        return json.dumps(value, ensure_ascii=False)

    lines = [f"- date: {scalar(record['date'])}"]
    if "firmware" in record:
        lines.append(f"  firmware: {scalar(record['firmware'])}")
    lines.append(f"  evidence: {scalar(record['evidence'])}")
    lines.append("  points:")
    for point in record["points"]:
        fields = ", ".join(f"{field}: {scalar(value)}" for field, value in point.items())
        lines.append(f"  - {{ {fields} }}")
    return "\n".join(lines) + "\n"


def end_of(node):
    """Where a YAML node's own text ends; a block collection's end mark lies beyond later comments."""
    if isinstance(node, yaml.ScalarNode) or node.flow_style:
        return node.end_mark.index
    children = [part for pair in node.value for part in pair] if isinstance(node, yaml.MappingNode) else node.value
    return max(map(end_of, children))


def key(record):
    return str(record["date"]), record["evidence"]


def update(text, record):
    """The new text of verification.yaml, or None when it already holds the record,
    and whether it replaces a record.

    Only the text of a replaced record changes; anything else is appended.
    """
    root = yaml.compose(text)
    # A file without any content is an empty list; `null` is not.
    records = [] if root is None else yaml.safe_load(text)
    if not isinstance(records, list) or not all(
            isinstance(item, dict) and {"date", "evidence"} <= item.keys() for item in records):
        raise Refusal("verification.yaml is not a list of records; edit it by hand")
    records = [{**item, "date": str(item["date"])} for item in records]
    matches = [index for index, item in enumerate(records) if key(item) == key(record)]
    if len(matches) > 1:
        raise Refusal("verification.yaml holds this date and evidence more than once; edit it by hand")
    if matches and records[matches[0]] == record:
        return None, False
    if root is not None and root.flow_style:
        raise Refusal("verification.yaml is not a block list; edit it by hand")
    indent = " " * (root.start_mark.column if root is not None else 0)
    block = "".join(indent + line for line in dump(record).splitlines(keepends=True))
    if matches:
        item = root.value[matches[0]]
        # The record's text starts on the line of its "- ".
        start = text.rfind("\n" + indent + "-", 0, item.start_mark.index) + 1
        end = start + len(text[start:end_of(item)].rstrip())
        new = text[:start] + block.rstrip("\n") + text[end:]
        records[matches[0]] = record
    else:
        new = text + ("\n" if text and not text.endswith("\n") else "") + block
        records.append(record)
    # Never write a file that does not read back as intended.
    if [{**item, "date": str(item["date"])} for item in yaml.safe_load(new)] != records:
        raise Refusal("verification.yaml cannot be updated safely; edit it by hand")
    return new, bool(matches)


def describe(points):
    confirmed = [point["name"] for point in points if point.get("confirmed")]
    return (f"communication verified (points were read): {len(points)} points\n"
            f"value confirmed (a person compared the value): {', '.join(confirmed) or 'none'}\n"
            "Both concern Modbus communication and common readings only; "
            "the functions of the device are not tested.")


def run(args):
    if not args.physical_device:
        raise Refusal("state with --physical-device that a physical device was read; "
                      "a report from a simulator must not be recorded")
    report = read_report(args.report)
    check_environment(report)
    package = check_product(args.product, args.nameplate, report)
    check_reads(report)
    properties, prints, exact = fit(package, report)
    points, left_out = record_points(report, properties, prints)
    check_source(args.model, exact, report, properties, points)
    record = {"date": report["date"]}
    if firmware := clean(report.get("environment", {}).get("firmware", "")):
        record["firmware"] = firmware
    record |= {"evidence": clean(args.evidence), "points": points}
    path = package / "verification.yaml"
    label = path.relative_to(ROOT).as_posix()
    check_record(record, label)
    new, replaces = update(path.read_bytes().decode("utf-8") if path.exists() else "", record)

    print(dump(record))
    print(describe(points))
    if left_out:
        print(f"{left_out} read points with a common reading were left out: a record holds at most {MAX_POINTS}.")
    read = {point["fingerprint"] for point in report["points"]}
    if unread := [name for name, prop in properties.items()
                  if "const" in prop and name in prints and prints[name] not in read]:
        print(f"Note: {args.product} has identity points that the report does not contain: {', '.join(unread)}.")
    if others := sharing_products(package, report["model"]["fingerprint"]):
        print(f"Same model fingerprint: {', '.join(others)}. Compare the nameplate with {args.product} again.")
    print("This command cannot detect every simulator: the reviewer checks the evidence page.")
    if new is None:
        print(f"{label} is unchanged: it already holds this record.")
    elif args.dry_run:
        print(f"Dry run: {label} was not written.")
        if replaces:
            print("The record of this date and evidence would be replaced.")
    else:
        path.write_bytes(new.encode("utf-8"))
        print(f"Wrote {label}.")
        if replaces:
            print("The earlier record of this date and evidence was replaced.")


def main():
    parser = argparse.ArgumentParser(description="Create or update verification.yaml from a modpoll report.")
    parser.add_argument("report", help="report file written by `modpoll --report`")
    parser.add_argument("--product", required=True, help="product ID, manufacturer/slug")
    parser.add_argument("--nameplate", required=True, help="model number read from the device's nameplate")
    parser.add_argument("--evidence", required=True, help="public HTTPS page with the evidence")
    parser.add_argument("--physical-device", action="store_true", help="state that a physical device was read")
    parser.add_argument("--model", help="the Thing Model file that was read, when the product's files have changed")
    parser.add_argument("--dry-run", action="store_true", help="show the record and write nothing")
    args = parser.parse_args()
    try:
        run(args)
    except (ValueError, OSError, yaml.YAMLError) as error:  # Refusal, and unreadable or invalid files
        print(f"Refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
