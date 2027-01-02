import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { piAdapter } from "@skill-harness/adapters";
import type { HarnessDashboard } from "../src/dashboard.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseTrace, runProcess, startAuthoring } from "@skill-harness/core";
import { registerImprovement } from "../src/improvement.js";
import type { ExtensionAPI, CmdCtx } from "../src/commands.js";
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup(dashboard?: HarnessDashboard) {
  const root = mkdtempSync(join(tmpdir(), "harness-lesson-"));
  roots.push(root);
  mkdirSync(join(root, "skills/role"), { recursive: true });
  writeFileSync(join(root, "skills/role/SKILL.md"), "Role source");
  startAuthoring({ root, name: "role", idea: "Improve selected role" });
  const hooks = new Map<string, () => void>();
  let tool: any;
  let offer: (v: unknown) => void = () => {};
  let resolveRequest: (value: any) => void = () => {};
  const trial = registerImprovement({
    registerTool: (value) => {
      tool = value;
    },
    on: (event, fn) => {
      hooks.set(event, fn as () => void);
    },
    events: { on: (name, fn) => {
      if(name==="principal:practice-ready:v1")offer=fn;
      else hooks.set(name,fn as () => void);
      return () => {};
    }, emit: (_event, value) => resolveRequest(value) },
  } as ExtensionAPI, dashboard);
  const ctx = {
    cwd: root,
    model: { provider: "fixture", id: "model" },
    sessionManager: { getSessionId: () => "session" },
    hasUI: false,
    ui: { notify: () => {} },
  } as CmdCtx;
  const args = {
    action: "propose",
    name: "role",
    reference: { kind: "context", bundleId: "sha256:" + "b".repeat(64) },
    change: "Scope pilot claims",
    appliesWhen: "Reported measurements",
    doesNotApplyWhen: "No measurement claim",
    reconsiderWhen: "Independent verification",
  };
  return {
    root,
    ctx,
    hooks,
    trial,
    offer,
    tool,
    args,
    setResolve: (handler: typeof resolveRequest) => {
      resolveRequest = handler;
    },
    invoke: () => tool.execute("one", args, new AbortController().signal, undefined, ctx),
  };
}
const receipt = (request: any, assertCurrent = async () => {}) => ({
  version: 1,
  requestId: request.requestId,
  sessionId: request.sessionId,
  cwd: request.cwd,
  ok: true,
  result: {
    status: "resolved",
    complete: true,
    truncated: false,
    excerpt: "SELECTED_PRIVATE_MEMORY",
  },
  assertCurrent,
});
it("resolves selected evidence through actual owner callback, retains references only and does not dispatch or apply", async () => {
  const fx = setup();
  fx.setResolve((request) => request.reply(receipt(request)));
  const result = await fx.invoke();
  expect(result.details.proposal.accepted).toBe(false);
  expect(JSON.stringify(result)).not.toContain("SELECTED_PRIVATE_MEMORY");
  expect(readFileSync(result.details.path, "utf8")).not.toContain("SELECTED_PRIVATE_MEMORY");
  expect((await fx.invoke()).details.status).toBe("reused");
  expect(readFileSync(join(fx.root, "skills/role/SKILL.md"), "utf8")).toBe("Role source");
});
it("takes a long source, also when Bookie gives only 24,000 bytes at once", async () => {
  const asked: number[] = [];
  const fx = setup(), older = setup();
  fx.setResolve((request) => {
    asked.push(request.maxBytes);
    const answer = receipt(request);
    request.reply({ ...answer, result: { ...answer.result, excerpt: "x".repeat(1_000_001) } });
  });
  older.setResolve((request) => {
    asked.push(request.maxBytes);
    const answer = receipt(request);
    request.reply(request.maxBytes > 24_000 ? { ...answer, ok: false, status: "incomplete", result: undefined } : answer);
  });
  fx.args.change = "Name the source of every number. ".repeat(1000);
  expect((await fx.invoke()).details.proposal).toMatchObject({ change: fx.args.change, evidence: { bytes: 1_000_001 } });
  expect((await older.invoke()).details.status).toBe("recorded");
  expect(asked).toEqual([1_048_576, 1_048_576, 24_000]);
  expect(JSON.stringify(fx.tool.parameters)).not.toMatch(/maxLength|maxItems/);
});
it("says when the selected source is too long to be taken, and what to do", async () => {
  const fx = setup();
  fx.setResolve((request) => {
    const answer = receipt(request);
    request.reply(request.maxBytes > 24_000 ? { ...answer, ok: false, status: "incomplete", result: undefined }
      : { ...answer, result: { ...answer.result, excerpt: "x".repeat(24_000), complete: false, truncated: true } });
  });
  await expect(fx.invoke()).rejects.toThrow(/more than 24000 bytes.*Select single notes with inputIds, or a shorter report/);
  expect(existsSync(join(fx.root, ".skill-harness/authoring/role/improvements"))).toBe(false);
});
it("says when Bookie did not answer in time: with many notes it may need longer, and then they are not unavailable", async () => {
  const fx = setup();
  fx.setResolve(() => {});
  await expect(fx.invoke()).rejects.toThrow("Bookie did not answer within 1.5 seconds; no change made. If it is installed, try again or select fewer notes with inputIds");
});
it("missing evidence, mismatched owner, revocation and branch switches cannot create a proposal", async () => {
  for (const mode of ["unavailable", "wrong-owner", "revoked", "branch"]) {
    const fx = setup();
    fx.setResolve((request) => {
      if (mode === "unavailable")
        return request.reply({
          version: 1,
          requestId: request.requestId,
          sessionId: request.sessionId,
          cwd: request.cwd,
          ok: false,
          status: "missing",
        });
      request.reply({
        ...receipt(request, async () => {
          if (mode === "revoked") throw Error("revoked");
          if (mode === "branch") fx.hooks.get("session_tree")!();
        }),
        ...(mode === "wrong-owner" ? { sessionId: "wrong" } : {}),
      });
    });
    await expect(fx.invoke()).rejects.toThrow();
    expect(existsSync(join(fx.root, ".skill-harness/authoring/role/improvements"))).toBe(false);
  }
});

