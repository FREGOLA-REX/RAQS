import{test}from'node:test';
import assert from'node:assert/strict';
import{collaborationMembers}from'../web/src/chat/collaboration.ts';
import type{Unit}from'../web/src/api.ts';
const unit=(name:string,values:Partial<Unit>={}):Unit=>({name,title:name,mode:'general',conversation:name,status:'done',created:1,origin:'synthetic/member-records',brief:null,handoff:null,plans:[],question:null,...values});


test("a member work record uses its supplied identity, independently of repeated local names, titles and stages", () => {
  const member={name:"u1",title:"Same review title",status:"stopped",studyId:null,conversation:"100"};
  const first=unit("lead",{conversation:"team-a",mode:"team",team:{topology:"diverge",kind:"work",stages:[{name:"explore",settled:true,members:[member]},{name:"review",settled:false,members:[member]}],selection:null,summary:null}});
  const second={...first,conversation:"team-b",team:{...first.team!,stages:[{name:"explore",settled:false,members:[{...member,conversation:"200"}]}]}};
  const a=collaborationMembers(first),b=collaborationMembers(second);
  assert.equal(a.length,1);assert.equal(a[0]!.conversation,"100");assert.deepEqual(a[0]!.stages,["explore","review"]);
  assert.equal(b[0]!.conversation,"200");assert.notEqual(a[0]!.id,b[0]!.id);
  const legacy={...first,team:{...first.team!,stages:[{name:"explore",settled:false,members:[{name:"u1",title:member.title,status:"done",studyId:null}]}]}};
  assert.equal(collaborationMembers(legacy)[0]!.conversation,undefined,"no id is reconstructed from a local name or a matching title");
});
