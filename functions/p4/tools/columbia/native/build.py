"""Compile the companion only. Does not build an installer or register a host."""
from pathlib import Path
import subprocess

root=Path(__file__).resolve().parents[1]
output=root/'validation/native-host-build';output.mkdir(exist_ok=True)
target=output/'BrandReviewLogHost.exe'
subprocess.run([r'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe','/nologo','/target:exe','/platform:x64','/optimize+','/reference:System.Web.Extensions.dll','/out:'+str(target),str(root/'native/LogHost.cs')],check=True)
print(target)
