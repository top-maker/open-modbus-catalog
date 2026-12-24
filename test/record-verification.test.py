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
"""The record command creates or updates verification.yaml, or refuses and leaves it unchanged.

Run: uv run --locked --script test/record-verification.test.py
"""

from contextlib import redirect_stderr, redirect_stdout
from hashlib import sha256
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from jsonschema import Draft202012Validator
from modpoll_wot import model_fingerprint, point_fingerprints
import yaml

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "record-verification.py"
SCHEMA = json.loads((ROOT / "schema" / "verification.schema.json").read_text(encoding="utf-8"))
EVIDENCE = "https://example.com/report"


def point(address, tag=None, unit=None, **schema):
    prop = {"type": "integer", "readOnly": True, **schema,
            "forms": [{"op": "readproperty", "contentType": "application/octet-stream",
                       "modv:entity": "HoldingRegister", "modv:address": address,
                       "modv:quantity": 1, "modv:type": "xsd:unsignedShort"}]}
    if tag:
        prop["@type"] = f"modpoll:reading/{tag}"
    if unit:
        prop["unit"] = unit
    return prop


def thing_model(**properties):
    return {
        "@context": ["https://www.w3.org/2022/wot/td/v1.1",
                     {"modpoll": "https://top-maker.github.io/modpoll/vocab/wot-modbus#",
                      "modv": "https://www.w3.org/2019/wot/modbus",
                      "xsd": "http://www.w3.org/2001/XMLSchema#"}],
        "@type": "tm:ThingModel",
        "title": "Test",
        "modpoll:version": "0.2",
        "properties": properties,
        "modpoll:acquisition": [{"modv:entity": "HoldingRegister", "modv:address": 0, "modv:quantity": 100,
                                 "modpoll:members": list(properties)}],
    }


MODEL = thing_model(volts=point(0, "voltage", "V"), amps=point(1, "current", "A"),
                    code=point(2, const=137), other=point(3))


def report(model=MODEL, names=None, confirmed=("volts",), version=5, **fields):
    """A report that reads the named points of a Thing Model successfully."""
    prints = point_fingerprints(model)
    points = []
    for name in names or prints:
        entry = {"property": name, "fingerprint": prints[name], "read": "ok",
                 "expected": "confirmed" if name in confirmed else "unchecked"}
        if "const" in model["properties"][name]:
            entry["identity"] = "match"
        points.append(entry)
    return {"reportVersion": version,
            "model": {"sha256": sha256(json.dumps(model).encode()).hexdigest(),
                      "fingerprint": model_fingerprint(model), "source": "local"},
            "tool": {"name": "modpoll", "version": "1.0.0", "interpreter": "0.7.0a4"},
            "transport": "tcp", "date": "2026-01-31", "points": points, **fields}


def changed(document, index, **fields):
    document["points"][index].update(fields)
    return document


class Catalog(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "scripts").mkdir()
        for script in (SCRIPT, SCRIPT.with_name("record-rules.mjs")):
            shutil.copy(script, self.root / "scripts")
        self.records = self.product("acme/meter", "M-100", aliases=["M100 Basic"]) / "verification.yaml"

    def product(self, product_id, number, model=MODEL, **fields):
        package = self.root / "products" / product_id
        package.mkdir(parents=True)
        (package / "product.yaml").write_text(yaml.safe_dump({"modelNumber": number, **fields}))
        (package / "model.tm.json").write_text(json.dumps(model))
        return package

    def command(self, document, *extra, product="acme/meter", nameplate="M-100", evidence=EVIDENCE,
                physical=True):
        path = self.root / "report.json"
        path.write_text(json.dumps(document))
        return ["report.json", "--product", product, "--nameplate", nameplate, "--evidence", evidence,
                *(["--physical-device"] if physical else []), *extra]

    def run_command(self, document, *extra, **options):
        return subprocess.run(
            [sys.executable, str(self.root / "scripts" / SCRIPT.name), *self.command(document, *extra, **options)],
            cwd=self.root, env={**os.environ, "MISE_ORIGINAL_CWD": str(self.root)}, capture_output=True, text=True)

    def accept(self, document, *extra, **options):
        result = self.run_command(document, *extra, **options)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        return result.stdout

    def refuse(self, document, reason, extra=(), **options):
        before = self.records.read_bytes() if self.records.exists() else None
        result = self.run_command(document, *extra, **options)
        self.assertNotEqual(result.returncode, 0)
        self.assertRegex(result.stderr, reason)
        self.assertEqual(self.records.read_bytes() if self.records.exists() else None, before)
        return result.stderr

    def written(self):
        records = yaml.safe_load(self.records.read_text(encoding="utf-8"))
        Draft202012Validator(SCHEMA).validate(records)
        return records


