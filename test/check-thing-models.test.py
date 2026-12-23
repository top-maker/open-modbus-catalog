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
"""Each static check rejects the bad Thing Model or data it exists for.

Run: uv run --locked --script test/check-thing-models.test.py
"""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from modpoll_wot import point_fingerprints

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location("check_thing_models", SCRIPTS / "check-thing-models.py")
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


def point(address, kind="xsd:unsignedShort", quantity=1, schema="integer", **form):
    return {
        "type": schema,
        "readOnly": True,
        "forms": [{"op": "readproperty", "contentType": "application/octet-stream",
                   "modv:entity": "HoldingRegister", "modv:address": address,
                   "modv:quantity": quantity, "modv:type": kind, **form}],
    }


def model(**properties):
    return {
        "@context": ["https://www.w3.org/2022/wot/td/v1.1",
                     {"modpoll": "https://top-maker.github.io/modpoll/vocab/wot-modbus#",
                      "modv": "https://www.w3.org/2019/wot/modbus",
                      "xsd": "http://www.w3.org/2001/XMLSchema#"}],
        "@type": "tm:ThingModel",
        "title": "Test",
        "modpoll:version": "0.2",
        "properties": properties,
        "modpoll:acquisition": [{"modv:entity": "HoldingRegister", "modv:address": 0, "modv:quantity": 8,
                                 "modpoll:members": list(properties)}],
    }


def data(**initial):
    return {"version": "1", "initial": initial}


class Overlaps(unittest.TestCase):
    def test_separate_points_pass(self):
        self.assertEqual(checks.check_overlaps(model(a=point(0), b=point(1, "xsd:unsignedInt", 2))), [])

    def test_a_point_inside_another_fails(self):
        problems = checks.check_overlaps(model(a=point(0, "xsd:unsignedInt", 2), b=point(1)))
        self.assertEqual(problems, ["a and b overlap at HoldingRegister 1"])

    def test_identical_aliases_pass(self):
        self.assertEqual(checks.check_overlaps(model(a=point(0), b=point(0))), [])

    def test_aliases_that_decode_differently_fail(self):
        self.assertTrue(checks.check_overlaps(model(a=point(0), b=point(0, "xsd:short"))))

    def test_different_bits_of_one_register_pass(self):
        bits = model(a=point(0, "xsd:boolean", schema="boolean", **{"modpoll:bit": 0}),
                     b=point(0, "xsd:boolean", schema="boolean", **{"modpoll:bit": 1}))
        self.assertEqual(checks.check_overlaps(bits), [])


class Ranges(unittest.TestCase):
    def test_a_range_within_the_raw_type_passes(self):
        self.assertEqual(checks.check_ranges(model(a=point(0) | {"minimum": 0, "maximum": 65535})), [])

    def test_a_maximum_beyond_the_raw_type_fails(self):
        self.assertTrue(checks.check_ranges(model(a=point(0) | {"maximum": 65536})))

    def test_the_multiplier_scales_the_raw_range(self):
        scaled = point(0, schema="number", **{"modpoll:multiplier": "0.1"})
        self.assertEqual(checks.check_ranges(model(a=scaled | {"maximum": 6553.5})), [])
        self.assertTrue(checks.check_ranges(model(a=scaled | {"maximum": 6553.6})))

    def test_a_negative_minimum_of_an_unsigned_point_fails(self):
        self.assertTrue(checks.check_ranges(model(a=point(0) | {"minimum": -1})))

    def test_a_minimum_above_the_maximum_fails(self):
        self.assertTrue(checks.check_ranges(model(a=point(0) | {"minimum": 5, "maximum": 4})))


