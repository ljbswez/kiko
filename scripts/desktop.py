"""Build the Windows Forms WebView2 client with pinned redistributables."""
from pathlib import Path
import hashlib
import subprocess
import urllib.request
import zipfile

SDK = "1.0.2903.40"
DIGEST = "ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74"
ROOT = Path(__file__).resolve().parent.parent


def compile_desktop(stage, compiler, offline=False):
    package = ROOT / ".cache" / "webview2.nupkg"
    if not package.exists() and not offline:
        url = f"https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/{SDK}/microsoft.web.webview2.{SDK}.nupkg"
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != DIGEST:
            raise ValueError("Unexpected WebView2 SDK hash")
        package.write_bytes(data)
    if hashlib.sha256(package.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("WebView2 SDK integrity check failed")
    references = []
    with zipfile.ZipFile(package) as source:
        for component in ("Core", "WinForms"):
            dll = "Microsoft.Web.WebView2." + component + ".dll"
            (stage / dll).write_bytes(source.read("lib/net462/" + dll))
            references.append("/reference:" + str(stage / dll))
        (stage / "WebView2Loader.dll").write_bytes(source.read("runtimes/win-x64/native/WebView2Loader.dll"))
        (stage / "licenses").mkdir(exist_ok=True)
        (stage / "licenses" / "WebView2-LICENSE.txt").write_bytes(source.read("LICENSE.txt"))
    subprocess.run([str(compiler), "/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/utf8output",
                    "/codepage:65001", "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
                    *references, "/out:" + str(stage / "Kiko.exe"), str(ROOT / "packaging" / "Kiko.cs")], check=True)
