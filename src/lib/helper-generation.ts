/** Stable pre-import launcher. Never replace it during a generation upgrade.
 * Every consumer (CLI, runpy service, graph recovery) holds the shared admission
 * fd until process exit; the installer takes it exclusively and nonblocking.
 */
export const HELPER_LAUNCHER = String.raw`#!/usr/bin/env python3
# recipes-helper-generation-v1; ticket-transition-v1
import os, sys, json, hashlib, fcntl, stat, types, builtins
from pathlib import Path
sys.dont_write_bytecode = True
_root = Path(__file__).absolute().parent.parent
_store = _root / "scripts" / ".ticket-helper"
def _regular(p):
    for part in [*reversed(p.parents), p]:
        s = part.lstat()
        if stat.S_ISLNK(s.st_mode) or (stat.S_ISREG(s.st_mode) and s.st_nlink != 1):
            raise ValueError("Linked helper storage rejected")
    if not p.is_file(): raise ValueError("Regular helper file required")
def _read(p):
    _regular(p)
    return p.read_bytes()
_regular(_store / "admission.lock")
_helper_lease = os.open(_store / "admission.lock", os.O_RDONLY | os.O_NOFOLLOW)
try:
    fcntl.flock(_helper_lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
except BlockingIOError:
    raise RuntimeError("HELPER_BUSY: installation admission closed; retry later")
_record = json.loads(_read(_store / "current.json"))
if _record.get("contract") != "helper-generation-v1": raise ValueError("Unsupported helper generation")
_id = _record["generation"]
if len(_id) != 64 or any(c not in "0123456789abcdef" for c in _id): raise ValueError("Invalid generation")
if set(_record["files"]) != {"ticket-transition.py", "operational_policy.py"}: raise ValueError("Incomplete helper closure")
_directory = _store / "generations" / _id
_bytes = {name: _read(_directory / name) for name in _record["files"]}
if any(hashlib.sha256(data).hexdigest() != _record["files"][name] for name, data in _bytes.items()):
    raise ValueError("Helper digest mismatch")
_expected_id = hashlib.sha256(json.dumps(_record["files"], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
if _expected_id != _id: raise ValueError("Generation identity mismatch")
_activation = _record["activationId"]
if len(_activation) != 32 or any(c not in "0123456789abcdef" for c in _activation): raise ValueError("Invalid activation identity")
# A conservative persisted use marker forbids rollback even after capabilities.
_used = _store / ("used-" + _activation)
try:
    _fd = os.open(_used, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
except FileExistsError:
    _regular(_used)
    _fd = os.open(_used, os.O_RDONLY | os.O_NOFOLLOW)
os.fsync(_fd); os.close(_fd)
_fd = os.open(_store, os.O_RDONLY | os.O_DIRECTORY); os.fsync(_fd); os.close(_fd)
# Compile pinned bytes with the historical logical filename: the released policy
# deliberately validates __file__'s team root. No mutable dependency path import.
_policy = types.ModuleType("operational_policy")
_policy.__file__ = str(_root / "scripts" / "operational_policy.py")
exec(compile(_bytes["operational_policy.py"], _policy.__file__, "exec"), _policy.__dict__)
def _pinned_import(name, globals=None, locals=None, fromlist=(), level=0):
    if name == "operational_policy" and level == 0: return _policy
    return builtins.__import__(name, globals, locals, fromlist, level)
_builtins = dict(vars(builtins))
_builtins["__import__"] = _pinned_import
_module = {"__file__": str(_root / "scripts" / "ticket-transition.py"), "__name__": "_pinned_ticket_helper", "_helper_lease": _helper_lease, "__builtins__": _builtins}
exec(compile(_bytes["ticket-transition.py"], _module["__file__"], "exec"), _module)
transition_locked = _module["transition_locked"]
reconcile_locked = _module["reconcile_locked"]
if __name__ == "__main__":
    raise SystemExit(_module["main"]())
`;

