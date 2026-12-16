#!/usr/bin/env python3
"""Pack a MENUET01 image as KPCK with plain LZMA1 and no call tricks."""
import lzma
from pathlib import Path
import struct
import sys

source, output = map(Path, sys.argv[1:])
image = source.read_bytes()
if not image.startswith(b"MENUET01"):
    raise ValueError("Expected MENUET01")
dict_size = max(65536, 1 << (len(image) - 1).bit_length())
data = lzma.compress(image, format=lzma.FORMAT_RAW, filters=[
    {"id": lzma.FILTER_LZMA1, "dict_size": dict_size, "lc": 3, "lp": 0, "pb": 2},
])
if data[0] != 0:
    raise ValueError("Unexpected LZMA prefix")
output.write_bytes(b"KPCK" + struct.pack("<II", len(image), 1)
                   + data[1:5][::-1] + data[5:])
