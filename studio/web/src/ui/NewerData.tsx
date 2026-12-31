// A result says which data it used; when that data's family has a newer snapshot, one quiet line says so and links it
// (platform design §169). It never says the result is wrong: the result stays what it was on its own snapshot.
import { call } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "./icons.tsx";
import { useLoad } from "./kit.tsx";
import { stamp } from "./names.ts";
import { ui } from "../i18n/ui.ts";

export function NewerData({ dataset }: { dataset: string }) {
  const described = useLoad(call<{ snapshots?: { id: string; end: string }[] }>("data.describe", { dataset }), [dataset]);
  const newest = described.value?.snapshots?.at(-1);
  if (!newest || newest.id === dataset) return null;
  return <span className="newer-data" role="note"><Icon name="clock" size={12} /> {ui.newerData.to(stamp(newest.end))} · <a className="link-button" {...pageLink({ page: "dataset", params: { id: newest.id } })}>{ui.newerData.openIt}</a></span>;
}
