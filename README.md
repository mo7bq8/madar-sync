# madar-sync

Scheduled job that renders the public Direct Aid store pages and sends a snapshot to the app catalog. It runs in a public repository so GitHub Actions minutes are free. Only this repository's main-branch workflow is accepted by the catalog (GitHub OIDC), so no secrets are stored here.
