# Domain Tab Grouper - build an unpacked extension in dist/
#
#   make          validate + build dist/unpacked/ (load unpacked once, then just reload)
#   make zip      also package it as a .zip
#   make load     open a throwaway Chromium profile with it loaded
#   make clean    remove dist/

SHELL    := /bin/bash
SRC_DIR  := src
DIST_DIR := dist
MANIFEST := $(SRC_DIR)/manifest.json
VERSION  := $(shell python3 -c "import json; print(json.load(open('$(MANIFEST)'))['version'])" 2>/dev/null)
NAME     := domain-tab-grouper-$(VERSION)
STAGE    := $(DIST_DIR)/unpacked
ZIP      := $(DIST_DIR)/$(NAME).zip
SOURCES  := $(shell find $(SRC_DIR) -type f ! -name '.*')
BROWSER  := $(firstword $(foreach b,chromium chromium-browser google-chrome google-chrome-stable brave-browser,$(shell command -v $(b) 2>/dev/null)))

.PHONY: all build check zip load clean help
.DEFAULT_GOAL := build

help: ## Show targets
	@grep -E '^[a-z]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*## "}{printf "  %-8s %s\n",$$1,$$2}'

all: build zip ## Build and zip

build: check $(STAGE) ## Build the unpacked extension
	@echo "  load unpacked from: $(abspath $(STAGE))"

check: ## Validate manifest references and JS syntax
	@python3 -c "import json,os,sys; m=json.load(open('$(MANIFEST)')); refs=[m['background']['service_worker'], m.get('options_page')]+list(m.get('icons',{}).values()); miss=[r for r in refs if r and not os.path.exists(os.path.join('$(SRC_DIR)',r))]; sys.exit('error: missing files: '+', '.join(miss)) if miss else None"
	@if command -v node >/dev/null; then for f in $(SRC_DIR)/*.js; do node --check $$f || exit 1; done; fi
	@echo "  check OK (v$(VERSION))"

$(STAGE): $(SOURCES)
	@rm -rf "$(STAGE)"
	@mkdir -p "$(STAGE)"
	@cp -r $(SRC_DIR)/. "$(STAGE)/"
	@touch "$(STAGE)"
	@echo "  built    $(STAGE)"

zip: build ## Package as zip
	@rm -f "$(ZIP)"
	@cd "$(STAGE)" && zip -qr "../$(NAME).zip" .
	@echo "  packaged $(ZIP)"

load: build ## Launch Chromium with the extension in a temp profile
	@test -n "$(BROWSER)" || { echo "error: no Chromium/Chrome on PATH" >&2; exit 1; }
	@tmp=$$(mktemp -d); "$(BROWSER)" --user-data-dir="$$tmp" --no-first-run --load-extension="$(abspath $(STAGE))" >/dev/null 2>&1; rm -rf "$$tmp"

clean: ## Remove dist/
	@rm -rf "$(DIST_DIR)"
	@echo "  cleaned $(DIST_DIR)/"
