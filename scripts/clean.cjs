#!/usr/bin/env node
/* Remove build output. tsc never deletes a compiled file whose source is gone. */
const fs = require('fs');
for (const dir of process.argv.slice(2))
	fs.rmSync(dir, { recursive: true, force: true });
