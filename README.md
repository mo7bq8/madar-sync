# madar-sync

Reads the public Direct Aid project pages and sends a snapshot to the app catalog. It runs in a public repository so GitHub Actions minutes are free. Only this repository's main-branch workflow is accepted by the catalog (GitHub OIDC), so no secrets are stored here.

The job identifies itself as `MadarBot` and stops at the first refusal. It runs once a day.
