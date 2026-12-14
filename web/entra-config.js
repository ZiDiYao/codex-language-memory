const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate public Entra endpoints without accepting arbitrary issuer destinations. */
export function validateEntraConfig(value) {
  if (value.entraEmailOtp !== undefined && typeof value.entraEmailOtp !== 'boolean')
    throw new Error('Invalid Entra email sign-in flag');
  const authority = new URL(value.entraAuthority);
  const issuer = new URL(value.entraIssuer);
  const tenant = authority.pathname.replace(/^\/|\/$/g, '');
  if (authority.protocol !== 'https:' || authority.username || authority.password || authority.search || authority.hash ||
      !/^[a-z0-9][a-z0-9-]*\.ciamlogin\.com$/.test(authority.hostname) || !uuid.test(tenant) ||
      !uuid.test(value.entraClientId ?? '') || issuer.protocol !== 'https:' || issuer.username || issuer.password ||
      issuer.search || issuer.hash || !/^[a-z0-9][a-z0-9-]*\.ciamlogin\.com$/.test(issuer.hostname) ||
      issuer.pathname.replace(/\/$/, '') !== `/${tenant}/v2.0` ||
      ![authority.hostname, `${tenant}.ciamlogin.com`].includes(issuer.hostname)) throw new Error('Invalid Entra configuration');
  if (!Array.isArray(value.entraScopes) || value.entraScopes.length < 1 || value.entraScopes.length > 16 ||
      value.entraScopes.some(scope => typeof scope !== 'string' ||
        !/^api:\/\/[0-9a-f-]{36}\/[A-Za-z][A-Za-z0-9._:-]{0,127}$/i.test(scope)))
    throw new Error('Invalid Entra API scopes');
  const resources = value.entraScopes.map(scope => scope.split('/')[2]);
  if (resources.some(resource => !uuid.test(resource) || resource !== resources[0]) ||
      new Set(value.entraScopes).size !== value.entraScopes.length) throw new Error('Invalid Entra API scopes');
  return Object.freeze({ authProvider: 'entra', entraAuthority: authority.origin + '/' + tenant,
    entraClientId: value.entraClientId, entraIssuer: issuer.href,
    ...(value.entraEmailOtp === undefined ? {} : { entraEmailOtp: value.entraEmailOtp }),
    entraScopes: Object.freeze([...value.entraScopes]) });
}
