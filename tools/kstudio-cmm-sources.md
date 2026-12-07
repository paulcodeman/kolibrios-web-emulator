# KStudio's browser toolchain

The compiler and its libraries remain separate guest programs. KStudio sends source to the emulator frame, which compiles it in a fresh memory disk and returns the output locally. No build request is sent to a server. PHP is not used.

- The native SPHINX C-- program, its INI and the KolibriOS newlib DLL come unmodified from the pinned KolibriOS EN ISO for **d50642ce1fd19283f7b0fe592467b66b40c83039**. The build reproduces the tested bytes or fails closed on a hash mismatch. [Full matching source snapshot](https://github.com/KolibriOS/kolibrios/archive/d50642ce1fd19283f7b0fe592467b66b40c83039.tar.gz), including the [C-- build](https://github.com/KolibriOS/kolibrios/tree/d50642ce1fd19283f7b0fe592467b66b40c83039/programs/develop/cmm), [Newlib sources and build scripts](https://github.com/KolibriOS/kolibrios/tree/d50642ce1fd19283f7b0fe592467b66b40c83039/contrib/sdk/sources/newlib), and their original notices.
- The C-- headers at **f5fa7aae3063f80ddea413a828118c36403032bc** are shipped verbatim; original author and license notices stay in the files. [Full header source snapshot](https://github.com/KolibriOS/kolibrios/archive/f5fa7aae3063f80ddea413a828118c36403032bc.tar.gz).
- The compiler uses the console module already distributed with the emulator's KolibriOS system bundle. The compiler packaging does not replace that module.
- The GPLv2 text included by the KolibriOS distribution is published alongside this notice as [COPYING](kstudio-cmm-COPYING.txt). Newlib is a collection of files under their respective licenses; see the matching source above and the [Newlib notices](https://sources.debian.org/copyright/license/newlib/2.4.0.20160527-2/). Nothing in this toolchain changes the license of the emulator or the KStudio frontend.

The optional KStudio skin catalog is built from `kolibrios/res/skins/*.skn` in the same checksum-pinned ISO. It ships unchanged native skins; see the ISO source link and bundled COPYING file above.
