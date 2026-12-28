FROM node:20-slim

# Published package (npm provenance). Bump the version on each release.
RUN npm install -g freeweave@0.10.1 && npm cache clean --force

# MCP server over stdio (11 tools in 0.10.1)
ENTRYPOINT ["freeweave", "mcp"]
