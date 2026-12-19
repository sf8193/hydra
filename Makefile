# `make init` installs the pinned Bun and dependencies, then runs the guided setup.
# Pass the platform with `make init PLATFORM=discord`, or leave it off to be asked.
.PHONY: init
init:
	@set -e; \
	version=$$(awk '$$1 == "bun" { print $$2 }' .tool-versions); \
	[ -n "$$version" ] || { echo "Missing Bun version in .tool-versions" >&2; exit 1; }; \
	bun=bun; \
	if [ "$$(bun --version 2>/dev/null)" != "$$version" ]; then \
		command -v asdf >/dev/null || { echo "Install Bun $$version or asdf, then rerun make init." >&2; exit 1; }; \
		asdf plugin list | grep -qx bun || asdf plugin add bun; \
		asdf install bun "$$version"; \
		bun="$$(asdf where bun "$$version")/bin/bun"; \
	fi; \
	"$$bun" install --frozen-lockfile; \
	exec "$$bun" cli/hydra.ts init $(PLATFORM)