class Data(unittest.TestCase):
    thing_model = model(
        count=point(0) | {"maximum": 1000},
        scaled=point(1, schema="number", **{"modpoll:multiplier": "0.1"}),
        flag=point(2, "xsd:boolean", schema="boolean", **{"modpoll:bit": 0}),
        name=point(3, "xsd:string", 2, schema="string"),
        level=point(5, "xsd:float", 2, schema="number") | {"minimum": 0, "maximum": 100},
    )
    good = dict(count=7, scaled=230.1, flag=True, name="SIM", level=12.5)

    def problems(self, document):
        return checks.check_data(self.thing_model, document)

    def test_values_that_fit_pass(self):
        self.assertEqual(self.problems(data(**self.good)), [])

    def test_a_value_above_the_maximum_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"count": 1001})))

    def test_a_scaled_value_between_raw_steps_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"scaled": 230.15})))

    def test_a_scaled_value_beyond_the_raw_type_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"scaled": 6553.6})))

    def test_a_fraction_for_an_integer_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"count": 1.5})))

    def test_a_wrong_type_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"flag": 1})))

    def test_a_string_beyond_its_registers_fails(self):
        self.assertTrue(self.problems(data(**self.good | {"name": "TOOLONG"})))

    def test_a_missing_point_fails(self):
        initial = dict(self.good)
        del initial["level"]
        self.assertEqual(self.problems(data(**initial)), ["no simulation value for level"])

    def test_a_generator_beyond_the_range_fails(self):
        document = data(**self.good)
        document["generators"] = {"level": {"kind": "sine", "center": 90, "amplitude": 20, "period": 60}}
        self.assertEqual(len(self.problems(document)), 1)

    def test_a_generator_within_the_range_passes(self):
        document = data(**self.good)
        document["generators"] = {"level": {"kind": "ramp", "start": 0, "rate": 1, "minimum": 0, "maximum": 100}}
        self.assertEqual(self.problems(document), [])

    def test_an_identity_point_must_serve_its_constant(self):
        thing_model = model(version=point(0) | {"const": 3})
        self.assertTrue(checks.check_data(thing_model, data(version=4)))


class Package(unittest.TestCase):
    def check(self, thing_model, document):
        with TemporaryDirectory() as directory:
            package = Path(directory)
            (package / "model.tm.json").write_text(json.dumps(thing_model))
            (package / "model.data.json").write_text(json.dumps(document))
            return checks.check(package / "model.tm.json", presets={})

    def test_a_good_package_passes(self):
        self.assertEqual(self.check(model(a=point(0)), data(a=1)), "model.data.json")

    def test_a_profile_violation_fails(self):
        broken = model(a=point(0, "xsd:unsignedInt", 1))  # a 32-bit type in one register
        with self.assertRaises(ValueError):
            self.check(broken, data(a=1))

    def test_a_consistency_problem_fails(self):
        overlapping = model(a=point(0, "xsd:unsignedInt", 2), b=point(1))
        with self.assertRaisesRegex(checks.CheckError, "overlap"):
            self.check(overlapping, data(a=1, b=1))

    def test_data_for_an_unknown_point_fails(self):
        with self.assertRaises(ValueError):
            self.check(model(a=point(0)), data(a=1, b=2))


class PackageRun(unittest.TestCase):
    """Runs the whole script on a temporary catalog with one package."""

    presets = {"default": [{"type": "integer", "value": 1}]}

    def package(self, directory, files):
        package = Path(directory) / "products" / "acme" / "meter"
        package.mkdir(parents=True)
        (package / "product.yaml").write_text("category: three-phase-meter\n")
        for name, content in files.items():
            (package / name).write_text(content if isinstance(content, str) else json.dumps(content))
        return package

    def run_checks(self, files, presets=None):
        with TemporaryDirectory() as directory, patch.object(checks, "ROOT", Path(directory)):
            self.package(directory, files)
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err), patch.object(checks, "load_presets", lambda: presets or self.presets), patch.object(sys, "argv", ["check"]):
                status = checks.main()
            return status, out.getvalue(), err.getvalue()


