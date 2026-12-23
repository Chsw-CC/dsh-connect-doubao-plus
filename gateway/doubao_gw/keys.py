"""Local API keys (SHA-256 digest only) and the admin token for doubao_gw."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
import uuid
from pathlib import Path

from .config import data_dir

KEY_PREFIX = "sk-doubao-"
ALLOWED_SCOPES = ["models:read", "chat:write"]
MAX_KEYS = 128
_KEY_BODY_LEN = 43  # 32 random bytes base64url without padding


class KeyError_(ValueError):
    def __init__(self, message, code="invalid_key_request"):
        super().__init__(message)
        self.code = code


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _const_eq(a: str, b: str) -> bool:
    import hmac
    return hmac.compare_digest(str(a), str(b))


class KeyStore:
    def __init__(self, directory: Path | None = None):
        self.dir = Path(directory or data_dir())
        self.file = self.dir / "keys.json"
        self.lock = threading.RLock()
        self.keys: list[dict] = []
        self.load()

    def load(self):
        try:
            doc = json.loads(self.file.read_text(encoding="utf-8")) if self.file.exists() else {"version": 1, "keys": []}
        except Exception:
            doc = {"version": 1, "keys": []}
        keys = doc.get("keys") if isinstance(doc, dict) else []
        out = []
        for k in keys or []:
            if not isinstance(k, dict) or not isinstance(k.get("id"), str) or not isinstance(k.get("digest"), str) or len(k["digest"]) != 64:
                continue
            out.append({
                "id": k["id"], "digest": k["digest"], "prefix": str(k.get("prefix") or ""),
                "label": str(k.get("label") or "key"), "created_at": int(k.get("created_at") or int(time.time() * 1000)),
                "scopes": [s for s in (k.get("scopes") or []) if s in ALLOWED_SCOPES] or list(ALLOWED_SCOPES),
                "last_used_at": k.get("last_used_at"),
            })
        self.keys = out

    def save(self):
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = self.file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"version": 1, "keys": self.keys}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.file)
        try:
            os.chmod(self.file, 0o600)
        except OSError:
            pass

    @staticmethod
    def _public(rec: dict, usage: dict | None = None) -> dict:
        out = {
            "id": rec["id"], "prefix": rec["prefix"], "label": rec["label"],
            "created_at": rec["created_at"], "scopes": list(rec["scopes"]),
            "last_used_at": rec.get("last_used_at"),
        }
        if usage is not None:
            out["usage"] = usage
        return out

    def create(self, label: str = "local", scopes: list[str] | None = None) -> dict:
        with self.lock:
            if len(self.keys) >= MAX_KEYS:
                raise KeyError_(f"at most {MAX_KEYS} keys are allowed", "too_many_keys")
            label = str(label or "").strip()
            if not label or len(label) > 80 or re.search(r"[\x00-\x1f\x7f]", label):
                raise KeyError_("label must contain 1 to 80 printable characters", "invalid_key_label")
            chosen = list(ALLOWED_SCOPES) if scopes is None else list(scopes)
            if not chosen or any(s not in ALLOWED_SCOPES for s in chosen):
                raise KeyError_(f"scopes must be a non-empty subset of {ALLOWED_SCOPES}", "invalid_scopes")
            ordered = [s for s in ALLOWED_SCOPES if s in chosen]
            token = KEY_PREFIX + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
            rec = {
                "id": str(uuid.uuid4()), "digest": _hash(token), "prefix": token[: len(KEY_PREFIX) + 6],
                "label": label, "created_at": int(time.time() * 1000), "scopes": ordered, "last_used_at": None,
            }
            self.keys.append(rec)
            self.save()
            return {"token": token, "record": self._public(rec)}

    def list(self, usage_by_key: dict | None = None) -> list[dict]:
        with self.lock:
            return [self._public(k, (usage_by_key or {}).get(k["id"])) for k in self.keys]

    def revoke(self, key_id: str) -> dict | None:
        with self.lock:
            for i, k in enumerate(self.keys):
                if k["id"] == key_id:
                    removed = self.keys.pop(i)
                    self.save()
                    return self._public(removed)
            return None

    def verify(self, token: str) -> dict | None:
        if not isinstance(token, str) or not token.startswith(KEY_PREFIX):
            return None
        if len(token) != len(KEY_PREFIX) + _KEY_BODY_LEN:
            return None
        digest = _hash(token)
        match = None
        with self.lock:
            for k in self.keys:
                if _const_eq(k["digest"], digest):
                    match = k
                    break
            if match is not None:
                match["last_used_at"] = int(time.time() * 1000)
                self.save()
        return match


# ------------------------------- admin token -------------------------------

def admin_file(directory: Path | None = None) -> Path:
    return Path(directory or data_dir()) / "admin.json"


def ensure_admin_token(directory: Path | None = None) -> str:
    path = admin_file(directory)
    try:
        doc = json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
        if isinstance(doc, dict) and isinstance(doc.get("token"), str) and len(doc["token"]) >= 24:
            return doc["token"]
    except Exception:
        pass
    return rotate_admin_token(directory)


def rotate_admin_token(directory: Path | None = None) -> str:
    path = admin_file(directory)
    path.parent.mkdir(parents=True, exist_ok=True)
    token = "adm_" + secrets.token_hex(24)
    path.write_text(json.dumps({"token": token, "created_at": int(time.time() * 1000)}, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return token


def verify_admin_token(token: str, directory: Path | None = None) -> bool:
    if not token:
        return False
    try:
        doc = json.loads(admin_file(directory).read_text(encoding="utf-8"))
        return isinstance(doc, dict) and _const_eq(doc.get("token", ""), token)
    except Exception:
        return False