import { cpSync, appendFileSync } from "node:fs";
import { parseSpec, planSkillPair, runSkillModel, skillTrialStatus, compareSkillTrial } from "@skill-harness/core";

function trace(model: {provider:string;model:string}, text:string, scenarioId="judge") {
  const message={role:"assistant",...model,content:[{type:"text",text}],stopReason:"stop",
    usage:{input:5,output:2,cacheRead:0,cacheWrite:0}};
  return parseTrace([JSON.stringify({type:"message_end",message}),JSON.stringify({type:"agent_settled"})],
    {piVersion:"1.9.0",subject:model,scenarioId,mode:"force",rep:0,turn:0}).trace;
}

async function prepared(baseline = [false, true], candidate = [true, true], condition = "") {
  const fx = setup();
  const original = "---\nname: role\ndescription: Report evidence\n---\nUse supplied facts.\r\n";
  const skill = join(fx.root, "skills/role/SKILL.md");
  writeFileSync(skill, original);
  fx.setResolve(request => request.reply(receipt(request)));
  Object.assign(fx.ctx, { mode: "tui", hasUI: true, isProjectTrusted: () => true });
  const messages: string[] = [];
  fx.ctx.ui.notify = text => { messages.push(text); };
  fx.ctx.ui.select = async () => "Review for adoption";
  fx.ctx.ui.confirm = async () => true;
  const { details } = await fx.invoke();
  const t = { root: fx.root, name: "role", id: details.id };
  const command = (op: string) => fx.trial("trial " + op + " role " + t.id, fx.ctx);
  await command("stage");
  const base = details.path.slice(0, -5);
  expect(existsSync(join(base, "seal.json")), messages.join(" ")).toBe(true);
  const specPath = join(base, "specification.yaml");
  const raw = JSON.stringify({
    skill: "role", ship_bar: { total: 2, min_pass: 1 }, judge_persona: "Check claims.",
    scenarios: ["A1", "B1"].map(id => ({
      id, title: "Check " + id, turns: ["Report " + id], checklist: ["Qualify."],
      assert: { output_matches: ["qualified"] }, env: { tools: [] }
    }))
  });
  writeFileSync(specPath, raw);
  const spec = parseSpec(raw, specPath);
  await new Promise(resolve => setTimeout(resolve, 18));
  for (const [label, outputs] of [["baseline", baseline], ["proposed", candidate]] as const) {
    const byGrade = condition !== "";
    const run = await runSkillModel({
      spec, specPath, skillDir: join(label === "baseline" ? fx.root : base, "skills/role"),
      adapter: {
        name: "pi", available: async () => true,
        preferStructured: true,
        run: async () => { throw new Error("structured only"); },
        judge: async () => { throw new Error("structured only"); },
        runStructured: async req => {
          const text = byGrade || outputs[req.turns[0].endsWith("A1") ? 0 : 1] ? "qualified" : "unsupported";
          return { transcript: ">>> USER:\n" + req.turns[0] + "\n\n<<< ASSISTANT:\n" + text + "\n",
            traces: condition === "missing subject" ? [] : [trace(req.model, text, req.scenarioId)] };
        },
        judgeStructured: async req => {
          const verdict = byGrade && label === "baseline" && req.prompt.includes("Report A1") ? "FAIL" : "PASS";
          return { observation: condition === "missing grade" ? undefined : trace(req.model, "vote").call,
            raw: JSON.stringify({ votes: [{ criterion: 1, vote: verdict, reason: "ok" }], verdict, reason: "ok" }) };
        }
      },
      model: { provider: "local", model: "subject" }, modelToken: "local:subject",
      judge: { provider: "local", model: "judge" }, mode: "force", timestamp: new Date().toISOString()
    });
    cpSync(run.runDir, join(base, label), { recursive: true });
  }
  return { ...fx, command, base, skill, original, t, messages, compare: () => compareSkillTrial(t, details.proposal.evidence),
    plan: () => planSkillPair(t, details.proposal.evidence) };
}

