// One formatter for each kind of number, and none written by hand elsewhere (platform design §159).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { number, percent, points, signed, signedNumber } from "../web/src/ui/numbers.ts";

test("each kind of number prints one way, with a true minus and no sign on zero", () => {
  assert.deepEqual([percent(0.0518), percent(-0.0518), percent(0.0518, 1), percent(null)], ["5.18%", "−5.18%", "5.2%", "—"]);
  assert.deepEqual([number(1234.5), number(-0.1111, 2), number(Number.NaN)], ["1,234.500", "−0.11", "—"]);
  assert.deepEqual([signed(0.0518), signed(-0.0518), signed(0), signed(0.00042, 3), signed(undefined)], ["+5.18%", "−5.18%", "0.00%", "+0.042%", "—"]);
  assert.deepEqual([points(0.019012), points(-0.032006), points(0)], ["+1.90 pp", "−3.20 pp", "0.00 pp"]);
  assert.deepEqual([signedNumber(0.19), signedNumber(-1.106), signedNumber(0)], ["+0.19", "−1.11", "0.00"]);
});

test("no page writes its own sign or percentage; positions in style attributes are not numbers for reading", () => {
  const root = new URL("../web/src/", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (/\.tsx?$/.test(name)) files.push(path); } };
  walk(root);
  const found = files.filter((path) => !path.endsWith("ui/numbers.ts")).flatMap((path) =>
    readFileSync(path, "utf8").split("\n").flatMap((line, index) =>
      /[<>]=? 0 \? "\+"|\* 100\)\.toFixed\(/.test(line) && !/style=\{/.test(line) ? [`${path.slice(root.length)}:${index + 1}`] : []));
  assert.deepEqual(found, []);
});

test("a gain or loss in money is grouped and signed like the rest", async () => {
  const { signedAmount } = await import("../web/src/ui/numbers.ts");
  assert.deepEqual([signedAmount(3336.57), signedAmount(-20580.3), signedAmount(0), signedAmount(null)], ["+3,336.57", "−20,580.30", "0.00", "—"]);
  const { signedCompact } = await import("../web/src/ui/numbers.ts");
  assert.deepEqual([signedCompact(94652.1), signedCompact(-8194.6), signedCompact(195.3), signedCompact(-1234567), signedCompact(0.2), signedCompact(null)], ["+94.7k", "−8.2k", "+195", "−1.23M", "0", "—"]);
});
