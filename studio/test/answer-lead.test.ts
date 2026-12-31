import assert from "node:assert/strict";
import { test } from "node:test";
import { answerLead } from "../web/src/chat/answerLead.ts";

test("a folded card leads with the conclusion, not the heading above it", () => {
  assert.equal(answerLead("## Conclusion\n\nThe baseline lost 5.18% after costs.\n\n## Findings\n\n- One."), "The baseline lost 5.18% after costs.");
  assert.equal(answerLead("## Conclusion\nThe baseline lost 5.18%.\nMomentum was weak.\n\nMore."), "The baseline lost 5.18%.\nMomentum was weak.");
  assert.equal(answerLead("Conclusion: The baseline lost 5.18%.\n\nFindings:"), "Conclusion: The baseline lost 5.18%.");
  assert.equal(answerLead("# Title only"), "# Title only");
  assert.equal(answerLead(""), "");
});
