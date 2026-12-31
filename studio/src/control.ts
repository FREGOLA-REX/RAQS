// The runtime control from the command line (platform design §61.7), after the reference harness's control_cli.py. It reads and
// changes a workspace's store directly, with or without a Studio running on it; a running Studio follows a change from
// its next request, or at its next open for what shapes an assembly.
//
//   node src/control.ts --root DIR state
//   node src/control.ts --root DIR set name=value... --reason "why" [--actor NAME]
//   node src/control.ts --root DIR unset name... --reason "why"
//   node src/control.ts --root DIR rollback N --reason "why"
//   node src/control.ts --root DIR history
//   node src/control.ts --root DIR explain name

import { userInfo } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CATALOG, type SwitchEntry, type SwitchName } from "./runtime/catalog.ts";
import { parseSwitchArgs, RuntimeControl } from "./runtime/control.ts";
import { RuntimeStore } from "./runtime/store.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { root: { type: "string" }, reason: { type: "string" }, actor: { type: "string" } },
});
const [command, ...rest] = positionals;
if (!values.root || !command) {
  process.stderr.write("usage: node src/control.ts --root DIR state|set|unset|rollback|history|explain …\n");
  process.exit(2);
}
const store = new RuntimeStore(resolve(values.root));
const control = new RuntimeControl(store);
const author = () => {
  if (!values.reason) throw new Error("--reason says why the runtime control changes");
  return { actor: values.actor ?? userInfo().username, reason: values.reason, expected: store.read().revision };
};
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

try {
  switch (command) {
    case "state": {
      const { revision, entries } = control.state();
      print({ revision, entries: entries.map(({ name, value, source, default: initial, activation }) => ({ name, value, source, default: initial, activation })) });
      break;
    }
    case "set":
      print(control.set(parseSwitchArgs(rest), author()));
      break;
    case "unset":
      print(control.set(Object.fromEntries(rest.map((name) => [name, null])), author()));
      break;
    case "rollback":
      print(control.rollback(Number(rest[0]), author()));
      break;
    case "history":
      print(control.history());
      break;
    case "explain": {
      const name = rest[0] as SwitchName;
      if (!(name in CATALOG)) throw new Error(`Unknown switch ${rest[0]}`);
      const entry = CATALOG[name] as SwitchEntry;
      const now = control.resolve();
      print({ name, ...entry, value: now.values[name], source: now.sources[name] });
      break;
    }
    default:
      throw new Error(`Unknown command ${command}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
