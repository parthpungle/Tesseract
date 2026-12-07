import pytest

from tesseract_ml.service import DetectionService
from tesseract_ml.store import ModelStore


@pytest.fixture
def store(tmp_path) -> ModelStore:
    return ModelStore(str(tmp_path / "models"))


@pytest.fixture
def svc(store) -> DetectionService:
    return DetectionService(store)
