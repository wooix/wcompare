"""Stream wcompare project bundles without restoring archive paths or permissions blindly."""

from pathlib import Path
import shutil
import stat
import sys
import unicodedata
import zipfile

MAX_BYTES = 8 * 1024**3
MAX_ENTRIES = 50000


def safe_parts(name):
    parts = name.split("/")
    if (len(parts) > 32 or any(not p or p in (".", "..") or
            any(c in "\\:" or ord(c) < 32 for c in p) or len(p.encode()) > 255 for p in parts)):
        raise ValueError("묶음에 올바르지 않은 파일 경로가 있습니다.")
    return parts


def check_limits(count, size):
    if count > MAX_ENTRIES or size > MAX_BYTES:
        raise ValueError("프로젝트 묶음 한도를 초과했습니다 (8 GiB 또는 50,000개 파일).")


def pack(source, output):
    count = size = 0
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
        for file in sorted(source.rglob("*")):
            if file.is_symlink() or not (file.is_dir() or file.is_file()):
                raise ValueError("프로젝트에 일반 파일이나 폴더가 아닌 항목이 있습니다.")
            if file.is_file():
                relative = file.relative_to(source).as_posix()
                safe_parts(relative)
                count += 1
                size += file.stat().st_size
                check_limits(count, size)
                archive.write(file, relative)


def unpack(source, output):
    if source.stat().st_size > MAX_BYTES + 64 * 1024**2:
        raise ValueError("프로젝트 묶음 한도를 초과했습니다.")
    with zipfile.ZipFile(source) as archive:
        files = archive.infolist()
        check_limits(len(files), sum(item.file_size for item in files))
        seen = set()
        for info in files:
            parts = safe_parts(info.orig_filename)
            folded = unicodedata.normalize("NFC", info.filename).casefold()
            kind = stat.S_IFMT(info.external_attr >> 16)
            if folded in seen or kind not in (0, stat.S_IFREG) or info.flag_bits & 1:
                raise ValueError("묶음에 중복 파일, 링크 또는 암호화된 항목이 있습니다.")
            seen.add(folded)
            target = output.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as reader, target.open("xb") as writer:
                shutil.copyfileobj(reader, writer, 1024 * 1024)


if __name__ == "__main__":
    try:
        action, source, output = sys.argv[1:]
        {"pack": pack, "unpack": unpack}[action](Path(source), Path(output))
    except (KeyError, OSError, ValueError, RuntimeError, zipfile.BadZipFile) as error:
        sys.exit(str(error))