class FurtherModels(PackageRun):
    """Every Thing Model of a package is checked, with its own data or the presets, and messages name the file."""

    def test_each_file_has_its_own_data_or_preset_values(self):
        status, out, _ = self.run_checks({"model.tm.json": model(a=point(0)), "model.data.json": data(a=1),
                                          "model.full.tm.json": model(a=point(0), b=point(1))})
        self.assertEqual(status, 0)
        self.assertIn("acme/meter/model.tm.json: profile, consistency, model.data.json", out)
        self.assertIn("acme/meter/model.full.tm.json: profile, consistency, three-phase-meter preset", out)

    def test_a_problem_names_the_further_file_and_its_data(self):
        status, _, err = self.run_checks({"model.tm.json": model(a=point(0)), "model.data.json": data(a=1),
                                          "model.full.tm.json": model(a=point(0), b=point(1)),
                                          "model.full.data.json": data(a=1)})
        self.assertEqual(status, 1)
        self.assertIn("acme/meter/model.full.tm.json: model.full.data.json: no simulation value for b", err)
        self.assertNotIn("meter/model.tm.json:", err)

    def test_preset_values_are_checked_on_a_further_file(self):
        status, _, err = self.run_checks({"model.tm.json": model(a=point(0)), "model.data.json": data(a=1),
                                          "model.full.tm.json": model(a=point(0) | {"maximum": 5, "enum": [0]})})
        self.assertEqual(status, 1)
        self.assertIn("model.full.tm.json: three-phase-meter preset: a: 1 is not one of [0]", err)

    def test_the_simulation_script_takes_a_package_or_a_file(self):
        with TemporaryDirectory() as directory:
            package = self.package(directory, {"model.tm.json": model(a=point(0)), "model.full.tm.json": model(b=point(0))})
            for argument, name in ((package, "a"), (package / "model.full.tm.json", "b")):
                result = subprocess.run([sys.executable, str(SCRIPTS / "simulation.py"), str(argument)],
                                        capture_output=True, text=True, check=True)
                self.assertEqual(list(json.loads(result.stdout)["initial"]), [name])


class Records(PackageRun):
    """A lapsed entry of verification.yaml is mentioned and fails nothing."""

    thing_model = model(volts=point(0) | {"unit": "V"}, code=point(1) | {"const": 137})
    fingerprints = point_fingerprints(thing_model)

    def mentions(self, *points, models=None):
        record = [{"date": "2026-01-31", "evidence": "https://example.com/report", "points": list(points)}]
        files = models or {"model.tm.json": self.thing_model}
        status, out, err = self.run_checks({**files, "verification.yaml": record})
        self.assertEqual((status, err), (0, ""))
        return [line for line in out.splitlines() if line.startswith("!")]

    def entry(self, name, **fields):
        return {"name": name, "fingerprint": self.fingerprints[name], **fields}

    def test_a_record_that_fits_is_not_mentioned(self):
        self.assertEqual(self.mentions(self.entry("volts", confirmed=True, unit="V"), self.entry("code", const=137)), [])

    def test_a_record_that_fits_both_thing_models_is_not_mentioned(self):
        files = {"model.tm.json": self.thing_model, "model.full.tm.json": self.thing_model}
        self.assertEqual(self.mentions(self.entry("volts"), models=files), [])

    def test_a_result_belongs_to_the_fingerprint_in_any_file(self):
        files = {"model.tm.json": model(other=point(5)), "model.full.tm.json": self.thing_model}
        self.assertEqual(self.mentions(self.entry("volts") | {"name": "renamed"}, models=files), [])

    def test_a_changed_mapping_is_mentioned(self):
        entry = {"name": "volts", "fingerprint": "pf1:" + "0" * 64}
        self.assertEqual(self.mentions(entry), ["! acme/meter/verification.yaml: 2026-01-31 volts has lapsed: "
                                                "no Thing Model has a point with its fingerprint"])

    def test_a_changed_constant_is_mentioned(self):
        for constant in (138, "137", True):
            self.assertEqual(self.mentions(self.entry("code", const=constant)),
                             ["! acme/meter/verification.yaml: 2026-01-31 code has lapsed: the constant changed"])

    def test_a_changed_unit_leaves_the_point_read_only(self):
        for unit in ({"unit": "kV"}, {}):
            self.assertEqual(self.mentions(self.entry("volts", confirmed=True, **unit)),
                             ["! acme/meter/verification.yaml: 2026-01-31 volts: the confirmed value has lapsed, "
                              "the unit changed; the point counts as read"])

if __name__ == "__main__":
    unittest.main()
