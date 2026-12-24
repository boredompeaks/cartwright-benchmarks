# cartwright-benchmarks. Every target is a thin wrapper; the scripts are the source of truth.
ENGINE ?= _fake
TIER ?= a
MODE ?= knee
TRIAL ?= 1
TRIALS ?= 3
ENGINES ?= saleor,medusa,vendure   # evershop and woocommerce join once their adapters exist
SCALE ?= 1.0

.PHONY: bench admin-fixed prepare dataset test test-unit test-e2e contract run races probe calibrate campaign report plan

dataset:                       ## canonical dataset (seed 42) + sha256
	python3 dataset/generate.py --scale $(SCALE)

test: test-unit test-e2e       ## everything below, no real engine needed

test-unit:
	for f in k6/*.js k6/lib/*.js engines/*/k6.js; do node --check $$f || exit 1; done   # a syntax slip fails here, not mid-run
	for f in scripts/*.sh engines/*/hooks.sh tests/*.sh; do bash -n $$f || exit 1; done
	cd mock-gateway && node --test test/*.test.js
	cd dataset && python3 -m unittest -q test_generate
	cd tests && python3 -m unittest -q test_report
	bash tests/run_k6_unit.sh
	bash -n scripts/run.sh scripts/topology.sh scripts/cgroups.sh scripts/dbsample.sh

test-e2e: dataset              ## fake engine: funnel, races, contract, and planted bugs the harness must catch
	bash tests/e2e_fake.sh

contract:                      ## adapter contract test against a live stack
	TOPOLOGY=$${TOPOLOGY:-local} bash scripts/run.sh $(ENGINE) $(TIER) $(MODE) 0 contract

run:                           ## one funnel trial: make run ENGINE=saleor TIER=a MODE=knee LADDER=40,60,90
	bash scripts/run.sh $(ENGINE) $(TIER) $(MODE) $(TRIAL) funnel

races:
	bash scripts/run.sh $(ENGINE) $(TIER) $(MODE) $(TRIAL) races

probe:
	python3 scripts/drive.py probe $(ENGINE) --tier $(TIER) --mode $(MODE)

calibrate:                     ## after a probe: requests per iteration per bucket -> engines/$(ENGINE)/calibration.json
	python3 scripts/calibrate.py results/_probes/probe-$(ENGINE)-$(TIER)-$(MODE) $(ENGINE)

plan:
	python3 scripts/drive.py plan --engines $(ENGINES) --tier $(TIER) --mode $(MODE) --trials $(TRIALS)

bench:                         ## THE benchmark, one command: make bench ENGINES=saleor,medusa,vendure TIER=a
	python3 scripts/drive.py run --engines $(ENGINES) --tier $(TIER) --mode $(MODE) --trials $(TRIALS)

admin-fixed:                   ## not gated: admin alone at the same ops/min on each engine (ADMIN_OPS_PER_MIN, default 30)
	python3 scripts/drive.py admin-fixed --engines $(ENGINES) --tier $(TIER) --mode $(MODE)

prepare:                       ## dataset + image + seed (only if stale) + contract: make prepare ENGINE=vendure
	bash scripts/prepare.sh $(ENGINE) $(TIER) $(MODE)

campaign:                      ## same as bench
	python3 scripts/drive.py run --engines $(ENGINES) --tier $(TIER) --mode $(MODE) --trials $(TRIALS)

report:
	python3 scripts/report.py aggregate results report
