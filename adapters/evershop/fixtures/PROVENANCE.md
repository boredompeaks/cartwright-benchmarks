# Snapshot provenance

`snapshot.sh` writes `fixtures/snapshot/manifest.txt` next to the artifacts.
Every field is read back from the seeded database or from the artifact itself;
nothing is copied from the caller's environment.

| Field | Meaning |
|---|---|
| `engine`, `evershop_version`, `postgres_image` | pinned platform |
| `bench_profile` | `profile-neutral`: the DB dump is data-only; oob/tuned configuration is re-applied by the compose overlays |
| `dataset_file`, `dataset_sha256` | repository `dataset.yaml` and its hash |
| `dataset_spec_sha256` | hash recorded in `bench_dataset_meta` by the seeder |
| `dataset_profile` | `canonical` or `downscaled` (effective counts) |
| `bench_seed` | seed read from the seeded DB |
| `products`, `variants_per_product`, `products_physical`, `categories`, `customers`, `historical_orders`, `coupons` | seeded logical/physical counts |
| `seeder_sha256` | hash of `fixtures/seed.sql` at seed time |
| `canonical_media_sha256` | hash of the shared canonical media file |
| `db_sha256`, `media_sha256` | hashes of the two snapshot artifacts |

`reset.sh` refuses to restore when any artifact hash, the dataset hash, the
seed, or a count differs from the requested run. It records the restore in
`fixtures/.snapshot-restore.json` and prints the same JSON as
`BENCH_SNAPSHOT_METADATA=`. No Redis flush exists because EverShop uses no
Redis in this stack; PostgreSQL sessions are part of the restored dump and the
`session` table is cleared by the seed before the snapshot.
