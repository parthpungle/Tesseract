"""Where per-resource state lives between requests and restarts.

``MODEL_STORE_URL`` picks the backend through fsspec: a local folder in
development, ``gs://bucket/prefix`` or ``s3://bucket/prefix`` in production
(install the ``gcs`` or ``s3`` extra). Files are ``<org>/<resource>.bin``,
so one organization's models can be listed or deleted together.

Models are pickles, and unpickling runs code. So when ``MODEL_STORE_KEY`` is
set, every file carries an HMAC-SHA256 of its contents and a file that fails
the check is never unpickled: someone who can write to the bucket still
can't run code in the service. Production requires the key (config.py).
"""

import hashlib
import hmac
import io
import logging

import fsspec
import joblib

from .state import STATE_VERSION, ResourceState

log = logging.getLogger(__name__)

SIGNED = b"TSML1"
UNSIGNED = b"TSML0"
MAC_BYTES = 32


class ModelStore:
    def __init__(self, url: str, key: bytes | None = None):
        self.url = url
        self.fs, self.root = fsspec.core.url_to_fs(url)
        self.key = key
        p = self.fs.protocol
        self.backend: str = p if isinstance(p, str) else p[0]
        if self.backend in ("file", "local"):
            self.fs.makedirs(self.root, exist_ok=True)

    def _path(self, org_id: str, resource_id: str) -> str:
        # Ids are validated against [A-Za-z0-9_-] in schemas.py.
        return f"{self.root}/{org_id}/{resource_id}.bin"

    def load(self, org_id: str, resource_id: str) -> ResourceState | None:
        path = self._path(org_id, resource_id)
        try:
            with self.fs.open(path, "rb") as f:
                blob = f.read()
        except FileNotFoundError:
            return None
        payload = self._verify(blob)
        if payload is None:
            log.warning("ignoring model file that failed verification: %s", path)
            return None
        try:
            state = joblib.load(io.BytesIO(payload))
        except Exception:
            log.exception("ignoring unreadable model file: %s", path)
            return None
        if not isinstance(state, ResourceState) or state.version != STATE_VERSION:
            return None
        return state

    def save(self, org_id: str, resource_id: str, state: ResourceState) -> None:
        buf = io.BytesIO()
        joblib.dump(state, buf, compress=3)
        payload = buf.getvalue()
        blob = SIGNED + self._mac(payload) + payload if self.key else UNSIGNED + payload
        path = self._path(org_id, resource_id)
        self.fs.makedirs(f"{self.root}/{org_id}", exist_ok=True)
        with self.fs.open(path, "wb") as f:
            f.write(blob)

    def delete_org(self, org_id: str) -> None:
        path = f"{self.root}/{org_id}"
        if self.fs.exists(path):
            self.fs.rm(path, recursive=True)

    def _mac(self, payload: bytes) -> bytes:
        assert self.key is not None
        return hmac.new(self.key, payload, hashlib.sha256).digest()

    def _verify(self, blob: bytes) -> bytes | None:
        if self.key is None:
            # Without a key nothing can be verified, so only unsigned files load.
            return blob[len(UNSIGNED) :] if blob.startswith(UNSIGNED) else None
        if not blob.startswith(SIGNED):
            return None
        mac = blob[len(SIGNED) : len(SIGNED) + MAC_BYTES]
        payload = blob[len(SIGNED) + MAC_BYTES :]
        return payload if hmac.compare_digest(mac, self._mac(payload)) else None
