# cartwright-benchmarks entry points.
#
# Nothing here starts a stack or sends load unless you invoke it: `plan` and
# `smoke` are read-only planners, `run` executes a saved plan, and `seed-ci`
# is for CI snapshot jobs (it brings a stack up, seeds, snapshots and tears it
# down). `validate` is static/unit validation only.

SHELL := /bin/bash

ENGINE ?= cartwright
TIER ?= A
PROFILE ?= tuned
PLAN ?= results/plan.json
RESULTS ?= results
# Snapshot destination used by CI seeding. The plain name is for adapters that
# read SNAPSHOT_DIR; the per-engine aliases cover the ones that name it after
# themselves (see runner/manifest.js).
SNAPSHOT_DIR ?= fixtures/.snapshot-ci
SEED_ENV = SNAPSHOT_DIR=$(SNAPSHOT_DIR) \
	CARTWRIGHT_SNAPSHOT_DIR=$(SNAPSHOT_DIR) \
	SALEOR_SNAPSHOT_DIR=$(SNAPSHOT_DIR) \
	MEDUSA_SNAPSHOT_DIR=$(SNAPSHOT_DIR) \
	WOOCOMMERCE_SNAPSHOT_DIR=$(SNAPSHOT_DIR)

.PHONY: validate plan run smoke report seed-ci test

# Static validation: matrix.yaml + dataset.yaml through the harness parser, and
# the runner shell scripts through bash -n. No Docker, no load.
validate:
	node harness/cli/validate-config.js
	bash -n runner/bench.sh runner/chaos.sh runner/stack_cgroup.sh runner/lib/*.sh

# Write the full plan (default: 72 stages = 6 engines x 2 tiers x 2 modes x 3
# trials, 14m envelope) as JSON.
plan:
	node runner/plan.js --json --out $(PLAN)

# Execute a saved plan. This is the real benchmark; it needs Docker, cgroups
# and a seeded snapshot per engine/tier.
run:
	test -f $(PLAN) || { echo "missing plan $(PLAN): run 'make plan' first" >&2; exit 2; }
	BENCH_TIER=$(TIER) runner/bench.sh run --plan $(PLAN)

# Read-only smoke: validate config and print a one-engine, one-trial plan.
smoke:
	node harness/cli/validate-config.js
	node runner/plan.js --platform $(ENGINE) --repeats 1

# Aggregate raw results/<run> evidence into Tables A-E (scripts/report.py).
report:
	python3 scripts/report.py --results $(RESULTS) --out $(RESULTS)/report

# CI seeding for one engine: bring the stack up, seed the canonical dataset,
# snapshot it, then tear it down. Adapters without compose.yml are N/A (exit 3)
# rather than a fake pass; the workflow treats exit 3 as a skip.
# An adapter may provide fixtures/ci-seed.sh to own the whole sequence (for
# example to pass compose profiles or generate secrets). Otherwise the generic
# path runs compose up -> fixtures/seed.sh -> fixtures/snapshot.sh, writing the
# snapshot under SNAPSHOT_DIR.
seed-ci:
	@test -n "$(ENGINE)" || { echo "usage: make seed-ci ENGINE=<engine>" >&2; exit 2; }
	@test -f adapters/$(ENGINE)/compose.yml || { echo "N/A: adapters/$(ENGINE) is not implemented yet" >&2; exit 3; }
	@if [ -x adapters/$(ENGINE)/fixtures/ci-seed.sh ]; then \
	  cd adapters/$(ENGINE) && ./fixtures/ci-seed.sh; \
	else \
	  cd adapters/$(ENGINE) && set -e; \
	  cleanup() { rc=$$?; if [ $$rc -ne 0 ]; then docker compose -f compose.yml ps -a || true; docker compose -f compose.yml logs --no-color --tail=120 || true; fi; docker compose -f compose.yml down -v --remove-orphans >/dev/null 2>&1 || true; return $$rc; }; \
	  trap cleanup EXIT; \
	  docker compose -f compose.yml up -d; \
	  $(SEED_ENV) bash fixtures/seed.sh; \
	  $(SEED_ENV) bash fixtures/snapshot.sh; \
	fi

# JS unit suites (no Docker, no cgroups, no load).
test:
	cd harness && node --test test/*.test.js
	cd runner && node --test test/*.test.js
