"""Domain capabilities are composed explicitly; importing does not execute them."""

from raqs.capabilities import analysis, evidence, evolution, experiments, factors, learning, web, workspace


def register(registry):
    for module in (evidence, experiments, learning, evolution, analysis, factors, workspace, web):
        for tool in module.tools():
            registry.add(tool)