it.each(["missing subject", "missing grade", "wrong answer", "substituted answer", "changed vote"] as const)("holds supplied runs with %s before offering adoption", async defect => {
  const f = await prepared([false, true], [true, true], defect);
  const dir = join(f.base, "proposed");
  if (defect === "changed vote") {
    writeFileSync(join(dir, "A1.force.judge.txt"), '{"votes":[{"criterion":1,"vote":"FAIL","reason":"no"}],"verdict":"FAIL","reason":"no"}');
  }
  if (defect === "wrong answer" || defect === "substituted answer") {
    const replacement = defect === "wrong answer" ? "unsupported" : "also qualified";
    const answer = join(dir, "A1.force.txt");
    const report = join(dir, "results.yaml");
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    // Even a matching digest cannot make a failing answer pass the case.
    writeFileSync(answer, readFileSync(answer, "utf8").replace("qualified", replacement));
    const saved = readFileSync(report, "utf8");
    expect(saved).toContain(digest("qualified"));
    writeFileSync(report, saved.replace(digest("qualified"), digest(replacement)));
  }
  const select = vi.fn(async () => "Review for adoption");
  f.ctx.ui.select = select;
  await f.command("review");
  expect(select).not.toHaveBeenCalled();
  expect(f.compare).toThrow();
  expect(readFileSync(f.skill, "utf8")).toBe(f.original);
});

it("shows gains from grading complete supplied runs without exposing their text", async () => {
  const f = await prepared([false, true], [true, true], "grade");
  const select = vi.fn(async (_title: string) => "Leave pending");
  f.ctx.ui.select = select;
  await f.command("review");
  expect(select.mock.calls[0][0]).toContain("Original · grade failed #1");
  expect(select.mock.calls[0][0]).toContain("2 grades 10/4/0/0");
  expect(select.mock.calls[0][0]).not.toMatch(/Report A1|qualified|SELECTED_PRIVATE_MEMORY/);
  expect(readFileSync(f.skill, "utf8")).toBe(f.original);
});

it("reviews a strict paired gain and restores exact bytes without source access", async () => {
  const f = await prepared();
  expect(f.compare()).toMatchObject({ baseline: 1, candidate: 2, eligible: true, independenceVerified: false });
  await f.command("review");
  expect(skillTrialStatus(f.t).state).toBe("adopted");
  expect(readFileSync(f.skill, "utf8")).toContain("Scope pilot claims");
  f.setResolve(() => { throw Error("Source no longer available"); });
  await f.command("undo");
  expect(readFileSync(f.skill, "utf8")).toBe(f.original);
  expect(skillTrialStatus(f.t).state).toBe("original");
  expect(f.compare).toThrow();
});

