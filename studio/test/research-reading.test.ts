import {test} from "node:test";
import assert from "node:assert/strict";
import {currentResearchDraft,researchAgainst,researchConclusion,researchDifference,researchDraftArguments,researchOutcomeLabel,researchReferences,researchSchedule,researchTestQualification,researchTestRows} from "../web/src/strategies/researchReading.ts";

test("reviewing another campaign reads its pinned controls under current saved rules without resolving a newer adopted version",()=>{
  const first={name:"Momentum",expression:"momentum"},second={name:"Low volatility",expression:"low_volatility"},idea={name:"Blend"};
  const protocol={rebalance_schedule:{unit:"session",every:20}};
  const original={question:"Compare the blend",dataset:"data-frozen",protocol,ideas:[idea],baseline:{candidate:first,strategy:"adopted-control",version:"original-version",others:[{candidate:second}]},changes:{max_features:2},conversation:"original-source",project:"original-project"};
  const settings={experiments:24,hours:0.5};
  const args=researchDraftArguments(original,{objective:"sharpe",drawdown_not_worse:true,max_features:3,max_turnover:null},settings)!;
  assert.deepEqual(args.baseline,[first,second]);assert.equal((args.baseline as unknown[])[0],first);
  assert.equal(args.protocol,protocol);assert.equal(args.settings,settings);assert.equal(args.ideas,original.ideas);
  assert.deepEqual(args.changes,{drawdown_not_worse:true,max_features:3,max_turnover:null});assert.equal(args.objective,"sharpe");
  assert(!Object.hasOwn(args,"conversation")&&!Object.hasOwn(args,"project"),"the reader takes its own scope; it cannot receive fabricated actor context");
  assert.equal(original.changes.max_features,2);assert.equal(original.baseline.version,"original-version");
});

test("an incomplete recorded question cannot silently substitute a control or invented definition",()=>{
  const original={question:"Read original",dataset:"data-frozen",protocol:{},ideas:[{}],baseline:{candidate:{name:"A"}}};
  const rules={objective:"excess_return",drawdown_not_worse:false,max_features:2,max_turnover:null};
  assert(researchDraftArguments(original,rules,{}));
  for(const patch of[{baseline:null},{baseline:{candidate:{},others:"unknown"}},{baseline:{candidate:{},others:[{name:"missing candidate"}]}},{protocol:null},{ideas:null}])
    assert.equal(researchDraftArguments({...original,...patch},rules,{}),undefined);
});

test("only the current question's refreshed description enables review and its original writer provenance survives",()=>{
  const original={line:"line-original",request:{conversation:"original-source",project:"original-project"},controls:[{described:"old daily draft"}]};
  const fresh={line:"line-current",request:{conversation:null,project:null},controls:[{described:"every20sessions supplied by owner"}]};
  const current=currentResearchDraft(fresh,original,"line-current")!;
  assert.equal(current.controls,fresh.controls);assert.equal(current.request,original.request);
  assert.equal(currentResearchDraft(fresh,original,"different-line"),undefined);assert.equal(currentResearchDraft(undefined,original,"line-current"),undefined);
  assert.equal(original.controls[0]!.described,"old daily draft");assert.equal(fresh.request.conversation,null);
});

