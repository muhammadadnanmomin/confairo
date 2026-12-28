FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Uncomment to bake local sentence-transformers into the image:
# RUN pip install --no-cache-dir sentence-transformers>=3.2.0

COPY app ./app
COPY eval ./eval

EXPOSE 8001

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8001}"]