it.each(["reject", "cancel", "edited", "changed case", "revoked", "untrusted", "shutdown", "changed answer", "changed judge file", "model switch", "stale", "different judge"])("keeps the original on %s", async mode => {
  const f = await prepared();
  f.ctx.ui.select = async () => mode === "reject" ? "Reject this change" : "Review for adoption";
  f.ctx.ui.confirm = async () => {
    if (mode === "edited") appendFileSync(f.skill, "later");
    if (mode === "changed case") appendFileSync(join(f.base, "specification.yaml"), "\n");
    if (mode === "revoked") f.setResolve(r => r.reply({ ok: false }));
    if (mode === "untrusted") f.ctx.isProjectTrusted = () => false;
    if (mode === "shutdown") f.hooks.get("session_shutdown")!();
    if (mode === "model switch") f.hooks.get("model_select")!();
    if (mode === "changed judge file") {
      // Even harmless reformatting changes the reviewed evidence receipt.
      appendFileSync(join(f.base, "proposed/A1.force.judge.txt"), "\n");
    }
    if (mode === "changed answer") {
      const dir = join(f.base, "proposed");
      appendFileSync(join(dir, "A1.force.txt"), "new");
    }
    return mode !== "cancel";
  };
  if (mode === "stale" || mode === "different judge") {
    const path = join(f.base, "proposed/results.yaml");
    const text = readFileSync(path, "utf8");
    const bad = mode === "stale" ? text.replace(/^timestamp:.*$/m, "timestamp: '2020-01-01T00:00:00Z'") : text.replace("model: judge", "model: other");
    expect(bad).not.toBe(text);
    writeFileSync(path, bad);
    expect(f.compare).toThrow();
  }
  await f.command("review");
  expect(readFileSync(f.skill, "utf8")).toBe(f.original + (mode === "edited" ? "later" : ""));
  if (mode === "reject") {
    expect(skillTrialStatus(f.t).state).toBe("rejected");
    expect(f.compare).toThrow();
  } else expect(existsSync(join(f.base, "decision.json"))).toBe(false);
});

it("takes as many cases as the reviewer wrote, and names the number when it refuses", async () => {
  const f = await prepared();
  const path = join(f.base, "specification.yaml");
  const spec = JSON.parse(readFileSync(path, "utf8"));
  const cases = (count: number) => writeFileSync(path, JSON.stringify({ ...spec,
    scenarios: Array.from({ length: count }, (_, i) => ({ ...spec.scenarios[1], id: "B" + (i + 1) })) }));
  cases(120);
  expect(f.plan().spec.scenarios).toHaveLength(120);
  cases(301);
  expect(f.plan).toThrow("The case file has 301 cases; at most 300 are possible, because every case starts up to four paid requests. Use a case file with fewer cases");
});

it("starts a trial of every skill that a proposal could be written for, however long the skill is", async () => {
  const fx = setup();
  writeFileSync(join(fx.root, "skills/role/SKILL.md"), "---\nname: role\ndescription: Report evidence\n---\n" + "Use supplied facts.\n".repeat(60_000));
  fx.setResolve(request => request.reply(receipt(request)));
  const messages: string[] = [];
  Object.assign(fx.ctx, { mode: "tui", hasUI: true, isProjectTrusted: () => true });
  fx.ctx.ui.notify = text => { messages.push(text); };
  fx.ctx.ui.confirm = async () => true;
  const { details } = await fx.invoke();
  await fx.trial("trial stage role " + details.id, fx.ctx);
  expect(existsSync(join(details.path.slice(0, -5), "seal.json")), messages.join(" ")).toBe(true);
});

it("refuses a rollback over a later edit", async () => {
  const f = await prepared();
  await f.command("review");
  expect(skillTrialStatus(f.t).state).toBe("adopted");
  appendFileSync(f.skill, "later");
  await f.command("undo");
  expect(skillTrialStatus(f.t).state).toBe("changed");
  expect(readFileSync(f.skill, "utf8")).toMatch(/later$/);
});
it.each([
  { a: [true, true], b: [true, true] },
  { a: [false, true], b: [true, false] },
  { a: [false, false], b: [true, false] }
])("suppresses approval for neutral, regressed or pressure failures", async ({ a, b }) => {
  const f = await prepared(a, b);
  expect(f.compare().eligible).toBe(false);
  let offered = false;
  f.ctx.ui.select = async () => { offered = true; return "Review for adoption"; };
  await f.command("review");
  expect(offered).toBe(false);
  expect(readFileSync(f.skill, "utf8")).toBe(f.original);
});

function practice() {
  const f=setup();
  const ctx={...f.ctx,mode:"tui",hasUI:true,isProjectTrusted:()=>true,ui:{...f.ctx.ui,confirm:async()=>true}};
  const args={action:"practice",name:"role",reference:f.args.reference};
  const offer=(exercise="takeover-resume",current=()=>true)=>f.offer({version:1,exercise,current});
  f.setResolve(r=>r.reply({...receipt(r),contextKey:"sha256:"+"c".repeat(64)}));
  return {...f,ctx,offer,invoke:(extra={})=>f.tool.execute("practice", {...args,...extra},undefined,undefined,ctx)};
}

