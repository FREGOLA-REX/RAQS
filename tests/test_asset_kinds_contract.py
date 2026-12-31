"""Single source of truth for canonical asset kinds: Python contracts, asset_schema(),
Studio shared TS, and Web TS match bit-for-bit, with 0 retired activation/helper branches."""

from __future__ import annotations

import re
from pathlib import Path
from typing import get_args

import pytest

from raqs import assets, contracts

ROOT = Path(__file__).resolve().parent.parent
STUDIO_ASSET_KINDS = ROOT / "studio" / "src" / "shared" / "asset-kinds.ts"
WEB_ASSET_KINDS = ROOT / "studio" / "web" / "src" / "assets" / "kinds.ts"


def _ts_const_tuple(source: str, name: str) -> tuple[str, ...]:
    match = re.search(rf"export\s+const\s+{re.escape(name)}\s*=\s*\[([\s\S]*?)\]\s*as\s+const", source)
    assert match is not None, f"Missing `export const {name} = [...] as const` in {STUDIO_ASSET_KINDS}"
    return tuple(re.findall(r'"([^"]+)"', match.group(1)))


def _web_kind_record_keys(source: str) -> tuple[str, ...]:
    match = re.search(r"export\s+const\s+KIND\s*:\s*Record<AssetKind,\s*string>\s*=\s*\{([\s\S]*?)\};", source)
    assert match is not None, f"Missing `export const KIND: Record<AssetKind, string>` in {WEB_ASSET_KINDS}"
    return tuple(re.findall(r"^\s*([a-z_]+)\s*:", match.group(1), flags=re.MULTILINE))


def test_python_asset_kinds_match_asset_content_model_field_and_subsets():
    literal_kinds = get_args(contracts.AssetContent.model_fields["kind"].annotation)
    assert literal_kinds == contracts.ASSET_KINDS
    assert contracts.ACTIVE_ASSET_KINDS == contracts.ASSET_KINDS
    assert len(set(contracts.ASSET_KINDS)) == len(contracts.ASSET_KINDS)
    assert set(contracts.ASSET_KINDS).isdisjoint(set(contracts.RETIRED_ASSET_KINDS))
    assert assets.SKILL_KINDS == frozenset(contracts.SKILL_KINDS) == frozenset({"skill"})
    for group in (
        contracts.SKILL_KINDS,
        contracts.LEARNED_KINDS,
        contracts.GUIDANCE_KINDS,
        contracts.MEMORY_ASSET_KINDS,
    ):
        assert len(set(group)) == len(group)
        assert set(group) <= set(contracts.ASSET_KINDS)
    for kind in contracts.ASSET_KINDS:
        validated = contracts.AssetContent(kind=kind, name="Sample", scope="Testing", content={})
        assert validated.kind == kind
    for retired in contracts.RETIRED_ASSET_KINDS:
        with pytest.raises(contracts.Refusal) as exc:
            contracts.AssetContent(kind=retired, name="Retired", scope="Testing", content={})
        assert exc.value.code == "asset_kind_retired"


def test_four_way_canonical_asset_kinds_equality():
    """C4-TDD-TAX-03: 4-way exact set equality across contracts.py, asset_schema(),
    studio/src/shared/asset-kinds.ts, and studio/web/src/assets/kinds.ts."""
    schema_kinds = tuple(branch["properties"]["kind"]["const"] for branch in assets.asset_schema()["oneOf"])
    studio_source = STUDIO_ASSET_KINDS.read_text(encoding="utf-8")
    web_source = WEB_ASSET_KINDS.read_text(encoding="utf-8")
    studio_kinds = _ts_const_tuple(studio_source, "ASSET_KINDS")
    web_kinds = _web_kind_record_keys(web_source)

    assert set(contracts.ASSET_KINDS) == set(schema_kinds) == set(studio_kinds) == set(web_kinds)
    assert contracts.ASSET_KINDS == studio_kinds == web_kinds
    assert 'from "../../../src/shared/asset-kinds.ts"' in web_source
    assert contracts.SKILL_KINDS == _ts_const_tuple(studio_source, "SKILL_KINDS")
    assert contracts.LEARNED_KINDS == _ts_const_tuple(studio_source, "LEARNED_KINDS_LIST")
    assert contracts.GUIDANCE_KINDS == _ts_const_tuple(studio_source, "GUIDANCE_KINDS")
    assert contracts.MEMORY_ASSET_KINDS == _ts_const_tuple(studio_source, "MEMORY_ASSET_KINDS")


def test_zero_retired_activation_or_helper_asset_kind_branches_in_studio_and_web():
    """C4-TDD-TAX-05: Static scan verifies 0 retired `activation` or runtime `helper`
    asset-kind branches in studio/src and studio/web/src."""
    offenders: list[str] = []
    helper_pat = re.compile(r"""["']helper["']""")
    activation_kind_pat = re.compile(r"""\bkind\s*[=!]==?\s*["']activation["']|^\s*activation\s*:""", re.MULTILINE)
    for rel in ("studio/src", "studio/web/src"):
        for path in sorted((ROOT / rel).rglob("*")):
            if not path.is_file() or path.suffix not in (".ts", ".tsx"):
                continue
            text = path.read_text(encoding="utf-8")
            if helper_pat.search(text):
                offenders.append(f"helper:{path.relative_to(ROOT)}")
            if path.name not in ("catalog.ts", "control.ts") and activation_kind_pat.search(text):
                offenders.append(f"activation:{path.relative_to(ROOT)}")
    assert offenders == [], f"Retired asset-kind branches found: {offenders}"
