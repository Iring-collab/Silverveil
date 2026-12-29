"""Build a standalone Windows x64 preview from reviewed modules and local runtimes.

Run with CPython 3.12 and Node 24. Use a new output folder; no production
workspace, account, data store or network connection is used at build time.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

TOOLS = Path(__file__).resolve().parent
BASE = TOOLS.parents[2]
PIN = "f39e11682ffe657ccad38f178f3e34de9dfb6ac4"
NODE = Path(shutil.which("node")).resolve()
PYTHON = Path(sys.base_prefix)
CSC = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"

def sha(p):
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def copy(src, dest):
    if not src.is_file() or src.is_symlink():
        raise ValueError("Input must be a regular file: "+src.name)
    dest.parent.mkdir(parents=True,exist_ok=True)
    if not src.resolve().is_relative_to(src.parent.resolve()):
        raise ValueError("Indirect source path")
    shutil.copyfile(src,dest)

def python_runtime(dest):
    # Ship the standard interpreter and stdlib, never the developer's site-packages.
    for name in ("python.exe","python312.dll","python3.dll","vcruntime140.dll","vcruntime140_1.dll","LICENSE.txt"):
        copy(PYTHON/name,dest/name)
    for name in ("_hashlib.pyd","libcrypto-3.dll","_bz2.pyd","_lzma.pyd","select.pyd","unicodedata.pyd","_decimal.pyd","_socket.pyd"):
        copy(PYTHON/"DLLs"/name,dest/name)
    ignored={"__pycache__","site-packages","test","tests","tkinter","turtledemo","idlelib","ensurepip","venv","lib2to3","unittest","distutils","pydoc_data"}
    lib=PYTHON/"Lib"
    with zipfile.ZipFile(dest/"python312.zip","w",zipfile.ZIP_DEFLATED) as z:
        for file in sorted(lib.rglob("*.py")):
            rel=file.relative_to(lib)
            if not ignored.isdisjoint(rel.parts) or rel.name in ("sitecustomize.py","usercustomize.py"):continue
            if file.is_symlink() or not file.resolve().is_relative_to(lib):raise ValueError(rel)
            z.write(file,rel.as_posix())
    (dest/"python312._pth").write_text("python312.zip\n.\n",encoding="ascii")

def desktop(out):
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        icon=Path(tmp)/"star.ico"
        maker=Path(tmp)/"icon.exe"
        def compile_one(*args):
            subprocess.run([str(CSC),"/nologo","/codepage:65001","/optimize+","/platform:x64",*args],cwd=TOOLS,check=True)
        compile_one("/target:exe","/out:"+str(maker),"/r:System.Drawing.dll","Icon.cs")
        subprocess.run([str(maker),str(icon)],check=True)
        compile_one("/target:winexe","/win32icon:"+str(icon),"/out:"+str(out/"Silverveil.exe"),"/r:System.Windows.Forms.dll","Desktop.cs")

def reviewed():
    graph=json.loads(subprocess.check_output([NODE,"--no-warnings","--experimental-vm-modules",TOOLS/"modules.mjs"]))
    files=set(graph["files"])
    files.update("silverveil/src/personal/"+name for name in [
        "atlas.py","ui/index.html","ui/app.js","ui/sky.js","ui/app.css","ui/star.svg"])
    files.update(["silverveil/LICENSE","silverveil/src/agent/StallGuard-LICENSE.txt","silverveil/THIRD-PARTY-NOTICES.txt",
                  "repo/LICENSE","repo/THIRD_PARTY_NOTICES.md","repo/memory/memory_record.schema.json",
                  "repo/argent/atlas/core/authority_paths.py"])
    files.update("repo/memory_sync/"+name for name in [
        "authority_paths.py","write_event.py","event_reader.py","legacy_event_hashes.json",
        "sync.py","recall_v2.py","merge.py"])
    upstream={f:sha(BASE/f) for f in sorted(files) if f.startswith("repo/")}
    lock={"commit":PIN,"sha256":upstream}
    if json.loads((BASE/"argent.lock.json").read_text("utf8"))!=lock:
        raise ValueError("The bundled ARGENT files differ from argent.lock.json")
    return graph,files

def stage(files,dest):
    for name in sorted(files):
        p=BASE/name
        if not p.resolve().is_relative_to(BASE) or set(Path(name).parts)&{".git","..","examples","profiles","sessions","personal-data"}:
            raise ValueError("Unexpected path")
        copy(p,dest/name)

def source(out):
    # Export a standalone tree. Never use a recursive copy of a checkout.
    _,files=reviewed()
    files.update("silverveil/tools/personal/"+p for p in [
        "approved.json","modules.mjs","build.py","Desktop.cs","Icon.cs",
        "check-ui.mjs","使用说明.txt"])
    files.add("silverveil/test/personal-memory.test.mjs")
    files.update([".gitattributes",".gitignore","README.md","LICENSE","NOTICE.md","argent.lock.json",
                  "docs/BUILD.md","docs/GUIDE.md","docs/images/chat.png","docs/images/demo.png",
                  "docs/images/revision.png","docs/images/before-send.png"])
    out.mkdir(parents=True,exist_ok=False)
    stage(files,out)
    print("Source snapshot OK",len(files),"files")

def build(out):
    if sys.platform!="win32" or sys.version_info[:2]!=(3,12) or sys.maxsize<2**32:
        raise RuntimeError("Build on Windows x64 with CPython 3.12")
    graph,files=reviewed()
    out.mkdir(parents=True,exist_ok=False)
    app=out/"app"
    stage(files,app)
    runtime=app/"runtime"
    copy(NODE,runtime/"node.exe")
    copy(NODE.parent/"LICENSE",runtime/"Node-LICENSE.txt")
    python_runtime(runtime/"python")
    desktop(out)
    copy(TOOLS/"使用说明.txt",out/"使用说明.txt")
    manifest={"edition":"Silverveil Personal 0.3.1","argent":PIN,"runtime":{
        "node":subprocess.check_output([NODE,"--version"],text=True).strip(),
        "python":sys.version.split()[0]},"modules":graph["summary"]["personal"],
        "sha256":{p.relative_to(out).as_posix():sha(p) for p in sorted(out.rglob("*")) if p.is_file()}}
    (out/"manifest.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+"\n",encoding="utf8")
    env={**os.environ,"PATH":os.environ["SystemRoot"]+"\\System32"}
    subprocess.run([str(out/"Silverveil.exe"),"--self-test"],cwd=out,env=env,check=True,timeout=80)
    if any(out.glob("verify-*")):raise RuntimeError("test profile left behind")
    print("Desktop self-test OK",len(files),"source files and notices.",graph["summary"]["personal"])

if __name__=="__main__":
    if len(sys.argv)==3 and sys.argv[1]=="--source":
        source(Path(sys.argv[2]).resolve())
    elif len(sys.argv)==2:
        build(Path(sys.argv[1]).resolve())
    else:
        raise SystemExit("build.py [--source] NEW_DIRECTORY")
