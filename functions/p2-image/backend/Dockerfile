FROM python:3.13-slim-bookworm
RUN sed -i 's|http://deb.debian.org/debian|https://mirrors.aliyun.com/debian|g; s|http://security.debian.org/debian-security|https://mirrors.aliyun.com/debian-security|g' /etc/apt/sources.list.d/debian.sources && apt-get -o Acquire::Retries=3 -o Acquire::https::Timeout=60 update && apt-get -o Acquire::Retries=3 -o Acquire::https::Timeout=60 install -y --no-install-recommends fonts-noto-cjk libgomp1 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --timeout 60 --retries 5 torch==2.11.0 --index-url https://download.pytorch.org/whl/cpu
RUN sed '/^torch==/d' requirements.txt > /tmp/requirements.txt && pip install --no-cache-dir --timeout 60 --retries 5 --index-url https://mirrors.aliyun.com/pypi/simple/ -r /tmp/requirements.txt && pip check
COPY . /app
RUN test -s /app/image_naming_ui/dist/index.html && test -s /app/image_naming_ui/dist/login.html && test -s /app/image_naming_ui/dist/FRONTEND_MANIFEST.json
ENV PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 OMP_NUM_THREADS=2
EXPOSE 8766
CMD ["python", "image_naming_ui/server.py", "--host", "0.0.0.0", "--port", "8766"]
