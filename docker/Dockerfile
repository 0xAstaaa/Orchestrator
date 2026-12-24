# The image for agents with "sandbox": true. Make it once: docker build -t orchestrator-agents docker
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep python3 && rm -rf /var/lib/apt/lists/*
ENV npm_config_fetch_retries=5 npm_config_fetch_timeout=600000 npm_config_update_notifier=false
# One step each: when a download fails, building again continues from there. Delete the ones you do not use.
RUN npm install -g opencode-ai
RUN npm install -g @moonshot-ai/kimi-code
RUN npm install -g @google/gemini-cli
RUN npm install -g @qwen-code/qwen-code
# Each agent's sign-in lives here, in a volume of its own.
RUN mkdir -p /home/agent && chmod 777 /home/agent
ENV HOME=/home/agent
WORKDIR /work
