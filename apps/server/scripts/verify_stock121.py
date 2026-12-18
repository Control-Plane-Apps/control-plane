"""Offline interoperability check. Requires the archived, pinned stock sources.

Usage: python3 -IB verify_stock121.py ORIGINALS COHERENCE OFFICE1_KIT OFFICE2_KIT [EXTRACTED_OWNER]
Each machine accepts the original or windowed demand.py fixture. The original must
fail allocator policy, while the windowed controller must pass end to end.
Every path is local. Linux identity, counters and filesystem layout are synthetic.
The stock helper runs its Linux branch in a child, never the Mac refresh branch.
"""
import builtins
import concurrent.futures
import fcntl
import hashlib
import json
import os
import pathlib
from pathlib import PosixPath as Path
import platform
import pwd
import runpy
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch

G = 1 << 30
HERE = Path(__file__).resolve()
WINDOWED_DEMAND = ('6d973a3e0311cf9134742b848c3561db1471e6e11ed43fe93f5ac7db6cb1ee1f', '46e905a9c2dd524be52a371550be9521f7d2ebf3ae87ba3d1b9af582299c1e1a')
STOCK_HELPERS = ("13b57949af9a125e4d3a58a71178ecc3119a230d223e0d4194898fe0101ea64b",
                 "44a5ce8f57d2260b41a529b6780c5b3e539bf9a2c039a4604aaccac690e2c303")
PINS = (
    {
        "broker.py": "69ed85de6801a3886d6aff5679b86c68f59c6bdfa77a68a2371c3f6ff55ffbb3",
        "demand.py": "e81fec24015b1cb603892d0ef325b11475623f081cbf947af56ee0fea45e1c8f",
        "inventory.py": "6a2263c007124a7de0fae133d5d9e5a9da2722c7f57abb58baec184bfe6f50e0",
        "commitments.py": "dacba4f8b1c4def842522a5742c9d7aeaade9e3fc2b168ee1d666b9f5a56bd05",
        "memcap": "7e474cbf11f7c7f84a98b6dcd008f74f72eb2649bcb675e6508e4ac33082ad98",
        "office-1-capacity": "08efcdff137556789a5b3d98582ba1ece2c9b39c6570065779a3cdc95ad4d030",
        "launch.py": "6d333be5618a57b82cb6fa4fa58b2620c458314411a4ecc3871f6ea0587b1efb",
    },
    {
        "broker.py": "f00e8f17a0915757e031e97f99b8917e8e526498b2eafff570157d82bb93bc9d",
        "demand.py": "ff49826ba6db9dc9c818f54ab768ba1ef9e5b370b294a1e473da2e7662fd38bd",
        "inventory.py": "c7e3bd4e6af0cc6ffe4d4dfb56ea8b08cee5316d9331825a88d6566e516c843c",
        "commitments.py": "7f087bae760a6d9f57c1cef512cd23f3ee17d7c67c2edc9e481b64739a513f8a",
        "memcap": "2c1666f5b1ceeea65ee75ac563ccf5e3b9d627590ddf6784119a87719d947770",
        "office-2-capacity": "7f9a924604318a892367cb8a35e3bdcd348fc0b3b080229f760d958ed235d370",
        "launch.py": "581d2988380943383033bf8fc62611d5c96bc531e5155232f49abfc36cdc6500",
    },
)


