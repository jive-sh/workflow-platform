/**
 * A package a machine may install: `name@version` or `@scope/name@version`, nothing a shell or an installer could read as
 * more. The same rule as the one `machineCommand` checks a droplet's packages with, which is to use this one once that
 * file is free to change.
 */
const PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/** Whether `spec` is plainly a package name and a version, which a machine may install. Pure. */
export const isPackageSpec = (spec: string): boolean => PACKAGE_SPEC.test(spec);

/** The module of a workflow package that exports its workflows, which a machine imports to load them. Pure. */
export const workflowsModuleOf = (packageName: string): string => `${packageName}/workflows`;