it("turns a live checked exercise into one bounded draft without reading from a conversation",async()=>{
  const f=practice();
  f.offer();
  const answer=await f.invoke();
  expect(answer.details.proposal.change).toMatch(/fresh screen check/);
  expect(answer.details.proposal.accepted).toBe(false);
  expect(answer.details.proposal.trainingEligible).toBe(false);
  expect(readFileSync(answer.details.path,"utf8")).not.toMatch(/SELECTED_PRIVATE_MEMORY|fictional gallery|private example/);
  expect(readFileSync(join(f.root,"skills/role/SKILL.md"),"utf8")).toBe("Role source");
  await expect(f.invoke()).rejects.toThrow();
});

it.each(["missing","declined","private","changed","off","branch","untrusted","unrecognized","payload","root","unbound"])(
  "refuses practice without a live verified handoff and selected source (%s)",async mode=>{
    const f=practice();
    let active=true;
    if(mode!=="missing")f.offer(mode==="unrecognized"?"private example":"takeover-resume",()=>active);
    if(mode==="branch")f.hooks.get("session_tree")!();
    if(mode==="untrusted")f.ctx.isProjectTrusted=()=>false;
    if(mode==="private")f.hooks.get("principal:private-stop:v1")!();
    if(mode==="declined")f.ctx.ui.confirm=async()=>false;
    if(mode==="off")active=false;
    if(mode==="changed")f.setResolve(r=>r.reply({...receipt(r,async()=>{active=false;}),contextKey:"sha256:"+"c".repeat(64)}));
    if(mode==="unbound")f.setResolve(r=>r.reply(receipt(r)));
    await expect(f.invoke(mode==="payload"?{change:"private example"}:mode==="root"?{root:".."}:{})).rejects.toThrow();
    expect(existsSync(join(f.root,".skill-harness/authoring/role/improvements"))).toBe(false);
  }
);

async function preparePair() {
  const fx = setup({run: async (_ctx,work) => work()});
  const messages:string[] = [];
  const original = "Existing instructions";
  const file = join(fx.root, "skills/role/SKILL.md");
  writeFileSync(file,original);
  fx.setResolve(r => r.reply(receipt(r)));
  Object.assign(fx.ctx,{mode:"tui",hasUI:true,isProjectTrusted:()=>true,model:{provider:"local",id:"sample"},
    modelRegistry:{find:(provider:string,id:string)=>({provider,id})}});
  fx.ctx.ui.notify = m=>{messages.push(m);};
  fx.ctx.ui.confirm = async()=>true;
  const {details}=await fx.invoke();
  const command=(action:string)=>fx.trial(action+" role "+details.id,fx.ctx);
  await command("trial stage");
  const folder=details.path.slice(0,-5), path=join(folder,"specification.yaml");
  const data={skill:"role",ship_bar:{total:2,min_pass:1},judge_persona:"Check claims.",scenarios:["A1","B1"].map(id=>({
    id,title:"Check "+id,turns:["Explain "+id],checklist:["Qualify."],assert:{output_matches:["^qualified$"]},env:{tools:[]}
  }))};
  writeFileSync(path,JSON.stringify(data));
  const pair=(judge="local:referee")=>fx.trial("pair role "+details.id+" --judge "+judge,fx.ctx);
  await new Promise(resolve=>setTimeout(resolve,12));
  return {...fx,original,folder,path,file,pair,data,command,messages};
}
function simulator(event:(stage:string)=>void=()=>{},badJudge=false,condition="") {
  const count={subjects:0,judges:0};
  vi.spyOn(piAdapter,"version").mockResolvedValue("1.9.0");
  vi.spyOn(piAdapter,"runStructured").mockImplementation(async req=>{
    expect(req.trialContext).toBe(true);
    count.subjects++;
    event("subject");
    const learned=readFileSync(join(req.skillDir,"SKILL.md"),"utf8").includes("Scope pilot claims");
    const answer=condition==="no grades"?"needs review":learned||req.scenarioId==="B1"?"qualified":"needs review";
    return {transcript:">>> USER:\n"+req.turns[0]+"\n\n<<< ASSISTANT:\n"+answer+"\n",traces:[trace(req.model,answer,req.scenarioId)]};
  });
  vi.spyOn(piAdapter,"judgeStructured").mockImplementation(async req=>{
    expect(req.trialContext).toBe(true);
    count.judges++;
    event("judge");
    const call=trace(req.model,"vote").call!;
    if(condition==="wrong model")call.observedModels=[{provider:"local",model:"another"}];
    if(condition==="missing totals" && count.judges===2) {
      call.usage={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0};
    }
    if(condition==="partial") {
      call.usage.inputTokens=null;
      call.usageCoverage.inputTokens=0;
    }
    const vote=condition==="regression" && count.judges===3?"FAIL":"PASS";
    return {observation:condition==="missing grade"?undefined:call,raw:badJudge?"invalid":JSON.stringify({votes:[{criterion:1,vote,reason:"PRIVATE_REASON"}],verdict:vote,reason:"PRIVATE_REASON"})};
  });
  return count;
}
it.each(["@example","--help","  @note"])("does not admit attachment or option %s as a literal test case", async value => {
  const fx = await preparePair();
  const count = simulator();
  fx.data.scenarios[1].turns[0] = value;
  writeFileSync(fx.path, JSON.stringify(fx.data));
  let prompts = 0;
  fx.ctx.ui.confirm = async () => { prompts++; return true; };
  await fx.pair();
  expect(prompts).toBe(0);
  expect(count).toEqual({subjects:0,judges:0});
  expect(existsSync(join(fx.folder, "pair"))).toBe(false);
});

