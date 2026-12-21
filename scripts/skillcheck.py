#!/usr/bin/env python3
"""Validate skill folders against the Agent Skills spec (agentskills.io/specification).

Usage: skillcheck.py <skills-root>...   (each root holds <name>/SKILL.md folders)
Also reports loose *.md files in a root, which no agent loads.
"""
import re
import sys
from pathlib import Path

import yaml

NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SPEC_FIELDS = {"name", "description", "license", "compatibility", "metadata", "allowed-tools"}


def check(skill_md: Path) -> list[str]:
    problems: list[str] = []
    text = skill_md.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        return ["no YAML frontmatter"]
    end = text.find("\n---", 4)
    if end < 0:
        return ["unterminated frontmatter"]
    try:
        fm = yaml.safe_load(text[4:end]) or {}
    except yaml.YAMLError as e:
        return [f"frontmatter YAML error: {e}".splitlines()[0]]
    if not isinstance(fm, dict):
        return ["frontmatter is not a mapping"]
    name = fm.get("name")
    folder = skill_md.parent.name
    if not isinstance(name, str) or not name:
        problems.append("missing name")
    else:
        if len(name) > 64 or not NAME_RE.match(name):
            problems.append(f"name {name!r} violates [a-z0-9-] rules")
        if name != folder:
            problems.append(f"name {name!r} != folder {folder!r}")
    desc = fm.get("description")
    if not isinstance(desc, str) or not desc.strip():
        problems.append("missing description")
    elif len(desc) > 1024:
        problems.append(f"description {len(desc)} chars > 1024")
    comp = fm.get("compatibility")
    if comp is not None and (not isinstance(comp, str) or len(comp) > 500):
        problems.append("compatibility not a string <= 500 chars")
    meta = fm.get("metadata")
    if meta is not None:
        if not isinstance(meta, dict):
            problems.append("metadata is not a map")
        elif any(not isinstance(v, str) for v in meta.values()):
            problems.append("metadata has non-string values")
    extra = sorted(set(fm) - SPEC_FIELDS)
    if extra:
        # Claude Code extensions are fine for Claude Code; other agents ignore them.
        problems.append(f"note: non-spec fields {extra}")
    lines = text.count("\n")
    if lines > 500:
        problems.append(f"note: {lines} lines (spec suggests < 500)")
    return problems


def main() -> int:
    bad = 0
    for root in map(Path, sys.argv[1:]):
        if not root.is_dir():
            continue
        for entry in sorted(root.iterdir()):
            if entry.is_file() and entry.suffix == ".md":
                print(f"LOOSE  {entry}")
                bad += 1
            elif entry.is_dir() and not entry.name.startswith("."):
                md = entry / "SKILL.md"
                if not md.is_file():
                    print(f"NOSKILL {entry}")
                    continue
                probs = check(md)
                errors = [p for p in probs if not p.startswith("note:")]
                bad += bool(errors)
                if probs:
                    print(f"{'FAIL' if errors else 'note'}  {entry}: {'; '.join(probs)}")
    print(f"-- {bad} problem(s)")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