def write(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(str(data))


# Keep normal file descriptors, modes, inode comparisons, socket checks and flock.
# Only translate Linux absolute paths and identities inside the disposable tree.
class LinuxPath(Path):
    @staticmethod
    def translate(parts):
        path = Path(*parts)
        if path.is_absolute() and len(path.parts) > 1 and path.parts[1] in {
            "proc", "run", "etc", "sys", "var", "usr", "home"
        }:
            return path.relative_to("/")
        return path

    def __new__(cls, *parts):
        if sys.version_info >= (3, 12):
            return object.__new__(cls)
        return super().__new__(cls, cls.translate(parts))

    if sys.version_info >= (3, 12):
        def __init__(self, *parts):
            super().__init__(self.translate(parts))

    def replace(self, target):
        return super().replace(LinuxPath(target))

    def stat(self, *args, **kwargs):
        st = super().stat(*args, **kwargs)
        if self.name == "state.sqlite" or str(self) in ("proc/42", "proc/99") or self.parts[:1] == ("home",):
            return st
        fields = list(st)
        fields[4] = 0
        return os.stat_result(fields, {"st_ctime_ns": st.st_ctime_ns})


def emulate(machine):
    assert os.getuid() != 0
    pathlib.Path = LinuxPath
    platform.system = lambda: "Linux"
    platform.node = socket.gethostname = lambda: machine
    platform.release = lambda: "WSL2-microsoft"
    pwd.getpwuid = pwd.getpwnam = lambda _: SimpleNamespace(pw_uid=os.getuid(), pw_name="cpagent")
    os.sched_getaffinity = lambda _: {0}
    os.statvfs = lambda _: SimpleNamespace(f_bavail=100*G, f_frsize=1)


def child(machine, helper):
    emulate(machine)
    # No network or remote refresh, even on a platform-detection regression.
    def audit(event, args):
        if event.startswith("socket.") or event == "subprocess.Popen":
            raise RuntimeError("unexpected helper side effect")
    sys.addaudithook(audit)
    def ps(argv, **kwargs):
        assert argv == ["ps", "-eo", "comm="]
        return "python3\n"
    subprocess.check_output = ps
    sys.argv = [helper]
    runpy.run_path(helper, run_name="__main__")


def verify(number, originals, coherence, kit, adapter):
    if any(Path.cwd().iterdir()):
        raise RuntimeError("fixture needs an empty temporary directory")
    machine = f"office-{number}"
    key = "office1" if number == 1 else "nickpc"
    lib = Path(f"usr/local/lib/{key}-memory")
    helper = machine + "-capacity"
    windowed = False
    for name, pin in PINS[number-1].items():
        source = (coherence / f"office{number}-121c" / name if name == helper else
                  kit / name if name == "launch.py" else originals / f"pc{number}" / name)
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if name == "demand.py" and digest == WINDOWED_DEMAND[number-1]:
            windowed = True
        else:
            assert digest == pin or (name == helper and digest == STOCK_HELPERS[number-1]), name
        lib.mkdir(parents=True, exist_ok=True)
        (lib / name).write_bytes(data)
    write("home/cpagent/tools/memcap", (lib / "launch.py").read_text())
    Path("home/cpagent/tools/memcap").chmod(0o755)
    runner = Path("home/cpagent/.local/bin") / (helper if number == 1 else "nickpc-capacity")
    write(runner, f'#!{sys.executable} -I\nimport runpy,sys\nsys.argv=["verify","child","{machine}","{lib/helper}"]\nrunpy.run_path({str(HERE)!r},run_name="__main__")\n')
    runner.chmod(0o755)
    if number == 2:
        (runner.parent / helper).symlink_to(runner.name)
    sys.path[:0] = [str(lib.resolve()), str(adapter)]
    emulate(machine)
    import demand as d
    import broker
    import commitments as c
    import agent_capacity_check as check
    import office_launch as launch
    import agent_capacity_office as office
    for module in (check, launch, office, launch.broker):
        assert Path(module.__file__).resolve().parent == adapter
    # Translate only executable path resolution. Run the production helper call.
    original = launch.helper_path
    launch.helper_path = lambda profile: str(LinuxPath(original(profile)).absolute())
    assert d.DEV == c.DEV == office.DEV and d.STATUS == launch.broker.profile().status
    assert Path(launch.MEMCAP).as_posix() == "/home/cpagent/tools/memcap"
    write(d.BOOT, "fixture-boot")
    write(d.ACTIVE, "")
    write("etc/os-release", 'VERSION_ID="24.04"')
    write("etc/office1-memory/profile.json",json.dumps(dict(host="Office-1",ceiling_bytes=55*G)))
    lock = d.STATE / "admit.lock"
    write(lock, "")
    lock.chmod(0o600)
    for name in ("admitted.d", "ci-waiting.d"):
        (d.STATE / name).mkdir()
    d.STATUS.parent.mkdir(parents=True)
    sock = socket.socket(socket.AF_UNIX)
    address = LinuxPath(launch.broker.profile().address)
    sock.bind(str(address))
    address.chmod(0o660)
    for pid in (42, 99, os.getpid()):
        write(f"proc/{pid}/stat", f"{pid} (proc) S " + "0 "*18 + str(pid+100))
        write(f"proc/{pid}/cgroup", launch.SERVICE)
    Path("proc/self").symlink_to("42")
    # Give the reader its own virtual process, distinct from the writer.
    check.os = SimpleNamespace(getpid=lambda: 42, getppid=lambda: 43, path=os.path, access=os.access,
                               getuid=os.getuid, W_OK=os.W_OK, X_OK=os.X_OK)
    total = (55 if number == 1 else 32)*G
    mem = dict(MemTotal=total,MemAvailable=20*G,MemFree=G,Cached=G,Buffers=G,
               SReclaimable=G,SwapTotal=4*G,SwapFree=4*G)
    write("proc/meminfo","".join(f"{k}: {v//1024} kB\n" for k,v in mem.items()))
    write("proc/vmstat","pswpin 0\npswpout 0")
    psi = "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00"
    for name in ("cpu", "memory", "io"):
        write(f"proc/pressure/{name}",psi)
    write(d.DEV/"io.pressure",psi)
    write(d.DEV/"cpuset.cpus.effective","0")
    for group in (d.DEV,d.DEV.parent,c.DIRECT,*getattr(d,"GROUPS",{}).values()):
        write(group/"cgroup.procs","")
        write(group/"memory.current",2*G)
        write(group/"memory.high","max")
        write(group/"memory.max","max")
        write(group/"memory.swap.current",0)
        write(group/"cpu.max","max 100000")
        write(group/"cpu.stat","usage_usec 0")
    if number == 2:
        for name,group in d.GROUPS.items():
            write(group/"memory.max",(2 if name=="light" else 18)*G)
        write(d.CI/"memory.max",26*G)
        write(d.CI.parent/"memory.high","max")
        write(d.CI.parent/"memory.max","max")
        write(d.CI/"memory.current",2*G)
    for group in [d.DEV] + ([d.CI,d.LIGHT] if number == 2 else []):
        write(group/"memory.stat","anon 0\nkernel 0\nfile 0\nshmem 0\nfile_mapped 0\nfile_dirty 0\nfile_writeback 0")
    write(d.DEV/"cgroup.procs","99")
    write("proc/99/comm","memcap")
    write("proc/99/status","RssAnon: 524288 kB")
    write("proc/99/cmdline","python3\0/home/cpagent/tools/memcap\x001\x005\0--\0cmd\0")
    inv = LinuxPath(f"/run/{key}-other.json")
    class Published(Exception):
        pass
    def publish():
        h = dict(ts=int(time.time()),free=G,disk=100*G,game=0,vm=G,boot="fixture-boot")
        if number == 1:
            h.update(host="Office-1",physical=64*G,account="n",volume="C",running=True,logical=28,filesystem="NTFS")
        write(d.HOST,json.dumps(h))
        op = builtins.open
        def mapped(path,*args,**kwargs):
            return op(LinuxPath(path) if isinstance(path,str) else path,*args,**kwargs)
        with patch("builtins.open", mapped), patch.object(time,"sleep",side_effect=Published):
            try:
                runpy.run_path(str(lib/"inventory.py"))
            except Published:
                pass
        with lock.open() as guard:
            fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
            s = d.sample()
            mode,cap = d.decide(s)
            assert mode == "idle" and s["protected"] == G//2
            limits = d.target(s, cap, mode, cap)
            for name,value in zip(("memory.high","memory.max"),limits):
                write(d.DEV/name,value)
            d.reconcile(s,limits,mode,cap,time.monotonic())
        r = json.loads(d.STATUS.read_text())
        assert not {"ioPressureV1","ioHistory"} & r.keys()
        assert (r.get("pressureWindows") is True) == windowed
        return r
    publish()
    # Actual stock broker must block on the inventory lock, then re-read holds.
    with concurrent.futures.ThreadPoolExecutor(1) as executor:
        with lock.open() as guard:
            fcntl.flock(guard,fcntl.LOCK_EX)
            waiting = executor.submit(broker.accept,99,c.UID,G)
            try:
                waiting.result(.1)
                raise AssertionError("broker skipped lock")
            except concurrent.futures.TimeoutError:
                write(d.HOLD,"")
        assert waiting.result(2) is False
        d.HOLD.unlink()
        assert broker.accept(99,c.UID,G)
    print(machine,"original broker lock, hold and service watchdog passed",flush=True)
    # Feed two real /proc reads different counter values. Mutate between reads.
    def run(change=lambda: None, decision=None):
        write("proc/stat","cpu0 10 0 0 10 0 0 0 0")
        real = time.sleep
        def advance(seconds):
            change()
            write("proc/stat","cpu0 15 0 0 25 0 0 0 0")
            real(seconds)
        with patch.object(check, "time", SimpleNamespace(sleep=advance, time=time.time, time_ns=time.time_ns, monotonic=time.monotonic)):
            return check.decide(decision) if decision else check.linux_room()
    r = publish()
    room = run()
    assert room[:4] == (machine.title(),"fixture-boot",r["limits"][1]-4*G-G//2,750),room
    assert 0 < room[4] <= 6000
    print(machine,"original helper, inventory, policy, controller and linux_room",room[:4],flush=True)
    # Stage the matching broker and a disposable ledger after testing stock.
    import office_allocator as allocator
    assert Path(allocator.__file__).resolve().parent == adapter
    (lib / "office_allocator.py").write_bytes(Path(allocator.__file__).read_bytes())
    allocator.__file__ = str(lib / "office_allocator.py")
    stock = (lib / "broker.py").read_bytes()
    (lib / "broker.py.stock").write_bytes(stock)
    (lib / "broker.py").write_bytes(allocator.render(machine.title(), stock))
    ledger = Path.cwd() / "state.sqlite"
    db = sqlite3.connect(ledger)
    db.executescript("""
        CREATE TABLE office_admission(boot,pid,birth,peak_bytes,peak_millicores,generation,granted,direct);
        CREATE TABLE office_provider(thread_id,request_id,pid,birth,boot);
        CREATE TABLE agent_admission(thread_id,request_id,running);
    """)
    db.close()
    write(lib / "allocator.json", json.dumps(dict(machine=machine.title(), protocol=123,
                                                jobMillicores=500, ledger=str(ledger))))
    # Exercise the same decision entry point the service executes. Kernel
    # measurements are local fixture data, including an adopted descendant.
    def process(pid, parent, start, mib, ticks=0, children=""):
        fields = ["S", str(parent)] + ["0"] * 20
        fields[11], fields[19], fields[21] = str(ticks), str(start), str(mib * 256)
        write(f"proc/{pid}/stat", f"{pid} (fixture) " + " ".join(fields))
        write(f"proc/{pid}/task/{pid}/children", children)

    def measured(change, launch=False):
        publish()
        with patch.object(sys, "platform", "linux"), patch.object(
                os, "sysconf", side_effect={"SC_CLK_TCK": 100, "SC_PAGE_SIZE": 4096}.__getitem__):
            started = time.monotonic()
            result = run(change, dict(environmentId="fixture", projectId="p", ledger=str(ledger),
                                      providerPids=[44], launch=launch))
            elapsed = time.monotonic() - started
            assert elapsed < 5, elapsed
            print(machine, result["state"], "decision seconds", round(elapsed, 3), flush=True)
            return result

    process(43, 1, 100, 80)
    process(44, 43, 110, 530, children="45")
    process(45, 44, 120, 300)
    legacy = not windowed
    if legacy:
        try:
            allocator.policy(launch.broker.profile())
        except ValueError as exc:
            assert str(exc) == "unsupported demand controller"
        else:
            raise AssertionError("legacy controller passed allocator policy")
    else:
        blocked = publish()
        blocked.update(mode="unsafe", pressure=True, contentionOnly=True, cap=0)
        write(d.STATUS, json.dumps(blocked))
        request = dict(environmentId="fixture", projectId="p", ledger=str(ledger), launch=True)
        with patch.object(launch, "helper", side_effect=AssertionError("blocked launch")):
            refusal = run(decision=request)
            assert refusal["state"] == "unsafe" and refusal["available"] == dict(bytes=0, millicores=0)
            write(d.STATUS, json.dumps({**blocked, "unknown": True}))
            try:
                run(decision=request)
            except ValueError:
                pass
            else:
                raise AssertionError("unknown authority became a retry")
        charge = d.DEV / "memory.current"
        try:
            exhausted = measured(lambda: write(charge, int((d.DEV / "memory.high").read_text())))
            assert exhausted["state"] == "unsafe" and exhausted["available"]["bytes"] == 0
        finally:
            write(charge, 2*G)
        answer = measured(lambda: process(45, 44, 120, 370, ticks=40))
        assert answer["state"] == "admit"
        import agent_capacity_processes as processes
        assert Path(processes.__file__).resolve().parent == adapter
        peak = answer["projects"]["p"]
        assert peak["bytes"] == 900 * 1024**2 and peak["millicores"] > 500 and answer["accounted"] == {}
        recheck = measured(lambda: process(45, 44, 120, 470, ticks=160), launch=True)
        higher = recheck["projects"]["p"]
        assert higher["bytes"] == 1000 * 1024**2 and higher["millicores"] > peak["millicores"]
        assert recheck["accounted"] == {}
        print(machine, "bundled provider and descendant at admission and recheck", peak, higher, flush=True)

    def closed(label,action):
        try:
            action()
        except (OSError,ValueError,subprocess.CalledProcessError,KeyError) as e:
            if isinstance(e, KeyError) and label not in {f"race {p}" for p in (d.STATUS, inv, d.HOST)}:
                raise
            print(machine,label,"closed",type(e).__name__,str(e)[:100])
            return
        raise AssertionError(label)
    if not legacy:
        closed("provider PID recycled", lambda: measured(lambda: process(45, 44, 121, 370, ticks=42)))
    for path,mode in ((runner,0o644),(Path("home/cpagent/tools/memcap"),0o666),(d.STATUS,0o666),(inv,0o000),(lock,0o666),(address,0o440)):
        old = path.stat().st_mode & 0o777
        path.chmod(mode)
        closed(str(path),run)
        path.chmod(old)
    for field,value in (("protocol",121.0),("busy",True),("pending",True),("pressure",True),("unknown",True),
                        ("active",["heavy"]),("swap",0),("mono",time.monotonic()-7),
                        ("writer",[17,1]),("protected",False)):
        write(d.STATUS,json.dumps({**r,field:value}))
        closed(field,run)
    for field,value in (("ts",int(time.time())-19),("disk",G),("game",1)):
        r = publish()
        r["host"][field] = value
        write(d.HOST,json.dumps(r["host"]))
        write(d.STATUS,json.dumps(r))
        closed("host "+field,run)
    publish()
    changed = json.loads(inv.read_text())
    changed["service"]["growth"] += G//4
    write(inv,json.dumps(changed))
    closed("new peer growth",run)
    publish()
    write(inv,json.dumps({**json.loads(inv.read_text()),"ts":time.time()-7}))
    closed("stale inventory",run)
    if windowed:
        publish()
        io = Path("proc/pressure/io")
        try:
            assert run(lambda: write(io, psi.replace("avg10=0", "avg10=5")))[:4] == room[:4]
        finally:
            write(io, psi)
    for path,value in ((d.STATUS,"{}"),(inv,"{}"),(d.HOST,"{}"),(d.HOLD,""),
                       (d.DEV/"memory.high",G),(d.DEV.parent/"memory.max",G),
                       (d.DEV/"io.pressure",psi.replace("avg60=0","avg60=9")),
                       (Path("proc/pressure/io"),psi.replace("avg10=0","avg10=25" if windowed else "avg10=5")),
                       (Path("proc/meminfo"), Path("proc/meminfo").read_text().replace("SwapFree: 4194304", "SwapFree: 0")),
                       (Path("proc/vmstat"),"pswpin 1\npswpout 1")):
        publish()
        old = path.read_text() if path.exists() else None
        closed("race "+str(path),lambda:run(lambda:write(path,value)))
        if old is None:
            path.unlink()
        else:
            write(path,old)
    publish()
    closed("broker lock replaced", lambda: run(lambda: (lock.unlink(), write(lock, ""))))
    publish()
    if number == 1:
        write("etc/os-release","invalid distro")
    else:
        write(d.HOST,json.dumps({k:v for k,v in json.loads(d.HOST.read_text()).items() if k!="vm"}))
        write(d.STATUS,json.dumps({**json.loads(d.STATUS.read_text()),"host":json.loads(d.HOST.read_text())}))
    try:
        run()
    except subprocess.CalledProcessError as e:
        assert e.returncode == 75
    else:
        raise AssertionError("ignored helper refusal")
    sock.close()
    print(machine,"PASS including helper exit 75")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("requires assertions")
    if sys.argv[1] == "child":
        child(*sys.argv[2:])
    elif sys.argv[1] == "fixture":
        verify(int(sys.argv[2]),*map(Path,sys.argv[3:]))
    else:
        originals,coherence,one,two = map(lambda s: Path(s).resolve(),sys.argv[1:5])
        adapter = Path(sys.argv[5]).resolve() if len(sys.argv) == 6 else HERE.parent
        for n,kit in enumerate((one,two),1):
            with tempfile.TemporaryDirectory() as root:
                subprocess.run([sys.executable,"-IB",HERE,"fixture",str(n),originals,coherence,kit,adapter],
                               cwd=root,check=True,timeout=25)
