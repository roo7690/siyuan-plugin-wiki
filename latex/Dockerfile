# Full TeX Live (all packages, like Overleaf). Override with e.g. --build-arg TEXLIVE_TAG=latest-medium for a smaller image.
ARG TEXLIVE_TAG=latest
FROM texlive/texlive:${TEXLIVE_TAG}
RUN apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 latex
WORKDIR /app
COPY server.mjs ./
USER latex
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.mjs"]