const HELPER_STORAGE_PYTHON = String.raw`
def check(p, missing=False):
    for part in [*reversed(p.parents), p]:
        try: s = part.lstat()
        except FileNotFoundError:
            if missing: continue
            raise
        if stat.S_ISLNK(s.st_mode) or (stat.S_ISREG(s.st_mode) and s.st_nlink != 1): raise ValueError("Linked helper storage rejected")
        if not (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode)): raise ValueError("Unsupported helper storage")
def read_optional(p):
    check(p, True)
    try: return p.read_bytes()
    except FileNotFoundError: return None
def syncdir(p):
    fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)
def mkdir_durable(p):
    check(p, True); p.mkdir(exist_ok=True)
    # Sync even existing entries: a prior attempt may have stopped before fsync.
    syncdir(p); syncdir(p.parent)
def atomic(p, data, mode=0o600):
    check(p, True)
    fd, tmp = tempfile.mkstemp(prefix=".publish-", dir=p.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data); out.flush(); os.fchmod(out.fileno(), mode); os.fsync(out.fileno())
        os.replace(tmp, p); syncdir(p.parent)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
def lock(p, create=False):
    check(p, create)
    fd = os.open(p, os.O_RDWR | os.O_NOFOLLOW | (os.O_CREAT if create else 0), 0o600)
    try:
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("HELPER_BUSY: active readers or board writer; nothing published")
        os.fsync(fd); syncdir(p.parent)
        return fd
    except BaseException:
        os.close(fd)
        raise
`;

