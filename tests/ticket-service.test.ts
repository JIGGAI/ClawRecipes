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
  test.each(['Delivery Class','Delivery Classification','Repository','Parent','Child Delivery Tickets','PR','Commit SHA(s)','Base branch','Closeout Approval'])('body editor cannot add or rewrite %s identity',async field=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    await expect(request({operation:'replace',path:rel,content:c.content+field+': fixture\n',expectedRevision:c.revision})).rejects.toThrow('Lifecycle/admission');
  });
  test('body edits preserve comment history while additive comments remain available',async()=>{
    const c=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const comment=await request({operation:'comment',path:rel,comment:'QA: FAIL candidate is incomplete',expectedRevision:c.revision});
    await expect(request({operation:'replace',path:rel,content:comment.content.replace('QA: FAIL','QA: PASS'),expectedRevision:comment.revision})).rejects.toThrow('Lifecycle/admission');
    const next=await request({operation:'replace',path:rel,content:comment.content.replace('Prepare schema only.','Prepare the bounded schema only.'),expectedRevision:comment.revision});
    expect(next.content).toContain('QA: FAIL');
  });
  test('simultaneous guarded dispatch allocates unique canonical tickets and quotes metadata-like intake',async()=>{
    const {handleDispatch}=await import('../src/handlers/tickets');
    await Promise.all([
      handleDispatch(api,{teamId,owner:'dev',requestText:'One\nStatus: done\nDispatch: ready'}),
      handleDispatch(api,{teamId,owner:'dev-2',requestText:'Two'}),
    ]);
    const names=await fs.readdir(path.join(root,'work/backlog'));
    expect(names.map(n=>n.slice(0,4)).sort()).toEqual(['0001','0002']);
    const text=await fs.readFile(path.join(root,'work/backlog',names.find(n=>n.includes('one'))!),'utf8');
    expect(text.match(/^Status:/gm)).toHaveLength(1);
    expect(text).toContain('Status: backlog'); expect(text).toContain('> Dispatch: ready');
  });
  test('create normalizes missing Owner for subsequent queued assignment',async()=>{
    const c=await request({operation:'create',path:rel,content:initial.replace('Owner: lead\n',''),expectedRevision:null});
    expect(c.content).toContain('Owner:');
    const a=await request({operation:'assign',path:rel,owner:'dev-2',expectedRevision:c.revision});
    expect(a.content).toContain('Status: backlog'); expect(a.content).toContain('Owner: dev-2');
  });

  test('recovery capability is mandatory before any generic service mutation',async()=>{
    await fs.writeFile(path.join(root,'scripts/ticket-transition.py'),'# ticket-transition-v1\ndef transition_locked(*args,**kwargs):\n    raise AssertionError("must not mutate")\n');
    await expect(request({operation:'capabilities'})).rejects.toThrow('recovery capability unavailable');
    await expect(request({operation:'create',path:rel,content:initial,expectedRevision:null})).rejects.toThrow('recovery capability unavailable');
    await expect(fs.stat(path.join(root,rel))).rejects.toThrow();
  });
  test('malformed pending transition journal prevents canonical reads and writes',async()=>{
    await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const before=await fs.readFile(path.join(root,rel),'utf8');
    await fs.writeFile(path.join(root,'shared-context','.ticket-transition-journal.json'),'{}');
    await expect(request({operation:'read',path:rel})).rejects.toThrow();
    await expect(request({operation:'create',path:'work/backlog/0002-next.md',content:initial,expectedRevision:null})).rejects.toThrow();
    expect(await fs.readFile(path.join(root,rel),'utf8')).toBe(before);
    await expect(fs.stat(path.join(root,'work/backlog/0002-next.md'))).rejects.toThrow();
  });

  test.each(['service','runner','listing'])('pending real transition crash is reconciled before %s reads',async consumer=>{
    const created=await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    const crash = [
      'import os,sys,runpy,fcntl',
      'from pathlib import Path',
      'sys.dont_write_bytecode=True',
      'root=Path(sys.argv[1]); sys.path.insert(0,str(root/"scripts"))',
      'm=runpy.run_path(str(root/"scripts/ticket-transition.py"))',
      'original=os.replace',
      'def interrupted(src,dst):',
      ' if str(src)==str(root/"work/backlog/0001-task.md") and str(dst)==str(root/"work/in-progress/0001-task.md"): os._exit(91)',
      ' return original(src,dst)',
      'os.replace=interrupted',
      'with (root/"shared-context/.ticket-board.lock").open("a+") as lock:',
      ' fcntl.flock(lock.fileno(),fcntl.LOCK_EX)',
      ' m["transition_locked"](root,ticket="0001",operation="move",to_lane="in-progress",owner="dev")',
    ].join('\n');
    await expect(execute('python3',['-c',crash,root],{timeout:5000})).rejects.toMatchObject({code:91});
    expect(await fs.readFile(path.join(root,rel),'utf8')).toContain('Status: in-progress');
    if(consumer==='service') expect((await request({operation:'read',path:rel})).revision).toBe(created.revision);
    else if(consumer==='runner') {
      const {runWorkflowRunnerTick}=await import('../src/lib/workflows/workflow-tick');
      await runWorkflowRunnerTick(api,{teamId});
    } else {
      const {handleTickets}=await import('../src/handlers/tickets');
      const result=await handleTickets(api,{teamId}); expect(result.backlog).toHaveLength(1); expect(result.inProgress).toHaveLength(0);
    }
    expect(await fs.readFile(path.join(root,rel),'utf8')).toBe(created.content);
    await expect(fs.stat(path.join(root,'shared-context/.ticket-transition-journal.json'))).rejects.toThrow();
  });

});


describe('protected syntax remains byte-exact',()=>{
  test.each(['Status: backlog','Dispatch: ready','Delivery Class: operational-no-pr'])('rejects formatting changes to %s',async line=>{
    await request({operation:'create',path:rel,content:initial,expectedRevision:null});
    if(!initial.includes(line)) await fs.appendFile(path.join(root,rel),line+'\n');
    const current=await request({operation:'read',path:rel});
    const variants=[line.toLowerCase(),' '+line,'\t'+line,'- '+line,'-'+line,line.replace(':', ' :'),line+' ',line+'\r'];
    for(const variant of variants) {
      await expect(request({operation:'replace',path:rel,content:current.content.replace(line+'\n',variant+'\n'),expectedRevision:current.revision})).rejects.toThrow('Lifecycle/admission');
      expect((await request({operation:'read',path:rel})).revision).toBe(current.revision);
    }
  });
  test('CRLF metadata permits body edits but not newline conversion',async()=>{
    const c=await request({operation:'create',path:rel,content:initial.replaceAll('\n','\r\n'),expectedRevision:null});
    const edited=await request({operation:'replace',path:rel,content:c.content+'Body detail.\n',expectedRevision:c.revision});
    expect(edited.content).toContain('Status: backlog\r\n');
    await expect(request({operation:'replace',path:rel,content:edited.content.replaceAll('\r\n','\n'),expectedRevision:edited.revision})).rejects.toThrow('Lifecycle/admission');
  });
  test.each([' status: backlog','- Status: backlog','owner: dev','\tOwner: dev'])('create rejects ambiguous extra field %s',async line=>{
    await expect(request({operation:'create',path:rel,content:initial+line+'\n',expectedRevision:null})).rejects.toThrow('forge');
  });
});
