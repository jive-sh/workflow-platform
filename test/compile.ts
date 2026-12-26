import { Option } from "effect";
import { join } from "node:path";
import ts from "typescript";
import { itemOf } from "./present";

const root = join(import.meta.dir, "..");

/** One or more statements of a function's body. */
export interface Snippet {
  readonly code: string;
}

/**
 * The compiler's errors in each snippet, checked with this package's own options as if they stood after `preamble` in a file of
 * `folder`. A type test says with it which code must not compile, and why the compiler refuses it.
 */
export const compileErrorsOf = ({
  folder,
  preamble,
  snippets,
}: {
  readonly folder: string;
  readonly preamble: string;
  readonly snippets: ReadonlyArray<Snippet>;
}) => {
  const path = join(root, folder, "snippets.virtual.ts");
  const parts = [preamble, ...snippets.map(({ code }, index) => `export const snippet${index} = function* () {\n${code}\n};\n`)];
  const text = parts.join("");
  const refuse = (problem: ts.Diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, " "));
  };
  const maybeConfig = Option.fromUndefinedOr(
    ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: refuse }),
  );
  const { options } = Option.getOrThrow(maybeConfig);
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram({
    rootNames: [path],
    options,
    host: {
      ...host,
      fileExists: (name) => name === path || host.fileExists(name),
      // The program asks only for files that `fileExists` found.
      getSourceFile: (name, version) =>
        Option.getOrThrow(name === path ? Option.some(ts.createSourceFile(name, text, version)) : Option.fromUndefinedOr(host.getSourceFile(name, version))),
    },
  });
  const source = Option.getOrThrow(Option.fromUndefinedOr(program.getSourceFile(path)));
  const errors = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((error) => ({
    at: itemOf(error, "start"),
    said: ts.flattenDiagnosticMessageText(error.messageText, " "),
  }));
  /** An error is of the part of the text it starts in. */
  const ofPart = (index: number) => {
    const start = parts.slice(0, index).join("").length;
    const end = parts.slice(0, index + 1).join("").length;
    return errors.filter(({ at }) => at >= start && at < end).map(({ said }) => said);
  };
  return { ofPreamble: ofPart(0), ofSnippets: snippets.map((_snippet, index) => ofPart(index + 1)) };
};
