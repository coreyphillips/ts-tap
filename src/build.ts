// This file is build.ts because the test loader resolves './build-info' to
// the JSON file ahead of a .ts one.
import info from './build-info.json';

/** Where a release build came from. */
export interface BuildInfo {
	/** The source commit the build was made from, as `git rev-parse HEAD`. */
	commit: string;
	/** When it was built, as an ISO 8601 time. */
	builtAt: string;
}

/**
 * Reads a `build-info.json` record. An ordinary build carries empty fields,
 * and only `npm run pack:release` fills them in.
 */
export const readBuildInfo = (
	raw: Partial<BuildInfo>
): BuildInfo | undefined =>
	raw.commit && raw.builtAt
		? { commit: raw.commit, builtAt: raw.builtAt }
		: undefined;

/**
 * The commit and time of this build, so a host that vendors a tarball can
 * show which source it runs. Undefined unless `npm run pack:release` made
 * the build.
 */
export const buildInfo = (): BuildInfo | undefined => readBuildInfo(info);
