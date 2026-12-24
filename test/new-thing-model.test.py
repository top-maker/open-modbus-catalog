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
"""The skeleton command writes an unfinished Thing Model, which the static checks refuse until it is filled in.

Run: uv run --locked --script test/new-thing-model.test.py
"""

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[1]
CATEGORIES = yaml.safe_load((ROOT / "categories.yaml").read_text(encoding="utf-8"))
READINGS = yaml.safe_load((ROOT / "readings.yaml").read_text(encoding="utf-8"))
MARKER = "__FILL_IN__"
CHANNELS = 2


def numbered(category):
    return any("<n>" in reading for reading in CATEGORIES[category]["readings"])


def filled(model):
    """The skeleton with every marked item filled in, as a contributor would from a register map."""
    model["title"] = "Acme Meter"
    model["description"] = "Acme Meter, firmware 1.0, register map edition 1."
    for address, prop in enumerate(model["properties"].values()):
        prop.update(type="integer", description="Register map, table 1.", readOnly=True)
        if prop.get("unit") == MARKER:
            name = re.sub(r"channel-\d+$", "channel-<n>", prop["@type"].removeprefix("modpoll:reading/"))
            prop["unit"] = READINGS[name]["units"][0]
        form = prop["forms"][0]
        form.update({"modv:entity": "HoldingRegister", "modv:address": address, "modv:quantity": 1,
                     "modv:type": "xsd:unsignedShort", "modv:mostSignificantByte": True,
                     "modv:mostSignificantWord": True})
        del form["modpoll:multiplier"]
    model["modpoll:acquisition"][0].update(
        {"modv:entity": "HoldingRegister", "modv:address": 0, "modv:quantity": len(model["properties"])})
    return model


class Catalog(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for name in ("categories.yaml", "manufacturers.yaml", "readings.yaml", "simulation-presets.yaml"):
            shutil.copy(ROOT / name, self.root)
        shutil.copytree(ROOT / "schema", self.root / "schema")
        shutil.copytree(ROOT / "scripts", self.root / "scripts", ignore=shutil.ignore_patterns("__pycache__"))

    def product(self, product_id, category):
        package = self.root / "products" / product_id
        package.mkdir(parents=True)
        (package / "product.yaml").write_text(yaml.safe_dump({
            "modelNumber": package.name.upper(), "category": category, "description": "Test product",
            "communication": {"protocols": ["modbus-tcp"]},
            "documents": [{"type": "manual", "title": "Manual", "url": "https://example.com/manual.pdf",
                           "reference": "PDF page 1", "sha256": "0" * 64, "retrievedAt": "2026-01-31"}],
        }))
        return package

    def run_script(self, name, *args):
        return subprocess.run([sys.executable, str(self.root / "scripts" / name), *args],
                              capture_output=True, text=True)

    def new(self, *args):
        result = self.run_script("new-thing-model.py", *args)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        return result.stdout

    def refuse(self, reason, *args):
        before = sorted((path, path.read_bytes()) for path in self.root.glob("products/**/*") if path.is_file())
        result = self.run_script("new-thing-model.py", *args)
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stderr, reason)
        self.assertEqual(sorted((path, path.read_bytes()) for path in self.root.glob("products/**/*")
                                if path.is_file()), before)

    def model(self, package):
        return json.loads((package / "model.tm.json").read_text(encoding="utf-8"))