class Accepted(Catalog):
    def test_confirmed_identity_and_common_readings_are_recorded(self):
        out = self.accept(report(environment={"firmware": " 1.02 ", "configuration": "bench", "chassis": "acme/rack"}))
        prints = point_fingerprints(MODEL)
        self.assertEqual(self.written(), [{
            "date": "2026-01-31", "firmware": "1.02", "evidence": EVIDENCE, "points": [
                {"name": "volts", "fingerprint": prints["volts"], "confirmed": True, "unit": "V"},
                {"name": "amps", "fingerprint": prints["amps"]},
                {"name": "code", "fingerprint": prints["code"], "const": 137},
            ]}])
        self.assertIn(self.records.read_text(), out)
        self.assertIn("communication verified (points were read): 3 points", out)
        self.assertIn("value confirmed (a person compared the value): volts", out)
        self.assertIn("functions of the device are not tested", out)
        self.assertIn("cannot detect every", out)

    def test_read_points_only(self):
        out = self.accept(report(confirmed=()))
        self.assertNotIn("confirmed", self.records.read_text())
        self.assertIn("value confirmed (a person compared the value): none", out)

    def test_a_second_report_is_added_and_comments_stay(self):
        self.accept(report())
        before = "# read on the bench\n" + self.records.read_text() + "# end\n"
        self.records.write_text(before)
        self.accept(report(date="2026-02-01"))
        self.assertTrue(self.records.read_text().startswith(before))
        self.assertEqual([record["date"] for record in self.written()], ["2026-01-31", "2026-02-01"])

    def test_the_same_report_twice_changes_nothing(self):
        self.accept(report())
        before = self.records.read_text()
        out = self.accept(report())
        self.assertEqual(self.records.read_text(), before)
        self.assertIn("unchanged", out)

    def test_the_same_date_and_evidence_replaces_only_that_record(self):
        self.accept(report(date="2026-01-01"))
        self.accept(report())
        self.accept(report(date="2026-03-01"))
        first, _, last = ("- date: " + part for part in self.records.read_text().split("- date: ")[1:])
        text = "# top\n" + self.records.read_text().replace('- date: "2026-03-01"', '# third\n- date: "2026-03-01"')
        self.records.write_text(text)
        self.accept(report(confirmed=("volts", "amps")))
        new = self.records.read_text()
        self.assertTrue(new.startswith("# top\n" + first))
        self.assertTrue(new.endswith("# third\n" + last))
        self.assertEqual([record["date"] for record in self.written()], ["2026-01-01", "2026-01-31", "2026-03-01"])
        self.assertTrue(self.written()[1]["points"][1]["confirmed"])

    def test_replacing_the_first_record_keeps_the_comments_around_it(self):
        self.accept(report())
        self.records.write_text("# top\n" + self.records.read_text().rstrip("\n") + "  # last\n")
        self.accept(report(confirmed=("amps",)))
        text = self.records.read_text()
        self.assertTrue(text.startswith("# top\n- date:"))
        self.assertTrue(text.endswith("}  # last\n"))
        self.assertEqual(len(self.written()), 1)

    def test_identity_points_missing_from_the_report_are_noted(self):
        self.assertIn("identity points that the report does not contain: code", self.accept(report(names=["volts"])))
        self.assertNotIn("does not contain", self.accept(report()))

    def test_a_replaced_record_is_said_to_be_replaced(self):
        self.assertNotIn("replaced", self.accept(report()))
        self.assertIn("would be replaced", self.accept(report(confirmed=()), "--dry-run"))
        self.assertIn("replaced", self.accept(report(confirmed=())))

    def test_an_empty_records_file_is_an_empty_list(self):
        self.records.write_text("")
        self.accept(report())
        self.assertEqual(len(self.written()), 1)

    def test_dry_run_writes_nothing(self):
        out = self.accept(report(), "--dry-run")
        self.assertIn('date: "2026-01-31"', out)
        self.assertFalse(self.records.exists())

    def test_an_alias_and_a_nameplate_in_other_case(self):
        self.accept(report(product="acme/meter"), nameplate="  m100 basic ")
        self.assertTrue(self.records.exists())

    def test_products_with_the_same_fingerprint_are_named(self):
        other = self.product("acme/twin", "T-1")
        out = self.accept(report())
        self.assertIn("acme/twin", out)
        self.assertIn("Compare the nameplate", out)
        self.assertFalse((other / "verification.yaml").exists())

    def test_more_than_32_points_keeps_confirmed_and_identity_points(self):
        model = thing_model(**{f"p{i}": point(i, f"r{i}") for i in range(33)}, code=point(40, const="X"))
        self.product("acme/big", "B-1", model)
        self.records = self.root / "products/acme/big/verification.yaml"
        out = self.accept(report(model, confirmed=("p32",)), product="acme/big", nameplate="B-1")
        names = [entry["name"] for entry in self.written()[0]["points"]]
        self.assertEqual(names, [f"p{i}" for i in range(30)] + ["p32", "code"])
        self.assertIn("2 read points with a common reading were left out", out)

    def test_report_version_6_takes_the_constant_from_the_report(self):
        # The locked modpoll-wot does not know version 6: its validation is stood in for.
        model = thing_model(code=point(2, const=137), volts=point(0, "voltage", "V"))
        self.product("acme/six", "S-1", model)
        document = report(model, version=6)
        changed(document, 0, const=137.0)
        spec = importlib.util.spec_from_file_location("record", self.root / "scripts" / SCRIPT.name)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        argv = ["record", *self.command(document, product="acme/six", nameplate="S-1")]
        with patch.object(module, "validate_report") as validate, patch.object(sys, "argv", argv), \
                patch.dict(os.environ, {"MISE_ORIGINAL_CWD": str(self.root)}), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(module.main(), 0)
        validate.assert_called_once_with(document)
        self.records = self.root / "products/acme/six/verification.yaml"
        self.assertEqual(self.written()[0]["points"][0]["const"], 137.0)