it("shows lost passes and separates failed decisions from grading without exposing case text or re-running",async()=>{
  const fx=await preparePair();
  const count=simulator(undefined,false,"regression");
  await fx.pair();
  expect(count).toEqual({subjects:4,judges:3});
  fx.ctx.ui.select=async()=>{throw Error("Cannot offer adoption");};
  await fx.command("trial review");
  const report=fx.messages.at(-1)!;
  expect(report).toContain("Held. No qualifying improvement.");
  expect(report).toContain("Gained #1");
  expect(report).toContain("Lost #2");
  expect(report).toContain("Original · check failed #1");
  expect(report).toContain("Proposed · grade failed #2");
  expect(report).toContain("2 answers 10/4/0/0");
  expect(report).toContain("1 grade 5/2/0/0");
  expect(report).toContain("2 grades 10/4/0/0");
  expect(report).not.toMatch(/Explain|qualified|PRIVATE_REASON|SELECTED_PRIVATE_MEMORY|A1|B1/);
  expect(readFileSync(fx.file,"utf8")).toEqual(fx.original);
  expect(count).toEqual({subjects:4,judges:3});
});

it("marks incomplete usage unknown, leaves the decision pending and sends no new requests",async()=>{
  const fx=await preparePair();
  const count=simulator(undefined,false,"partial");
  await fx.pair();
  let report="";
  fx.ctx.ui.select=async msg=>{report=msg;return "Leave pending";};
  await fx.command("trial review");
  expect(report).toContain("Gained #1");
  expect(report).toContain("1 grade ?/2/0/0");
  expect(report).toContain("2 grades ?/4/0/0");
  expect(count).toEqual({subjects:4,judges:3});
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
});

it("does not mistake an unmetered reply in a mixed batch for a free call",async()=>{
  const fx=await preparePair();
  const count=simulator(undefined,false,"missing totals");
  await fx.pair();
  let report="";
  fx.ctx.ui.select=async msg=>{report=msg;return "Leave pending";};
  await fx.command("trial review");
  expect(report).toContain("1 grade 5/2/0/0");
  expect(report).toContain("2 grades ?/?/?/?");
  expect(report).not.toContain("2 grades 5/2/0/0");
  expect(count).toEqual({subjects:4,judges:3});
});

it("does not report charges or grader calls for blocked decisions",async()=>{
  const fx=await preparePair();
  const count=simulator(undefined,false,"no grades");
  await fx.pair();
  await fx.command("trial review");
  const report=fx.messages.at(-1)!;
  expect(report).toContain("Proposed · check failed #1, #2");
  expect(report.match(/0 grades/g)).toHaveLength(2);
  expect(report).not.toMatch(/0 grades [0-9?]|NaN|undefined/);
  expect(count).toEqual({subjects:4,judges:0});
});

