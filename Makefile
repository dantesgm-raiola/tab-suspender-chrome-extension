# Tab Suspender - build and packaging
#
# The extension is plain JavaScript with no bundler, so "compiling" here means
# validating the sources and packaging src/ into installable artifacts in dist/.

SHELL := /bin/bash
.DEFAULT_GOAL := help
.DELETE_ON_ERROR:

SRC_DIR  := src
DIST_DIR := dist
MANIFEST := $(SRC_DIR)/manifest.json

VERSION := $(shell python3 -c "import json; print(json.load(open('$(MANIFEST)'))['version'])" 2>/dev/null)
NAME    := tab-suspender-$(VERSION)
STAGE   := $(DIST_DIR)/$(NAME)
ZIP     := $(DIST_DIR)/$(NAME).zip
CRX     := $(DIST_DIR)/$(NAME).crx
KEY     := $(DIST_DIR)/tab-suspender.pem
# Fixed path to "Load unpacked" from once; every build refreshes it in place.
UNPACKED := $(DIST_DIR)/unpacked

SOURCES    := $(shell find $(SRC_DIR) -type f ! -name '.*' 2>/dev/null)
JS_SOURCES := $(wildcard $(SRC_DIR)/*.js)

# First Chromium-family browser on PATH, used for packing and loading.
BROWSER := $(firstword $(foreach b,chromium chromium-browser google-chrome google-chrome-stable brave-browser,$(shell command -v $(b) 2>/dev/null)))

.PHONY: all help build zip crx unpacked check smoke load install clean distclean version

## ---------------------------------------------------------------- meta

help: ## Show this help
	@echo "Tab Suspender v$(VERSION) - make targets"
	@echo
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[1m%-10s\033[0m %s\n", $$1, $$2}'
	@echo
	@echo "  Artifacts land in $(DIST_DIR)/ (gitignored)."

version: ## Print the version from the manifest
	@echo $(VERSION)

## ---------------------------------------------------------------- build

all: check unpacked zip crx ## Validate, then build dist/unpacked, the zip and the crx

build: all

zip: check $(ZIP) ## Build the installable zip

crx: check $(CRX) ## Build the signed crx (needs Chromium or Chrome)

unpacked: check $(STAGE) ## Refresh dist/unpacked (load it once, then just reload)
	@mkdir -p $(UNPACKED)
	@rsync -a --delete $(STAGE)/ $(UNPACKED)/
	@echo "  unpacked $(UNPACKED) (v$(VERSION)) - reload the extension in chrome://extensions"

$(DIST_DIR):
	@mkdir -p $@

# Stage a clean copy of the extension; the directory's mtime tracks the build.
$(STAGE): $(SOURCES) $(MANIFEST) | $(DIST_DIR)
	@rm -rf $(STAGE)
	@mkdir -p $(STAGE)
	@rsync -a --exclude '.*' --exclude '*.swp' --exclude '*.map' --exclude 'Thumbs.db' \
		$(SRC_DIR)/ $(STAGE)/
	@touch $(STAGE)
	@echo "  staged   $(STAGE)"

$(ZIP): $(STAGE)
	@rm -f $@
	@cd $(STAGE) && zip -qr ../$(NAME).zip . -x '.*'
	@echo "  packaged $@"

# Chromium writes <stage>.crx and, on the first run, <stage>.pem next to the
# staged directory. The key is kept so the extension ID stays stable.
$(CRX): $(STAGE)
	@test -n "$(BROWSER)" || { echo "error: no Chromium/Chrome binary on PATH" >&2; exit 1; }
	@rm -f $@
	@tmp=$$(mktemp -d); \
	 "$(BROWSER)" --pack-extension="$(abspath $(STAGE))" \
		$(if $(wildcard $(KEY)),--pack-extension-key="$(abspath $(KEY))") \
		--user-data-dir="$$tmp" --no-first-run >/dev/null 2>&1 || true; \
	 rm -rf "$$tmp"
	@if [ -f $(DIST_DIR)/$(NAME).pem ]; then mv $(DIST_DIR)/$(NAME).pem $(KEY); \
		echo "  signing key written to $(KEY) - keep it private, never commit it"; fi
	@test -f $@ || { echo "error: packing failed; the zip still installs unpacked" >&2; exit 1; }
	@echo "  packaged $@"

## ---------------------------------------------------------------- checks

check: ## Validate the manifest and parse every source file
	@err=$$(python3 -c "import json; json.load(open('$(MANIFEST)'))" 2>&1) \
		|| { echo "error: $(MANIFEST): $$(echo "$$err" | tail -1)" >&2; exit 1; }
	@python3 -c "import json,os,sys; m=json.load(open('$(MANIFEST)')); a=m.get('action',{}); refs=[m.get('background',{}).get('service_worker'), m.get('options_page'), a.get('default_popup')]+[f for c in m.get('content_scripts',[]) for f in c.get('js',[])]+list(m.get('icons',{}).values())+list(a.get('default_icon',{}).values()); miss=[r for r in refs if r and not os.path.exists(os.path.join('$(SRC_DIR)',r))]; sys.exit('error: manifest references missing files: '+', '.join(miss)) if miss else None"
	@echo "  manifest OK (v$(VERSION), $(words $(SOURCES)) files)"
	@if command -v node >/dev/null; then \
		for f in $(JS_SOURCES); do node --check $$f >/dev/null || exit 1; done; \
		echo "  javascript OK ($(words $(JS_SOURCES)) files)"; \
	else echo "  (node not found - skipping syntax check)"; fi

smoke: $(STAGE) ## Load the build in headless Chromium and fail on manifest errors
	@test -n "$(BROWSER)" || { echo "error: no Chromium/Chrome binary on PATH" >&2; exit 1; }
	@tmp=$$(mktemp -d); \
	 timeout 60 "$(BROWSER)" --headless=new --no-sandbox --disable-gpu \
		--user-data-dir="$$tmp" --no-first-run \
		--load-extension="$(abspath $(STAGE))" \
		--virtual-time-budget=4000 --dump-dom about:blank \
		>/dev/null 2>"$$tmp/err.log"; \
	 status=$$?; \
	 if grep -qiE "failed to load extension|manifest.*(error|invalid)" "$$tmp/err.log"; then \
		grep -iE "failed to load extension|manifest.*(error|invalid)" "$$tmp/err.log" >&2; \
		rm -rf "$$tmp"; exit 1; \
	 fi; \
	 rm -rf "$$tmp"; \
	 test $$status -eq 0 || { echo "error: browser exited with $$status" >&2; exit 1; }
	@echo "  loads cleanly in $(notdir $(BROWSER))"

## ---------------------------------------------------------------- use

load: $(STAGE) ## Open a throwaway browser profile with the extension loaded
	@test -n "$(BROWSER)" || { echo "error: no Chromium/Chrome binary on PATH" >&2; exit 1; }
	@tmp=$$(mktemp -d); \
	 echo "  launching $(notdir $(BROWSER)) with $(STAGE)"; \
	 "$(BROWSER)" --user-data-dir="$$tmp" --no-first-run \
		--load-extension="$(abspath $(STAGE))" >/dev/null 2>&1 || true; \
	 rm -rf "$$tmp"

install: unpacked ## Print steps to install the build in your own browser
	@echo "  To install $(NAME):"
	@echo "    1. Open chrome://extensions/"
	@echo "    2. Enable Developer mode"
	@echo "    3. Load unpacked -> $(abspath $(UNPACKED))"
	@echo
	@echo "  Chrome rejects .crx files dragged in from outside the Web Store,"
	@echo "  so the unpacked build above is the one to use locally."

## ---------------------------------------------------------------- cleanup

clean: ## Remove build artifacts, keeping the signing key
	@rm -rf $(DIST_DIR)/tab-suspender-[0-9]* $(UNPACKED)
	@if [ -f $(KEY) ]; then echo "  cleaned $(DIST_DIR)/ (kept $(KEY))"; \
		else echo "  cleaned $(DIST_DIR)/"; fi

distclean: ## Remove dist/ entirely, including the signing key
	@echo "  this deletes $(KEY); rebuilt extensions will get a NEW extension ID"
	@rm -rf $(DIST_DIR)
	@echo "  removed $(DIST_DIR)/"
