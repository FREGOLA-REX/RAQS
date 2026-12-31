"""Engine operator entry points. Studies run in the agent plane; adoption and final evaluation stay here."""

from __future__ import annotations

import argparse
import json
import logging
from pathlib import Path

from raqs.app import App
from raqs.contracts import AssetContent, Protocol, Settings, TaskRequest
from raqs.data import ingest_report, simulated_market
from raqs.market_data import INDEXES


def parser():
    root = argparse.ArgumentParser(prog="raqs")
    root.add_argument("--root", type=Path, default=Path(".raqs"))
    root.add_argument("--config", type=Path)
    commands = root.add_subparsers(dest="command", required=True)
    commands.add_parser("catalog")
    engine = commands.add_parser("engine")
    engine.add_argument("--socket", type=Path, required=True)
    simulation = commands.add_parser("simulate")
    simulation.add_argument("--seed", type=int, default=17)
    simulation.add_argument("--assets", type=int, default=8)
    simulation.add_argument("--days", type=int, default=160)
    market = commands.add_parser("fetch")
    market.add_argument("--start", required=True)
    market.add_argument("--end", required=True)
    market.add_argument("--index", choices=list(INDEXES))
    market.add_argument("--symbols", nargs="*", default=[])
    market.add_argument("--frequency", choices=["day", "5", "15", "30", "60"], default="day")
    market.add_argument("--source", choices=["a-share-market", "ths-market"], default="a-share-market")
    market.add_argument("--include-fundamentals", action="store_true")
    market.add_argument("--include-ths-statements", action="store_true")
    market.add_argument("--include-ths-events", action="store_true")
    market.add_argument("--include-intraday-features", action="store_true")
    market.add_argument("--intraday-minutes", type=int, choices=[5, 15, 30, 60], default=5)
    ingest = commands.add_parser("ingest-report")
    ingest.add_argument("path", type=Path)
    ingest.add_argument("--simulated", action="store_true")
    show = commands.add_parser("show")
    show.add_argument("task_id")
    evaluate = commands.add_parser("evaluate")
    evaluate.add_argument("task_id")
    evaluate.add_argument("run_id")
    seed = commands.add_parser("seed-asset")
    seed.add_argument("asset_id")
    seed.add_argument("content", type=Path)
    commands.add_parser("assets")
    commands.add_parser("audit-non-pit-industry")
    decision = commands.add_parser("decide-proposal")
    decision.add_argument("proposal_id")
    decision.add_argument("review", type=Path)
    decision.add_argument("--approve", action="store_true")
    rollback = commands.add_parser("rollback")
    rollback.add_argument("asset_id")
    rollback.add_argument("version")
    rollback.add_argument("--reason", required=True)
    demo = commands.add_parser("prepare-example")
    demo.add_argument("--seed", type=int, default=17)
    return root


def main(argv=None):
    args = parser().parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    settings = Settings.model_validate_json(args.config.read_text()) if args.config else Settings()
    if args.command == "engine":
        from raqs.service import serve

        serve(args.root, settings, args.socket)
        return
    app = App(args.root, settings)
    try:
        if args.command == "catalog":
            result = {"features": sorted(settings.enabled), "tools": app.registry.catalog()}
        elif args.command == "simulate":
            result = app.datasets.register(*simulated_market(args.seed, args.assets, args.days))
        elif args.command == "fetch":
            import os

            from raqs.market_data import fetch_market, price_source

            secrets = {}
            if args.source == "ths-market":
                env_key = os.environ.get("TONGHUASHUN_API_KEY") or os.environ.get("THS_API_KEY")
                if env_key:
                    secrets["ths-market"] = env_key
            prices = price_source(args.source, secrets)
            use_staging = bool(
                args.include_fundamentals
                or args.include_ths_statements
                or args.include_ths_events
                or args.include_intraday_features
            )
            frame, source, attributes, attributes_source = fetch_market(
                args.start,
                args.end,
                index=args.index,
                symbols=args.symbols,
                frequency=args.frequency,
                include_fundamentals=args.include_fundamentals,
                include_ths_statements=args.include_ths_statements,
                include_ths_events=args.include_ths_events,
                include_intraday_features=args.include_intraday_features,
                intraday_minutes=args.intraday_minutes,
                **({"staging_root": args.root} if use_staging else {}),
                **({"prices": prices} if prices is not None else {}),
            )
            result = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
        elif args.command == "ingest-report":
            result = {"report_id": ingest_report(app.store, args.path, simulated=args.simulated)}
        elif args.command == "show":
            result = {"task": app.store.task(args.task_id), "events": app.store.events(args.task_id)}
        elif args.command == "evaluate":
            result = app.evaluate(args.task_id, args.run_id)
        elif args.command == "assets":
            result = {"assets": app.assets.list()}
        elif args.command == "audit-non-pit-industry":
            from raqs.universe import audit_non_pit_industry_report

            result = audit_non_pit_industry_report(app.store, app.datasets)
        elif args.command == "seed-asset":
            result = app.assets.seed(
                args.asset_id, AssetContent.model_validate_json(args.content.read_text())
            )
        elif args.command == "decide-proposal":
            review = json.loads(args.review.read_text())
            ref = app.store.put(review, kind="review", scope="accept")
            result = app.assets.decide(args.proposal_id, ref, approve=args.approve)
        elif args.command == "rollback":
            app.assets.rollback(args.asset_id, args.version, args.reason)
            result = app.assets.active(args.asset_id)
        else:
            metadata = app.datasets.register(*simulated_market(args.seed))
            dates = metadata["dates"]
            report_path = args.root / "example-research-note.md"
            report_path.write_text(
                "Simulated research material, not a real broker report.\n\nHypothesis: the cross-sectional rank of the past 20 trading days' return may predict later returns. "
                "Candidate formula: $close / Ref($close, 20) - 1, computed after the close and traded at the next open. "
                "Its sign, horizon and result after trading costs are not yet verified."
            )
            report_id = ingest_report(app.store, report_path, simulated=True)
            request = TaskRequest(
                objective="Reproduce the material's daily hypothesis, check the data and trading costs, run the candidate and read the actual fills. State the conclusion and its limits from the evidence.",
                dataset=metadata["id"],
                report_ids=(report_id,),
                protocol=Protocol(
                    train_end=dates[39],
                    search_start=dates[40],
                    search_end=dates[119],
                    accept_start=dates[120],
                    accept_end=dates[-1],
                ),
            )
            request_path = args.root / "example-request.json"
            request_path.write_text(request.model_dump_json(indent=2))
            result = {
                "request": str(request_path),
                "dataset": metadata["id"],
                "report_id": report_id,
                "source_kind": "simulated",
                "next": "start this request as a study from the studio",
            }
        # CLI is the rendering boundary; persistent services use centralized logging.
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        app.close()


if __name__ == "__main__":
    main()