it("runs two matching sides once, leaves the source untouched, then allows independent review and undo",async()=>{
  const fx=await preparePair();
  const count=simulator();
  const questions:string[]=[];
  fx.ctx.ui.confirm=async(title,text)=>{questions.push(title+" "+text);return true;};
  await fx.pair();
  expect(fx.messages.at(-1)).toMatch(/Both evaluations/);
  expect(questions).toHaveLength(1);
  expect(questions[0]).toMatch(/local:sample.*local:referee/);
  expect(questions[0]).toContain("at most 8");
  expect(count.subjects).toBe(4);
  expect(count.judges).toBeLessThanOrEqual(4);
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
  await fx.pair();
  expect(questions).toHaveLength(1);
  expect(count.subjects).toBe(4);
  fx.ctx.ui.select=async()=>"Review for adoption";
  writeFileSync(fx.path,JSON.stringify(fx.data)+" ");
  await fx.command("trial review");
  expect(fx.messages.at(-1)).toContain("unavailable");
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
  writeFileSync(fx.path,JSON.stringify(fx.data));
  await fx.command("trial review");
  expect(fx.messages.at(-1)).toMatch(/Adopted/);
  await fx.command("trial undo");
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
  expect(JSON.stringify(fx.messages)).not.toContain("SELECTED_PRIVATE_MEMORY");
});
it("refuses a wrong judge, missing endpoint, changed inputs, repeated cases and a declined or competing launch before calling a model",async()=>{
  const count=simulator();
  for(const reason of ["same","other-provider-same","missing","changed","case","repeat","refuse","private","imported","tools","owner"]) {
    const fx=await preparePair();
    let questions=0;
    fx.ctx.ui.confirm=async()=>{
      questions++;
      if(reason==="changed")writeFileSync(fx.file,"new");
      if(reason==="case")writeFileSync(fx.path,JSON.stringify(fx.data)+" ");
      if(reason==="imported")mkdirSync(join(fx.folder,"baseline"));
      if(reason==="owner")fx.hooks.get("session_switch")!();
      return reason!=="refuse";
    };
    if(reason==="repeat")writeFileSync(fx.path,JSON.stringify({...fx.data,scenarios:fx.data.scenarios.map(s=>({...s,reps:2}))}));
    if(reason==="tools")writeFileSync(fx.path,JSON.stringify({...fx.data,scenarios:fx.data.scenarios.map(s=>({...s,env:{tools:["read"]}}))}));
    if(reason==="private")fx.hooks.get("principal:private-stop:v1")!();
    if(reason==="missing")fx.ctx.modelRegistry={find:()=>undefined};
    await fx.pair(reason==="same"?"local:sample":reason==="other-provider-same"?"ollama:sample":undefined);
    expect(count,reason).toEqual({subjects:0,judges:0});
    expect(questions,reason).toBe(["changed","case","refuse","owner","imported"].includes(reason)?1:0);
  }
});

it.each([
  ["truncated", "truncated response"],
  ["aborted", "aborted response"],
  ["empty", "no answer"],
  ["provider", "provider reported"],
  ["delivery", "complete response"],
  ["transport", "No reliable outcome"],
  ["timeout", "process timeout"],
])("stops on a %s answer and reopens only a scoped explanation", async (mode, expected) => {
  const fx = await preparePair();
  const count = simulator();
  const answer = vi.mocked(piAdapter.runStructured!);
  const original = answer.getMockImplementation()!;
  answer.mockImplementationOnce(async req => {
    const result = await original(req);
    if (mode === "timeout") {
      const timed = await runProcess(process.execPath, ["-e", "setTimeout(()=>{},3000)"], {timeoutMs: 60});
      throw timed.error;
    }
    if (mode === "transport") throw Error("PRIVATE_ERROR: timeout SECRET");
    if (mode === "provider") result.providerFailure = "SECRET";
    if (mode === "delivery") result.executionFailure = "SECRET";
    if (mode === "truncated" || mode === "aborted") result.traces[0].final_status = mode;
    if (mode === "empty") result.traces[0].final_text = " ";
    return result;
  });
  await fx.pair();
  const report = fx.messages.at(-1)!;
  expect(report).toContain(expected);
  expect(report).toContain("Original · case #1 of 2 · answer");
  const path = join(fx.folder, "pair/pending/stop.json");
  const saved = readFileSync(path, "utf8");
  expect(saved + report).not.toMatch(/PRIVATE|SECRET|A1|Explain|\.md|sample|referee/);
  expect(saved.length).toBeLessThan(256);
  fx.ctx.ui.select = async () => { throw Error("must not offer adoption"); };
  fx.hooks.get("session_switch")!();
  for (const action of ["trial status","trial review"]) {
    await fx.command(action);
    expect(fx.messages.at(-1)).toBe(report);
  }
  await fx.pair();
  expect(fx.messages.at(-1)).toBe(report);
  expect(count).toEqual({subjects:1,judges:0});
  expect(answer).toHaveBeenCalledTimes(1);
  expect(existsSync(join(fx.folder, "pair/complete"))).toBe(false);
  expect(existsSync(join(fx.folder, "decision.json"))).toBe(false);
  expect(readFileSync(fx.file, "utf8")).toBe(fx.original);
});

