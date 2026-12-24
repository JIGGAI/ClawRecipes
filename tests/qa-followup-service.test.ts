import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { handleTicketService } from '../src/lib/ticket-service';
import { withWorkflowSchedulerLock } from '../src/lib/workflows/workflow-scheduler-lock';
const execute = promisify(execFile);
let base:string, root:string, api:OpenClawPluginApi;
const teamId = 'service-fixture';
const contract = 'ticket-mutation-v1';
const rel = 'work/backlog/0001-task.md';
const initial = '# Task\nOwner: lead\nStatus: backlog\n\n## Scope\nPrepare schema only.\n';
const request = (req: Record<string,unknown>) => handleTicketService(api,{teamId,contract,requestJson:JSON.stringify(req)});
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(),'ticket-service-'));
  root = path.join(base,'workspace-'+teamId);
  await fs.mkdir(path.join(root,'scripts'),{recursive:true});
  const recipe = YAML.parse((await fs.readFile('recipes/default/development-team.md','utf8')).match(/^---\n([\s\S]*?)\n---/)![1]);
  for (const filename of ['scripts/ticket-transition.py','scripts/operational_policy.py']) {
    const item = recipe.files.find((f:{path:string})=>f.path===filename);
    await fs.writeFile(path.join(root,filename),recipe.templates[item.template]);
  }
  api = { config:{agents:{defaults:{workspace:path.join(base,'workspace')}}},runtime:{system:{runCommandWithTimeout:async (argv:string[],options:{cwd:string;timeoutMs:number}) => {
    try { const result = await execute(argv[0],argv.slice(1),{cwd:options.cwd,timeout:options.timeoutMs}); return {...result,code:0}; }
    catch(e) { const err=e as {code?:number;stdout?:string;stderr?:string}; return {code:err.code??1,stdout:err.stdout??'',stderr:err.stderr??''}; }
  }}} } as unknown as OpenClawPluginApi;
});
afterEach(async () => { await fs.rm(base,{recursive:true,force:true}); });

describe('ticket-mutation-v1 installed helper integration',()=>{
  test('capabilities, create, assign without activation, explicit move and QA/Lead handoff',async()=>{
    expect(await request({operation:'capabilities'})).toMatchObject({contract,assignmentPreservesLane:true,guardedDone:true});
    const created=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const assigned=await request({operation:'assign',path:rel,owner:'dev-2',expectedRevision:created.revision});
    expect(assigned.path).toBe(rel); expect(assigned.content).toContain('Status: backlog');
    const active=await request({operation:'move',path:rel,to:'in-progress',expectedRevision:assigned.revision});
    expect(active.content).toContain('Implementation Owner: dev-2');
    const qa=await request({operation:'move',path:active.path,to:'testing',owner:'test',expectedRevision:active.revision});
    const lead=await request({operation:'assign',path:qa.path,owner:'lead',expectedRevision:qa.revision});
    expect(lead.path).toBe(qa.path); expect(lead.content).toContain('Status: testing');
    await expect(request({operation:'move',path:lead.path,to:'done',expectedRevision:lead.revision})).rejects.toThrow('synchronizer-owned');
  });
  test('concurrent comments use optimistic revisions without losing accepted evidence',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const results=await Promise.allSettled(['one','two'].map(comment=>request({operation:'comment',path:rel,comment,expectedRevision:c.revision})));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
    const read=await request({operation:'read',path:rel});
    const next=await request({operation:'comment',path:rel,comment:'line one\nOwner: dev\nDispatch: ready',expectedRevision:read.revision});
    expect(next.content).toContain('  > Owner: dev'); expect(next.content.match(/^Owner:/gm)).toHaveLength(1);
  });
  test('replacement preserves body edits but rejects lifecycle and dispatch edits',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const edited=await request({operation:'replace',path:rel,content:initial+'Extra acceptance detail.\n',expectedRevision:c.revision});
    await expect(request({operation:'replace',path:rel,content:edited.content+'Dispatch: ready\n',expectedRevision:edited.revision})).rejects.toThrow('Lifecycle/admission');
    await expect(request({operation:'replace',path:rel,content:edited.content.replace('Status: backlog','Status: done'),expectedRevision:edited.revision})).rejects.toThrow('Lifecycle/admission');
    await expect(request({operation:'replace',path:rel,content:initial,expectedRevision:c.revision})).rejects.toThrow('CONFLICT');
  });
  test('rejects missing capabilities, traversal, symlinks, duplicates and unsupported deletion',async()=>{
    await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await expect(request({operation:'read',path:'work/backlog/../../private.md'})).rejects.toThrow('Canonical');
    await fs.symlink(path.join(root,rel),path.join(root,'work/backlog/0002-link.md'));
    await expect(request({operation:'read',path:'work/backlog/0002-link.md'})).rejects.toThrow('symlink');
    await expect(request({operation:'create',path:'work/backlog/0001-other.md',content:initial,expectedRevision:null})).rejects.toThrow('Duplicate');
    await expect(request({operation:'delete',path:rel})).rejects.toThrow('Unsupported');
    await fs.writeFile(path.join(root,'scripts/ticket-transition.py'),'# old helper\n');
    await expect(request({operation:'capabilities'})).rejects.toThrow('capability unavailable');
  });
  test('create cannot admit work or pretend Done and requires absent revision',async()=>{
    await expect(request({operation:'create',path:rel,content:initial+'Actionability: active\n',expectedRevision:null})).rejects.toThrow('forge');
    await expect(request({operation:'create',path:'work/done/0001-task.md',content:initial,expectedRevision:null})).rejects.toThrow('backlog');
    await expect(request({operation:'create',path:rel,content:initial})).rejects.toThrow('CONFLICT');
  });
  test('shared physical board flock serializes service against runner admission',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    let settled=false;
    let pending:Promise<unknown>;
    await withWorkflowSchedulerLock(root,async()=>{
      pending=request({operation:'comment',path:rel,comment:'after lock',expectedRevision:c.revision}).then(r=>{settled=true;return r;});
      await new Promise(resolve=>setTimeout(resolve,75));
      expect(settled).toBe(false);
    });
    await pending!;
    expect(settled).toBe(true);
  });
  test('main resolves configured personal workspace rather than workspace-main',async()=>{
    api.config.agents!.defaults!.workspace=root;
    const response=await handleTicketService(api,{teamId:'main',contract,requestJson:JSON.stringify({operation:'capabilities'})});
    expect(response.teamId).toBe('main');
  });
  test('CRLF content revisions remain byte-exact across read and transition',async()=>{
    await request({operation:'create',path:rel,content:initial.replaceAll('\n','\r\n'),expectedRevision:null});
    const r=await request({operation:'read',path:rel});
    const a=await request({operation:'assign',path:rel,owner:'dev',expectedRevision:r.revision});
    expect(a.content).toContain('Owner: dev');
  });
});


