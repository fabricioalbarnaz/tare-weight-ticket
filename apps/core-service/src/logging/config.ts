export interface LoggingConfig {
  /**
   * Where the rotating log file (`core-service.log`) is written — see
   * `server.ts`. Same relative-path convention as `DB_PATH`'s
   * `./data/tare.sqlite` default: already inside the `../data:/app/data`
   * bind mount in `docker/docker-compose.yml`, so no new volume mount is
   * needed for this to persist across container restarts/recreations.
   */
  logDir: string;
}

export function loadLoggingConfig(env: NodeJS.ProcessEnv = process.env): LoggingConfig {
  return {
    logDir: env.LOG_DIR ?? './data/logs',
  };
}