def altered(name, **fields):
    """MODEL with one property changed; unit and const do not change a fingerprint."""
    properties = {key: dict(value) for key, value in MODEL["properties"].items()}
    properties[name].update(fields)
    return {**MODEL, "properties": properties}


class OtherModelFile(Catalog):
    """The report was not made with one of the product's present Thing Model files."""

    def read_file(self, model):
        (self.root / "read.tm.json").write_text(json.dumps(model))
        return "--model", "read.tm.json"

    def test_a_unit_or_constant_the_report_does_not_carry_is_not_taken_from_the_product(self):
        for model, names in ((altered("volts", unit="kV"), "volts, code"), (altered("code", const=138), "volts, code")):
            self.assertIn("--model", self.refuse(report(model), f"not made with one of the present.*: {names}"))

    def test_the_file_that_was_read_must_agree_on_unit_and_constant(self):
        for model, name in ((altered("volts", unit="kV"), "volts"), (altered("code", const=138), "code")):
            self.refuse(report(model), f"another unit or constant.*: {name}$", extra=self.read_file(model))

    def test_the_file_that_was_read_must_have_the_hash_of_the_report(self):
        self.refuse(report(altered("volts", unit="kV")), "not the file the report was made with",
                    extra=self.read_file(MODEL))

    def test_an_older_file_that_agrees_is_accepted(self):
        model = {**MODEL, "title": "Older"}
        self.accept(report(model), *self.read_file(model))
        self.assertEqual(self.written()[0]["points"][0]["unit"], "V")

    def test_read_points_without_unit_or_constant_need_no_file(self):
        self.accept(report({**MODEL, "title": "Older"}, names=["amps"], confirmed=()))


