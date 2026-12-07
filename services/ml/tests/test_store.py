import base64

import pytest

from tesseract_ml.config import Settings
from tesseract_ml.state import ResourceState
from tesseract_ml.store import ModelStore

KEY = b"k" * 32


def _store(tmp_path, key=None) -> ModelStore:
    return ModelStore(str(tmp_path / "models"), key)


def _file(tmp_path):
    return tmp_path / "models" / "org1" / "r1.bin"


def test_round_trip_without_a_key(tmp_path):
    s = _store(tmp_path)
    s.save("org1", "r1", ResourceState(resource_type="disk"))
    loaded = s.load("org1", "r1")
    assert loaded is not None
    assert loaded.resource_type == "disk"
    assert s.load("org1", "missing") is None


def test_signed_round_trip(tmp_path):
    s = _store(tmp_path, KEY)
    s.save("org1", "r1", ResourceState(resource_type="compute"))
    assert _file(tmp_path).read_bytes().startswith(b"TSML1")
    assert s.load("org1", "r1") is not None


def test_tampered_file_is_never_unpickled(tmp_path):
    s = _store(tmp_path, KEY)
    s.save("org1", "r1", ResourceState(resource_type="compute"))
    blob = bytearray(_file(tmp_path).read_bytes())
    blob[-1] ^= 1
    _file(tmp_path).write_bytes(bytes(blob))
    assert s.load("org1", "r1") is None


def test_unsigned_file_is_rejected_when_a_key_is_set(tmp_path):
    _store(tmp_path).save("org1", "r1", ResourceState(resource_type="compute"))
    assert _store(tmp_path, KEY).load("org1", "r1") is None


def test_signed_file_with_another_key_is_rejected(tmp_path):
    _store(tmp_path, KEY).save("org1", "r1", ResourceState(resource_type="compute"))
    assert _store(tmp_path, b"x" * 32).load("org1", "r1") is None
    assert _store(tmp_path).load("org1", "r1") is None


def test_delete_org(tmp_path):
    s = _store(tmp_path)
    s.save("org1", "r1", ResourceState(resource_type="compute"))
    s.save("org2", "r1", ResourceState(resource_type="compute"))
    s.delete_org("org1")
    assert s.load("org1", "r1") is None
    assert s.load("org2", "r1") is not None


class TestSettings:
    def test_production_requires_token_and_store_key(self):
        with pytest.raises(ValueError, match="ML_SERVICE_TOKEN, MODEL_STORE_KEY"):
            Settings(environment="production", _env_file=None)

    def test_store_key_must_be_32_bytes(self):
        with pytest.raises(ValueError, match="32 bytes"):
            Settings(model_store_key=base64.b64encode(b"short").decode(), _env_file=None)
        with pytest.raises(ValueError, match="32 bytes"):
            Settings(model_store_key="not base64!", _env_file=None)

    def test_valid_production_settings(self):
        s = Settings(
            environment="production",
            ml_service_token="t",
            model_store_key=base64.b64encode(KEY).decode(),
            _env_file=None,
        )
        assert s.store_key == KEY
