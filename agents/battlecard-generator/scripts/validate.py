# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["jsonschema[format-nongpl]>=4.23,<5"]
# ///
"""Validate public call cards generated from a competitor's website."""

import argparse
import json
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker


def validate(path, validator):
    try:
        cards = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return [str(error)]

    errors = [f"{e.json_path}: {e.message}" for e in validator.iter_errors(cards)]
    if errors:
        return errors
    if not cards:
        return ["Нет подтверждённых карточек. Набор не готов."]

    seen = set()
    for i, card in enumerate(cards):
        key = card["id"]
        competitor, topic, _ = key.split(".")
        if competitor != path.stem or topic != card["topic"]:
            errors.append(f"[{i}] {key}: id не совпадает с именем файла или темой")
        if key in seen:
            errors.append(f"[{i}] {key}: повтор id")
        seen.add(key)
        if any(source["kind"] != "public" for source in card["sources"]):
            errors.append(f"[{i}] {key}: непубличный источник")
    if sum(c["topic"] == "summary" for c in cards) > 1:
        errors.append("Больше одной общей карточки")
    return errors


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("files", type=Path, nargs="+")
    schema = Path(__file__).resolve().parents[1] / "battlecard.schema.json"
    validator = Draft202012Validator(json.loads(schema.read_text()), format_checker=FormatChecker())
    failed = False
    for path in parser.parse_args().files:
        errors = validate(path, validator)
        if errors:
            failed = True
            for error in errors:
                print(f"{path}: {error}")
        else:
            print(f"{path}: формат проверен")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
