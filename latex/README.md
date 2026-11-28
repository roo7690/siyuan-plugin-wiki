# LaTeX compilation service

Compiles the "PDF (LaTeX)" pages of the SiYuan Wiki plugin with TeX Live (`latexmk`).

* `POST /compile` — `{engine: "pdflatex"|"xelatex"|"lualatex", main: "main.tex", files: [{path, content, encoding?: "base64"}]}`
  → `{ok, pdf (base64), log, errors: [{file, line, message}], durationMs}`. Requires `Authorization: Bearer $LATEX_TOKEN`.
* `GET /health`

Safety: shell escape disabled, TeX writes restricted to the project directory, paths sanitized,
timeout, size and concurrency limits, non-root user, read-only container. Keep it on a private network.

## Deploy next to SiYuan

```sh
# Name of the network the SiYuan container is attached to:
docker inspect <siyuan-container> --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}'
LATEX_TOKEN=$(openssl rand -hex 24) SIYUAN_NETWORK=<network> docker compose up -d --build
```

In SiYuan, open the plugin settings (Wiki) and set the service URL to `http://latex:8080` and the same token.

## Self-contained compose

`node build-standalone.mjs` generates `docker-compose.standalone.yml`: the Dockerfile and `server.mjs`
inlined (`dockerfile_inline` + heredoc), so the service can be deployed from that single file.
The plugin build runs it and ships the result as `wiki-latex.yml` (downloadable from the plugin settings).

## Tests

`node --test test/` (needs a local `latexmk`/`pdflatex`).
