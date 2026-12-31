import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareSpeech, speechChunks, speechLanguage } from "../web/src/ui/spoken.ts";
import { csvRows } from "../web/src/assets/csv.ts";

test("a short Chinese quote does not replace the primary English research language", () => {
  assert.equal(speechLanguage('The instruction says “不要重跑”. Read the fee comparison and preserve its numerical units before deciding what evidence to inspect next.'), "en");
});

test("technical English terms and numbers do not replace primary Chinese prose", () => {
  assert.equal(speechLanguage("请核对交易成本和数据覆盖，不要重新回测。这里的 RSI、Sharpe 和 CNY 只是原始指标名称，不代表已经通过验证。"), "zh");
});

test("literal source URLs do not determine the speaking language", () => {
  assert.equal(speechLanguage("请读原文，保留限定条件。https://example.com/research/long/path/with/many/english/words"), "zh");
  assert.equal(speechLanguage("189.04; −3.91%; +1.25%"), "en");
});

test("long speech keeps decimal values and units whole without dropping or repeating source text", () => {
  for (const [text, language, value] of [
    ["甲".repeat(1998) + "189.04 CNY。请保留原数值。", "zh", "189.04 CNY"],
    ["The source states ".repeat(110) + "−3.91% after costs. " + "Additional context. ".repeat(140), "en", "−3.91%"],
    ["x ".repeat(995) + "189.04 CNY is the recorded example fee.", "en", "189.04 CNY"],
    ["甲".repeat(1999) + "¥189.04", "zh", "¥189.04"],
    ["甲".repeat(1998) + "− 3.91%", "zh", "− 3.91%"],
  ] as const) {
    const chunks = speechChunks(text, language);
    assert.equal(chunks.join(""), text);
    assert.ok(chunks.every((part) => part.length > 0 && part.length <= 2000));
    assert.ok(chunks.some((part) => part.includes(value)), `the value ${value} remains within one request`);
  }
});

test("speech remains bounded for long unbroken input without splitting a Unicode character", () => {
  for (const text of ["A" + "😀".repeat(1100), "a".repeat(7000)]) {
    const chunks = speechChunks(text, "en");
    assert.equal(chunks.join(""), text);
    assert.ok(chunks.every((part) => part.length > 0 && part.length <= 2000));
    assert.ok(chunks.every((part) => !/[\uD800-\uDBFF]$/u.test(part) && !/^[\uDC00-\uDFFF]/u.test(part)));
  }
  assert.deepEqual(speechChunks("", "en"), []);
});

test("visible CSV and spoken rows share complete records, literal values and field associations", () => {
  const text = 'name,net_return,note\r\n"Alpha, Inc.",−3.91%,"first line\r\nsecond ""quote"""\r\nBeta,0,\r\n';
  assert.deepEqual(csvRows(text), [["name", "net_return", "note"], ["Alpha, Inc.", "−3.91%", 'first line\r\nsecond "quote"'], ["Beta", "0", ""]]);
  const spoken = prepareSpeech(text, "csv");
  assert.equal(spoken.language, "en");
  assert.match(spoken.text, /Row 1\. name: Alpha, Inc\.; net return: −3\.91%; note: first line second "quote"/);
  assert.match(spoken.text, /Row 2\. name: Beta; net return: 0; note: blank/);
  assert.equal(speechChunks(spoken.text, spoken.language).join(""), spoken.text);
  assert.equal(prepareSpeech('name,note\nAlpha,**literal** <b>text</b>', "csv").text, "Row 1. name: Alpha; note: **literal** <b>text</b>.");
});

test("file speaking keeps plain text literal, excludes code, and uses the original primary language", () => {
  const text = "# This is literal text\n**with marks** and −3.91%";
  assert.equal(prepareSpeech(text, "text").text, text);
  assert.equal(prepareSpeech('{"fee":189.04}', "json").text, "");
  assert.equal(prepareSpeech('print("fee")', "python").text, "");
  const chinese = prepareSpeech("项目,说明\n成本,这是原始材料中的成本说明和适用范围，不代表已经通过真实市场验证。", "csv");
  assert.equal(chinese.language, "zh");
  assert.match(chinese.text, /^第1行。项目: 成本; 说明:/);
});
