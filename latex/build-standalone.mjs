// Generates docker-compose.standalone.yml: one self-contained file (Dockerfile and
// server code inline) that can be copied anywhere — no repository or registry needed.
// Run: node build-standalone.mjs
import {readFileSync, writeFileSync} from "node:fs";

const read = name => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
const server = read("server.mjs");
const DELIMITER = "WIKI_LATEX_SERVER_EOF";
if (server.includes(DELIMITER)) throw new Error("heredoc delimiter found in server.mjs");

const indent = (text, spaces) => text.replace(/\n$/, "").split("\n")
    .map(line => line ? " ".repeat(spaces) + line : "").join("\n");

// The image recipe is the repository Dockerfile, with server.mjs inlined as a heredoc.
const dockerfile = read("Dockerfile")
    .replace(/^# .*\n/gm, "")
    .replace("COPY server.mjs ./", `COPY <<'${DELIMITER}' /app/server.mjs\n${server.replace(/\n$/, "")}\n${DELIMITER}`);
if (!dockerfile.includes(DELIMITER)) throw new Error("COPY server.mjs not found in the Dockerfile");

// Compose interpolates "$" in YAML values: every literal "$" is escaped as "$$".
const inline = `# syntax=docker/dockerfile:1\n${dockerfile}`.replace(/\$/g, "$$$$");

const compose = `# LaTeX compilation service for the SiYuan "Wiki" plugin — self-contained file.
# Generated from latex/server.mjs and latex/Dockerfile by latex/build-standalone.mjs.
#
#   export LATEX_TOKEN=$(openssl rand -hex 24); echo "$LATEX_TOKEN"
#   SIYUAN_NETWORK=<siyuan network> docker compose -f wiki-latex.yml up -d --build
#
# The service joins SiYuan's Docker network (alias "latex") and publishes no port:
# set http://latex:8080 and the same token in the plugin settings.
name: wiki-latex
services:
  latex:
    build:
      context: .
      args:
        # latest = full TeX Live (~5 GB, every package, like Overleaf); latest-medium is much smaller.
        TEXLIVE_TAG: \${TEXLIVE_TAG:-latest}
      dockerfile_inline: |
${indent(inline, 8)}
    image: wiki-latex:local
    restart: unless-stopped
    environment:
      LATEX_TOKEN: \${LATEX_TOKEN:?Set LATEX_TOKEN (shared with the plugin settings)}
      LATEX_TIMEOUT_MS: \${LATEX_TIMEOUT_MS:-60000}
      LATEX_CONCURRENCY: \${LATEX_CONCURRENCY:-2}
    read_only: true
    tmpfs:
      - /tmp:size=512m
    mem_limit: 2g
    cpus: 2
    networks:
      siyuan:
        aliases: [latex]
    # SiYuan desktop app (not in Docker): delete both "networks" sections,
    # uncomment the port below, and use http://127.0.0.1:8090 in the plugin.
    # ports:
    #   - "127.0.0.1:8090:8080"

networks:
  siyuan:
    external: true
    name: \${SIYUAN_NETWORK:?Set SIYUAN_NETWORK to the Docker network of the SiYuan container}
`;
writeFileSync(new URL("./docker-compose.standalone.yml", import.meta.url), compose);
console.log("docker-compose.standalone.yml written");
