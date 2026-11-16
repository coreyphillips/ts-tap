import { readBuildInfo, type BuildInfo } from 'ts-tap';
import info from './build-info.json';

/**
 * The commit and time of this adapter build. Undefined unless
 * `npm run pack:release` made the build.
 */
export const buildInfo = (): BuildInfo | undefined => readBuildInfo(info);
