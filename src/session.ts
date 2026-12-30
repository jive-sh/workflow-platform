import { sha256 } from "./worker-access/sha256";

/** Only the organization's authorizer can verify the session and its current permissions. */
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

/**
 * Whether a presented session token is the expected one, compared by their SHA-256 in constant time, so how long the
 * comparison takes says nothing of either.
 */
export const isSameSessionToken = async (presented: string, expected: string): Promise<boolean> => {
  const [one, other] = await Promise.all([sha256(presented), sha256(expected)]);
  let difference = 0;
  for (let index = 0; index < one.length; index++) difference |= one.charCodeAt(index) ^ other.charCodeAt(index);
  return difference === 0;
};

export const isOrganizationSessionToken = (token: string): boolean =>
  typeof token === "string" && token.startsWith(ORG_SESSION_TOKEN_PREFIX) && token.length > ORG_SESSION_TOKEN_PREFIX.length && !/\s/.test(token);
