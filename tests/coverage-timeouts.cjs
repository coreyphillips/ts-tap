/*
 * Loaded by `npm run coverage`. Coverage makes the tests several times
 * slower, so every timeout runs ten times longer, including those a test sets
 * for itself, which mocha's --timeout cannot change. Only the getter the timer
 * reads is stretched, so suites still hand their own setting down unscaled.
 */
const { Runnable } = require('mocha');

const MAX_TIMEOUT = 2 ** 31 - 1;
const timeout = Runnable.prototype.timeout;
Runnable.prototype.timeout = function (...args) {
	if (args.length) return timeout.apply(this, args);
	return Math.min(timeout.call(this) * 10, MAX_TIMEOUT);
};
