import { Option, Schema } from "effect";
import type { AuthorizeWorkerSession } from "../src";

// The server looks up the opaque credential. Tests seed accounts and device grants independently of Convex identity.
const sessions = new Map<string, object>();
export const sessionFor = (identity: object): string => {
  const token = "jive_org_fixture_" + sessions.size;
  sessions.set(token, identity);
  return token;
};
export const sessionOf = (token: string) => Option.fromUndefinedOr(sessions.get(token));
export const testCredential = (maybeIdentity: Option.Option<object>) => ({
  sessionToken: Option.match(maybeIdentity, { onNone: () => "jive_org_unknown", onSome: sessionFor }),
});

const decodeWorker = Schema.decodeUnknownOption(
  Schema.Struct({
    subject: Schema.String,
    organization: Schema.String,
    device: Schema.String,
    deviceName: Schema.String,
    purpose: Schema.String,
    workflows: Schema.Array(Schema.String),
    issuer: Schema.Literals(["https://api.jive.sh", "https://acme.convex.site"]),
  }),
);

export const authorizeWorkerFor =
  (workflow: string): AuthorizeWorkerSession =>
  async (_ctx, { sessionToken, organization, purpose }) => {
    const maybeWorker = Option.flatMap(sessionOf(sessionToken), decodeWorker);
    const denied = { status: "refused" as const, reason: "Session denied" };
    if (Option.isNone(maybeWorker)) return denied;
    const { subject, device, deviceName, workflows, ...scope } = maybeWorker.value;
    if (scope.organization !== organization || scope.purpose !== purpose) return denied;
    if (subject.startsWith("compute:") && device.startsWith("compute:")) {
      return { status: "allowed", session: { worker: device.slice(8), workflow: Option.getOrThrow(Option.fromUndefinedOr(workflows[0])) } };
    }
    if (!workflows.includes(workflow)) return denied;
    return { status: "allowed", session: { accountId: subject, maybeDeviceId: Option.some(device), maybeDeviceName: Option.some(deviceName) } };
  };