it.each(["malformed", "inconsistent", "missing grade", "wrong model", "transport"])(
  "stops before the next case for a %s grade", async reason => {
    const fx = await preparePair();
    const count = simulator(undefined, reason === "malformed", reason);
    const grade = vi.mocked(piAdapter.judgeStructured!);
    const original = grade.getMockImplementation()!;
    grade.mockImplementationOnce(async req => {
      const vote = await original(req);
      if (reason === "inconsistent") vote.raw = vote.raw.replace('"vote":"PASS"', '"vote":"FAIL"');
      if (reason === "transport") throw Error("PRIVATE_REASON");
      return vote;
    });
    await fx.pair();
    const report = fx.messages.at(-1)!;
    expect(report).toContain("Original · case #2 of 2 · grade");
    expect(report).not.toMatch(/PRIVATE|B1|Explain/);
    expect(report).toContain(({malformed:"validated",inconsistent:"conflicts","missing grade":"complete response",
        "wrong model":"could not be verified",transport:"No reliable outcome"})[reason]!);
    await fx.command("trial review");
    expect(fx.messages.at(-1)).toBe(report);
    expect(count).toEqual({subjects:2,judges:1});
    expect(grade).toHaveBeenCalledTimes(1);
    expect(existsSync(join(fx.folder,"pair/proposed"))).toBe(false);
  }
);

it("stops on a conflicting vote in the proposed version and preserves the completed original", async () => {
  const fx = await preparePair();
  const count = simulator();
  const grade = vi.mocked(piAdapter.judgeStructured!);
  const original = grade.getMockImplementation()!;
  grade.mockImplementation(async req => {
    const vote = await original(req);
    if (count.judges === 2) vote.raw = vote.raw.replace('"vote":"PASS"', '"vote":"FAIL"');
    return vote;
  });
  await fx.pair();
  expect(fx.messages.at(-1)).toContain("Proposed · case #1 of 2 · grade");
  expect(fx.messages.at(-1)).toContain("conflicts");
  expect(count).toEqual({subjects:3,judges:2});
  expect(existsSync(join(fx.folder, "pair/pending/baseline/results.yaml"))).toBe(true);
  expect(existsSync(join(fx.folder, "pair/complete"))).toBe(false);
});

it("withholds interruption details on changed cases, revoked evidence and untrusted metadata", async () => {
  const fx = await preparePair();
  const count = simulator();
  vi.mocked(piAdapter.runStructured!).mockRejectedValueOnce(new Error("SECRET"));
  await fx.pair();
  const path = join(fx.folder, "pair/pending/stop.json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  fx.setResolve(r => r.reply({ok:false}));
  await fx.command("trial status");
  expect(fx.messages.at(-1)).toContain("unavailable");
  fx.setResolve(r => r.reply(receipt(r)));
  writeFileSync(fx.path,JSON.stringify(fx.data)+"\n");
  await fx.command("trial review");
  expect(fx.messages.at(-1)).toContain("Comparison incomplete");
  writeFileSync(fx.path,JSON.stringify(fx.data));
  for (const change of [{role:"SECRET"},{cause:"__proto__"},{position:0},{position:3},{note:"SECRET"},{side:"SECRET"}]) {
    writeFileSync(path,JSON.stringify({...record,...change}));
    await fx.command("trial status");
    expect(fx.messages.at(-1)).toContain("Comparison incomplete");
    expect(fx.messages.at(-1)).not.toMatch(/case #|SECRET|__proto__/);
  }
  rmSync(path);
  await fx.command("trial review");
  expect(fx.messages.at(-1)).toContain("Comparison incomplete");
  expect(existsSync(path)).toBe(false);
  expect(count).toEqual({subjects:0,judges:0});
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
});

it.each(["revoked","moved","cancel","malformed","missing grade","wrong model"])("holds an interrupted pair after %s and refuses automatic replay",async reason=>{
  const fx=await preparePair();
  const count=simulator(stage=>{
    if(stage!=="subject")return;
    if(reason==="revoked")fx.setResolve(r=>r.reply({ok:false}));
    if(reason==="moved")writeFileSync(fx.path,JSON.stringify(fx.data)+"\n");
    if(reason==="cancel")fx.hooks.get("model_select")!();
  },reason==="malformed",reason);
  await fx.pair();
  const grade=["malformed","missing grade","wrong model"].includes(reason);
  expect(count.judges).toBe(grade?1:0);
  expect(count.subjects).toBeLessThanOrEqual(grade?2:1);
  expect(existsSync(join(fx.folder,"pair","complete"))).toBe(false);
  const before={...count};
  fx.setResolve(r=>r.reply(receipt(r)));
  await fx.pair();
  await fx.command("trial review");
  expect(count).toEqual(before);
  expect(readFileSync(fx.file,"utf8")).toBe(fx.original);
});
