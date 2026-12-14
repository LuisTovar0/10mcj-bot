export function codexCredentials(env: NodeJS.ProcessEnv) {
  if (env.CODEX_ENABLED !== 'true') return {};
  return { authJson: env.CODEX_AUTH_JSON, apiKey: env.CODEX_API_KEY };
}
