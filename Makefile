# Pass `make init PLATFORM=discord` explicitly. Ignore PLATFORM inherited from the shell.
# Read the pin before Bun exists. Keep in sync with scripts/test.sh and pinnedBunVersion in cli/helpers.ts.
.PHONY: init
init:
	@set -e; \
	if [ "$(origin PLATFORM)" = "command line" ]; then set -- "$$PLATFORM"; fi; \
	echo "Hydra first-time setup: installing dependencies and starting the wizard."; \
	version=$$(awk '/^bun[[:space:]]/ { print $$2; exit }' .tool-versions); \
	[ -n "$$version" ] || { echo "Missing Bun version in .tool-versions" >&2; exit 1; }; \
	bun=bun; \
	if [ "$$(bun --version 2>/dev/null)" != "$$version" ]; then \
		command -v asdf >/dev/null || { echo "Install Bun $$version or asdf, then rerun make init." >&2; exit 1; }; \
		asdf plugin list | grep -qx bun || asdf plugin add bun; \
		asdf install bun "$$version"; \
		bun="$$(asdf where bun "$$version")/bin/bun"; \
	fi; \
	"$$bun" install --frozen-lockfile; \
	exec "$$bun" cli/hydra.ts init "$$@"