export const HELPER_INSTALL_PYTHON = String.raw`import os, sys, json, hashlib, fcntl, stat, tempfile, shutil, uuid, ast
from pathlib import Path
sys.dont_write_bytecode = True
root = Path(os.path.abspath(sys.argv[1]))
request = json.loads(sys.argv[2])
bundle = json.loads(sys.argv[3])
` + 'LAUNCHER = ' + JSON.stringify(HELPER_LAUNCHER) + String.raw`
CONTRACT = "helper-generation-v1"
NAMES = {"ticket-transition.py", "operational_policy.py"}
scripts = root / "scripts"
store = scripts / ".ticket-helper"
launcher = scripts / "ticket-transition.py"
current = store / "current.json"
def digest(data): return hashlib.sha256(data).hexdigest()
def encoded(value): return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
` + HELPER_STORAGE_PYTHON + String.raw`

def snapshot():
    raw = read_optional(current)
    old_launcher = read_optional(launcher)
    return raw, old_launcher

def validate_record(raw):
    value = json.loads(raw)
    if not isinstance(value, dict) or value.get("contract") != CONTRACT or set(value.get("files", {})) != NAMES: raise ValueError("Invalid current manifest")
    if digest(encoded(value["files"])) != value.get("generation"): raise ValueError("Invalid generation identity")
    activation = value.get("activationId", "")
    if len(activation) != 32 or any(c not in "0123456789abcdef" for c in activation): raise ValueError("Invalid activation identity")
    verify_generation(value)
    return value

def verify_generation(value):
    if not isinstance(value, dict) or set(value.get("files", {})) != NAMES:
        raise ValueError("Incomplete generation manifest")
    if digest(encoded(value["files"])) != value.get("generation"):
        raise ValueError("Invalid generation identity")
    for name in NAMES:
        data = read_optional(store / "generations" / value["generation"] / name)
        if data is None or digest(data) != value["files"][name]: raise ValueError("Generation digest mismatch")

def assert_legacy_absent(old_launcher):
    if old_launcher is not None and old_launcher != LAUNCHER.encode():
        raise ValueError("LEGACY_READERS_UNFENCED: refusing unmanaged launcher; no force adoption")
    if read_optional(scripts / "operational_policy.py") is not None:
        raise ValueError("LEGACY_READERS_UNFENCED: standalone dependency is not generation-pinned")

def preconditions(raw, old_launcher):
    for key, data in [("expectedRevision", raw), ("expectedLauncherSha256", old_launcher)]:
        if key not in request or request[key] != (digest(data) if data is not None else None):
            raise ValueError("CONFLICT: " + key + " changed; inspect and review before retry")

def stage():
    if set(bundle) != NAMES or any(not isinstance(v, str) or not v for v in bundle.values()): raise ValueError("Incomplete helper dependency closure")
    for name, content in bundle.items():
        tree = ast.parse(content, filename=name)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                modules = [item.name.split(".")[0] for item in node.names]
            elif isinstance(node, ast.ImportFrom):
                if node.level: raise ValueError("Relative helper dependency is not declared")
                modules = [(node.module or "").split(".")[0]]
            else: modules = []
            if any(module not in sys.stdlib_module_names and module != "operational_policy" for module in modules):
                raise ValueError("Undeclared helper dependency")
            if "importlib" in modules or (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "__import__"):
                raise ValueError("Dynamic helper dependency requires a new reviewed closure")
        compile(tree, name, "exec")
    functions = {n.name for n in ast.parse(bundle["ticket-transition.py"]).body if isinstance(n, ast.FunctionDef)}
    if not {"transition_locked", "reconcile_locked", "main"} <= functions: raise ValueError("Missing helper contract")
    files = {name: digest(content.encode()) for name, content in bundle.items()}
    generation = digest(encoded(files))
    generations = store / "generations"
    mkdir_durable(generations)
    destination = generations / generation
    if destination.exists():
        verify_generation({"generation": generation, "files": files})
    else:
        tmp = Path(tempfile.mkdtemp(prefix=".stage-", dir=generations))
        try:
            for name, content in bundle.items(): atomic(tmp / name, content.encode(), 0o444)
            syncdir(tmp); os.rename(tmp, destination); syncdir(generations)
        finally:
            if tmp.exists(): shutil.rmtree(tmp)
    return {"generation": generation, "files": files}

def inspect_state(raw, old_launcher):
    result = {"ok": True, "contract": CONTRACT, "operation": "inspect", "root": str(root), "revision": digest(raw) if raw is not None else None, "launcherSha256": digest(old_launcher) if old_launcher is not None else None, "managed": False, "healthy": False, "healthScope": "manifest-and-launcher", "state": "recovery-required", "generation": None, "rollbackTarget": {"available": False, "reason": "No validated current manifest"}}
    if raw is None:
        if old_launcher == LAUNCHER.encode(): result["error"] = "Managed manifest missing"
        elif old_launcher is not None: result["state"] = "unmanaged"
        elif read_optional(scripts / "operational_policy.py") is not None: result["state"] = "unmanaged"
        else: result.update(state="unprovisioned", healthy=True)
        return result
    try:
        record = validate_record(raw)
    except (OSError, ValueError, KeyError, TypeError) as error:
        result["error"] = "Invalid current manifest: " + str(error)
        return result
    result["generation"] = record["generation"]
    previous = record.get("previous")
    if previous is None:
        result["rollbackTarget"] = {"available": False, "reason": "No previous generation"}
    else:
        try:
            if not isinstance(previous, dict) or set(previous) != {"generation", "files"}: raise ValueError("Invalid rollback manifest")
            verify_generation(previous)
            result["rollbackTarget"] = {"available": True, "generation": previous["generation"]}
        except (OSError, ValueError, KeyError, TypeError) as error:
            result["rollbackTarget"] = {"available": False, "reason": str(error)}
    if old_launcher is None:
        result.update(state="incomplete-publication", error="Manifest published without launcher")
    elif old_launcher != LAUNCHER.encode():
        result["error"] = "Manifest and launcher do not match managed contract"
    else:
        result.update(state="managed", managed=True, healthy=True)
    return result

def main():
    if set(request) - {"operation", "expectedRevision", "expectedLauncherSha256"}: raise ValueError("Unknown installer request fields")
    op = request.get("operation")
    if op not in {"inspect", "install", "rollback"}: raise ValueError("Unsupported helper operation")
    check(root)
    if not root.is_dir(): raise ValueError("Existing resolved workspace root required")
    raw, old_launcher = snapshot()
    if op == "inspect":
        print(json.dumps(inspect_state(raw, old_launcher)))
        return
    # Legacy refusal happens before creating directories or locks. No asserted
    # operator boolean or process snapshot can stand in for pre-import admission.
    assert_legacy_absent(old_launcher)
    preconditions(raw, old_launcher)
    mkdir_durable(scripts)
    mkdir_durable(store)
    initializing = raw is None and old_launcher is None
    if raw is None and old_launcher is not None: raise ValueError("Managed manifest missing; no automatic reinitialization")
    admission = lock(store / "admission.lock", create=initializing)
    board = None
    try:
        raw, old_launcher = snapshot()
        assert_legacy_absent(old_launcher); preconditions(raw, old_launcher)
        record = validate_record(raw) if raw is not None else None
        shared = root / "shared-context"
        mkdir_durable(shared)
        # Nonblocking acquisition avoids inverse-order deadlock with graph
        # readers which take the board lock before loading the stable launcher.
        board = lock(shared / ".ticket-board.lock", create=initializing)
        if read_optional(shared / ".ticket-transition-journal.json") is not None:
            raise ValueError("RECOVERY_REQUIRED: installer does not reconcile or roll back a board journal")
        if op == "rollback":
            if not record or not record.get("previous"): raise ValueError("No previous generation; rollback unavailable")
            if read_optional(store / ("used-" + record["activationId"])) is not None: raise ValueError("GENERATION_USED: rollback requires a separately reviewed recovery plan")
            target = record["previous"]
            if not isinstance(target, dict) or set(target) != {"generation", "files"}: raise ValueError("Invalid rollback manifest")
            verify_generation(target)
        else:
            target = stage()
        if op == "install" and record and target["generation"] == record["generation"] and old_launcher is not None:
            # CAS and both locks still apply. Preserve activation, use and previous.
            preconditions(*snapshot())
            print(json.dumps({"ok": True, "contract": CONTRACT, "operation": op, "root": str(root), "unchanged": True, "revision": digest(raw), "previousRevision": digest(raw), "generation": record["generation"], "files": record["files"], "launcherSha256": digest(old_launcher), "rollbackBeforeUseOnly": True}))
            return
        next_record = {"contract": CONTRACT, **target, "activationId": uuid.uuid4().hex, "previous": {"generation": record["generation"], "files": record["files"]} if record else None}
        # Every admitted managed consumer is gone; new consumers fail BUSY before import.
        # One durable manifest replacement commits the entire dependency closure.
        preconditions(*snapshot())
        atomic(current, encoded(next_record))
        if old_launcher is None: atomic(launcher, LAUNCHER.encode(), 0o644)
        persisted, installed_launcher = snapshot()
        if persisted != encoded(next_record) or installed_launcher != LAUNCHER.encode(): raise ValueError("Publication readback mismatch; inspect before retry")
        print(json.dumps({"ok": True, "contract": CONTRACT, "operation": op, "root": str(root), "unchanged": False, "revision": digest(persisted), "previousRevision": digest(raw) if raw is not None else None, "generation": target["generation"], "files": target["files"], "launcherSha256": digest(installed_launcher), "rollbackBeforeUseOnly": True}))
    finally:
        if board is not None: os.close(board)
        os.close(admission)
try:
    main()
except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
    print(str(error), file=sys.stderr)
    sys.exit(2)
`;

