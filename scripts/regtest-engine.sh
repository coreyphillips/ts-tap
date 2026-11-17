# Sourced by the Lightning regtest runs, which have made "$scratch". Puts
# the engine named in BEIGNET_ENGINE_TARBALL under it, never into this
# repository, and has every process started through "${run[@]}" resolve
# beignet there. Without the variable the installed engine is used.
if [ -n "${BEIGNET_ENGINE_TARBALL:-}" ]; then
	if [ ! -f "$BEIGNET_ENGINE_TARBALL" ]; then
		echo "BEIGNET_ENGINE_TARBALL names no file: $BEIGNET_ENGINE_TARBALL" >&2
		exit 2
	fi
	tarball=$(cd "$(dirname "$BEIGNET_ENGINE_TARBALL")" && pwd)/$(basename "$BEIGNET_ENGINE_TARBALL")
	mkdir "$scratch/engine"
	npm install --prefix "$scratch/engine" --no-audit --no-fund --omit=dev "$tarball"
	export BEIGNET_ENGINE_DIR="$scratch/engine"
fi
run=(node -r ./scripts/engine-from-tarball.cjs -r ./scripts/register-ts.cjs)
export TS_REGISTER_PROJECT=examples/tsconfig.json