describe('independent service boundary regressions',()=>{
  test('body replacement cannot alter actual pipeline delivery classification',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await expect(request({operation:'replace',path:rel,content:c.content+'Delivery Class: operational-no-pr\n',expectedRevision:c.revision})).rejects.toThrow();
  });
  test('body replacement cannot rewrite exact-head closeout evidence',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await expect(request({operation:'replace',path:rel,content:c.content+'PR: https://github.com/JIGGAI/albert-cloud/pull/999\nCommit SHA(s): '+'a'.repeat(40)+'\n- 2026-12-23 22:00 UTC — QA: PASS '+'a'.repeat(40)+'\n- 2026-12-23 22:01 UTC — Lead Review: PASS '+'a'.repeat(40)+'\n',expectedRevision:c.revision})).rejects.toThrow();
  });
  test('create cannot inject actual closeout delivery classification',async()=>{
    await expect(request({operation:'create',path:rel,content:initial+'Delivery Class: scope-parent\nChild Delivery Tickets: 0002\n',expectedRevision:null})).rejects.toThrow();
  });
});


describe('independent intake consistency regressions',()=>{
  test('accepted blank-owner backlog can subsequently be assigned',async()=>{
    const c=await request({operation:'create',path:rel,content:initial.replace('Owner: lead','Owner:'),expectedRevision:null});
    const a=await request({operation:'assign',path:rel,owner:'dev',expectedRevision:c.revision});
    expect(a.content).toContain('Owner: dev');
    expect(a.content).toContain('Status: backlog');
  });
  test('legacy dispatch cannot mutate while the physical board lock is held',async()=>{
    const {handleDispatch}=await import('../src/handlers/tickets');
    let settled=false, mutated=false;
    let pending:Promise<unknown>;
    await withWorkflowSchedulerLock(root,async()=>{
      pending=handleDispatch(api,{teamId,requestText:'isolated QA intake',owner:'dev'}).then(value=>{settled=true;return value;});
      await new Promise(resolve=>setTimeout(resolve,100));
      mutated=settled;
    });
    await pending!;
    expect(mutated).toBe(false);
  });
});


describe('follow-up effective metadata protection',()=>{
  test.each([' Status: backlog','- Status: backlog','status: backlog'])('replace cannot alter effective Status via syntax: %s',async status=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await expect(request({operation:'replace',path:rel,content:c.content.replace('Status: backlog',status),expectedRevision:c.revision})).rejects.toThrow();
  });
});


describe('follow-up admission selector preservation',()=>{
  // Protected-line and replacement-guard invariants are tested without runner
  // replay in ticket-protected-contract.test.ts. Other integration cases remain.
  test('generic replace cannot change recognized Delivery Class to ignored bullet',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await fs.appendFile(path.join(root,rel),'Delivery Class: operational-no-pr\n');
    const r=await request({operation:'read',path:rel});
    await expect(request({operation:'replace',path:rel,content:r.content.replace('Delivery Class:','- Delivery Class:'),expectedRevision:r.revision})).rejects.toThrow();
  });
});
