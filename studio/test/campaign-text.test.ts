import assert from 'node:assert/strict';
import{test}from'node:test';
import{campaignText}from'../src/agent/outputs.ts';
import type{ImprovementCampaign}from'../src/engine/client.ts';
const fixture=(test:Record<string,unknown>,extra:Record<string,unknown>={})=>({strategy:'line-synthetic',number:2,used:{rounds:3,experiments:15},earlier_looks:4,outcome:{result:'not_confirmed',against:'each control (Control A and Control B)',reasons:['A synthetic final result.'],test},...extra})as unknown as ImprovementCampaign;
test('a campaign summary names each recorded control with its own return, independently of the shared against phrase',()=>{
 const record=fixture({window:['2024-01-01','2024-02-01'],baseline:'Control A',candidate:{net_return:-.03},in_use:{net_return:-.12},controls:[{name:'Control B',figures:{net_return:.07},confidence:null},{name:'Control C',figures:{net_return:.02},confidence:null}]});
 const text=campaignText('Synthetic comparison',record);for (const value of ["best configuration -3.00%", "Control A -12.00%", "Control B 7.00%", "Control C 2.00%"]) assert.ok(text.includes(value), value);assert.doesNotMatch(text,/each control \(Control A and Control B\) -12.00%/);assert.match(text,/4 recorded looks.*not a fresh independent validation/);assert.equal(record.outcome!.test!.controls![0]!.figures.net_return,.07);
});
test('a strategy retains its in-use baseline while missing or nonfinite figures never borrow another control value',()=>{
 const record=fixture({window:['2024-01-01','2024-02-01'],candidate:{net_return:NaN},in_use:{net_return:.03},controls:[{name:'Missing control',figures:{},confidence:null},{name:'Nonfinite control',figures:{net_return:Infinity},confidence:null}]},{strategy:'strategy-synthetic',earlier_looks:undefined});
 const text=campaignText('Synthetic strategy',record);for (const value of ["best configuration —", "the version in use 3.00%", "Missing control —", "Nonfinite control —"]) assert.ok(text.includes(value), value);assert.doesNotMatch(text,/NaN|Infinity|recorded looks/);
});
test('why it finished and each reason end as sentences, so a preview that runs the lines together still reads (X2)',()=>{
 const record=fixture({window:['2024-01-01','2024-02-01'],candidate:{net_return:-.17},in_use:{net_return:-.19}},{strategy:'strategy-synthetic',outcome:{result:'not_confirmed',why:'No better configuration was found in the last 2 rounds',reasons:['It was better on the test, but ahead in only 77.50% of paired block resamples','A full stop already.'],test:{window:['2024-01-01','2024-02-01'],candidate:{net_return:-.17},in_use:{net_return:-.19}}}});
 const text=campaignText('Synthetic strategy',record);
 assert.match(text,/\nNo better configuration was found in the last 2 rounds\.\n/);assert.match(text,/- It was better on the test, but ahead in only 77\.50% of paired block resamples\.\n/);assert.match(text,/- A full stop already\.\n/);
});
