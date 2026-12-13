/** Database authentication is explicit: hosted Azure never falls back to a password. */
export const AZURE_POSTGRESQL_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';

function requiredText(environment, name, maxBytes = 63) {
  const value = environment[name];
  if (typeof value !== 'string' || !value || value.trim() !== value
      || Buffer.byteLength(value, 'utf8') > maxBytes || /[\u0000-\u001f\u007f]/u.test(value))
    throw new Error(`${name} is required and must be a valid PostgreSQL identifier`);
  return value;
}

export function loadDatabaseConfig(environment = process.env) {
  const authMode = environment.DATABASE_AUTH_MODE ?? 'connection-string';
  if (!['connection-string', 'azure-managed-identity', 'azure-cli'].includes(authMode))
    throw new Error('DATABASE_AUTH_MODE must be connection-string, azure-managed-identity or azure-cli');
  if (authMode === 'connection-string') {
    const value = environment.DATABASE_URL;
    if (typeof value !== 'string' || !/^(?:postgres|postgresql|postgresql\+psycopg):\/\//u.test(value))
      throw new Error('DATABASE_URL must use PostgreSQL');
    try { new URL(value.replace(/^postgresql\+psycopg:\/\//u, 'postgresql://')); }
    catch { throw new Error('DATABASE_URL must use PostgreSQL'); }
    return Object.freeze({ authMode, connectionString: value });
  }

  // Ambiguous credentials can otherwise silently override token authentication.
  if (environment.DATABASE_URL || environment.PGPASSWORD)
    throw new Error('Azure token database authentication cannot use DATABASE_URL or PGPASSWORD');
  const host = requiredText(environment, 'PGHOST', 253);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.postgres\.database\.azure\.com$/u.test(host))
    throw new Error('PGHOST must be an Azure PostgreSQL flexible server hostname');
  const database = requiredText(environment, 'PGDATABASE');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(database))
    throw new Error('PGDATABASE must be a valid PostgreSQL database name');
  const user = requiredText(environment, 'PGUSER');
  const rawPort = environment.PGPORT ?? '5432';
  if (typeof rawPort !== 'string' || !/^\d+$/u.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535)
    throw new Error('PGPORT must be between 1 and 65535');
  const clientId = environment.AZURE_POSTGRESQL_CLIENT_ID;
  if (authMode === 'azure-cli' && clientId !== undefined)
    throw new Error('Azure CLI database authentication cannot select a managed identity');
  if (clientId !== undefined && (typeof clientId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(clientId)))
    throw new Error('AZURE_POSTGRESQL_CLIENT_ID must be a managed identity client ID');
  return Object.freeze({ authMode, host, port: Number(rawPort), database, user,
    ...(clientId ? { clientId } : {}) });
}
