/** Only the organization's authorizer can verify the session and its current permissions. */
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

export const isOrganizationSessionToken = (token: string): boolean =>
  typeof token === "string" && token.startsWith(ORG_SESSION_TOKEN_PREFIX) && token.length > ORG_SESSION_TOKEN_PREFIX.length && !/\s/.test(token);
