import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { resolveTeamDir, resolveWorkspaceRoot } from './workspace';
import { TICKET_TEXT_PYTHON } from './ticket-text';

export const TICKET_SERVICE_CONTRACT = 'ticket-mutation-v1';
// Intentionally one argv-only Python transaction: same advisory flock as the
// generated transition helper; no shell, RPC, session dispatch or messaging.
export const TICKET_SERVICE_PYTHON = String.raw`import sys, os, re, json, hashlib, fcntl, tempfile, runpy
from pathlib import Path
from datetime import datetime, timezone
${TICKET_TEXT_PYTHON}
sys.dont_write_bytecode = True
root = Path(sys.argv[1]).resolve(strict=True)
team_id, contract = sys.argv[2:4]
req = json.loads(sys.argv[4])
CONTRACT = "ticket-mutation-v1"
if contract != CONTRACT or not isinstance(req, dict):
    raise ValueError("Unsupported ticket service contract/request")
op = req.get("operation")
if op not in {"capabilities", "read", "assign", "move", "comment", "replace", "create", "intake"}:
    raise ValueError("Unsupported ticket operation")
for key in ("content", "comment", "requestText"):
    if isinstance(req.get(key), str): validate_ticket_text(req[key])

def safe_path(relative, exists=False):
    if not isinstance(relative, str) or not re.fullmatch(r"work/(backlog|in-progress|testing|done)/[0-9]{4,}-[a-zA-Z0-9][a-zA-Z0-9._-]*[.]md", relative):
        raise ValueError("Canonical ticket path required")
    p = root / relative
    if any(marker in p.name for marker in (".orig", ".bak")): raise ValueError("Canonical ticket artifact required")
    for part in [root / "work", p.parent, p]:
        if part.is_symlink(): raise ValueError("Ticket symlink rejected")
    if p.parent.exists() and p.parent.resolve().parent != root / "work":
        raise ValueError("Ticket path escapes root")
    if exists and not p.is_file(): raise ValueError("Canonical ticket not found")
    return p

def revision(text): return hashlib.sha256(text.encode("utf-8")).hexdigest()

def fields(text):
    out = {}
    for line in ticket_lines(text):
        m = re.match(r"^([A-Za-z][A-Za-z -]*):[ \t]*(.*)$", line)
        if m:
            key, value = m.groups()
            if key in out: raise ValueError("Duplicate ticket field: " + key)
            out[key] = value.strip()
    return out

# Actual pipeline selectors and identity, including historical spellings. The
# generic body editor is not an evidence authoring/approval interface.
PROTECTED = {"owner", "status", "implementation owner", "actionability", "completed",
             "delivery type", "delivery class", "delivery classification", "closeout class",
             "closeout", "repository", "parent", "parent delivery ticket", "parent delivery tickets",
             "child delivery tickets", "pr", "commit sha(s)", "commit(s)", "base branch",
             "dispatch", "dispatch revision", "dispatch scope", "dispatch gate", "dispatch dependencies", "dispatch approval"}

def protected(text):
    out = []
    # Recognize variants conservatively, but compare original syntax and line
    # endings, not normalized values: consumers do not share a tolerant grammar.
    for line in ticket_lines(text, keepends=True):
        m = re.match(r"^\s*-?\s*([^:\r\n]+):[ \t]*(.*)$", line)
        if m:
            key = m[1].strip().casefold()
            if key in PROTECTED or key.startswith("dispatch ") or key.startswith("closeout "):
                out.append((key, line))
    return out

def evidence_lines(text, include_history=True):
    # A replace may edit requirements but must preserve the entire dated comment
    # history and explicit review/approval/outcome evidence verbatim. New evidence
    # uses the additive comment path; old approval records cannot be rewritten.
    found = []
    in_comments = False
    in_dated_block = False
    for line in ticket_lines(text):
        in_dated_block = bool(re.match(r"^[ -]+(?:\*\*)?[0-9]{4}-[0-9]{2}-[0-9]{2}\b", line)) or (in_dated_block and line.startswith((" ", "\t")))
        if re.match(r"^##[ \t]+Comments[ \t]*$", line, re.I): in_comments = True
        elif re.match(r"^##[ \t]+", line): in_comments = False
        if in_dated_block or (include_history and in_comments) or re.search(r"\b(?:QA|Lead Review):[ \t]*(?:PASS|FAIL|BLOCKED)\b|\b(?:Closeout|Human) Approval\b|(?:merge|completion) email|moved ticket to Done|\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b", line, re.I):
            found.append(line)
    return found

def unique(p, create=False):
    number = p.name.split("-",1)[0]
    matches = []
    for lane in ["backlog","in-progress","testing","done"]:
        d = root / "work" / lane
        if d.is_symlink(): raise ValueError("Lane symlink rejected")
        for candidate in d.glob(number + "-*.md"):
            if candidate.is_symlink(): raise ValueError("Ticket symlink rejected")
            matches.append(candidate)
    if (create and matches) or (not create and matches != [p]):
        raise ValueError("Duplicate or missing canonical ticket number")

def receipt(p, text):
    return {"ok":True,"contract":CONTRACT,"operation":op,"teamId":team_id,"path":str(p.relative_to(root)),"revision":revision(text),"content":text}

def atomic_write(p, text, create=False):
    validate_ticket_text(text)
    p.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".ticket-service-", dir=p.parent)
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as f:
            f.write(text); f.flush(); os.fsync(f.fileno())
        if not create: os.chmod(name,p.stat().st_mode)
        os.replace(name,p)
    finally:
        if os.path.exists(name): os.unlink(name)

helper = root / "scripts" / "ticket-transition.py"
if helper.is_symlink() or not helper.is_file() or "ticket-transition-v1" not in helper.read_text(encoding="utf-8"):
    raise ValueError("Required guarded transition helper capability unavailable; no direct mutation fallback")
if (root / "scripts").is_symlink(): raise ValueError("Helper directory symlink rejected")
sys.path.insert(0, str(helper.parent))
module = runpy.run_path(str(helper))
transition = module.get("transition_locked")
reconcile = module.get("reconcile_locked")
if not callable(transition) or not callable(reconcile): raise ValueError("Shared transition/recovery capability unavailable")
if op == "capabilities":
    print(json.dumps({"ok":True,"contract":CONTRACT,"operation":op,"teamId":team_id,"operations":["read","assign","move","comment","replace","create"],"assignmentPreservesLane":True,"optimisticRevision":True,"guardedDone":True}))
    sys.exit(0)
shared = root / "shared-context"
if shared.is_symlink(): raise ValueError("Shared-context symlink rejected")
shared.mkdir(parents=True, exist_ok=True)
fd = os.open(shared / ".ticket-board.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd,"a+") as lock:
    fcntl.flock(lock.fileno(),fcntl.LOCK_EX)
    reconcile(root)
    if op == "intake":
        request = req.get("requestText")
        owner = req.get("owner", "dev")
        if not isinstance(request,str) or not request.strip() or owner not in {"lead","dev","dev-2","devops"}:
            raise ValueError("Intake requires nonempty request and a queued implementation/Lead owner")
        number_set = set()
        for lane in ["backlog","in-progress","testing","done"]:
            d = root / "work" / lane
            if d.is_symlink(): raise ValueError("Lane symlink rejected")
            for item in d.glob("*.md"):
                match = re.fullmatch(r"([0-9]{4,})-[A-Za-z0-9][A-Za-z0-9._-]*[.]md",item.name)
                if not match: continue
                safe_path(str(item.relative_to(root)),exists=True)
                num = int(match[1])
                if num in number_set: raise ValueError("Duplicate canonical ticket number")
                number_set.add(num)
        number = str(max(number_set,default=0)+1).zfill(4)
        title = ticket_lines(request.strip())[0][:80]
        slug = re.sub(r"[^a-z0-9]+","-",title.lower()).strip("-")[:60] or "request"
        p = safe_path("work/backlog/" + number + "-" + slug + ".md")
        unique(p,create=True)
        inbox_dir = root / "inbox"
        if inbox_dir.is_symlink(): raise ValueError("Inbox symlink rejected")
        inbox = inbox_dir / (number + "-" + slug + ".md")
        if inbox.exists() or inbox.is_symlink(): raise ValueError("Intake inbox collision; reconcile previous attempt")
        received = datetime.now(timezone.utc).isoformat()
        quoted = "\n".join("> " + line for line in ticket_lines(request.strip()))
        text = ("# " + number + "-" + slug + "\n\nCreated: " + received + "\nOwner: " + owner +
                "\nStatus: backlog\nInbox: " + str(inbox.relative_to(root)) +
                "\n\n## Context\n" + quoted + "\n\n## Requirements\n- (fill in)\n\n## Acceptance criteria\n- (fill in)\n\n## Tasks\n- [ ] (fill in)\n")
        inbox_text = "# Inbox — " + team_id + "\nReceived: " + received + "\n\n## Request\n" + quoted + "\n\nTicket: " + str(p.relative_to(root)) + "\n"
        paths = [str(inbox),str(p)]
        if req.get("dryRun") is True:
            print(json.dumps({"ok":True,"contract":CONTRACT,"operation":op,"teamId":team_id,"plan":{"teamId":team_id,"request":request,"files":[{"path":paths[0],"kind":"inbox","summary":title},{"path":paths[1],"kind":"backlog-ticket","summary":title}]}}))
        else:
            atomic_write(inbox,inbox_text,create=True)
            atomic_write(p,text,create=True)
            payload = receipt(p,text); payload["wrote"] = paths; payload["nudgeQueued"] = False
            print(json.dumps(payload))
        sys.exit(0)
    p = safe_path(req.get("path"), exists=op != "create")
    unique(p,create=op == "create")
    old = validate_ticket_text(p.read_bytes().decode("utf-8")) if op != "create" else None
    if op not in {"read","create"} and req.get("expectedRevision") != revision(old): raise ValueError("CONFLICT: ticket revision changed")
    if op in {"assign","move"}:
        if not re.fullmatch(r"[a-f0-9]{64}", str(req.get("expectedRevision",""))): raise ValueError("Expected revision required")
        if op == "move" and req.get("to") not in {"backlog","in-progress","testing"}: raise ValueError("Done transitions are synchronizer-owned")
        if op == "assign" and not isinstance(req.get("owner"),str): raise ValueError("Assignment owner required")
        result = transition(root, ticket=str(p), operation=op, to_lane=req.get("to") if op == "move" else None,
                            owner=req.get("owner"), actionability=req.get("actionability"), expected_revision=req["expectedRevision"])
        if result.get("contract") != "ticket-transition-v1": raise ValueError("Invalid transition receipt")
        p = safe_path(str(Path(result["to"]).relative_to(root)), exists=True)
        print(json.dumps(receipt(p,result["content"])))
        sys.exit(0)
    if op == "read": text = old
    elif op == "create":
        if "expectedRevision" not in req or req["expectedRevision"] is not None or p.exists(): raise ValueError("CONFLICT: create requires absent ticket")
        text = req.get("content")
        if not isinstance(text,str) or not text.strip(): raise ValueError("Content required")
        f = fields(text)
        if p.parent.name != "backlog" or f.get("Status") != "backlog" or f.get("Owner","") not in {"","lead","dev","dev-2","devops"}: raise ValueError("Create only an unactivated backlog ticket")
        if "Owner" not in f: text = "Owner: \n" + text
        if any(k not in {"status","owner"} or not re.fullmatch(r"(?:Status|Owner):[^\r\n]*(?:\r?\n)?", line) for k,line in protected(text)) or evidence_lines(text, False): raise ValueError("Create cannot forge lifecycle/admission evidence")
    elif op == "comment":
        c = req.get("comment")
        if not isinstance(c,str) or not c.strip(): raise ValueError("Comment required")
        # Quote every line so text cannot inject lifecycle frontmatter.
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        text = old.rstrip() + ("\n\n## Comments\n" if "## Comments" not in old else "\n") + "- " + stamp + " — " + ticket_lines(c)[0] + "\n" + "".join("  > " + l + "\n" for l in ticket_lines(c)[1:])
    else:
        text = req.get("content")
        if not isinstance(text,str) or not text.strip(): raise ValueError("Content required")
        if protected(text) != protected(old) or evidence_lines(text) != evidence_lines(old): raise ValueError("Lifecycle/admission fields require explicit transition authority")
        if p.parent.name == "done": raise ValueError("Done ticket replacement is synchronizer-owned")
    if op != "read": atomic_write(p,text,create=op == "create")
    print(json.dumps(receipt(p,text)))
`;

export async function handleTicketService(api: OpenClawPluginApi, opts: { teamId: string; contract: string; requestJson: string }) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(opts.teamId)) throw new Error('Invalid team id');
  if (opts.contract !== TICKET_SERVICE_CONTRACT) throw new Error('Unsupported ticket service contract');
  if (Buffer.byteLength(opts.requestJson,'utf8') > 65536) throw new Error('Ticket service request exceeds 64 KiB');
  JSON.parse(opts.requestJson); // Parse before launching any mutation helper.
  const root = opts.teamId === 'main' ? resolveWorkspaceRoot(api) : resolveTeamDir(api, opts.teamId);
  const runtime = api.runtime?.system;
  if (!runtime?.runCommandWithTimeout) throw new Error('Ticket service command runtime unavailable');
  const result = await runtime.runCommandWithTimeout(['python3','-c',TICKET_SERVICE_PYTHON,root,opts.teamId,opts.contract,opts.requestJson], { cwd:root,timeoutMs:30000 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || 'Ticket service failed').trim());
  const payload = JSON.parse(result.stdout);
  if (payload.ok !== true || payload.contract !== opts.contract) throw new Error('Invalid ticket service receipt');
  return payload;
}
