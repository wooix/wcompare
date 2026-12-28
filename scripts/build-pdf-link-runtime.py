"""Bundle pinned PDF readers (including their licenses) for the macOS ARM64 app."""
import hashlib
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
requirements = root / 'resources/pdf-links/requirements-macos-arm64.txt'
target = root / 'dist/pdf-links'
stamp = hashlib.sha256(requirements.read_bytes()).hexdigest()
if (target / '.version').is_file() and (target / '.version').read_text() == stamp:
    sys.exit(0)
target.parent.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(dir=target.parent) as temp:
    build = Path(temp) / 'runtime'
    subprocess.run([sys.executable, '-m', 'pip', 'install', '--only-binary=:all:', '--require-hashes',
                    '--no-deps', '--no-compile', '--target', str(build), '-r', str(requirements)], check=True)
    shutil.rmtree(build / 'bin', ignore_errors=True)
    (build / '.version').write_text(stamp)
    if target.exists():
        shutil.rmtree(target)
    os.rename(build, target)
