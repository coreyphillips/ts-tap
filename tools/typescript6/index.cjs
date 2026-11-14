/*
 * TypeScript 7 ships no compiler API. The test loader, scripts and
 * typescript-eslint use this 6.x one instead.
 *
 * It lives in a workspace so npm nests its typescript under
 * tools/typescript6/node_modules: the root's typescript@7 holds the top-level
 * name. @typescript/typescript6 does not work here, because it hoists a
 * typescript@6 alias whose tsc bin can replace the root's.
 */
module.exports = require('typescript');
