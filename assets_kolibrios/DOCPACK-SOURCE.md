# KolibriOS Doc Pack

The desktop menu's Documentation item launches `/sys/DOCPACK`. This bundle
rebuilds the English version from the same source revision as the official
KolibriOS ISO used by the KStudio build. The only source change is a bounded
retry while CEdit starts and sets up its IPC area, backporting the behavior
of [upstream PR #750](https://git.kolibrios.org/KolibriOS/kolibrios/pulls/750).
The embedded manuals and UI are unchanged.

- [Corresponding Doc Pack source directory](https://github.com/KolibriOS/kolibrios/tree/d50642ce1fd19283f7b0fe592467b66b40c83039/programs/system/docpack/trunk)
- [Complete matching source snapshot](https://github.com/KolibriOS/kolibrios/archive/d50642ce1fd19283f7b0fe592467b66b40c83039.tar.gz)
- [Source patch](DOCPACK-READY-IPC.patch)
- [KolibriOS COPYING text from the same ISO](KFM-COPYING.txt)
- Packed payload SHA-256: `bd2fac22b2fb8f972ed7a5646ca33e090be1a2c08ba97045014f70f3aef4d3b1`
- Unpacked payload SHA-256: `af7e203308db53280701826dad4fb26d5e33e4c2ff4103264233911ad87fbaf4`

The file retains its upstream notices and the licenses for its bundled manual
text. The emulator frontend has its own MIT license.

## Rebuild

Set `EMULATOR` to this repository and run from the root of the pinned KolibriOS
source snapshot. The checked-in payload was assembled with FASM 1.73.30.

```sh
patch -p1 < "$EMULATOR/assets_kolibrios/DOCPACK-READY-IPC.patch"
cd programs/system/docpack/trunk
cp ../../../develop/fasm/1.73/fasm.txt Fasm.txt
cp ../../../../kernel/trunk/docs/sysfuncs.txt SysFuncs.txt
cp ../../../../kernel/trunk/docs/stack.txt Stack.txt
printf 'lang fix en_US\n' > lang.inc
DOCDIR="$(realpath ../../../../data/en_US/docs)/" fasm docpack.asm DOCPACK.raw
python3 "$EMULATOR/tools/docpack/pack.py" DOCPACK.raw DOCPACK.kpck
```

With the patch omitted, the rebuilt image matches the unpacked contents of the
original DOCPACK extracted from the pinned ISO's boot floppy.
