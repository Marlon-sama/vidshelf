FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY vidshelf.py /app/
COPY static /app/static

ENV VIDSHELF_MEDIA=/media \
    VIDSHELF_DATA=/data \
    VIDSHELF_PORT=8642 \
    VIDSHELF_CONTAINER=1 \
    PYTHONUNBUFFERED=1

EXPOSE 8642
VOLUME ["/data"]
CMD ["python3", "/app/vidshelf.py"]