class Skeletons(Catalog):
    def test_each_category_fails_fresh_and_passes_filled(self):
        packages = {}
        for category in CATEGORIES:
            product_id = f"advantech/{category}"
            packages[category] = self.product(product_id, category)
            out = self.new(product_id, *(["--channels", str(CHANNELS)] if numbered(category) else []))

            expected = [reading.replace("<n>", str(channel)) for reading in CATEGORIES[category]["readings"]
                        for channel in (range(CHANNELS) if "<n>" in reading else [None])]
            properties = self.model(packages[category])["properties"]
            self.assertEqual([prop["@type"] for prop in properties.values()],
                             [f"modpoll:reading/{reading}" for reading in expected])
            self.assertIn("delete", out)
            self.assertIn(f"/properties/{next(iter(properties))}/forms/0/modv:address", out)

        fresh = self.run_script("check-thing-models.py", "--markers")
        self.assertEqual(fresh.returncode, 1)
        for category, package in packages.items():
            label = f"advantech/{category}/model.tm.json"
            self.assertIn(f"{label}: /description", fresh.stderr)
            self.assertIn(f"{label}: /modpoll:acquisition/0/modv:address", fresh.stderr)
            for name in self.model(package)["properties"]:
                for item in ("type", "description", "readOnly", "forms/0/modv:entity", "forms/0/modv:address",
                             "forms/0/modv:quantity", "forms/0/modv:type", "forms/0/modv:mostSignificantByte",
                             "forms/0/modv:mostSignificantWord", "forms/0/modpoll:multiplier"):
                    self.assertIn(f"{label}: /properties/{name}/{item} ", fresh.stderr)

        for package in packages.values():
            (package / "model.tm.json").write_text(json.dumps(filled(self.model(package))))
        result = self.run_script("check-thing-models.py")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        rules = (ROOT / "scripts" / "catalog-rules.mjs").as_uri()
        for command in (["node", "--input-type=module", "-e",
                         f"import {{ validateCatalog }} from '{rules}';"
                         f"const {{ errors }} = validateCatalog(new URL('{self.root.as_uri()}/'));"
                         "if (errors.length) { console.error(errors.join('\\n')); process.exit(1); }"],
                        ["node", str(ROOT / "scripts" / "check-wot.mjs"), str(self.root)]):
            result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_only_what_the_dictionary_fixes_is_filled_in(self):
        package = self.product("advantech/meter", "three-phase-meter")
        self.new("advantech/meter")
        properties = {prop["@type"].removeprefix("modpoll:reading/"): prop
                      for prop in self.model(package)["properties"].values()}
        self.assertEqual(properties["frequency"]["unit"], "Hz")
        self.assertEqual(properties["voltage/l1-n"]["unit"], MARKER)
        self.assertNotIn("unit", properties["power-factor/total"])

    def test_a_new_product_takes_the_given_category(self):
        out = self.new("acme/meter", "--category", "single-phase-meter")
        self.assertTrue((self.root / "products" / "acme" / "meter" / "model.tm.json").is_file())
        self.assertIn("product.yaml", out)


class Refusals(Catalog):
    def test_an_existing_thing_model_is_not_overwritten(self):
        package = self.product("advantech/meter", "three-phase-meter")
        (package / "model.tm.json").write_text("{}")
        self.refuse("already exists", "advantech/meter")

    def test_numbered_readings_need_the_channel_count(self):
        self.product("advantech/module", "analog-input-module")
        self.refuse("--channels", "advantech/module")
        self.refuse("--channels", "advantech/module", "--channels", "0")

    def test_channels_for_a_category_without_numbered_readings(self):
        self.product("advantech/meter", "three-phase-meter")
        self.refuse("no numbered readings", "advantech/meter", "--channels", "2")

    def test_an_unknown_category(self):
        self.refuse("unknown category toaster", "acme/meter", "--category", "toaster")

    def test_a_category_is_needed_without_product_yaml(self):
        self.refuse("--category", "acme/meter")

    def test_a_category_other_than_that_of_product_yaml(self):
        self.product("advantech/meter", "three-phase-meter")
        self.refuse("three-phase-meter", "advantech/meter", "--category", "single-phase-meter")

    def test_a_product_id_that_is_not_one(self):
        self.refuse("<manufacturer>/<model-number>", "../meter", "--category", "single-phase-meter")


class Markers(Catalog):
    """Any marker left in a Thing Model or its simulation data fails the check, and each place is named."""

    def fails_at(self, files, *places):
        package = self.product("advantech/meter", "three-phase-meter")
        for name, content in files.items():
            (package / name).write_text(content if isinstance(content, str) else json.dumps(content))
        for args in (["--markers"], []):
            result = self.run_script("check-thing-models.py", *args)
            self.assertEqual(result.returncode, 1)
            for place in places:
                self.assertIn(f"advantech/meter/{place}", result.stderr)

    def test_in_free_text_keys_and_further_models(self):
        self.fails_at({"model.tm.json": {"description": f"Edition {MARKER}."},
                       "model.full.tm.json": {"properties": {MARKER: {"enum": [1, MARKER]}}}},
                      "model.tm.json: /description", f"model.full.tm.json: /properties/{MARKER} ",
                      f"model.full.tm.json: /properties/{MARKER}/enum/1")

    def test_in_simulation_data(self):
        self.fails_at({"model.data.json": {"version": "1", "initial": {"a": MARKER}}},
                      "model.data.json: /initial/a")

    def test_in_a_file_that_is_not_json(self):
        self.fails_at({"model.tm.json": f'{{"modv:address": {MARKER}}}'}, "model.tm.json: not valid JSON")

    def test_none_left_passes(self):
        result = self.run_script("check-thing-models.py", "--markers")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))


if __name__ == "__main__":
    unittest.main()
