FROM python:3.10-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# MODEL=1 also installs what adding new cities needs (several GB).
ARG MODEL=0
COPY requirements-model.txt .
RUN if [ "$MODEL" = 1 ]; then pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r requirements-model.txt; fi
COPY server server
COPY web web
COPY tools tools
COPY data data
RUN useradd --system app && mkdir cities && chown app cities
USER app
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/healthz', timeout=4)"
CMD ["uvicorn", "server.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]
