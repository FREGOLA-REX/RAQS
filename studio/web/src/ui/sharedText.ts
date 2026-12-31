// The shared code's words in the viewer's language (§239): the pages import these, never the English originals in
// src/shared, which the server keeps for the records agents read (test/i18n.test.ts checks the imports).
import { costFacts as costFactsIn, indexName as indexNameIn, sellTaxLabel as sellTaxLabelIn, type SlippageTier, slippageText as slippageTextIn } from "../../../src/shared/costs.ts";
import { memoryQualificationText as qualificationIn, type MemoryQualification } from "../../../src/shared/memory.ts";
import { type DatasetSource, datasetName as datasetNameIn, disambiguateDatasetNames as disambiguateDatasetNamesIn } from "../../../src/shared/names.ts";
import { humanUnitStatus as unitStatusIn } from "../../../src/shared/task.ts";
import { shared } from "../i18n/shared.ts";

export const humanUnitStatus = (status: string) => unitStatusIn(status, shared.unitStatus);
export const memoryQualificationText = (entry: MemoryQualification) => qualificationIn(entry, shared.qualification);
export const indexName = (code: string) => indexNameIn(code, shared.costs.indexes);
export const sellTaxLabel = (model: unknown, rate: unknown) => sellTaxLabelIn(model, rate, shared.costs);
export const slippageText = (flat: number | undefined, tiers?: readonly SlippageTier[] | null) => slippageTextIn(flat, tiers, shared.costs);
export const costFacts = (costs: Parameters<typeof costFactsIn>[0], taxModel?: unknown) => costFactsIn(costs, taxModel, shared.costs);
export const datasetName = (source: DatasetSource | undefined, end?: string) => datasetNameIn(source, end, shared.dataset);
export const disambiguateDatasetNames = (items: readonly { id: string; source?: DatasetSource; end?: string }[]) =>
  disambiguateDatasetNamesIn(items, shared.dataset);
export const FORMAT_NAMES = shared.formats;
