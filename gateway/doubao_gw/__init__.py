"""doubao_gw — loopback OpenAI-compatible gateway over the Doubao desktop /chat/completion wire."""

import sys as _sys

__version__ = "0.2.0"


def _force_utf8_stdio():
    for stream in (_sys.stdout, _sys.stderr):
        try:
            if stream is not None and hasattr(stream, "reconfigure"):
                enc = (getattr(stream, "encoding", "") or "").lower().replace("-", "")
                if enc != "utf8":
                    stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


_force_utf8_stdio()
