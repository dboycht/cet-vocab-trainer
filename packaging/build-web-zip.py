"""打网页版发布包（根目录直接可双击，与 2.0.0 的 CetVocab-*-web.zip 同构）。

为什么不用 `zip` 命令：macOS 自带的 Info-ZIP 3.0 对中文名**只写 UTF-8 字节、不设 0x800 标志**，
Windows 解压出来就是乱码（E79）。Python 的 zipfile 会自动置标志，所以用这个。

装机文件清单（根目录直接可双击）：
  assets/wordbooks/…  web/…  server.mjs  LICENSE  README.md  启动刷词器.bat  启动.command
其中启动器取 `packaging/启动刷词器.bat`（纯 ASCII + CRLF 的发布版），不是仓库根那个开发用的。
"""
import sys
import zipfile
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import json  # noqa: E402

VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
OUT = ROOT / "dist" / f"CetVocab-{VERSION}-web.zip"

FILES = [
    ("assets/wordbooks/cet6.json", "assets/wordbooks/cet6.json"),
    ("assets/wordbooks/index.json", "assets/wordbooks/index.json"),
    ("assets/wordbooks/tips/cet6.json", "assets/wordbooks/tips/cet6.json"),
    ("web/app.js", "web/app.js"),
    ("web/index.html", "web/index.html"),
    ("web/styles.css", "web/styles.css"),
    ("packaging/启动刷词器.bat", "启动刷词器.bat"),
    ("启动.command", "启动.command"),
    ("LICENSE", "LICENSE"),
    ("README.md", "README.md"),
    ("server.mjs", "server.mjs"),
]


def main() -> int:
    OUT.parent.mkdir(parents=True, exist_ok=True)
    if OUT.exists():
        OUT.unlink()
    stamp = datetime.now().timetuple()[:6]
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for src, arc in FILES:
            data = (ROOT / src).read_bytes()
            info = zipfile.ZipInfo(arc, date_time=stamp)
            info.compress_type = zipfile.ZIP_DEFLATED
            # 启动.command 要保住可执行位（macOS 双击），其余 644
            info.external_attr = (0o755 if arc.endswith(".command") else 0o644) << 16
            zf.writestr(info, data)

    with zipfile.ZipFile(OUT) as zf:
        print(f"已生成：{OUT.name}（{OUT.stat().st_size} 字节，{len(zf.infolist())} 个文件）")
        for i in zf.infolist():
            utf8 = "UTF-8" if i.flag_bits & 0x800 else "ASCII"
            print(f"  {i.file_size:>8}  {utf8:<5}  {i.filename}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
