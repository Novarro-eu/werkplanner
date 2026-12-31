#!/bin/bash
# Lokale Supabase-omgeving om te testen (enkel wegwerpgegevens en testsleutels).
cd "$(dirname "$0")/../.."; S=super-secret-jwt-token-with-at-least-32-characters-long
docker rm -f wp-db wp-auth wp-rest wp-rt wp-fn >/dev/null 2>&1; docker network create wp >/dev/null 2>&1
jwt() { node -e 'const c=require("crypto"),b=x=>Buffer.from(JSON.stringify(x)).toString("base64url"),h=b({alg:"HS256",typ:"JWT"})+"."+b({role:process.argv[1],iss:"supabase",iat:1700000000,exp:2000000000});console.log(h+"."+c.createHmac("sha256",process.argv[2]).update(h).digest("base64url"))' $1 $S; }
ANON=$(jwt anon); SVC=$(jwt service_role); echo "ANON=$ANON
SVC=$SVC" > tests/stack/.env
docker run -d --name wp-db --network wp --add-host host.docker.internal:host-gateway -p 54322:5432 -e POSTGRES_PASSWORD=postgres -e JWT_SECRET=$S -e JWT_EXP=3600 supabase/postgres:15.8.1.085 >/dev/null
for i in $(seq 60); do docker exec wp-db psql -U supabase_admin -h 127.0.0.1 -d postgres -c 'select 1' >/dev/null 2>&1 && sleep 2 && docker exec wp-db pg_isready -h 127.0.0.1 >/dev/null && break; sleep 1; done
P="docker exec -i -e PGPASSWORD=postgres wp-db psql -v ON_ERROR_STOP=1 -q -h 127.0.0.1 -d postgres"
$P -U supabase_admin -c "alter user supabase_auth_admin password 'postgres'; alter user authenticator password 'postgres'; create schema if not exists _realtime; alter schema _realtime owner to supabase_admin; do \$\$ begin create publication supabase_realtime; exception when others then null; end \$\$; alter publication supabase_realtime owner to postgres;"
docker run -d --name wp-auth --network wp -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 -e API_EXTERNAL_URL=http://localhost:54321 -e GOTRUE_DB_DRIVER=postgres \
 -e GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:postgres@wp-db:5432/postgres -e GOTRUE_SITE_URL=http://localhost:8080 -e GOTRUE_JWT_SECRET=$S -e GOTRUE_JWT_EXP=3600 \
 -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated -e GOTRUE_JWT_ADMIN_ROLES=service_role -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true supabase/gotrue:v2.177.0 >/dev/null
docker run -d --name wp-rest --network wp -e PGRST_DB_URI=postgres://authenticator:postgres@wp-db:5432/postgres -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=$S postgrest/postgrest:v12.2.3 >/dev/null
docker run --rm --entrypoint sh supabase/realtime:v2.34.47 -c 'cat /app/releases/2.34.47/runtime.exs' | sed 's/:inet6/:inet/g' > tests/stack/.runtime.exs # testmachine zonder IPv6
docker run -d --name wp-rt -v $PWD/tests/stack/.runtime.exs:/app/releases/2.34.47/runtime.exs:ro --network wp --network-alias realtime-dev -e PORT=4000 -e DB_HOST=wp-db -e DB_PORT=5432 -e DB_USER=supabase_admin -e DB_PASSWORD=postgres -e DB_NAME=postgres \
 -e DB_AFTER_CONNECT_QUERY='SET search_path TO _realtime' -e DB_ENC_KEY=supabaserealtime -e API_JWT_SECRET=$S -e METRICS_JWT_SECRET=$S -e SECRET_KEY_BASE=UpNVntn3cDxHJpq99YMc1T1AQgQpc8kfYTuRgBiYa15BLrx8etQoXz3gZv1/u2oq \
 -e ERL_AFLAGS='-proto_dist inet_tcp' -e DNS_NODES="''" -e RLIMIT_NOFILE=10000 -e APP_NAME=realtime -e SEED_SELF_HOST=true -e RUN_JANITOR=true supabase/realtime:v2.34.47 >/dev/null
docker run -d --name wp-fn --network wp --add-host host.docker.internal:host-gateway -e SUPABASE_URL=http://host.docker.internal:54321 -e SUPABASE_SERVICE_ROLE_KEY=$SVC -v $PWD/supabase/functions/push:/home/deno/push:ro supabase/edge-runtime:v1.67.4 start --main-service /home/deno/push -p 9000 >/dev/null
for i in $(seq 40); do $P -U postgres -tAc "select to_regclass('auth.identities')" | grep -q identities && break; sleep 1; done
for f in supabase/migrations/*.sql; do $P -U postgres -1 -f - < $f || exit 1; done
$P -U postgres -c "notify pgrst, 'reload schema'"
echo klaar; docker ps --format '{{.Names}} {{.Status}}'
