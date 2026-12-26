import { expect, test } from "bun:test";
import { join } from "node:path";
import { Option, Record } from "effect";
import ts from "typescript";

const root = join(import.meta.dir, "../..");
const optionsOf = (path: string) => {
  const refuse = (problem: ts.Diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, " "));
  };
  const maybeConfig = Option.fromUndefinedOr(
    ts.getParsedCommandLineOfConfigFile(join(root, path), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: refuse }),
  );
  const options = Record.getSomes(Record.map(Option.getOrThrow(maybeConfig).options, Option.fromNullishOr));
  return { maybeLib: Record.get(options, "lib"), others: Record.filter(options, (_value, name) => name !== "lib" && name !== "configFilePath") };
};

test("the views are checked as strictly as the rest, and only they have the DOM", () => {
  const rest = optionsOf("tsconfig.json");
  expect(rest.maybeLib).toEqual(Option.some(["lib.esnext.d.ts"]));
  for (const path of ["dashboard/tsconfig.json", "test/dashboard/tsconfig.json"]) {
    const views = optionsOf(path);
    expect(views.others).toEqual(rest.others);
    expect(views.maybeLib).toEqual(Option.some(["lib.esnext.d.ts", "lib.dom.d.ts"]));
  }
});
