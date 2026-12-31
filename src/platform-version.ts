import manifest from "../package.json" with { type: "json" };

/**
 * This copy of the platform's version, as its package was stamped when it was published (`6.3.0`, or `6.3.0-preview-<sha>`
 * for a preview). Read from the package's own manifest, so the copy an organization's server installed says its own version.
 */
export const PLATFORM_VERSION: string = manifest.version;
