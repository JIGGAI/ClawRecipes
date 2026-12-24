import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
const source = fs.readFileSync(new URL("../recipes/default/development-team.md", import.meta.url), "utf8");
const recipe = YAML.parse(source.slice(4, source.indexOf("\n---\n", 4)));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-policy-"));
const render = value => value.replaceAll("{{teamDir}}", root).replaceAll("{{teamId}}", "fixture-team");
let cases = 0;
try {
  for (const file of recipe.files.filter(f => f.path.endsWith(".py") || f.path.endsWith(".json"))) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.writeFileSync(target, render(recipe.templates[file.template]));
  }
  const repo = path.join(root,"checkout");
  fs.mkdirSync(path.join(repo,".git"),{recursive:true});
  fs.writeFileSync(path.join(repo,".git/config"), '[remote "origin"]\nurl = https://github.com/example/project.git\n');
  fs.mkdirSync(path.join(root,"work/testing"),{recursive:true});
  const policyPath = path.join(root,"shared-context/operational-policy.json");
  const adapterPath = path.join(root,"shared-context/deployment-adapters.json");
  fs.writeFileSync(adapterPath, JSON.stringify({repositories:{}}));
  const policy = {schemaVersion:1,enabled:true,teamRoot:root,teamId:"fixture-team",environment:"test",authority:"fixture operator",operations:["sync","deploy","merge","notify","closeout","retention","adapter"],repositories:{"example/project":repo},releaseRoot:path.join(root,"releases"),successRoot:path.join(root,"shared-context/deployments/success"),allowedWorktreeRoots:[path.join(root,"worktrees")],adapterPaths:{}};
  for (const key of ["cloudRepository","runtimeRepository"]) policy.adapterPaths[key]=repo;
  for (const key of ["runtimeEnv","backupRoot","planRoot","registryConfig","runtimeState"]) policy.adapterPaths[key]=path.join(root,key);
  for (const [key,identity] of [["cloudRepository","JIGGAI/albert-cloud"],["runtimeRepository","JIGGAI/albert"]]) {
    const checkout=path.join(root,key);fs.mkdirSync(path.join(checkout,".git"),{recursive:true});
    fs.writeFileSync(path.join(checkout,".git/config"), `[remote "origin"]
url = https://github.com/${identity}.git
`);
    policy.repositories[identity]=checkout;policy.adapterPaths[key]=checkout;
  }
  fs.writeFileSync(policy.adapterPaths.runtimeEnv,"# fixture only",{mode:0o600});
  fs.mkdirSync(policy.adapterPaths.registryConfig);
  fs.writeFileSync(path.join(policy.adapterPaths.registryConfig,"config.json"),"{}");
  const commands = [
    ["pr-state-sync.py", "--root", root],
    ["release-deploy.py", "--root", root,"--ticket","0001"],
    ["lead-merge-pr.py","--root",root,"--ticket","0001"],
    ["merge-email-notify.py","--root",root,"--check"],
    ["pr-ready-telegram-notify.py","--root",root,"--state-key","fixture","--not-ready"],
    ["ticket-transition.py","--root",root,"--ticket","0001","--to-lane","done","--owner","lead"],
    ["closeout-snapshot.py","--root",root,"--ticket","0001"],
    ["worktree-retention.py","--team-root",root,"--apply","--json"],
    ["albert-release-adapter.py","expected"],
    ["albert-runtime-release-adapter.py","expected"],
  ];
  // Audit hooks fail if any subprocess or network attempt precedes policy validation.
  const harness = 'import sys,runpy\ndef audit(event,args):\n if event in ("subprocess.Popen","os.system","socket.connect"): raise RuntimeError("MUTATION_SENTINEL")\nsys.addaudithook(audit)\nsys.path.insert(0,sys.argv[1]);sys.argv=sys.argv[2:];runpy.run_path(sys.argv[0],run_name="__main__")';
  const snapshot = () => {
    const result={};
    const walk = dir => {for(const item of fs.readdirSync(dir,{withFileTypes:true})) {const f=path.join(dir,item.name);result[f]=item.isSymbolicLink()?fs.readlinkSync(f):item.isDirectory()?"directory":fs.readFileSync(f).toString("base64"); if(item.isDirectory())walk(f);}};
    walk(root);return result;
  };
  const run = (args, success=false) => {
    const before=snapshot();
    const r=spawnSync("python3",["-c",harness,path.join(root,"scripts"),path.join(root,"scripts",args[0]),...args.slice(1)],{encoding:"utf8",timeout:10000});
    assert.equal(r.status===0,success,r.stdout+r.stderr);
    assert.ok(!r.stderr.includes("MUTATION_SENTINEL"),r.stderr);
    assert.deepEqual(snapshot(),before,"entrypoint changed filesystem");cases++;
    return r;
  };
  for(const invalid of [null,{}, {...policy,enabled:false},{...policy,schemaVersion:0},{...policy,teamId:"other"},{...policy,teamRoot:"/wrong"},{...policy,authority:""},{...policy,environment:""},{...policy,operations:[]},{...policy,releaseRoot:"relative"},{...policy,successRoot:"/wrong"},{...policy,allowedWorktreeRoots:["/"]},{...policy,repositories:{"other/project":repo}}]) {
    if(invalid===null)fs.rmSync(policyPath,{force:true});else fs.writeFileSync(policyPath,JSON.stringify(invalid));
    for(const command of commands)run(command);
  }
  fs.writeFileSync(policyPath,"{broken");for(const command of commands)run(command);
  fs.writeFileSync(policyPath,JSON.stringify(policy));
  for(const command of commands.filter(c=>!["ticket-transition.py","closeout-snapshot.py"].includes(c[0]))) {
    const args=command.filter(x=>x!=="--apply");if(command[0]!=="worktree-retention.py")args.push("--plan");
    assert.equal(JSON.parse(run(args,true).stdout).mode,"plan");
  }
  for (const lane of ["backlog","in-progress","done"]) {
    const directory=path.join(root,"work",lane);fs.mkdirSync(directory,{recursive:true});
    const ticket=path.join(directory,"0001-unauthorized.md");
    fs.writeFileSync(ticket,"# Fixture\nPR: https://github.com/unauthorized/project/pull/1\n");
    run(commands[1]);fs.unlinkSync(ticket);
  }
  const adapterCommands=commands.filter(c=>["pr-state-sync.py","release-deploy.py","albert-release-adapter.py","albert-runtime-release-adapter.py"].includes(c[0]));
  const swapped=structuredClone(policy);
  [swapped.adapterPaths.cloudRepository,swapped.adapterPaths.runtimeRepository]=[swapped.adapterPaths.runtimeRepository,swapped.adapterPaths.cloudRepository];
  fs.writeFileSync(policyPath,JSON.stringify(swapped));for(const command of adapterCommands)run([...command,"--plan"]);
  fs.writeFileSync(policyPath,JSON.stringify(policy));
  for(const input of [policy.adapterPaths.runtimeEnv,path.join(policy.adapterPaths.registryConfig,"config.json")]) {
    fs.renameSync(input,input+".saved");for(const command of adapterCommands)run([...command,"--plan"]);fs.renameSync(input+".saved",input);
  }
  for(const input of [path.join(repo,".git/config"),path.join(repo,".git")]) {
    fs.renameSync(input,input+".saved");fs.symlinkSync(input+".saved",input);
    for(const command of commands)run(command);fs.unlinkSync(input);fs.renameSync(input+".saved",input);
  }
  fs.symlinkSync(os.tmpdir(),path.join(root,"shared-context/escape"));for(const command of commands)run(command);fs.unlinkSync(path.join(root,"shared-context/escape"));
  const reg=path.join(repo,".git/worktrees/escape");fs.mkdirSync(reg,{recursive:true});fs.writeFileSync(path.join(reg,"gitdir"),"/outside/worktree/.git");
  run(commands.find(c=>c[0]==="worktree-retention.py"));run(commands.find(c=>c[0]==="worktree-retention.py").filter(x=>x!=="--apply"));
  fs.writeFileSync(path.join(reg,"gitdir"),path.join(root,"worktrees/escape/.git"));fs.mkdirSync(path.join(root,"worktrees"));fs.symlinkSync(os.tmpdir(),path.join(root,"worktrees/escape"));run(commands.find(c=>c[0]==="worktree-retention.py"));
  console.log("PASS: "+cases+" denial/plan cases; zero filesystem, subprocess or network effects");
} finally { fs.rmSync(root,{recursive:true,force:true}); }
