import { describe, it, expect } from "vitest";
import { deserializeTrajectoryEvents } from "@skill-harness/core";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { collectTrajectorySources, normalizePiDaddyRecordLedgerV1 } from "../src/trajectory.js";
import { PI_DADDY_RECORD_V1_PINNED_CAPABILITY_PATTERN, PI_DADDY_RECORD_V1_READER_CAPABILITY_PATTERN, piDaddyRecordV1ReaderGovernanceSchema } from "../src/pi-daddy-record-v1.js";
import { assertSupportedSchemaV3, validateClosedSchemaV3 } from "../src/closed-schema.js";
import { PI_DADDY_RECORD_V1_COMMIT, PI_DADDY_RECORD_V1_VERSION, PI_DADDY_RECORD_V1_SCHEMA, PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA } from "../src/pi-daddy-record-v1-contract.js";
const root=join(dirname(fileURLToPath(import.meta.url)),"../../..");
const contract=join(root,"contracts/pi-daddy/ledger-record/v1");
const fixture=(name:string):Record<string,unknown>=>JSON.parse(readFileSync(join(contract,"fixtures",name+".json"),"utf8"));
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
// Test writer follows the published record contract; untouched production bytes are also tested below.
function stable(value:unknown):string { if(value===null||typeof value!=="object")return JSON.stringify(value);if(Array.isArray(value))return `[${value.map(stable).join(",")}]`;return `{${Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+stable((value as Record<string,unknown>)[k])).join(",")}}`; }
function signed(bodies:Record<string,unknown>[], mutate?:(record:Record<string,unknown>,index:number)=>void):string {
 let previous:string|null=null;
 return bodies.map((body,index)=>{const record:Record<string,unknown>={v:1,seq:index+1,prev:previous,at:body.ts,kind:body.event==="capability_decision"?"capability":body.event==="child_lifecycle"?"lifecycle":body.event==="workspace_lease"?"lease":"fact",id:"record-"+index,body};mutate?.(record,index);record.digest=hash(stable(record));const line=JSON.stringify(record);previous=hash(line);return line;}).join("\n")+"\n";
}
describe("pi-daddy 1.1.3 record-v1 compatibility",()=>{
 it("pins all schemas, fixtures and reader source to exact pinned bytes",()=>{
  const pin=JSON.parse(readFileSync(join(contract,"PINNED.json"),"utf8"));expect(pin.commit).toBe(PI_DADDY_RECORD_V1_COMMIT);expect(pin.version).toBe(PI_DADDY_RECORD_V1_VERSION);expect(PI_DADDY_RECORD_V1_VERSION).toBe("1.1.3");
  for(const [path,artifact] of Object.entries(pin.artifacts) as Array<[string,{sha256:string}]>)expect(hash(readFileSync(join(contract,path),"utf8"))).toBe(artifact.sha256);
  expect(PI_DADDY_RECORD_V1_SCHEMA).toEqual(JSON.parse(readFileSync(join(contract,"record.schema.json"),"utf8")));
  expect(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA).toEqual(JSON.parse(readFileSync(join(contract,"governance-event.schema.json"),"utf8")));
 });
 it("accepts untouched producer envelopes",()=>{
  const raw=readFileSync(join(contract,"fixtures/ledger-record.jsonl"),"utf8");
  const actual=normalizePiDaddyRecordLedgerV1(raw);expect(actual.length).toBeGreaterThan(0);expect(actual.every(e=>e.source==="pi-daddy-record-v1")).toBe(true);
 });
 it.each(["capability-decision","workspace-lease","child-lifecycle","episode-cost-gate","session-config","episode-outcome"])("accepts current producer %s body without field stripping",name=>{
  const body=fixture(name),events=normalizePiDaddyRecordLedgerV1(signed([body]));expect(events).toHaveLength(1);expect(events[0].attributes?.native_event).toBe(body.event);expect(deserializeTrajectoryEvents(events.map(e=>JSON.stringify(e)).join("\n"))).not.toBeNull();
  if(body.executionId)expect(events[0].execution_id).toBe(body.executionId);
 });
 it("retains exact observed model, usage, definition, null and zero fields",()=>{
  const body=fixture("child-lifecycle");body.state="completed";delete body.aborted;delete body.reason;body.exitCode=0;
  body.tokenDetail={inputTokens:12,outputTokens:3,cacheReadTokens:20,cacheWriteTokens:null,reasoningTokens:null};body.usage={input:12,output:3,cacheRead:20,cacheWrite:0,totalTokens:35,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  const [event]=normalizePiDaddyRecordLedgerV1(signed([body]));expect(event.type).toBe("child_completed");expect(event.exit_code).toBe(0);expect(event.attributes?.usage).toEqual(body.usage);expect(event.attributes?.tokenDetail).toEqual(body.tokenDetail);expect(event.attributes?.resolvedModel).toEqual(body.resolvedModel);expect(event.digests?.skill_definition).toBe(body.definitionHash);
 });
 it("does not turn a blocked capability decision into a synthetic grant",()=>{
  const events=normalizePiDaddyRecordLedgerV1(signed([fixture("capability-decision")]));expect(events.map(e=>e.type)).toEqual(["child_spawn_refused"]);
 });
 it("retains Auto mode facts through the inclusive revision bound and rejects a larger signed revision", () => {
  const body = fixture("session-config");
  body.trigger = "auto-mode";
  body.overrides = {};
  body.autoMode = { enabled: true, source: "session", revision: Number.MAX_SAFE_INTEGER };
  const [event] = normalizePiDaddyRecordLedgerV1(signed([body]));
  expect(event.type).toBe("session_config");
  expect(event.attributes?.autoMode).toEqual(body.autoMode);
  expect(event.attributes).not.toHaveProperty("approvalSource");
  expect(event.attributes).not.toHaveProperty("verdict");
  body.autoMode = { enabled: true, source: "session", revision: Number.MAX_SAFE_INTEGER + 1 };
  expect(() => normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/autoMode\.revision.*must be <= 9007199254740991/);
 });
 it("preserves automatic permission provenance through the collector without inventing a human approval", () => {
  const body = fixture("capability-decision");
  body.blocked = false;
  delete body.refusal;
  delete body.reason;
  delete body.approvalExpiresAt;
  body.approvalSources = { "tool:bash": "auto", "tool:read": "prompt" };
  body.approvalScopes = { "tool:bash": "once", "tool:read": "once" };
  body.approvalUses = { "tool:bash": { max: 1, remaining: 0 }, "tool:read": { max: 1, remaining: 0 } };
  const cwd = mkdtempSync(join(tmpdir(), "record-v1-auto-"));
  try {
   writeFileSync(join(cwd, "grants.jsonl"), signed([body]));
   const result = collectTrajectorySources(cwd, [{ adapter: "pi-daddy-record-v1", path: "grants.jsonl", required: true }]);
   expect(result.errors).toEqual([]);
   expect(result.events).toHaveLength(1);
   const [event] = result.events;
   expect(event.type).toBe("capability_decision");
   expect(event.execution_id).toBe(body.executionId);
   expect(event.attributes?.approvalSources).toEqual({ "tool:bash": "auto", "tool:read": "prompt" });
   expect(event.attributes?.approvalScopes).toEqual(body.approvalScopes);
   expect(event.attributes).not.toHaveProperty("humanDenied");
   expect(event.attributes).not.toHaveProperty("approvalSource");
   expect(event.attributes).not.toHaveProperty("approvalExpiresAt");
   body.approvalSources = { "tool:bash": "unrecognized-auto-policy" };
   expect(() => normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/approvalSources/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
 });
 it.each(["expired", "aborted"])("preserves %s approval as refusal evidence through the declared collector", gateOutcome => {
  const body = fixture("capability-decision");
  body.gateOutcome = gateOutcome;
  body.gatedBlocked = ["tool:bash"];
  body.approved = [];
  body.refusal = { code: "GATED_UNAPPROVED", message: "approval did not complete" };
  const raw = signed([body]);
  const cwd = mkdtempSync(join(tmpdir(), "record-v1-gate-"));
  try {
   writeFileSync(join(cwd, "grants.jsonl"), raw);
   const result = collectTrajectorySources(cwd, [{ adapter: "pi-daddy-record-v1", path: "grants.jsonl", required: true }]);
   expect(result.errors).toEqual([]);
   expect(result.events.map(event => event.type)).toEqual(["child_spawn_refused"]);
   expect(result.events[0]).toMatchObject({
    execution_id: body.executionId, refusal_code: "GATED_UNAPPROVED",
    attributes: { gateOutcome, blocked: true, approved: [], gatedBlocked: ["tool:bash"] },
   });
   expect(result.events[0].attributes).not.toHaveProperty("humanDenied");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
 });
 it.each(["granted", "unrecognized-outcome"])("rejects unsupported %s approval evidence despite valid record signatures", gateOutcome => {
  const body = fixture("capability-decision");
  body.gateOutcome = gateOutcome;
  expect(() => normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/gateOutcome/);
 });
 it("loads a real declared source through the collector",()=>{
  const cwd=mkdtempSync(join(tmpdir(),"record-v1-"));try{writeFileSync(join(cwd,"grants.jsonl"),signed([fixture("child-lifecycle")]));const result=collectTrajectorySources(cwd,[{adapter:"pi-daddy-record-v1",path:"grants.jsonl",required:true}]);expect(result.errors).toEqual([]);expect(result.events[0].type).toBe("child_failed");}finally{rmSync(cwd,{recursive:true,force:true});}
 });
 it.each([""," \n","{}","{\n"])("rejects empty, missing settlement and malformed evidence %j",raw=>{expect(()=>normalizePiDaddyRecordLedgerV1(raw)).toThrow();});
 it("rejects tampered bytes and refuses an intact prefix followed by a torn tail",()=>{
  const raw=signed([fixture("child-lifecycle")]);expect(()=>normalizePiDaddyRecordLedgerV1(raw.replace('"exitCode":null','"exitCode":1'))).toThrow(/digest mismatch/);expect(()=>normalizePiDaddyRecordLedgerV1(raw+'{')).toThrow(/unterminated/);
 });
 it.each(["seq","prev","kind","v"])("rejects re-signed invalid envelope %s",key=>{
  const raw=signed([fixture("child-lifecycle")],record=>{record[key]=key==="seq"?2:key==="prev"?"a".repeat(64):key==="kind"?"capability":2;});expect(()=>normalizePiDaddyRecordLedgerV1(raw)).toThrow();
 });
 it("rejects unknown envelope/body fields even when correctly re-signed",()=>{
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([fixture("child-lifecycle")],record=>{record.unexpected="private-value";}))).toThrow(/undeclared/);
  const body=fixture("child-lifecycle");body.unexpected="private-value";expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/undeclared/);
 });
 it("rejects duplicate identities and time reversal after valid chain recomputation",()=>{
  const first=fixture("child-lifecycle"),second=structuredClone(first);second.ts="2026-08-20T12:00:02.000Z";
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([first,second]))).toThrow(/timestamps move backwards/);
  second.ts=first.ts;expect(()=>normalizePiDaddyRecordLedgerV1(signed([first,second],record=>{record.id="same";}))).toThrow(/duplicate record/);
 });
 it("enforces current lifecycle negation, token positivity and environment uniqueness",()=>{
  const body=fixture("child-lifecycle");body.usageUnavailable=true;expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/forbidden schema/);
  delete body.usageUnavailable;(body.tokenDetail as Record<string,unknown>).inputTokens=0;expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/must be >/);
  delete body.tokenDetail;body.exportedEnvironment=["PI_DADDY_EPISODE","PI_DADDY_EPISODE","PI_DADDY_EXECUTION"];expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/unique items/);
 });
 it.each(["requested","parentGrant","effective","denied","clipped","gatedBlocked","approved"])("rejects credential-shaped %s capability identities without rewriting authority",field=>{
  const body=fixture("capability-decision"),secret="tool:sk-"+"a".repeat(24);body[field]=[secret];
  let error="";try{normalizePiDaddyRecordLedgerV1(signed([body]));}catch(cause){error=String(cause);}
  expect(error).toMatch(/identity contains sensitive content/);expect(error).not.toContain(secret);
 });
 it("rejects credential-shaped nested attribute map keys and keeps direct diagnostics redacted",()=>{
  const body=fixture("capability-decision"),secret="tool:sk-"+"a".repeat(24);body.approvalSources={[secret]:"prompt"};
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/identity contains sensitive content/);
  body.approvalSources={[secret]:"invalid-source"};
  let error="";try{normalizePiDaddyRecordLedgerV1(signed([body]));}catch(cause){error=String(cause);}
  expect(error).toMatch(/redacted/i);expect(error).not.toContain(secret);expect(error).not.toContain("a".repeat(24));
 });
 it("preserves safe capability authority exactly in arrays and nested maps",()=>{
  const body=fixture("capability-decision");body.requested=["tool:read","context:files"];body.effective=["tool:read"];
  const [event]=normalizePiDaddyRecordLedgerV1(signed([body]));
  expect(event.requested_capabilities).toEqual(body.requested);expect(event.effective_capabilities).toEqual(body.effective);expect(event.attributes?.approvalSources).toEqual(body.approvalSources);
 });
 it("rejects producer identities that cannot fit the normalized identity grammar",()=>{
  const body=fixture("workspace-lease");body.workspaceId="feature/x";
  expect(validateClosedSchemaV3(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA,body)).toEqual([]);
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([body]))).toThrow(/cannot represent this source/);
 });
 it("rejects retired herdr executor and pane fields on current record-v1",()=>{
  const lifecycle=fixture("child-lifecycle");
  lifecycle.executor="herdr";
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([lifecycle]))).toThrow(/executor/);
  lifecycle.executor="process";
  lifecycle.herdrPaneId="w1:p2";
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([lifecycle]))).toThrow(/undeclared/);
  delete lifecycle.herdrPaneId;
  lifecycle.herdrAgentName="worker-1";
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([lifecycle]))).toThrow(/undeclared/);
  const decision=fixture("capability-decision");
  decision.executor="herdr";
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([decision]))).toThrow(/executor/);
 });
 it("redacts sensitive free text without weakening body validation",()=>{
  const body=fixture("child-lifecycle");body.reason="Bearer abcdefghijklmnopqrstuvwxyz1234";const [event]=normalizePiDaddyRecordLedgerV1(signed([body]));expect(event.attributes?.reason).toBe("[redacted]");
 });
});
// The reader accepts the `mcp:` capability namespace before any pi-daddy release writes it.
// See the TEMPORARY block in ../src/pi-daddy-record-v1.ts and docs/PI-DADDY-RECORD-COMPATIBILITY.md.
describe("reader-first mcp: capability namespace",()=>{
 const MCP="mcp:docs/search";
 // Typed out on purpose: this is the pattern pi-daddy will publish, not a value derived from the reader.
 const WIDER="^(?:tool:|ext:|skill:|agent:|workspace:|context:|mcp:)[A-Za-z0-9@*][A-Za-z0-9@*._/-]{0,255}$";
 const CAPABILITY_ARRAYS=["requested","parentGrant","effective","denied","clipped","gatedBlocked","approved"];
 const CAPABILITY_MAPS=["approvalSources","approvalScopes","approvalExpiresAt","approvalUses"];
 /** A granted decision, later than the untouched fixture so both can share one ledger. */
 const granted=(extra:Record<string,string[]>={}):Record<string,unknown>=>{
  const body=fixture("capability-decision");
  body.ts="2026-08-20T12:00:01.500Z";body.blocked=false;delete body.refusal;delete body.reason;
  for(const field of ["parentGrant","requested","effective"])body[field]=[...(body[field] as string[]),...(extra[field]??[])];
  return body;
 };
 const everywhere={parentGrant:[MCP],requested:[MCP],effective:[MCP]};
 // Breaks if the reader validates bodies against the pinned 1.1.3 schema again while the pin still lacks
 // `mcp:` (superset removed too early), or if `mcp:` is dropped from the reader's capability pattern.
 it("reads a ledger whose capability decision carries mcp:docs/search in its grant, requested and effective sets",()=>{
  const body=granted(everywhere),raw=signed([fixture("capability-decision"),body,fixture("child-lifecycle")]);
  const events=normalizePiDaddyRecordLedgerV1(raw);
  expect(events.map(event=>event.type)).toEqual(["child_spawn_refused","capability_decision","child_failed"]);
  expect(events[1].requested_capabilities).toEqual(["tool:bash","tool:read",MCP]);
  expect(events[1].effective_capabilities).toEqual(["tool:bash","tool:read",MCP]);
  expect(events[1].attributes?.parentGrant).toEqual(["agent:build","tool:bash","tool:read","context:files","context:summary",MCP]);
  const cwd=mkdtempSync(join(tmpdir(),"record-v1-mcp-"));
  try{
   writeFileSync(join(cwd,"grants.jsonl"),raw);
   const result=collectTrajectorySources(cwd,[{adapter:"pi-daddy-record-v1",path:"grants.jsonl",required:true}]);
   expect(result.errors).toEqual([]);expect(result.events).toHaveLength(3);
  }finally{rmSync(cwd,{recursive:true,force:true});}
 });
 // Breaks if only the array items are widened and the approval maps keep the narrower key grammar:
 // every site that names a capability shares the one definition and must widen together.
 it("reads mcp:docs/search as an approved capability and as an approval map key",()=>{
  const body=granted(everywhere);
  body.approved=[...(body.approved as string[]),MCP];
  body.approvalSources={...(body.approvalSources as object),[MCP]:"prompt"};
  body.approvalScopes={...(body.approvalScopes as object),[MCP]:"once"};
  body.approvalUses={...(body.approvalUses as object),[MCP]:{max:1,remaining:0}};
  const [event]=normalizePiDaddyRecordLedgerV1(signed([body]));
  expect(event.attributes?.approved).toEqual(["tool:bash","tool:read",MCP]);
  expect(event.attributes?.approvalSources).toEqual(body.approvalSources);
  expect(event.attributes?.approvalUses).toEqual(body.approvalUses);
 });
 // Breaks if the namespace list becomes open-ended (any `name:` prefix), if a namespace other than `mcp:`
 // is added here without a producer contract, or if the identifier tail's first-character rule,
 // character class or 256-character bound is loosened for `mcp:` ids.
 it.each([
  ["an unknown namespace","net:example"],
  ["a namespace that merely ends in mcp:","xmcp:docs/search"],
  ["an upper-case namespace","MCP:docs/search"],
  ["no namespace","docs/search"],
  ["an empty mcp tail","mcp:"],
  ["a space in the mcp tail","mcp:docs search"],
  ["a colon in the mcp tail","mcp:docs:search"],
  ["a leading separator in the mcp tail","mcp:/docs/search"],
  ["a query character in the mcp tail","mcp:docs/search?q"],
  ["an over-long mcp tail","mcp:"+"a".repeat(257)],
 ])("still rejects the whole ledger for %s",(_label,id)=>{
  for(const field of ["parentGrant","requested","effective"]){
   const raw=signed([fixture("capability-decision"),granted({[field]:[id]})]);
   expect(()=>normalizePiDaddyRecordLedgerV1(raw),field).toThrow(new RegExp(`line 2 governance body: ${field}\\[\\d+\\] must match `));
  }
  const keyed=granted();keyed.approvalSources={[id]:"prompt"};
  expect(()=>normalizePiDaddyRecordLedgerV1(signed([keyed]))).toThrow(/approvalSources must match /);
 });
 it("accepts the longest mcp tail the pinned identifier grammar allows",()=>{
  const longest="mcp:"+"a".repeat(256);
  expect(normalizePiDaddyRecordLedgerV1(signed([granted({requested:[longest]})]))[0].requested_capabilities).toContain(longest);
 });
 // Breaks if the reader pattern stops being a superset of the pinned one (an id pi-daddy 1.1.3 writes is
 // refused), or if it accepts anything beyond `mcp:` followed by a tail the pinned grammar already allows.
 it("accepts exactly what the pinned pattern accepts, plus mcp: with the pinned identifier tail",()=>{
  expect(PI_DADDY_RECORD_V1_READER_CAPABILITY_PATTERN).toBe(WIDER);
  const pinned=new RegExp(PI_DADDY_RECORD_V1_PINNED_CAPABILITY_PATTERN),reader=new RegExp(PI_DADDY_RECORD_V1_READER_CAPABILITY_PATTERN);
  const bodies=[...["capability-decision","workspace-lease","child-lifecycle","episode-cost-gate","session-config","episode-outcome"].map(fixture),
   ...readFileSync(join(contract,"fixtures/ledger-record.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line).body as Record<string,unknown>)];
  const produced=new Set<string>();
  for(const body of bodies){
   for(const field of CAPABILITY_ARRAYS)for(const id of (body[field] as string[]|undefined)??[])produced.add(id);
   for(const field of CAPABILITY_MAPS)for(const id of Object.keys((body[field] as object|undefined)??{}))produced.add(id);
  }
  expect(produced.size).toBeGreaterThan(0);
  for(const id of produced){expect(pinned.test(id),id).toBe(true);expect(reader.test(id),id).toBe(true);}
  const tails=["read","docs/search","@scope/pkg","*","a".repeat(256),"a".repeat(257),"","/x","-x",".x","a b","a:b","a?b","a\nb","é"];
  const prefixes=["tool:","ext:","skill:","agent:","workspace:","context:","mcp:","net:","mcp","MCP:","xmcp:","mcp::",""];
  for(const prefix of prefixes)for(const tail of tails){
   const id=prefix+tail,viaMcp=id.startsWith("mcp:")&&pinned.test("tool:"+id.slice(4));
   expect(reader.test(id),JSON.stringify(id)).toBe(pinned.test(id)||viaMcp);
  }
 });
 // Breaks when the vendored contract is re-pinned to a pi-daddy release whose capability pattern differs
 // from 1.1.3's, which is what the release publishing `mcp:` does. That failure is the instruction to delete
 // the superset from pi-daddy-record-v1.ts, the three tests here that import its constants or function, and
 // the "ahead of the release" notes in the docs. It also breaks if the superset touches anything other than
 // the one pattern.
 it("differs from the pinned 1.1.3 governance schema only in the capability identifier pattern",()=>{
  expect(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA.$defs.ledgerCapabilityIdentifier).toEqual({type:"string",pattern:PI_DADDY_RECORD_V1_PINNED_CAPABILITY_PATTERN});
  // The namespace list is written once in the contract, so one definition is the whole widening.
  expect(JSON.stringify(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA).split("context:").length-1).toBe(1);
  expect(JSON.stringify(PI_DADDY_RECORD_V1_SCHEMA)).not.toContain("context:");
  const reader=piDaddyRecordV1ReaderGovernanceSchema() as {$defs:{ledgerCapabilityIdentifier:{pattern:string}}};
  expect(reader.$defs.ledgerCapabilityIdentifier).toEqual({type:"string",pattern:WIDER});
  const restored=structuredClone(reader);restored.$defs.ledgerCapabilityIdentifier.pattern=PI_DADDY_RECORD_V1_PINNED_CAPABILITY_PATTERN;
  expect(restored).toEqual(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA);
  // The pin alone still refuses the id: the superset, not the vendored bytes, is what accepts it.
  expect(validateClosedSchemaV3(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA,granted(everywhere)).map(issue=>issue.path)).toEqual(["requested[2]","parentGrant[5]","effective[2]"]);
  expect(validateClosedSchemaV3(reader,granted(everywhere))).toEqual([]);
 });
 // Breaks if the widening is applied to a contract it was not written against (the exact-pattern guard is
 // removed or loosened): once the pin moves, the pin alone decides what is valid.
 it("reads a pin with any other capability pattern exactly as pinned",()=>{
  for(const pattern of [WIDER,"^(?:tool:)[a-z]{1,8}$"]){
   const moved=structuredClone(PI_DADDY_RECORD_V1_GOVERNANCE_SCHEMA) as unknown as {$defs:{ledgerCapabilityIdentifier:{pattern:string}}};
   moved.$defs.ledgerCapabilityIdentifier.pattern=pattern;
   expect(piDaddyRecordV1ReaderGovernanceSchema(moved)).toBe(moved);
  }
 });
});
describe("current-record schema constructs",()=>{
 it("rejects malformed maximum bounds and unsupported neighboring keywords", () => {
  for (const maximum of ["1", null, NaN, Infinity, -Infinity])
   expect(() => assertSupportedSchemaV3({ type: "number", maximum }, "record")).toThrow(/`maximum`.*finite number/);
  expect(() => assertSupportedSchemaV3({ exclusiveMaximum: 1 }, "record")).toThrow(/unsupported.*`exclusiveMaximum`/);
 });
 it("checks not and exclusiveMinimum boundary values",()=>{
  const negative={type:"object",not:{required:["usage","usageUnavailable"]}};assertSupportedSchemaV3(negative,"record");expect(validateClosedSchemaV3(negative,{usage:{},usageUnavailable:true})).not.toEqual([]);expect(validateClosedSchemaV3(negative,{usage:{}})).toEqual([]);
  expect(validateClosedSchemaV3({type:"number",exclusiveMinimum:0},0)).not.toEqual([]);expect(validateClosedSchemaV3({type:"number",exclusiveMinimum:0},1)).toEqual([]);
 });
 it("uniqueItems compares object values independent of property order",()=>{
  const schema={type:"array",uniqueItems:true};assertSupportedSchemaV3(schema,"record");expect(validateClosedSchemaV3(schema,[{a:1,b:2},{b:2,a:1}])).not.toEqual([]);expect(validateClosedSchemaV3(schema,[{a:1},{a:2}])).toEqual([]);
 });
 it("rejects malformed new keyword shapes and unsupported children",()=>{
  for(const schema of [{uniqueItems:1},{not:[]},{exclusiveMinimum:"0"},{not:{madeUp:true}}])expect(()=>assertSupportedSchemaV3(schema,"record")).toThrow();
 });
});
