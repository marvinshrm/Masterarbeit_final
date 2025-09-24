PGHOST=pg-postgresql.authz-db.svc.cluster.local

kubectl -n openfga-ns-db create secret generic openfga-db \
  --from-literal=DSN="postgres://openfga:openfga-pass@${PGHOST}:5432/openfga_db?sslmode=disable"

kubectl -n permify-ns-db create secret generic permify-db \
  --from-literal=DSN="Postgre"

kubectl -n spicedb-ns-db create secret generic spicedb-db \
  --from-literal=datastore_uri="postgres://spicedb:spicedb-pass@${PGHOST}:5432/spicedb_db?sslmode=disable" \
  --from-literal=preshared_key="averysecretpresharedkey"
