"""Where the workspace's data comes from (platform design §188): the built-in data connectors, each with the snapshot
families its downloads made, read from the owners that already hold them. Nothing is stored here: a connector is the
organization's, a snapshot the datasets', and a family is the chain of refreshes `Datasets.family` already follows. The
Studio adds each family's refresh schedule, which it owns."""

from __future__ import annotations

from raqs.contracts import Refusal
from raqs.organization import BUILT_IN, CONNECTORS, current

# The connectors that make datasets: a simulated market, the public A-share download (BaoStock cross-checked with
# AKShare) and Tonghuashun's (§190). Web and plugin connectors bring no datasets.
DATA_CONNECTORS = ("simulated-market", "a-share-market", "ths-market")
# The plugin whose sensitive api_key setting is a connector's key: Studio keeps it, and says on this list whether it is set.
KEY_PLUGINS = {"ths-market": "plugin-tonghuashun-financial-data"}


def connector_of(source: dict) -> str:
    """The connector a snapshot's download came through, by what its source records."""
    if source.get("kind") == "simulated":
        return "simulated-market"
    return (source.get("request") or {}).get("source") or "a-share-market"


def data_sources(datasets, assets) -> dict:
    tree, _ = current(assets)
    names = {**BUILT_IN, **{item["id"]: item["name"] for item in assets.list()}}
    families: dict[str, dict] = {}
    for key in datasets.ids():
        try:
            meta = datasets.metadata(key)
        except Refusal:
            continue
        # A custom factor's computations are no snapshots of market data.
        if meta["source"].get("derived"):
            continue
        root = datasets.family(key)[0]
        families.setdefault(root, {"connector": connector_of(meta["source"]), "ids": []})["ids"].append(key)
    sources = []
    for connector in DATA_CONNECTORS:
        spec = CONNECTORS[connector]
        agents = sorted(names.get(node, node) for node, entry in tree.nodes.items() if connector in entry.connectors)
        rows = []
        for root, family in families.items():
            if family["connector"] != connector:
                continue
            newest = datasets.latest(root)
            meta = datasets.metadata(newest)
            rows.append({"root": root, "ids": datasets.family(root), "snapshots": len(family["ids"]),
                         "newest": {"id": newest, "name": meta["source"].get("name"), "start": meta.get("start"), "end": meta.get("end"), "instruments": len(meta.get("instruments") or [])}})
        rows.sort(key=lambda row: row["newest"]["end"] or "", reverse=True)
        status = "off" if not agents else {"network": "needs_network", "key": "needs_key"}.get(spec.get("needs") or "", "available")
        sources.append({"id": connector, "name": spec["name"], "provides": spec["provides"], "needs": spec.get("needs"), "status": status, "agents": agents, "families": rows, **({"plugin": KEY_PLUGINS[connector]} if connector in KEY_PLUGINS else {})})
    return {"sources": sources}