/** Internal scaffold writer, not a CLI installer operation. Only the two legacy
 * paths are accepted. Admission covers observation through durable write; a
 * scaffold winning first leaves legacy bytes which managed initialization refuses.
 */
export const HELPER_SCAFFOLD_PYTHON = String.raw`import os, sys, json, fcntl, stat, tempfile
from pathlib import Path
` + 'LAUNCHER = ' + JSON.stringify(HELPER_LAUNCHER) + HELPER_STORAGE_PYTHON + String.raw`
p = Path(sys.argv[1]).absolute()
mode = sys.argv[2]
def scaffold():
    if p.parent.name != "scripts" or p.name not in {"ticket-transition.py", "operational_policy.py"} or mode not in {"createOnly", "overwrite"}:
        raise ValueError("Invalid helper scaffold request")
    root = p.parent.parent
    check(root)
    store = p.parent / ".ticket-helper"
    current = store / "current.json"
    mkdir_durable(p.parent); mkdir_durable(store)
    def reserved():
        return read_optional(current) is not None or read_optional(p.parent / "ticket-transition.py") == LAUNCHER.encode()
    admission = lock(store / "admission.lock", create=not reserved())
    try:
        # A pointer, including an incomplete/malformed one, reserves both paths.
        # Also reserve an orphaned stable launcher without trying to repair it.
        if reserved():
            if mode == "createOnly": return {"wrote": False, "reason": "exists"}
            raise ValueError("Managed helper artifacts require recipes helper-install")
        if mode == "createOnly" and read_optional(p) is not None:
            return {"wrote": False, "reason": "exists"}
        permissions = stat.S_IMODE(p.stat().st_mode) if read_optional(p) is not None else 0o644
        atomic(p, sys.stdin.buffer.read(), permissions)
        return {"wrote": True, "reason": "ok"}
    finally:
        os.close(admission)
try:
    print(json.dumps(scaffold()))
except (OSError, ValueError) as error:
    print(str(error), file=sys.stderr)
    sys.exit(2)
`;
