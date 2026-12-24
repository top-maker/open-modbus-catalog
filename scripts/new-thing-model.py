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
"""Start the Thing Model of a product from the common readings of its category.

    mise run thing-model:new -- <manufacturer/model-number> [--category ID] [--channels N]

Writes products/<manufacturer>/<model-number>/model.tm.json with one tagged
point per common reading. Only what readings.yaml fixes is filled in; every
item that needs a source holds the marker, which check-thing-models.py refuses.
An existing file is never overwritten.
"""

import argparse
from importlib.resources import files
import inspect
import json
from pathlib import Path
import re
import sys

import modpoll_wot
import yaml

from simulation import MARKER, marked_places

ROOT = Path(__file__).resolve().parents[1]


class Refusal(Exception):
    pass


def profile_identifiers():
    """The profile's version field, version and vocabulary namespace, all from the locked modpoll-wot.

    The one place that derives them. The field name is read from the bundled
    profile schema. A release without a public NAMESPACE (0.7) states the
    address only in the code of `instantiate`.
    """
    version = modpoll_wot.Model.profile_version
    schema = files("modpoll_wot").joinpath("schemas", f"acquisition-{version}.json")
    field = next(key for key in json.loads(schema.read_text(encoding="utf-8"))["required"]
                 if key.endswith(":version"))
    namespace = getattr(modpoll_wot, "NAMESPACE", None) or re.search(
        r'contexts\.get\("modpoll"\)\s*!=\s*"([^"]+)"', inspect.getsource(modpoll_wot.instantiate))[1]
    return field, version, namespace


def skeleton_point(tag, units):
    point = {"@type": f"modpoll:reading/{tag}", "type": MARKER, "description": MARKER, "readOnly": MARKER}
    if units:
        point["unit"] = units[0] if len(units) == 1 else MARKER
    # contentType is the only one the profile accepts.
    point["forms"] = [{"contentType": "application/octet-stream"} | dict.fromkeys(
        ("modv:entity", "modv:address", "modv:quantity", "modv:type", "modv:mostSignificantByte",
         "modv:mostSignificantWord", "modpoll:multiplier"), MARKER)]
    return point


def skeleton(readings, dictionary, channels):
    properties = {}
    for reading in readings:
        for channel in range(channels) if "<n>" in reading else [None]:
            tag = reading.replace("<n>", str(channel))
            properties[re.sub(r"[^a-z0-9]", "_", tag).upper()] = skeleton_point(tag, dictionary[reading]["units"])
    field, version, namespace = profile_identifiers()
    return {
        "@context": ["https://www.w3.org/2022/wot/td/v1.1",
                     {"modpoll": namespace, "modv": "https://www.w3.org/2019/wot/modbus",
                      "xsd": "http://www.w3.org/2001/XMLSchema#"}],
        "@type": "tm:ThingModel",
        "title": MARKER,
        "description": f"{MARKER}: hardware, chassis, firmware and register map edition this model applies to",
        field: version,
        "properties": properties,
        "modpoll:acquisition": [dict.fromkeys(("modv:entity", "modv:address", "modv:quantity"), MARKER)
                                | {"modpoll:members": list(properties)}],
    }


def read_yaml(path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def choose_category(product, given, categories):
    if product.is_file():
        recorded = read_yaml(product)["category"]
        if given not in (None, recorded):
            raise Refusal(f"product.yaml has the category {recorded}, not {given}")
        given = recorded
    if given is None:
        raise Refusal("there is no product.yaml; name the category with --category")
    if given not in categories:
        raise Refusal(f"unknown category {given}; categories.yaml has {', '.join(categories)}")
    return given


def create(args):
    slug = r"[a-z0-9]+(?:-[a-z0-9]+)*"
    if not re.fullmatch(f"{slug}/{slug}", args.product):
        raise Refusal("name the product as <manufacturer>/<model-number>, in lower-case kebab-case")
    package = ROOT / "products" / args.product
    categories = read_yaml(ROOT / "categories.yaml")
    category = choose_category(package / "product.yaml", args.category, categories)
    readings = categories[category]["readings"]
    numbered = [reading for reading in readings if "<n>" in reading]
    if numbered and (args.channels is None or args.channels < 1):
        raise Refusal(f"give the number of channels with --channels (at least 1): no list says how many "
                      f"{', '.join(numbered)} a device has")
    if not numbered and args.channels is not None:
        raise Refusal(f"{category} has no numbered readings; leave --channels out")

    dictionary = read_yaml(ROOT / "readings.yaml")
    model = skeleton(readings, dictionary, args.channels)
    package.mkdir(parents=True, exist_ok=True)
    target = package / "model.tm.json"
    try:
        with target.open("x", encoding="utf-8") as stream:
            stream.write(json.dumps(model, indent=2, ensure_ascii=False) + "\n")
    except FileExistsError:
        raise Refusal(f"{target.relative_to(ROOT)} already exists and is not overwritten") from None
    return package, target, model, readings, dictionary


def report(package, target, model, readings, dictionary):
    print(f"Created {target.relative_to(ROOT)}. Fill in each of these from a source:")
    for place in marked_places(model):
        print(f"  {place}")
    for reading in readings:
        if len(units := dictionary[reading]["units"]) > 1:
            print(f"Units of {reading}: {', '.join(units)}")
    print("For a reading the device does not offer, delete its point and its name in modpoll:members; "
          "do not fill it with a guess.")
    if not (package / "product.yaml").is_file():
        print(f"Add {(package / 'product.yaml').relative_to(ROOT)}, which the checks require.")


def main():
    parser = argparse.ArgumentParser(description="Create an unfinished model.tm.json from a category.")
    parser.add_argument("product", help="product ID, <manufacturer>/<model-number>")
    parser.add_argument("--category", help="a category of categories.yaml; default: that of product.yaml")
    parser.add_argument("--channels", type=int, help="number of channels, for numbered readings")
    args = parser.parse_args()
    try:
        report(*create(args))
    except Refusal as refusal:
        print(f"Refused: {refusal}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