const subject = {kind:"question" as const,question:{baseline:"Momentum",controls:["Low volatility"],against:"each control (Momentum and Low volatility)"}};
test("repeated drafts have one current card per exact research line, while independent lines retain theirs",()=>{
  const reading=researchReferences([{call:"first",kind:"question",resource:"line-a",draft:true},{call:"different",kind:"question",resource:"line-b",draft:true},{call:"revised",kind:"question",resource:"line-a",draft:true}]);
  assert.deepEqual([...reading.repeated],["first"]);
  assert(reading.superseded.has("first")&&reading.superseded.has("different"));
  assert(!reading.repeated.has("different"),"an earlier independent active line is not replaced by a different question");
});
test("acknowledged form edits belong to the returned line; an original-draft reference cannot hide that line",()=>{
  const reading=researchReferences([{call:"edited-start",kind:"question",resource:"actual-created-line",draft:true},{call:"original-again",kind:"question",resource:"original-draft-line",draft:true}]);
  assert.equal(reading.repeated.size,0);
});
test("a later confirmed strategy reference replaces a repeated current status, not another strategy",()=>{
  const reading=researchReferences([{call:"draft",kind:"strategy",resource:"one",draft:true},{call:"other",kind:"strategy",resource:"two",draft:true},{call:"run",kind:"strategy",resource:"one",draft:false}]);
  assert.deepEqual([...reading.repeated],["draft"]);assert.equal(reading.superseded.size,0);
});
test("a question's final failure against another control cannot be presented as a new strategy version",()=>{
  const text=researchConclusion({result:"not_confirmed",reasons:["Its return was lower than Low volatility."]},null,subject);
  assert.match(text,/each control \(Momentum and Low volatility\)/);assert.match(text,/lower than Low volatility/);
  assert.doesNotMatch(text,/new version|Nothing is proposed/);
  assert.match(researchOutcomeLabel("stopped",subject),/^Research stopped$/);
  assert.match(researchOutcomeLabel("stopped"),/no new version/);
});
test("found configurations and proposed versions retain their separate decision paths",()=>{
  const found=researchConclusion({result:"found"},null,subject),proposed=researchConclusion({result:"proposed"},null);
  assert.match(found,/separate decision from its study/);assert.doesNotMatch(found,/adopted|proposed|future performance/);
  assert.match(proposed,/recorded final acceptance requirements/);assert.doesNotMatch(proposed,/you adopted|probability/);
});
test("every supplied control retains its original figures and name in the comparison",()=>{
  const baseline={net_return:-0.174},other={net_return:0.049},selected={net_return:-0.128};
  const rows=researchTestRows({in_use:baseline,candidate:selected,baseline:"Recorded baseline",controls:[{name:"Low volatility",figures:other}]},subject);
  assert.deepEqual(rows.map(row=>row.label),["Recorded baseline","Low volatility","Selected configuration"]);
  assert.equal(rows[0]!.figures,baseline);assert.equal(rows[1]!.figures,other);assert.equal(rows[2]!.figures,selected);
  assert.equal(rows[1]!.figures!.net_return,0.049);
});
test("a missing required comparison stays visible without fabricated figures or a version in use",()=>{
  const value={net_return:null};const rows=researchTestRows({in_use:value,candidate:value},subject);assert.deepEqual(rows.map(row=>row.label),["Momentum","Low volatility","Selected configuration"]);assert.equal(rows[1]!.figures,undefined);assert.match(rows[1]!.note!,/No final figures/);
  assert.equal(researchAgainst(),"the version in use");assert.equal(researchAgainst({kind:"question",question:{baseline:"A",controls:["B"]}}),"each control (A and B)");
});

test("recorded block return differences are percentage points, while Sharpe keeps its original unit",()=>{
  assert.equal(researchDifference(.019012,"net_return"),"+1.90 pp");
  assert.equal(researchDifference(-.032006,"excess_return"),"−3.20 pp");
  assert.equal(researchDifference(.19,"sharpe"),"+0.19 Sharpe");
  assert.equal(researchDifference(0,"net_return"),"0.00 pp");assert.equal(researchDifference(null,"net_return"),"—");
});
test("reserved test data remain qualified after completion, including prior looks",()=>{
  assert.match(researchTestQualification(21),/not a fresh test/);assert.doesNotMatch(researchTestQualification(21),/unseen/);
  assert.match(researchTestQualification(0),/do not predict future performance/);
  assert.match(researchConclusion({result:"time_limit"},null,subject),/No final improvement is established/);
  assert.match(researchConclusion({result:"nothing_qualified"},null,subject),/did not run its final test/);
});

test("a shared cadence is read from its actual owner without inferring candidate defaults or calendar dates",()=>{
  assert.equal(researchSchedule({rebalance_schedule:{unit:"session",every:20}}),"Every 20 trading sessions");
  assert.equal(researchSchedule({rebalance_schedule:{unit:"month",every:1,anchor:"last"}}),"Every 1 month");
  assert.equal(researchSchedule({rebalance_schedule:{unit:"dates",dates:["2026-10-26","2026-10-27"]}}),"On 2 recorded dates");
  assert.equal(researchSchedule({rebalance_schedule:{unit:"future-clock",every:2}}),"Recorded shared schedule");
  assert.equal(researchSchedule({horizon:20}),undefined);
});
test("the engine's reasons, written as clauses, each end as a sentence where the conclusion runs them together (X2)",()=>{
  const text=researchConclusion({result:"not_confirmed",reasons:["It was better on the test, but ahead in only 77.50% of paired block resamples of the test returns; proposing a version requires at least 90%"]},null);
  assert.match(text,/at least 90%\. No new version is proposed\.$/);
  assert.match(researchConclusion({result:"stopped",reasons:["Stopped by you"]},null),/^Stopped by you\. Completed evidence/);
});
