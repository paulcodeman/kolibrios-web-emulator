#!/usr/bin/env python3
"""Build a reproducible browser asset from the exact tested KolibriOS snapshot."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import ctypes
import ctypes.util
import hashlib
import json
from pathlib import Path
import subprocess
from urllib.request import urlopen


ISO_SHA256 = "a61cd1f42ffe76130d8b71b68044c5def7409b41c5802290252bbb8d5680f18e"
LEGACY_SKIN_INDEX_ISO_SHA256 = "a61cd1f42ffe76130d8b71b68044c5def7409b41c5802290252bbb8d5680f18e"
ISO_URL = "https://builds.kolibrios.org/en_US/data/data/kolibri.iso"
CMM_HEADERS = "https://raw.githubusercontent.com/KolibriOS/kolibrios/f5fa7aae3063f80ddea413a828118c36403032bc/programs/cmm/lib/"
ISO_FILES = {
    "kolibrios/develop/c--/c--": "/develop/c--/c--",
    "kolibrios/develop/c--/c--.ini": "/develop/c--/c--.ini",
    "kolibrios/lib/libc.dll": "/lib/libc.dll",
    "docs/copying.txt": None,
}
CONSOLE_SHA256 = "5567326ed78a98a241957bcc1c9572a306ab69aed0a8e6db90deaaf6b627b75c"
SNAPSHOT = Path(__file__).with_name("kstudio-cmm-headers.json")


def download(url, limit, timeout=30):
    with urlopen(url, timeout=timeout) as response:
        payload = response.read(limit + 1)
    if len(payload) > limit:
        raise ValueError(f"Oversize input at {url}")
    return payload


def check_sha(data, expected, label):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"{label} changed; don't deploy an untested toolchain.")


def extract_iso(iso_path, skins=None):
    library = ctypes.util.find_library("archive")
    if not library:
        raise RuntimeError("libarchive is required to read the pinned ISO")
    archive = ctypes.CDLL(library)
    ptr = ctypes.c_void_p

    def symbol(name, args, result):
        fn = getattr(archive, name)
        fn.argtypes, fn.restype = args, result
        return fn

    handle = symbol("archive_read_new", [], ptr)()
    symbol("archive_read_support_format_iso9660", [ptr], ctypes.c_int)(handle)
    open_file = symbol("archive_read_open_filename", [ptr, ctypes.c_char_p, ctypes.c_size_t], ctypes.c_int)
    next_header = symbol("archive_read_next_header", [ptr, ctypes.POINTER(ptr)], ctypes.c_int)
    get_path = symbol("archive_entry_pathname", [ptr], ctypes.c_char_p)
    read = symbol("archive_read_data", [ptr, ptr, ctypes.c_size_t], ctypes.c_ssize_t)
    try:
        if open_file(handle, str(iso_path).encode(), 65536):
            raise ValueError("Pinned file is not a readable ISO")
        files = {}
        entry = ptr()
        while next_header(handle, ctypes.byref(entry)) == 0:
            original = get_path(entry).decode("utf-8")
            name = original.lower()
            skin = skins is not None and name.startswith("kolibrios/res/skins/") and name.endswith(".skn")
            if name not in ISO_FILES and not skin:
                continue
            buf = ctypes.create_string_buffer(1024 * 1024)
            count = read(handle, buf, len(buf))
            if count <= 0 or count >= len(buf):
                raise ValueError(f"Unexpected size of {name}")
            if skin:
                skins[Path(original).name] = buf.raw[:count]
            else:
                files[name] = buf.raw[:count]
        if files.keys() != ISO_FILES.keys():
            raise ValueError("Pinned ISO toolchain files not found")
        return files
    finally:
        symbol("archive_read_free", [ptr], ctypes.c_int)(handle)


def get_console(bundle):
    reader = """
        require(process.argv[1]);
        const files = globalThis.KosEmu.assets.builtinKolibriRoot.files;
        process.stdout.write(files.find(f => f.path.toLowerCase() === "/lib/console.obj").base64);
    """
    data = base64.b64decode(subprocess.check_output(["node", "-e", reader, str(bundle.resolve())]), validate=True)
    check_sha(data, CONSOLE_SHA256, "Bundled console.obj")
    return data


def write_skins(dst, skins, *, legacy_indices=False):
    if not skins:
        raise ValueError("Pinned ISO has no KolibriOS skins")
    rows = [{"name": fn[:-4], "id": fn.casefold() + ":" + hashlib.sha256(data).hexdigest(),
             "base64": base64.b64encode(data).decode("ascii")}
            for fn, data in sorted(skins.items(), key=lambda row: row[0].lower())]
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(
        "globalThis.KosEmu.assets ??= {};\n"
        "globalThis.KosEmu.assets.kstudioLegacySkinIndices = " + json.dumps(legacy_indices) + ";\n"
        "globalThis.KosEmu.assets.kstudioSkins = " + json.dumps(rows, separators=(",", ":")) + ";\n"
    )


def pack(args):
    iso = args.iso
    if not iso.exists():
        payload = download(ISO_URL, 110_000_000, timeout=60)
        check_sha(payload, ISO_SHA256, "KolibriOS ISO")
        iso.parent.mkdir(parents=True, exist_ok=True)
        iso.write_bytes(payload)
    check_sha(iso.read_bytes(), ISO_SHA256, "KolibriOS ISO")
    skins = {} if args.skins else None
    inputs = extract_iso(iso, skins)
    if args.skins:
        write_skins(args.skins, skins, legacy_indices=ISO_SHA256 == LEGACY_SKIN_INDEX_ISO_SHA256)
    files = {path: inputs[name] for name, path in ISO_FILES.items() if path}
    files["/lib/console.obj"] = get_console(args.bundle)
    pins = json.loads(SNAPSHOT.read_text())

    def header(item):
        name, digest = item
        data = (args.local_headers / name).read_bytes() if args.local_headers else download(CMM_HEADERS + name, 524_288)
        check_sha(data, digest, name)
        return "/develop/lib/" + name, data

    with ThreadPoolExecutor(max_workers=8) as pool:
        files.update(pool.map(header, pins.items()))
    rows = [{"path": path, "size": len(data), "base64": base64.b64encode(data).decode("ascii")}
            for path, data in sorted(files.items())]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text("globalThis.KosEmu.assets.kstudioCmmToolchain = " + json.dumps(rows, separators=(",", ":")) + ";\n")
    args.license.parent.mkdir(parents=True, exist_ok=True)
    args.license.write_bytes(inputs["docs/copying.txt"])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--iso", type=Path, required=True)
    cli.add_argument("--bundle", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--license", type=Path, required=True)
    cli.add_argument("--skins", type=Path, help="Optional JS catalog of native themes from the pinned ISO.")
    cli.add_argument("--local-headers", type=Path, help="Optional offline copy; checked against the exact same hashes.")
    pack(cli.parse_args())
