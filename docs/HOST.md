# Host setup and honest limits

## Current host

- WSL2 Ubuntu 26.04, 12 logical CPUs (Intel i7-14650HX), ext4 disk.
- Current allocation: 7.8 GiB RAM, 4 GiB swap. That is **not enough** for Tier B (4 vCPU / 8 GiB).
- `bench.slice` currently exists at 4 vCPU / 4 GiB / no swap.

## To unlock Tier B

Create `C:\Users\<user>\.wslconfig`:

```ini
[wsl2]
memory=12GB
processors=12
swap=8GB
autoMemoryReclaim=gradual
sparseVhd=true
```

Then from Windows:

```powershell
wsl --shutdown
```

Restart WSL/opencode. 12 GiB gives the 8 GiB SUT + k6 + mock gateway + host overhead room. 13 GiB is also reasonable on a 16 GiB Windows host; do not allocate all 16 GiB to WSL.

## Tiers

- **Tier A:** 2 vCPU / 4 GiB / no swap. The 2 vCPU / 2 GiB experiment is a separate product-fit test, not part of this benchmark.
- **Tier B:** 4 vCPU / 8 GiB / no swap.

## Load generator and gateway

No second VM is available. k6 runs natively outside the SUT cgroup, pinned to dedicated CPUs. The mock gateway runs in its own small cgroup. Results are labeled **single-host local** and are not claimed to be separate-VM or cloud-isolated.

## Honest limits

- No thermal isolation on a laptop.
- No Windows-side memory-pressure visibility from inside WSL.
- Tier A engines that cannot run the full production stack at 4 GiB are recorded as `N/A/OOM`, not silently reduced.
- Every local result includes `host_mode: single-host-wsl` in provenance.