class Refused(Catalog):
    def test_wrong_nameplate(self):
        self.refuse(report(), "nameplate", nameplate="M-200")

    def test_unknown_product(self):
        self.refuse(report(), "no product acme/none", product="acme/none")

    def test_another_product_in_the_report(self):
        self.refuse(report(product="acme/twin"), "report names the product acme/twin")

    def test_unsupported_report_version(self):
        self.refuse(report(version=99), "unsupported report version 99")

    def test_foreign_model(self):
        self.refuse(report(thing_model(volts=point(50))), "no Thing Model of acme/meter")

    def test_foreign_point_fingerprint(self):
        self.refuse(changed(report(), 0, fingerprint="pf1:" + "0" * 64), "no Thing Model of acme/meter.*volts")

    def test_unread_point(self):
        self.refuse(changed(report(), 1, read="no-response"), "not read: amps")

    def test_rejected_value(self):
        self.refuse(changed(report(), 1, expected="rejected"), "rejected value: amps")

    def test_identity_mismatch(self):
        self.refuse(changed(report(), 2, identity="mismatch"), "identity mismatch: code")

    def test_identity_point_that_was_not_compared(self):
        document = report()
        del document["points"][2]["identity"]
        self.refuse(document, "identity not compared: code")

    def test_missing_statement_about_the_physical_device(self):
        self.refuse(report(), "physical device.*simulator must not be recorded", physical=False)

    def test_simulator_named_in_the_report(self):
        for environment in ({"firmware": "ModSim 2"}, {"configuration": "against a simulator"}):
            self.refuse(report(environment=environment), "names a simulator")

    def test_link_that_is_not_public_https(self):
        for link in ("http://example.com/r", "https://user:secret@example.com/r", "https:///r", "https://a b", "https://a<b/r", "https://example.com:x/r"):
            stderr = self.refuse(report(), "public HTTPS page", evidence=link)
            self.assertNotIn("secret", stderr)

    def test_what_the_catalog_check_refuses(self):
        for document, field, value in (
                (report(environment={"firmware": "at 192.168.1.20"}), "/0/firmware", "192.168.1.20"),
                (report(date="2999-01-01"), "/0/date", "2999")):
            stderr = self.refuse(document, f"verification.yaml.*{field}: ")
            self.assertNotIn(value, stderr)
        stderr = self.refuse(report(), "/0/evidence: ", evidence="https://meter.local/r")
        self.assertNotIn("meter.local", stderr)
        # Two properties that read the same register share a fingerprint: one point.
        model = thing_model(a=point(0, "voltage"), b=point(0, "current"))
        self.product("acme/double", "D-1", model)
        self.refuse(report(model, confirmed=()), "/0/points/1: the same point", product="acme/double", nameplate="D-1")

    def test_too_many_confirmed_and_identity_points(self):
        model = thing_model(**{f"p{i}": point(i) for i in range(33)})
        self.product("acme/big", "B-1", model)
        self.refuse(report(model, confirmed=tuple(model["properties"])), "33 confirmed and identity points",
                    product="acme/big", nameplate="B-1")

    def test_no_point_to_record(self):
        self.refuse(report(names=["other"], confirmed=()), "nothing to record")

    def test_a_records_file_that_is_not_yaml(self):
        self.records.write_text("- date: [\n")
        self.assertNotIn("Traceback", self.refuse(report(), "Refused"))

    def test_a_records_file_without_a_list_of_records(self):
        for text in ("null\n", "~\n", "---\n", "- 1\n", "- {date: 2026-01-01}\n"):
            self.records.write_text(text)
            self.assertNotIn("Traceback", self.refuse(report(), "not a list of records"))

    def test_text_that_is_not_trimmed_nfc(self):
        model = thing_model(**{" volts": point(0, "voltage", "V")})
        self.product("acme/space", "S-2", model)
        self.refuse(report(model, confirmed=()), "/0/points/0/name: must be trimmed NFC",
                    product="acme/space", nameplate="S-2")
        self.refuse(report(environment={"firmware": "\ufeff1.0"}), "/0/firmware: must be trimmed NFC")

    def test_a_very_long_evidence_link(self):
        self.refuse(report(), "/0/evidence: longer than 2048", evidence="https://example.com/" + "a@" * 2000)

    def test_a_records_file_that_cannot_be_edited_safely(self):
        self.records.write_text('[{date: "2026-01-01", evidence: "https://example.com/a", points: []}]\n')
        self.refuse(report(), "by hand")


if __name__ == "__main__":
    unittest.main()
