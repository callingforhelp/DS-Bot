FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 libgomp1 poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-chi-tra \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir cadquery-ocp-novtk==7.9.3.1.1 pillow==12.2.0

COPY worker.py /worker.py
ENV OMP_THREAD_LIMIT=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
USER 65532:65532
ENTRYPOINT ["timeout", "--kill-after=2s", "25s", "python", "/worker.py"]
